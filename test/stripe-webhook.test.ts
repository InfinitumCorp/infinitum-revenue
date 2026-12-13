import Stripe from "stripe";
import { describe, it, expect } from "vitest";
import { StripePayments } from "../src/payments.js";

// Offline: only signature generation and verification are used, no API calls.
const stripe = new Stripe("sk_test_offline");
const secret = "whsec_test_offline";
const provider = new StripePayments(stripe, secret);

function parse(type: string, session: Record<string, unknown>) {
  const payload = JSON.stringify({ id: "evt_1", object: "event", type, data: { object: {
    id: "cs_1", mode: "payment", payment_intent: "pi_1", amount_total: 1800,
    metadata: { org_id: "org_1", purpose: "mission", ref: "msn_1" }, ...session } } });
  return provider.parseWebhook(payload, stripe.webhooks.generateTestHeaderString({ payload, secret }));
}

const fulfilled = { kind: "checkout.completed", eventId: "evt_1", sessionId: "cs_1", paymentIntentId: "pi_1",
  purpose: "mission", ref: "msn_1", orgId: "org_1", amountCents: 1800 };

describe("Stripe Checkout webhook parsing", () => {
  it("fulfils a session that is paid when it completes", async () => {
    expect(await parse("checkout.session.completed", { payment_status: "paid" })).toEqual(fulfilled);
  });

  it("waits while a delayed payment is unpaid, then fulfils it when it succeeds", async () => {
    expect((await parse("checkout.session.completed", { payment_status: "unpaid" })).kind).toBe("ignored");
    expect(await parse("checkout.session.async_payment_succeeded", { payment_status: "paid" })).toEqual(fulfilled);
  });

  it("does not fulfil a failed delayed payment", async () => {
    expect((await parse("checkout.session.async_payment_failed", { payment_status: "unpaid" })).kind).toBe("ignored");
  });

  it("rejects a payload signed with another secret", async () => {
    const payload = JSON.stringify({ id: "evt_2", type: "checkout.session.async_payment_succeeded", data: { object: {} } });
    const header = stripe.webhooks.generateTestHeaderString({ payload, secret: "whsec_other" });
    await expect(provider.parseWebhook(payload, header)).rejects.toThrow();
  });
});
