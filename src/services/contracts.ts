/**
 * Contracted revenue: consulting and advisory engagements billed by milestone (including
 * ODIN° and military editions, which are never self-serve), signed on-prem / device licences,
 * and partner referral commissions.
 */
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from "node:crypto";
import { newId, type Db } from "../db.js";
import { type Ctx, fail, audit } from "../context.js";
import { ensureCustomerId, getOrg, type Org } from "./billing.js";
import { creditEarnings } from "./marketplace.js";
import { AmbiguousPaymentError } from "../payments.js";
import { REFERRAL_HOLD_DAYS } from "../catalog.js";

export const PRACTICES = [
  "it_consulting", "security_consulting", "computer_engineering", "project_management",
  "narrative_intelligence", "communication_strategy", "crisis_preparedness",
  "corporate_cognitive_warfare", "reflexive_capital_warfare", "irregular_warfare",
  "managed_services", "implementation", "training",
  "odin", "military_edition",
] as const;
const DEFENSE_ONLY = new Set(["odin", "military_edition"]);
const CONFIDENTIAL_BY_DEFAULT = new Set(["corporate_cognitive_warfare", "reflexive_capital_warfare", "irregular_warfare", "odin", "military_edition"]);

// ------------------------------------------------------------- engagements

export async function createEngagement(ctx: Ctx, a: {
  orgId: string; practice: string; title: string; confidential?: boolean;
  milestones: { title: string; amountCents: number; dueDays?: number }[];
}) {
  if (!PRACTICES.includes(a.practice as any)) fail(400, "bad_practice", `practice must be one of ${PRACTICES.join(", ")}`);
  const org = await getOrg(ctx.db, a.orgId);
  if (DEFENSE_ONLY.has(a.practice) && !(org.kind === "military" && org.verified_defense))
    fail(403, "defense_only", "ODIN° and military editions are only for verified defense organisations");
  if (!a.milestones?.length) fail(400, "no_milestones", "At least one milestone is required");
  return ctx.db.tx(async (db) => {
    const id = newId("eng");
    const confidential = a.confidential ?? CONFIDENTIAL_BY_DEFAULT.has(a.practice);
    await db.query("insert into engagements (id, org_id, practice, title, confidential, status) values ($1,$2,$3,$4,$5,'active')",
      [id, org.id, a.practice, a.title, confidential]);
    for (const m of a.milestones) {
      if (!Number.isInteger(m.amountCents) || m.amountCents <= 0) fail(400, "bad_amount", "Milestone amountCents must be a positive integer");
      await db.query("insert into milestones (id, engagement_id, title, amount_cents, due_days) values ($1,$2,$3,$4,$5)",
        [newId("ms"), id, m.title, m.amountCents, m.dueDays ?? 30]);
    }
    await audit(db, org.id, "admin", "engagement.created", { id, practice: a.practice });
    return getEngagement(db, id);
  });
}

export async function getEngagement(db: Db, id: string) {
  const [e] = await db.query("select * from engagements where id=$1", [id]);
  if (!e) fail(404, "engagement_not_found", "Engagement not found");
  e.milestones = await db.query("select * from milestones where engagement_id=$1 order by title", [id]);
  e.retainers = await db.query(`select id, title, amount_cents, interval, status, current_period_end, cancel_at_period_end, created_at
    from retainers where engagement_id=$1 order by created_at`, [id]);
  return e;
}

// ------------------------------------------------------------- managed-service retainers

const LIVE_RETAINER = ["incomplete", "trialing", "active", "past_due", "unpaid", "paused"];
/** Stripe keeps idempotency keys for 24 hours: an unconfirmed retainer can be resumed safely within that. */
const RETAINER_RESUME_WINDOW_MS = 23 * 3600_000;

/**
 * Operator: hand an engagement over as a managed-service retainer, a recurring subscription
 * billed by invoice. One live retainer per engagement. The confidential practices get a neutral
 * name on the invoice, as their milestones do.
 */
