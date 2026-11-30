/** Single entry point for payment-provider events. Every event is processed at most once. */
import { audit, type Ctx } from "../context.js";
import type { PaymentEvent } from "../payments.js";
import { applyCreditTopup, markOverageInvoicePaid, upsertSubscription } from "./billing.js";
import { markOrderBalancePaid, markOrderCheckoutPaid } from "./commerce.js";
import { activateLicence, fundMission } from "./marketplace.js";
import { applyReferralCommission, markMilestonePaid, reverseReferralCommission } from "./contracts.js";
import { applyInvoiceRefund, applyRefund, recordPayment } from "./refunds.js";

/** A payment that bought nothing (the thing was withdrawn or cancelled first) and goes straight back. */
interface RefundDue { reason: "asset_withdrawn" | "mission_cancelled"; ref: string; paymentIntentId: string; amountCents: number }

export async function handlePaymentEvent(ctx: Ctx, e: PaymentEvent) {
  const { refundDue, ...result } = await processEvent(ctx, e);
  if (!refundDue) return result;
  // Money goes back only after the event is recorded, and keyed, so a redelivery can't refund twice.
  const r = refundDue as RefundDue;
  try {
    const refund = await ctx.pay.refund({ paymentIntentId: r.paymentIntentId, amountCents: r.amountCents, idempotencyKey: `unbought_${r.ref}` });
    return { ...result, refunded: { ...r, refundId: refund.id } };
  } catch (err) {
    console.error("automatic refund failed; issue it by hand", r.ref, err);
    await audit(ctx.db, null, "payments", "refund.automatic_failed", r).catch(() => {});
    return { ...result, refunded: { ...r, refundId: null } };
  }
}

function processEvent(ctx: Ctx, e: PaymentEvent): Promise<Record<string, any>> {
  return ctx.db.tx(async (db) => {
    const [fresh] = await db.query("insert into webhook_events (id, type) values ($1,$2) on conflict do nothing returning id", [e.eventId, e.kind]);
    if (!fresh) return { duplicate: true };

    switch (e.kind) {
      case "subscription.updated": {
        if (!(await upsertSubscription(db, e))) return { duplicate: false, stale: true };
        // Two Checkouts opened side by side (two tabs) both complete: the customer is billed twice.
        // Stripe can't prevent it, so flag it for support to cancel one.
        if (e.status === "active" || e.status === "trialing") {
          const others = await db.query(`select provider_subscription_id from subscriptions where org_id=$1 and product=
              (select product from subscriptions where provider_subscription_id=$2)
            and provider_subscription_id<>$2 and status in ('active','trialing','past_due','unpaid')`, [e.orgId, e.providerSubscriptionId]);
          if (others.length) {
            const ids = [e.providerSubscriptionId, ...others.map((o) => o.provider_subscription_id)];
            await audit(db, e.orgId, "payments", "subscription.duplicate", { subscriptions: ids });
            return { duplicate: false, duplicateSubscriptions: ids };
          }
        }
        break;
      }
      case "checkout.completed":
        await recordPayment(db, e);
        if (e.purpose === "credits") await applyCreditTopup(db, e.orgId, e.ref, e.sessionId);
        else if (e.purpose === "order") await markOrderCheckoutPaid(db, e.ref);
        else if (e.purpose === "licence" || e.purpose === "mission") {
          const outcome = e.purpose === "licence" ? await activateLicence(db, e.ref) : await fundMission(db, e.ref);
          if (outcome === "withdrawn" || outcome === "cancelled") {
            const reason = outcome === "withdrawn" ? "asset_withdrawn" : "mission_cancelled";
            if (!e.paymentIntentId) {
              await audit(db, e.orgId, "payments", "refund.automatic_failed", { reason, ref: e.ref, detail: "no payment intent" });
              return { duplicate: false };
            }
            const refundDue: RefundDue = { reason, ref: e.ref, paymentIntentId: e.paymentIntentId, amountCents: e.amountCents };
            return { duplicate: false, refundDue };
          }
        }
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
