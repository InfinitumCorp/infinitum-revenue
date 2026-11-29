/**
 * The Stripe adapter against a recorded-shape fake of the Stripe HTTP API: no network, no account.
 * Webhooks are signed with Stripe's own test-header helper, so signature checks run for real.
 */
import Stripe from "stripe";
import { describe, expect, it } from "vitest";
import { ProviderUnavailableError, StripePayments } from "../src/payments.js";

const WHSEC = "whsec_test_secret";

type Req = { method: string; path: string; params: URLSearchParams; headers: Headers };

/** A fetch that answers like the Stripe API for the handful of endpoints the adapter uses. */
function fakeStripe(overrides: Record<string, (r: Req) => unknown> = {}) {
  const reqs: Req[] = [];
  const routes: Record<string, (r: Req) => unknown> = {
    "GET /v1/prices": (r) => ({ object: "list", data: [{ id: `price_${r.params.get("lookup_keys[0]")}`, unit_amount: 100 }], has_more: false }),
    "POST /v1/customers": () => ({ id: "cus_new", object: "customer" }),
    "POST /v1/checkout/sessions": () => ({ id: "cs_test_1", object: "checkout.session", url: "https://checkout.stripe.test/cs_test_1" }),
    "POST /v1/invoices": () => ({ id: "in_1", object: "invoice" }),
    "POST /v1/invoiceitems": () => ({ id: "ii_1", object: "invoiceitem" }),
    "GET /v1/invoices/in_1": () => ({ id: "in_1", object: "invoice", status: "draft", lines: { data: [] } }),
    "POST /v1/invoices/in_1/finalize": () => ({ id: "in_1", object: "invoice", status: "open", hosted_invoice_url: "https://invoice.stripe.test/in_1" }),
    "POST /v1/invoices/in_1/send": () => ({ id: "in_1", object: "invoice", status: "open", hosted_invoice_url: "https://invoice.stripe.test/in_1" }),
    "POST /v1/billing/meter_events": () => ({ object: "billing.meter_event" }),
    "POST /v1/billing_portal/sessions": () => ({ id: "bps_1", url: "https://billing.stripe.test/p/1" }),
    "POST /v1/accounts": () => ({ id: "acct_1", object: "account" }),
    "POST /v1/account_links": () => ({ object: "account_link", url: "https://connect.stripe.test/acct_1" }),
    "POST /v1/transfers": () => ({ id: "tr_1", object: "transfer" }),
    "POST /v1/refunds": () => ({ id: "re_1", object: "refund" }),
    ...overrides,
  };
  const fetchFn = (async (input: any, init: any = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    const method = (init.method ?? "GET").toUpperCase();
    const params = new URLSearchParams(method === "GET" ? url.search : String(init.body ?? ""));
    const req = { method, path: url.pathname, params, headers: new Headers(init.headers) };
    reqs.push(req);
    const route = routes[`${method} ${url.pathname}`];
    if (!route) return new Response(JSON.stringify({ error: { message: `no route ${method} ${url.pathname}` } }), { status: 404 });
    const out = route(req);
    if (out instanceof Response) return out;
    return new Response(JSON.stringify(out), { status: 200, headers: { "content-type": "application/json", "request-id": "req_1" } });
  }) as typeof fetch;
  const stripe = new Stripe("sk_test_fake", { httpClient: Stripe.createFetchHttpClient(fetchFn), maxNetworkRetries: 0 });
  return { pay: new StripePayments(stripe, WHSEC), stripe, reqs, last: (path: string) => [...reqs].reverse().find((r) => r.path === path)! };
}

async function signed(stripe: Stripe, type: string, object: Record<string, unknown>, id = "evt_1") {
  const payload = JSON.stringify({ id, object: "event", type, data: { object }, api_version: "2025-01-01", created: 1, livemode: false });
  const header = await stripe.webhooks.generateTestHeaderStringAsync({ payload, secret: WHSEC });
  return { payload, header };
}