export async function startRetainer(ctx: Ctx, engagementId: string, a: { title: string; amountCents: number; interval: "month" | "year"; dueDays?: number }) {
  const [e] = await ctx.db.query("select * from engagements where id=$1", [engagementId]);
  if (!e) fail(404, "engagement_not_found", "Engagement not found");
  if (e.status === "cancelled") fail(409, "bad_state", "Engagement is cancelled");
  if (!Number.isInteger(a.amountCents) || a.amountCents <= 0) fail(400, "bad_amount", "amountCents must be a positive integer");
  const org = await getOrg(ctx.db, e.org_id);
  let id = newId("ret");
  let terms = { title: a.title, amountCents: a.amountCents, interval: a.interval };
  await ctx.db.tx(async (tx) => {
    await tx.query("select pg_advisory_xact_lock(hashtext($1))", [`retainer:${engagementId}`]);
    const [live] = await tx.query("select * from retainers where engagement_id=$1 and status = any($2)", [engagementId, LIVE_RETAINER]);
    // A start whose Stripe outcome was unknown is resumed under its own id and key, so Stripe answers
    // with the same subscription instead of making a second one.
    if (live && !live.provider_subscription_id && Date.now() - new Date(live.created_at).getTime() < RETAINER_RESUME_WINDOW_MS) {
      id = live.id;
      terms = { title: live.title, amountCents: Number(live.amount_cents), interval: live.interval };
      return;
    }
    if (live) fail(409, "retainer_exists", `Engagement already has retainer ${live.id}; end it first`);
    await tx.query("insert into retainers (id, engagement_id, org_id, title, amount_cents, interval) values ($1,$2,$3,$4,$5,$6)",
      [id, e.id, org.id, a.title, a.amountCents, a.interval]);
  });
  const name = e.confidential ? `Managed services — ref ${e.id}` : `${e.title}: ${terms.title}`;
  try {
    const sub = await ctx.pay.createRetainer({ customerId: await ensureCustomerId(ctx, org), orgId: org.id, retainerId: id, name,
      amountCents: terms.amountCents, interval: terms.interval, dueDays: a.dueDays ?? 30, idempotencyKey: `retainer_${id}` });
    // The subscription webhook may already have filled in the status; only add the id.
    await ctx.db.query("update retainers set provider_subscription_id=$2 where id=$1", [id, sub.id]);
  } catch (err) {
    if (err instanceof AmbiguousPaymentError) {
      // Stripe may have created it. Keep the row: calling this again within 23 hours resumes it.
      await audit(ctx.db, org.id, "admin", "retainer.unconfirmed", { retainerId: id });
      fail(503, "retainer_unconfirmed", `Stripe didn't confirm retainer ${id}; send the same request again to finish it`);
    }
    // Refused: nothing was billed, so drop the row and let the operator try again cleanly.
    await ctx.db.query("delete from retainers where id=$1 and provider_subscription_id is null", [id]);
    throw err;
  }
  await audit(ctx.db, org.id, "admin", "retainer.started", { retainerId: id, engagementId, amountCents: a.amountCents, interval: a.interval });
  return (await ctx.db.query("select * from retainers where id=$1", [id]))[0];
}

/** Operator: end a retainer when the period already invoiced runs out. */
export async function endRetainer(ctx: Ctx, retainerId: string) {
  const [r] = await ctx.db.query("select * from retainers where id=$1", [retainerId]);
  if (!r) fail(404, "retainer_not_found", "Retainer not found");
  if (!LIVE_RETAINER.includes(r.status) || !r.provider_subscription_id) fail(409, "bad_state", `Retainer is ${r.status}`);
  await ctx.pay.endRetainer(r.provider_subscription_id);
  await ctx.db.query("update retainers set cancel_at_period_end=true where id=$1", [retainerId]);
  await audit(ctx.db, r.org_id, "admin", "retainer.ending", { retainerId });
  return (await ctx.db.query("select * from retainers where id=$1", [retainerId]))[0];
}

