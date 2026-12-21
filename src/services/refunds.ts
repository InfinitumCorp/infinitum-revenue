/**
 * Refunds and lost disputes. Every one-off payment is recorded against what it bought, so when money
 * goes back to a customer the matching value is taken back too:
 *   credits → unspent credits are clawed back pro rata (the balance may go negative and blocks paid usage)
 *   licence → the contributor's share is reversed pro rata; a full refund also ends the licence
 *   order   → a full refund marks the order refunded
 *   mission → a full refund cancels an open mission; contributors keep rewards for accepted work
 *   invoice → the referrer's commission is reversed pro rata
 * Payouts already sent are not clawed back from bank accounts: a reversal makes the earnings
 * balance negative and is recovered from future earnings.
 * The provider does not guarantee event order: a refund or lost dispute that arrives before the
 * payment is recorded is kept in the audit log and applied as soon as the checkout event lands.
 */
import { newId, type Db } from "../db.js";
import { audit } from "../context.js";
import { CREDIT_PACKS } from "../catalog.js";
import type { PaymentProvider } from "../payments.js";

export async function recordPayment(db: Db, p: { paymentIntentId?: string; orgId: string; purpose: string; ref: string; amountCents: number }) {
  if (!p.paymentIntentId) return;
  await db.query(`insert into payments (payment_intent_id, org_id, purpose, ref, amount_cents) values ($1,$2,$3,$4,$5)
    on conflict (payment_intent_id) do nothing`, [p.paymentIntentId, p.orgId, p.purpose, p.ref, p.amountCents]);
}

export const paymentFor = async (db: Db, purpose: string, ref: string) =>
  (await db.query("select * from payments where purpose=$1 and ref=$2", [purpose, ref]))[0] ?? null;

/** Serialises the events of one payment until commit, so a refund and its checkout cannot miss each other. */
export const lockPayment = async (db: Db, paymentIntentId: string) => {
  await db.query("select pg_advisory_xact_lock(hashtext($1))", [paymentIntentId]);
};

/**
 * Invoice payments are not recorded when they are made (invoice.paid does not name the PaymentIntent),
 * so the first refund or dispute on one asks the provider which invoice it paid.
 */
export async function recordInvoicePayment(db: Db, pay: PaymentProvider, paymentIntentId: string) {
  const [known] = await db.query("select 1 from payments where payment_intent_id=$1", [paymentIntentId]);
  if (known) return;
  const inv = await pay.invoiceForPayment(paymentIntentId);
  if (!inv || inv.amountCents <= 0) return;
  const [org] = await db.query("select id from orgs where provider_customer_id=$1", [inv.customerId]);
  if (org) await recordPayment(db, { paymentIntentId, orgId: org.id, purpose: "invoice", ref: inv.invoiceId, amountCents: inv.amountCents });
}

/**
 * Brings the referral commission on an invoice in line with what has been refunded on it. Works from
 * totals, so it is safe to repeat and it does not matter whether the refund or the commission came first.
 * Returns the cents reversed by this call.
 */
export async function reverseReferralCommission(db: Db, invoiceId: string) {
  await lockPayment(db, invoiceId);
  const [credit] = await db.query("select org_id, delta_cents from earnings_ledger where source='referral' and ref=$1", [invoiceId]);
  if (!credit) return 0;
  const [paid] = await db.query(`select p.org_id, sum(p.refunded_cents) as refunded from payments p
    where p.purpose='invoice' and p.ref=$1 group by p.org_id`, [invoiceId]);
  if (!paid) return 0;
  const [code] = await db.query(`select r.commission_bps from referral_attributions a
    join referral_codes r on r.code=a.code where a.org_id=$1`, [paid.org_id]);
  if (!code) return 0;
  const target = Math.min(Number(credit.delta_cents), Math.floor((Number(paid.refunded) * code.commission_bps) / 10000));
  const prefix = `referral:${invoiceId}:`;
  const [done] = await db.query("select coalesce(-sum(delta_cents),0)::bigint as cents from earnings_ledger where source='reversal' and starts_with(ref, $1)", [prefix]);
  const delta = target - Number(done!.cents);
  if (delta <= 0) return 0;
  await db.query(`insert into earnings_ledger (id, org_id, delta_cents, source, ref) values ($1,$2,$3,'reversal',$4)
    on conflict (source, ref) do nothing`, [newId("ern"), credit.org_id, -delta, prefix + target]);
  return delta;
}

/**
 * Money already returned on a payment before it was recorded: the highest cumulative refund seen
 * (refund events are cumulative) plus every lost dispute (they are not).
 */