describe("Stripe adapter: outbound calls", () => {
  it("opens a subscription Checkout with the plan price, one metered price per overage meter, and org metadata", async () => {
    const { pay, last, reqs } = fakeStripe();
    const s = await pay.subscriptionCheckout({ customerId: "cus_1", orgId: "org_1", planId: "scalvs_pro", quantity: 1,
      successUrl: "https://scalvs.app/?billing=success", cancelUrl: "https://scalvs.app/?billing=cancelled" });
    expect(s).toEqual({ id: "cs_test_1", url: "https://checkout.stripe.test/cs_test_1" });
    const p = last("/v1/checkout/sessions").params;
    expect(p.get("mode")).toBe("subscription");
    expect(p.get("customer")).toBe("cus_1");
    expect(p.get("line_items[0][price]")).toBe("price_inf_scalvs_pro");
    expect(p.get("line_items[1][price]")).toBe("price_inf_meter_scalvs_agent_task");
    expect(p.get("line_items[1][quantity]")).toBeNull(); // metered prices take no quantity
    expect(p.get("subscription_data[trial_period_days]")).toBeNull(); // trialDays not passed here
    expect(p.get("metadata[org_id]")).toBe("org_1");
    expect(p.get("subscription_data[metadata][plan_id]")).toBe("scalvs_pro");
    expect(p.get("automatic_tax[enabled]")).toBe("false");
    // Prices are looked up once per lookup key and cached.
    const lookups = reqs.filter((r) => r.path === "/v1/prices").length;
    await pay.subscriptionCheckout({ customerId: "cus_1", orgId: "org_1", planId: "scalvs_pro", quantity: 1, successUrl: "https://a.test", cancelUrl: "https://a.test" });
    expect(reqs.filter((r) => r.path === "/v1/prices").length).toBe(lookups);
  });

  it("fails clearly when a price was never synced", async () => {
    const { pay } = fakeStripe({ "GET /v1/prices": () => ({ object: "list", data: [], has_more: false }) });
    await expect(pay.subscriptionCheckout({ customerId: "c", orgId: "o", planId: "scalvs_pro", quantity: 1, successUrl: "https://a.test", cancelUrl: "https://a.test" }))
      .rejects.toThrow(/npm run stripe:sync/);
  });

  it("builds one-off payment Checkout with inline prices and metadata on the payment intent", async () => {
    const { pay, last } = fakeStripe();
    await pay.paymentCheckout({ customerId: "cus_1", orgId: "org_1", purpose: "credits", ref: "credits_25",
      items: [{ name: "Credits", amountCents: 2500, quantity: 1 }], successUrl: "https://a.test/s", cancelUrl: "https://a.test/c" });
    const p = last("/v1/checkout/sessions").params;
    expect(p.get("mode")).toBe("payment");
    expect(p.get("line_items[0][price_data][unit_amount]")).toBe("2500");
    expect(p.get("line_items[0][price_data][currency]")).toBe("usd");
    expect(p.get("payment_intent_data[metadata][purpose]")).toBe("credits");
    expect(p.get("payment_intent_data[metadata][ref]")).toBe("credits_25");
  });

  it("creates customers, transfers and refunds with idempotency keys", async () => {
    const { pay, last } = fakeStripe();
    expect(await pay.ensureCustomer({ id: "org_1", name: "Ada" })).toBe("cus_new");
    expect(last("/v1/customers").headers.get("idempotency-key")).toBe("customer_org_1");
    expect(await pay.ensureCustomer({ id: "org_1", name: "Ada", providerCustomerId: "cus_old" })).toBe("cus_old");

    expect(await pay.transfer({ destination: "acct_1", amountCents: 700, idempotencyKey: "payout_1" })).toEqual({ id: "tr_1" });
    expect(last("/v1/transfers").headers.get("idempotency-key")).toBe("payout_1");
    expect(last("/v1/transfers").params.get("amount")).toBe("700");

    expect(await pay.refund({ paymentIntentId: "pi_1", amountCents: 300, idempotencyKey: "refund_1" })).toEqual({ id: "re_1" });
    expect(last("/v1/refunds").params.get("payment_intent")).toBe("pi_1");
    expect(last("/v1/refunds").headers.get("idempotency-key")).toBe("refund_1");
  });

  it("sends, finalises and emails an invoice", async () => {
    const { pay, reqs, last } = fakeStripe();
    const inv = await pay.sendInvoice({ customerId: "cus_1", description: "Milestone 1", amountCents: 50000, dueDays: 30, metadata: { milestone_id: "ms_1" },
      idempotencyKey: "milestone_ms_1" });
    expect(inv).toEqual({ id: "in_1", url: "https://invoice.stripe.test/in_1" });
    expect(reqs.filter((r) => r.path.includes("invoice")).map((r) => `${r.method} ${r.path}`))
      .toEqual(["POST /v1/invoices", "GET /v1/invoices/in_1", "POST /v1/invoiceitems", "POST /v1/invoices/in_1/finalize", "POST /v1/invoices/in_1/send"]);
    expect(last("/v1/invoices").params.get("metadata[milestone_id]")).toBe("ms_1");
    expect(last("/v1/invoiceitems").params.get("amount")).toBe("50000");
    // Creating the invoice and its line is keyed, so a repeat can't make a second invoice or a second line.
    const key = (p: string, m = "POST") => reqs.find((r) => r.path === p && r.method === m)!.headers.get("idempotency-key");
    expect(key("/v1/invoices")).toBe("milestone_ms_1_create");
    expect(key("/v1/invoiceitems")).toBe("milestone_ms_1_item");
  });

  it("resumes an invoice from its live state, so a retry after a failed finalise goes through", async () => {
    let finalizeFails = true, status = "draft", lines: unknown[] = [];
    const { pay, reqs } = fakeStripe({
      "GET /v1/invoices/in_1": () => ({ id: "in_1", object: "invoice", status, lines: { data: lines } }),
      "POST /v1/invoiceitems": () => { lines = [{ id: "il_1" }]; return { id: "ii_1", object: "invoiceitem" }; },
      "POST /v1/invoices/in_1/finalize": () => finalizeFails
        ? new Response(JSON.stringify({ error: { type: "invalid_request_error", message: "Customer has no email" } }), { status: 400 })
        : (status = "open", { id: "in_1", object: "invoice", status: "open", hosted_invoice_url: "https://invoice.stripe.test/in_1" }),
    });
    const args = { customerId: "cus_1", description: "Balance", amountCents: 900, dueDays: 14, metadata: {}, idempotencyKey: "order_balance_o1" };
    await expect(pay.sendInvoice(args)).rejects.toThrow(/no email/);
    finalizeFails = false;
    expect(await pay.sendInvoice(args)).toEqual({ id: "in_1", url: "https://invoice.stripe.test/in_1" });
    expect(reqs.filter((r) => r.path === "/v1/invoiceitems")).toHaveLength(1); // the line wasn't added twice
    // Not our fixed key (the SDK adds its own one-off key to every POST, which can't replay old failures).
    expect(reqs.find((r) => r.path.endsWith("/finalize"))!.headers.get("idempotency-key") ?? "").not.toContain("order_balance");
    // Already open: a third call only re-sends.
    const before = reqs.length;
    await pay.sendInvoice(args);
    expect(reqs.slice(before).map((r) => r.path)).toEqual(["/v1/invoices", "/v1/invoices/in_1", "/v1/invoices/in_1/send"]);
  });

  it("reports meter events by customer id, and opens portal and Connect onboarding", async () => {
    const { pay, last } = fakeStripe();
    await pay.reportUsage({ customerId: "cus_1", meter: "scalvs_agent_task", quantity: 12.5, identifier: "use_1", timestamp: new Date(1_700_000_000_000) });
    const m = last("/v1/billing/meter_events").params;
    expect(m.get("event_name")).toBe("scalvs_agent_task");
    expect(m.get("payload[stripe_customer_id]")).toBe("cus_1");
    expect(m.get("payload[value]")).toBe("12.5");
    expect(m.get("timestamp")).toBe("1700000000");

    expect(await pay.billingPortal("cus_1", "https://scalvs.app/")).toBe("https://billing.stripe.test/p/1");
    expect(await pay.connectOnboarding({ email: "a@x.test", returnUrl: "https://a.test" })).toEqual({ accountId: "acct_1", url: "https://connect.stripe.test/acct_1" });
    expect(last("/v1/accounts").params.get("type")).toBe("express");
  });
});