/** Applies a Stripe subscription event for a retainer, skipping events older than the last one applied. */
export async function applyRetainerEvent(db: Db, e: { retainerId: string; providerSubscriptionId: string; status: string;
  periodEnd: Date | null; cancelAtPeriodEnd: boolean; occurredAt?: Date | string | null }) {
  const at = e.occurredAt ? new Date(e.occurredAt) : null;
  const rows = await db.query(`update retainers set status=$2, provider_subscription_id=coalesce(provider_subscription_id, $3),
      current_period_end=coalesce($4, current_period_end), cancel_at_period_end=$5, provider_event_at=coalesce($6, provider_event_at)
    where id=$1 and status <> 'canceled' and ($6::timestamptz is null or provider_event_at is null or $6 >= provider_event_at) returning id`,
    [e.retainerId, e.status, e.providerSubscriptionId, e.periodEnd, e.cancelAtPeriodEnd, at]);
  return rows.length > 0;
}

export const listEngagements = async (db: Db, orgId: string) => {
  const rows = await db.query("select id from engagements where org_id=$1 order by created_at desc", [orgId]);
  return Promise.all(rows.map((r) => getEngagement(db, r.id)));
};

export async function invoiceMilestone(ctx: Ctx, milestoneId: string) {
  const [m] = await ctx.db.query(`select m.*, e.org_id, e.title as engagement_title, e.confidential from milestones m
    join engagements e on e.id=m.engagement_id where m.id=$1`, [milestoneId]);
  if (!m) fail(404, "milestone_not_found", "Milestone not found");
  if (m.status !== "pending") fail(409, "bad_state", `Milestone is ${m.status}`);
  const org = await getOrg(ctx.db, m.org_id);
  const description = m.confidential ? `Advisory services — ref ${m.engagement_id}` : `${m.engagement_title}: ${m.title}`;
  const inv = await ctx.pay.sendInvoice({ customerId: await ensureCustomerId(ctx, org), description,
    amountCents: Number(m.amount_cents), dueDays: m.due_days, metadata: { milestone_id: m.id, org_id: org.id }, idempotencyKey: `milestone_${m.id}` });
  const [set] = await ctx.db.query(`update milestones set status='invoiced', provider_invoice_id=$2, invoice_url=$3
    where id=$1 and (status='pending' or (status='invoiced' and provider_invoice_id=$2)) returning id`, [m.id, inv.id, inv.url]);
  if (!set) {
    // Voided (or otherwise settled) while the invoice was being sent.
    await audit(ctx.db, org.id, "admin", "milestone.invoice_conflict", { milestoneId: m.id, invoiceId: inv.id });
    fail(409, "milestone_changed", `Milestone changed while it was being invoiced; void Stripe invoice ${inv.id} if it should not be paid`);
  }
  return inv;
}

/** An active engagement whose milestones are all paid or void is complete. */
async function completeIfSettled(db: Db, engagementId: string) {
  await db.query(`update engagements e set status='completed' where e.id=$1 and e.status='active'
    and not exists (select 1 from milestones m where m.engagement_id=e.id and m.status in ('pending','invoiced'))
    and exists (select 1 from milestones m where m.engagement_id=e.id and m.status='paid')`, [engagementId]);
}

export async function markMilestonePaid(db: Db, milestoneId: string) {
  const [m] = await db.query("update milestones set status='paid', paid_at=now() where id=$1 and status='invoiced' returning engagement_id", [milestoneId]);
  if (m) await completeIfSettled(db, m.engagement_id);
}

/**
 * Operator: drop a milestone that won't be billed (scope cut). Only before it is invoiced: an
 * invoice already sent has to be voided in Stripe first. Voiding every remaining milestone of a
 * partly paid engagement completes it; voiding all of them cancels it.
 */