export async function earlyReturnedCents(db: Db, paymentIntentId: string) {
  // The detail may be stored as a JSON string holding the object, depending on the driver.
  const [r] = await db.query(`select
      coalesce(max((d->>'cumulativeCents')::bigint) filter (where d->>'dispute' is null), 0) as refunded,
      coalesce(sum((d->>'cumulativeCents')::bigint) filter (where d->>'dispute' is not null), 0) as disputed
    from (select case when jsonb_typeof(detail) = 'string' then (detail #>> '{}')::jsonb else detail end as d
      from audit_log where action = 'refund.unmatched') x
    where d->>'paymentIntentId' = $1`, [paymentIntentId]);
  return Number(r!.refunded) + Number(r!.disputed);
}

/** Applies a refund given the CUMULATIVE amount refunded on the payment. Safe to call repeatedly. */
export async function applyRefund(db: Db, a: { paymentIntentId: string; cumulativeCents: number; eventId: string; dispute?: true }) {
  const [p] = await db.query("select * from payments where payment_intent_id=$1 for update", [a.paymentIntentId]);
  if (!p) {
    await audit(db, null, "payments", "refund.unmatched", a);
    return { applied: false, reason: "unmatched" };
  }
  const amount = Number(p.amount_cents);
  // A zero-value payment has nothing to return, and the pro-rata maths below would divide by zero.
  if (!(amount > 0)) return { applied: false, reason: "no_value" };
  // A non-numeric cumulative amount must not reach the database (it would fail the whole webhook transaction forever).
  if (!Number.isFinite(a.cumulativeCents)) return { applied: false, reason: "invalid_amount" };
  const cumulative = Math.min(amount, a.cumulativeCents);
  const delta = cumulative - Number(p.refunded_cents);
  if (delta <= 0) return { applied: false, reason: "already_applied" };
  await db.query("update payments set refunded_cents=$2 where payment_intent_id=$1", [p.payment_intent_id, cumulative]);
  const full = cumulative >= amount;
  const ref = `${p.payment_intent_id}:${a.eventId}`;
  const detail: Record<string, unknown> = { purpose: p.purpose, ref: p.ref, refundedCents: delta, full };

  switch (p.purpose) {
    case "credits": {
      const pack = CREDIT_PACKS.find((x) => x.id === p.ref);
      // Work from the cumulative target so rounding on partial refunds never leaves credits unclawed (or over-clawed).
      const target = Math.round(((pack?.creditCents ?? amount) * cumulative) / amount);
      const [done] = await db.query("select coalesce(-sum(delta_cents),0)::bigint as cents from credit_ledger where reason='refund' and starts_with(ref, $1)", [`${p.payment_intent_id}:`]);
      const clawback = Math.max(0, target - Number(done!.cents));
      if (clawback > 0)
        await db.query("insert into credit_ledger (id, org_id, delta_cents, reason, ref) values ($1,$2,$3,'refund',$4) on conflict do nothing",
          [newId("cred"), p.org_id, -clawback, ref]);
      detail.creditsClawedBackCents = clawback;
      break;
    }
    case "licence": {
      const [l] = await db.query(`select l.*, d.contributor_org_id from asset_licences l join data_assets d on d.id=l.asset_id where l.id=$1`, [p.ref]);
      if (!l) break;
      // A licence refused at payment time (asset no longer live) never credited the contributor.
      const [credited] = await db.query("select 1 from earnings_ledger where source='licence' and ref=$1", [l.id]);
      // Cumulative target, so repeated partial refunds still reverse exactly the contributor's share on a full refund.
      const target = credited ? Math.floor((Number(l.contributor_cents) * cumulative) / amount) : 0;
      const [doneRev] = await db.query("select coalesce(-sum(delta_cents),0)::bigint as cents from earnings_ledger where source='reversal' and starts_with(ref, $1)", [`${p.payment_intent_id}:`]);
      const reverse = Math.max(0, target - Number(doneRev!.cents));
      if (reverse > 0)
        await db.query(`insert into earnings_ledger (id, org_id, delta_cents, source, ref) values ($1,$2,$3,'reversal',$4)
          on conflict (source, ref) do nothing`, [newId("ern"), l.contributor_org_id, -reverse, ref]);
      if (full) await db.query("update asset_licences set status='refunded' where id=$1", [l.id]);
      detail.contributorReversedCents = reverse;
      break;
    }
    case "order":
      if (full) await db.query("update orders set status='refunded' where id=$1 and status <> 'refunded'", [p.ref]);
      break;
    case "mission":
      if (full) await db.query("update missions set status='cancelled' where id=$1 and status in ('open','pending_funding')", [p.ref]);
      break;
    case "invoice":
      detail.commissionReversedCents = await reverseReferralCommission(db, p.ref);
      break;
  }
  await audit(db, p.org_id, "payments", "refund.applied", detail);
  return { applied: true, ...detail };
}