describe("Stripe adapter: webhooks", () => {
  it("rejects a missing or forged signature", async () => {
    const { pay, stripe } = fakeStripe();
    const { payload, header } = await signed(stripe, "invoice.paid", { id: "in_1" });
    await expect(pay.parseWebhook(payload, undefined)).rejects.toThrow();
    await expect(pay.parseWebhook(payload.replace("in_1", "in_2"), header)).rejects.toThrow();
    const other = await new Stripe("sk_test_fake").webhooks.generateTestHeaderStringAsync({ payload, secret: "whsec_other" });
    await expect(pay.parseWebhook(payload, other)).rejects.toThrow();
  });

  it("maps subscription events, preferring the licensed item's period and quantity", async () => {
    const { pay, stripe } = fakeStripe();
    const sub = {
      id: "sub_1", object: "subscription", status: "active", cancel_at_period_end: true, metadata: { org_id: "org_1", plan_id: "scalvs_pro" },
      items: { data: [
        { price: { recurring: { meter: "mtr_1" } }, current_period_start: 1, current_period_end: 2 },
        { price: { recurring: { meter: null } }, quantity: 3, current_period_start: 1_700_000_000, current_period_end: 1_702_592_000 },
      ] },
    };
    const { pay: livePay, stripe: liveStripe } = fakeStripe({ "GET /v1/subscriptions/sub_1": () => sub });
    const up = await signed(liveStripe, "customer.subscription.updated", { id: "sub_1", object: "subscription", status: "incomplete", metadata: {} });
    // The (stale) payload is replaced by the live subscription.
    expect(await livePay.parseWebhook(up.payload, up.header)).toEqual({
      kind: "subscription.updated", eventId: "evt_1", providerSubscriptionId: "sub_1", orgId: "org_1", planId: "scalvs_pro",
      status: "active", quantity: 3, periodStart: new Date(1_700_000_000_000), periodEnd: new Date(1_702_592_000_000), cancelAtPeriodEnd: true,
    });
    const del = await signed(stripe, "customer.subscription.deleted", sub, "evt_2");
    expect(await pay.parseWebhook(del.payload, del.header)).toMatchObject({ status: "canceled", eventId: "evt_2" });
  });

  it("applies a late, out-of-order subscription event as the subscription is now", async () => {
    const live = { id: "sub_7", object: "subscription", status: "canceled", cancel_at_period_end: false,
      metadata: { org_id: "org_1", plan_id: "scalvs_pro" }, items: { data: [{ price: { recurring: {} }, quantity: 1 }] } };
    const { pay, stripe, reqs } = fakeStripe({ "GET /v1/subscriptions/sub_7": () => live });
    const stale = await signed(stripe, "customer.subscription.updated", { ...live, status: "active" }, "evt_old");
    expect(await pay.parseWebhook(stale.payload, stale.header)).toMatchObject({ status: "canceled", providerSubscriptionId: "sub_7" });
    expect(reqs.some((r) => r.path === "/v1/subscriptions/sub_7")).toBe(true);
  });

  it("fails the webhook (for redelivery) when Stripe can't be read, instead of applying a stale payload", async () => {
    const { pay, stripe } = fakeStripe({ "GET /v1/subscriptions/sub_9": () =>
      new Response(JSON.stringify({ error: { type: "api_error", message: "overloaded" } }), { status: 500 }) });
    const e = await signed(stripe, "customer.subscription.updated", { id: "sub_9", status: "active", metadata: {}, items: { data: [] } });
    await expect(pay.parseWebhook(e.payload, e.header)).rejects.toBeInstanceOf(ProviderUnavailableError);
  });

  it("uses the event payload when the subscription no longer exists in Stripe", async () => {
    const { pay, stripe } = fakeStripe(); // no subscription route: the refetch 404s
    const e = await signed(stripe, "customer.subscription.created", { id: "sub_8", status: "trialing", metadata: { org_id: "o", plan_id: "scalvs_pro" }, items: { data: [] } });
    expect(await pay.parseWebhook(e.payload, e.header)).toMatchObject({ status: "trialing", providerSubscriptionId: "sub_8", quantity: 1 });
  });

  it("maps paid payment Checkout and ignores subscription or unpaid sessions", async () => {
    const { pay, stripe } = fakeStripe();
    const session = { id: "cs_1", mode: "payment", payment_status: "paid", payment_intent: "pi_1", amount_total: 2500,
      metadata: { org_id: "org_1", purpose: "credits", ref: "credits_25" } };
    const ok = await signed(stripe, "checkout.session.completed", session);
    expect(await pay.parseWebhook(ok.payload, ok.header)).toEqual({ kind: "checkout.completed", eventId: "evt_1", sessionId: "cs_1",
      paymentIntentId: "pi_1", purpose: "credits", ref: "credits_25", orgId: "org_1", amountCents: 2500 });
    // A delayed payment method (ACH, SEPA) completes unpaid and is applied when the money arrives.
    const unpaid = await signed(stripe, "checkout.session.completed", { ...session, payment_status: "unpaid" });
    expect(await pay.parseWebhook(unpaid.payload, unpaid.header)).toMatchObject({ kind: "ignored" });
    const later = await signed(stripe, "checkout.session.async_payment_succeeded", session, "evt_9");
    expect(await pay.parseWebhook(later.payload, later.header)).toMatchObject({ kind: "checkout.completed", eventId: "evt_9", ref: "credits_25" });
    const failed = await signed(stripe, "checkout.session.async_payment_failed", { ...session, payment_status: "unpaid" }, "evt_10");
    expect(await pay.parseWebhook(failed.payload, failed.header)).toEqual({ kind: "checkout.failed", eventId: "evt_10", sessionId: "cs_1",
      purpose: "credits", ref: "credits_25", orgId: "org_1" });
    for (const o of [{ ...session, mode: "subscription" }, { ...session, payment_status: "unpaid" }]) {
      const e = await signed(stripe, "checkout.session.completed", o);
      expect(await pay.parseWebhook(e.payload, e.header)).toEqual({ kind: "ignored", eventId: "evt_1", type: "checkout.session.completed" });
    }
  });

  it("maps invoices, refunds and disputes; only lost disputes count", async () => {
    const { pay, stripe } = fakeStripe();
    const parse = async (type: string, o: Record<string, unknown>) => { const e = await signed(stripe, type, o); return pay.parseWebhook(e.payload, e.header); };
    expect(await parse("invoice.paid", { id: "in_1", customer: "cus_1", amount_paid: 900, metadata: { milestone_id: "ms_1" } }))
      .toEqual({ kind: "invoice.paid", eventId: "evt_1", invoiceId: "in_1", customerId: "cus_1", amountCents: 900, metadata: { milestone_id: "ms_1" } });
    expect(await parse("invoice.payment_failed", { id: "in_2", customer: "cus_1", parent: { subscription_details: { subscription: "sub_9" } } }))
      .toMatchObject({ kind: "invoice.failed", providerSubscriptionId: "sub_9" });
    expect(await parse("invoice.payment_failed", { id: "in_3", customer: "cus_1", subscription: "sub_old" }))
      .toMatchObject({ kind: "invoice.failed", providerSubscriptionId: "sub_old" });
    expect(await parse("charge.refunded", { id: "ch_1", payment_intent: "pi_1", amount_refunded: 1200 }))
      .toEqual({ kind: "charge.refunded", eventId: "evt_1", paymentIntentId: "pi_1", amountCents: 1200 });
    expect(await parse("charge.dispute.closed", { id: "dp_1", payment_intent: "pi_1", amount: 2500, status: "lost" }))
      .toEqual({ kind: "dispute.lost", eventId: "evt_1", paymentIntentId: "pi_1", amountCents: 2500 });
    expect(await parse("charge.dispute.closed", { id: "dp_2", payment_intent: "pi_1", amount: 2500, status: "won" }))
      .toMatchObject({ kind: "ignored" });
    expect(await parse("customer.created", { id: "cus_1" })).toEqual({ kind: "ignored", eventId: "evt_1", type: "customer.created" });
  });
});