export async function voidMilestone(db: Db, milestoneId: string, reason: string) {
  return db.tx(async (tx) => {
    const [m] = await tx.query("select m.*, e.org_id from milestones m join engagements e on e.id=m.engagement_id where m.id=$1 for update of m", [milestoneId]);
    if (!m) fail(404, "milestone_not_found", "Milestone not found");
    if (m.status !== "pending") fail(409, "bad_state", `Milestone is ${m.status}; only pending milestones can be voided`);
    await tx.query("update milestones set status='void' where id=$1", [milestoneId]);
    await completeIfSettled(tx, m.engagement_id);
    await tx.query(`update engagements e set status='cancelled' where e.id=$1 and e.status in ('proposed','active')
      and not exists (select 1 from milestones x where x.engagement_id=e.id and x.status <> 'void')`, [m.engagement_id]);
    await audit(tx, m.org_id, "admin", "milestone.voided", { milestoneId, reason });
    return getEngagement(tx, m.engagement_id);
  });
}

// ------------------------------------------------------------- signed licences

let devKey: KeyObject | null = null;
function signingKey(ctx: Ctx): KeyObject {
  if (ctx.config.licenceSigningKeyPem) return createPrivateKey(ctx.config.licenceSigningKeyPem);
  if (!devKey) {
    devKey = generateKeyPairSync("ed25519").privateKey;
    console.warn("LICENCE_SIGNING_KEY not set: using an ephemeral key. Licences will not verify after restart.");
  }
  return devKey;
}

export const licencePublicKeyPem = (ctx: Ctx) =>
  createPublicKey(signingKey(ctx)).export({ type: "spki", format: "pem" }).toString();

export async function issueLicence(ctx: Ctx, a: { orgId: string; product: string; edition: string; seats: number; days: number; deviceFingerprint?: string }) {
  await getOrg(ctx.db, a.orgId);
  const id = newId("lk");
  const expiresAt = new Date(Date.now() + a.days * 86400_000);
  const payload = { lid: id, org: a.orgId, product: a.product, edition: a.edition, seats: a.seats,
    dev: a.deviceFingerprint ?? null, exp: Math.floor(expiresAt.getTime() / 1000) };
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = sign(null, Buffer.from(body), signingKey(ctx)).toString("base64url");
  const token = `${body}.${sig}`;
  await ctx.db.query(`insert into licence_keys (id, org_id, product, edition, seats, device_fingerprint, expires_at, token)
    values ($1,$2,$3,$4,$5,$6,$7,$8)`, [id, a.orgId, a.product, a.edition, a.seats, a.deviceFingerprint ?? null, expiresAt, token]);
  return { licenceId: id, token, expiresAt };
}

/** Offline-capable check: signature + expiry. Online callers also get revocation status. */
export async function verifyLicence(ctx: Ctx, token: string) {
  const [body, sig] = token.split(".");
  if (!body || !sig) return { valid: false, reason: "malformed" };
  const ok = verify(null, Buffer.from(body), createPublicKey(signingKey(ctx)), Buffer.from(sig, "base64url"));
  if (!ok) return { valid: false, reason: "bad_signature" };
  const payload = JSON.parse(Buffer.from(body, "base64url").toString());
  if (payload.exp * 1000 < Date.now()) return { valid: false, reason: "expired", payload };
  const [row] = await ctx.db.query("select revoked_at from licence_keys where id=$1", [payload.lid]);
  if (row?.revoked_at) return { valid: false, reason: "revoked", payload };
  return { valid: true, payload };
}

/**
 * The org's signed licences, newest first. Tokens are included only for licences still in force,
 * so device software can be activated from the app; revoked and expired ones show their state.
 */
export const orgLicenceKeys = async (db: Db, orgId: string) =>
  (await db.query(`select id, product, edition, seats, device_fingerprint, expires_at, revoked_at, created_at, token,
      case when revoked_at is not null then 'revoked' when expires_at <= now() then 'expired' else 'active' end as status
    from licence_keys where org_id=$1 order by created_at desc limit 200`, [orgId]))
    .map(({ token, ...k }) => (k.status === "active" ? { ...k, token } : k));

export const revokeLicence = (db: Db, id: string) =>
  db.query("update licence_keys set revoked_at=now() where id=$1 and revoked_at is null returning id", [id]);

// ------------------------------------------------------------- referrals

