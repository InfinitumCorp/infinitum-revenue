/** Single entry point for payment-provider events. Every event is processed at most once. */
import { audit, type Ctx } from "../context.js";
import type { PaymentEvent } from "../payments.js";
import { applyCreditTopup, markOverageInvoicePaid, upsertSubscription } from "./billing.js";
import { markOrderBalancePaid, markOrderCheckoutPaid } from "./commerce.js";
import { activateLicence, fundMission } from "./marketplace.js";
import { applyReferralCommission, markMilestonePaid, reverseReferralCommission } from "./contracts.js";
import { applyInvoiceRefund, applyRefund, recordPayment } from "./refunds.js";

export async function handlePaymentEvent(ctx: Ctx, e: PaymentEvent) {
  const result = await processEvent(ctx, e);
  // Money goes back only after the event is recorded, and keyed, so a redelivery can't refund twice.
  if ("refundWithdrawn" in result && result.refundWithdrawn) {
    const r = result.refundWithdrawn;
    try {
      const refund = await ctx.pay.refund({ paymentIntentId: r.paymentIntentId, amountCents: r.amountCents, idempotencyKey: `licence_withdrawn_${r.licenceId}` });
      return { ...result, refundWithdrawn: { ...r, refundId: refund.id } };
    } catch (err) {
      console.error("refund for withdrawn asset failed; issue it by hand", r.licenceId, err);
      await audit(ctx.db, null, "payments", "licence.refund_failed", r).catch(() => {});
      return { ...result, refundWithdrawn: { ...r, refundId: null } };
    }
  }
  return result;
}

function processEvent(ctx: Ctx, e: PaymentEvent): Promise<Record<string, any>> {
  return ctx.db.tx(async (db) => {
    const [fresh] = await db.query("insert into webhook_events (id, type) values ($1,$2) on conflict do nothing returning id", [e.eventId, e.kind]);
    if (!fresh) return { duplicate: true };

    switch (e.kind) {
      case "subscription.updated":
        if (!(await upsertSubscription(db, e))) return { duplicate: false, stale: true };
        break;
      case "checkout.completed":
        await recordPayment(db, e);
        if (e.purpose === "credits") await applyCreditTopup(db, e.orgId, e.ref, e.sessionId);
        else if (e.purpose === "order") await markOrderCheckoutPaid(db, e.ref);
        else if (e.purpose === "licence") {
          if ((await activateLicence(db, e.ref)) === "withdrawn") {
            if (!e.paymentIntentId) {
              await audit(db, e.orgId, "payments", "licence.refund_failed", { licenceId: e.ref, reason: "no payment intent" });
              return { duplicate: false, refundWithdrawn: null, licenceWithdrawn: e.ref };
            }
            return { duplicate: false, refundWithdrawn: { licenceId: e.ref, paymentIntentId: e.paymentIntentId, amountCents: e.amountCents } };
          }
        }
        else if (e.purpose === "mission") await fundMission(db, e.ref);
        break;
      case "checkout.expired": {
        // Only the session that was abandoned: a newer checkout for the same thing is left alone.
        const closed = e.purpose === "order"
          ? await db.query("update orders set status='cancelled' where id=$1 and status='pending_payment' and provider_session_id=$2 returning id", [e.ref, e.sessionId])
          : e.purpose === "mission"
          ? await db.query("update missions set status='cancelled' where id=$1 and status='pending_funding' and provider_session_id=$2 returning id", [e.ref, e.sessionId])
          : e.purpose === "licence"
          ? await db.query("delete from asset_licences where id=$1 and status='pending_payment' and provider_session_id=$2 returning id", [e.ref, e.sessionId])
          : [];
        return { duplicate: false, closed: closed.length > 0 };
      }
      case "invoice.paid": {
        if (e.metadata.milestone_id) await markMilestonePaid(db, e.metadata.milestone_id);
        if (e.metadata.order_id) await markOrderBalancePaid(db, e.metadata.order_id);
        if (e.metadata.overage_invoice_id) await markOverageInvoicePaid(db, e.metadata.overage_invoice_id);
        const [org] = await db.query("select id from orgs where provider_customer_id=$1", [e.customerId]);
        if (org && e.amountCents > 0) await applyReferralCommission(db, org.id, e.invoiceId, e.amountCents);
        break;
      }
      case "invoice.failed":
        if (e.providerSubscriptionId)
          // Only a live subscription falls behind; a late failure must not revive a canceled one.
          await db.query(`update subscriptions set status='past_due', updated_at=now()
            where provider_subscription_id=$1 and status in ('active','trialing')`, [e.providerSubscriptionId]);
        break;
      case "charge.refunded": {
        const refund = await applyRefund(db, { paymentIntentId: e.paymentIntentId, cumulativeCents: e.amountCents, eventId: e.eventId });
        const invoice = e.invoice && !refund.applied && refund.reason === "unmatched"
          ? await applyInvoiceRefund(db, { invoiceId: e.invoice.id, paidCents: e.invoice.paidCents, cumulativeCents: e.amountCents }) : null;
        const referral = e.invoice ? await reverseReferralCommission(db,
          { invoiceId: e.invoice.id, paidCents: e.invoice.paidCents, cumulativeCents: e.amountCents, eventId: e.eventId }) : null;
        return { duplicate: false, refund, ...(invoice ? { invoice } : {}), ...(referral ? { referral } : {}) };
      }
      case "dispute.lost": {
        const [p] = await db.query("select refunded_cents from payments where payment_intent_id=$1", [e.paymentIntentId]);
        const cumulative = Number(p?.refunded_cents ?? 0) + e.amountCents;
        const refund = await applyRefund(db, { paymentIntentId: e.paymentIntentId, cumulativeCents: cumulative, eventId: e.eventId });
        // A charge can't be disputed for more than what's left of it: the disputed amount is lost on top of prior refunds.
        const invoice = e.invoice && !refund.applied && refund.reason === "unmatched"
          ? await applyInvoiceRefund(db, { invoiceId: e.invoice.id, paidCents: e.invoice.paidCents, additionalCents: e.amountCents }) : null;
        const referral = e.invoice ? await reverseReferralCommission(db,
          { invoiceId: e.invoice.id, paidCents: e.invoice.paidCents, additionalCents: e.amountCents, eventId: e.eventId }) : null;
        return { duplicate: false, refund, ...(invoice ? { invoice } : {}), ...(referral ? { referral } : {}) };
      }
    }
    return { duplicate: false };
  });
}