export async function createReferralCode(db: Db, org: Org, code: string) {
  if (!/^[A-Z0-9_-]{4,32}$/i.test(code)) fail(400, "bad_code", "Code must be 4–32 letters, digits, - or _");
  const [r] = await db.query(`insert into referral_codes (code, owner_org_id) values ($1,$2) on conflict do nothing returning *`, [code.toUpperCase(), org.id]);
  return r ?? fail(409, "code_taken", "Code already exists");
}

/**
 * A partner's codes with how many orgs signed up through each, how many of those are still in the
 * commission window, and the partner's referral commission so far (net of reversals).
 */
export async function referralStats(db: Db, orgId: string) {
  const codes = await db.query(`select r.code, r.commission_bps, r.months, r.created_at,
      count(a.org_id)::int as signups,
      count(a.org_id) filter (where a.created_at > now() - make_interval(months => r.months))::int as in_window
    from referral_codes r left join referral_attributions a on a.code=r.code
    where r.owner_org_id=$1 group by r.code order by r.created_at`, [orgId]);
  const [c] = await db.query(`select
      coalesce(sum(delta_cents) filter (where source='referral'),0)::bigint as earned,
      coalesce(sum(delta_cents) filter (where source='reversal' and ref like 'referral:%'),0)::bigint as reversed
    from earnings_ledger where org_id=$1`, [orgId]);
  const earned = Number(c.earned), reversed = -Number(c.reversed);
  return { codes, commission: { earnedCents: earned, reversedCents: reversed, netCents: earned - reversed } };
}

/**
 * Takes back the referral commission on a refunded or charged-back invoice, in proportion to
 * how much of it went back. Pass the cumulative amount refunded, or (for a lost dispute) the
 * amount added on top of whatever was reversed already. Idempotent per event; never reverses
 * more than was paid. Money already paid out becomes a negative balance, as with licences.
 */
export async function reverseReferralCommission(db: Db, a: {
  invoiceId: string; paidCents: number; eventId: string; cumulativeCents?: number; additionalCents?: number;
}) {
  const [c] = await db.query("select org_id, delta_cents from earnings_ledger where source='referral' and ref=$1", [a.invoiceId]);
  if (!c || !(a.paidCents > 0)) return null;
  const commission = Number(c.delta_cents);
  const [r] = await db.query("select coalesce(sum(-delta_cents),0)::bigint as reversed from earnings_ledger where source='reversal' and ref like $1",
    [`referral:${a.invoiceId}:%`]);
  const reversed = Number(r.reversed);
  const refunded = a.cumulativeCents ?? Math.round((reversed / commission) * a.paidCents) + (a.additionalCents ?? 0);
  const target = Math.min(commission, Math.floor((commission * Math.min(a.paidCents, refunded)) / a.paidCents));
  const delta = target - reversed;
  if (delta <= 0) return { reversedCents: 0 };
  await db.query(`insert into earnings_ledger (id, org_id, delta_cents, source, ref) values ($1,$2,$3,'reversal',$4)
    on conflict (source, ref) do nothing`, [newId("ern"), c.org_id, -delta, `referral:${a.invoiceId}:${a.eventId}`]);
  await audit(db, c.org_id, "payments", "referral.reversed", { invoiceId: a.invoiceId, reversedCents: delta });
  return { reversedCents: delta };
}

/** On each paid invoice from a referred org (within the commission window), credit the referrer. */
export async function applyReferralCommission(db: Db, orgId: string, invoiceId: string, amountCents: number) {
  const [a] = await db.query(`select r.owner_org_id, r.commission_bps from referral_attributions a
    join referral_codes r on r.code=a.code
    where a.org_id=$1 and a.created_at > now() - make_interval(months => r.months)`, [orgId]);
  if (!a || a.owner_org_id === orgId) return;
  const commission = Math.floor((amountCents * a.commission_bps) / 10000);
  await creditEarnings(db, a.owner_org_id, commission, "referral", invoiceId, REFERRAL_HOLD_DAYS);
}
