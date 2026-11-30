/**
 * Exercises the real StripePayments adapter: webhooks are signed with Stripe's own test header
 * helper, and outbound API calls go to an in-memory fetch that records each request.
 */
import { beforeEach, describe, expect, it } from "vitest";
import Stripe from "stripe";
import { AmbiguousPaymentError, StripePayments } from "../src/payments.js";
import { createApp } from "../src/app.js";
import { migrate, pgliteDb } from "../src/db.js";
import type { Ctx } from "../src/context.js";

const WHSEC = "whsec_test_secret";

interface Req { method: string; path: string; params: URLSearchParams; headers: Record<string, string> }

/** A minimal Stripe API double: answers by path, records each request. */
function fakeStripe(routes: Record<string, (r: Req) => unknown> = {}) {
  const reqs: Req[] = [];
  const fetchFn = async (input: any, init: any = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    const method = (init.method ?? "GET").toUpperCase();
    const params = new URLSearchParams(method === "GET" || method === "DELETE" ? url.search : String(init.body ?? ""));
    const headers: Record<string, string> = {};
    new Headers(init.headers ?? {}).forEach((v, k) => { headers[k] = v; });
    const r: Req = { method, path: url.pathname, params, headers };
    reqs.push(r);
    const key = `${method} ${url.pathname}`;
    const handler = routes[key] ?? Object.entries(routes).find(([k]) => new RegExp(`^${k}$`).test(key))?.[1];
    if (!handler) return new Response(JSON.stringify({ error: { type: "invalid_request_error", message: `no route ${key}` } }), { status: 404 });
    const { __status = 200, ...out } = handler(r) as any;
    return new Response(JSON.stringify(out), { status: __status, headers: { "content-type": "application/json", "request-id": "req_test" } });
  };
  const stripe = new Stripe("sk_test_fake", { httpClient: Stripe.createFetchHttpClient(fetchFn as any), maxNetworkRetries: 0 });
  return { stripe, reqs, pay: new StripePayments(stripe, WHSEC) };
}

const priceRoutes = {
  "GET /v1/prices": (r: Req) => ({ object: "list", data: [{ id: `price_${r.params.get("lookup_keys[0]")}` }], has_more: false }),
};

async function signed(stripe: Stripe, type: string, object: Record<string, unknown>, id = `evt_${Math.random().toString(36).slice(2)}`) {
  const payload = JSON.stringify({ id, object: "event", type, data: { object }, api_version: "2026-01-01", created: Math.floor(Date.now() / 1000) });
  const header = await stripe.webhooks.generateTestHeaderStringAsync({ payload, secret: WHSEC });
  return { payload, header };
}

describe("StripePayments.parseWebhook", () => {
  const { stripe, pay } = fakeStripe({ "GET /v1/invoice_payments": () => ({ object: "list", data: [], has_more: false }) });
  const parse = async (type: string, object: Record<string, unknown>) => {
    const { payload, header } = await signed(stripe, type, object);
    return pay.parseWebhook(payload, header);
  };

  it("rejects missing and forged signatures", async () => {
    const { payload, header } = await signed(stripe, "invoice.paid", { id: "in_1" });
    await expect(pay.parseWebhook(payload, undefined)).rejects.toThrow();
    await expect(pay.parseWebhook(payload.replace("in_1", "in_2"), header)).rejects.toThrow();
    const other = await new Stripe("sk_test_x").webhooks.generateTestHeaderStringAsync({ payload, secret: "whsec_other" });
    await expect(pay.parseWebhook(payload, other)).rejects.toThrow();
  });

  it("maps subscription events, preferring the licensed item over metered ones", async () => {
    const sub = {
      id: "sub_1", status: "active", cancel_at_period_end: true, metadata: { org_id: "org_1", plan_id: "scalvs_pro" },
      items: { data: [
        { quantity: 1, price: { recurring: { meter: "mtr_1" } }, current_period_start: 1, current_period_end: 2 },
        { quantity: 3, price: { recurring: {} }, current_period_start: 1_700_000_000, current_period_end: 1_702_592_000 },
      ] },
    };
    const e = await parse("customer.subscription.updated", sub);
    expect(e).toMatchObject({ kind: "subscription.updated", providerSubscriptionId: "sub_1", orgId: "org_1", planId: "scalvs_pro",
      status: "active", quantity: 3, cancelAtPeriodEnd: true });
    if (e.kind !== "subscription.updated") throw new Error();
    expect(e.periodStart?.toISOString()).toBe(new Date(1_700_000_000_000).toISOString());
    expect(e.occurredAt instanceof Date && Math.abs(e.occurredAt.getTime() - Date.now()) < 60_000).toBe(true);
    expect((await parse("customer.subscription.deleted", sub))).toMatchObject({ status: "canceled" });
    expect((await parse("customer.subscription.updated", { ...sub, metadata: { org_id: "org_1", retainer_id: "ret_9" } }))).toMatchObject({ retainerId: "ret_9" });
    expect((await parse("customer.subscription.updated", sub)) as any).not.toHaveProperty("retainerId");
  });

  it("takes the plan from the current price, so billing-portal plan switches reach entitlements", async () => {
    const item = (lookup_key: string | null, meter?: string) =>
      ({ quantity: 1, price: { lookup_key, recurring: meter ? { meter } : {} }, current_period_start: 1, current_period_end: 2 });
    const sub = (items: any[]) => ({ id: "sub_p", status: "active", metadata: { org_id: "org_1", plan_id: "scalvs_pro" }, items: { data: items } });
    // Bought scalvs_pro at Checkout, then switched in the portal: metadata still says scalvs_pro.
    expect(await parse("customer.subscription.updated", sub([item("inf_meter_scalvs_agent_task", "mtr"), item("inf_scalvs_team")])))
      .toMatchObject({ planId: "scalvs_team" });
    // No lookup key, an unknown plan, or only a meter price: fall back to the metadata.
    expect(await parse("customer.subscription.updated", sub([item(null)]))).toMatchObject({ planId: "scalvs_pro" });
    expect(await parse("customer.subscription.updated", sub([item("inf_retired_plan")]))).toMatchObject({ planId: "scalvs_pro" });
    expect(await parse("customer.subscription.updated", sub([item("other_key")]))).toMatchObject({ planId: "scalvs_pro" });
    // A price whose lookup key moved to a newer price still names its plan in its metadata.
    const moved = { ...item(null), price: { lookup_key: null, metadata: { plan_id: "scalvs_team" }, recurring: {} } };
    expect(await parse("customer.subscription.updated", sub([moved]))).toMatchObject({ planId: "scalvs_team" });
  });

  it("maps paid one-off checkouts and ignores subscription and unpaid ones", async () => {
    const session = { id: "cs_1", mode: "payment", payment_status: "paid", payment_intent: "pi_1", amount_total: 2500,
      metadata: { org_id: "org_1", purpose: "credits", ref: "credits_25" } };
    expect(await parse("checkout.session.completed", session)).toMatchObject({ kind: "checkout.completed", sessionId: "cs_1",
      paymentIntentId: "pi_1", purpose: "credits", ref: "credits_25", orgId: "org_1", amountCents: 2500 });
    expect((await parse("checkout.session.completed", { ...session, mode: "subscription" })).kind).toBe("ignored");
    expect((await parse("checkout.session.completed", { ...session, payment_status: "unpaid" })).kind).toBe("ignored");
    expect(await parse("checkout.session.expired", { ...session, payment_status: "unpaid" })).toMatchObject({
      kind: "checkout.expired", sessionId: "cs_1", purpose: "credits", ref: "credits_25", orgId: "org_1" });
    expect((await parse("checkout.session.expired", { ...session, mode: "subscription" })).kind).toBe("ignored");
  });

  it("completes delayed payment methods when the async payment succeeds", async () => {
    const session = { id: "cs_2", mode: "payment", payment_status: "paid", payment_intent: "pi_2", amount_total: 10000,
      metadata: { org_id: "org_1", purpose: "credits", ref: "credits_100" } };
    expect(await parse("checkout.session.async_payment_succeeded", session)).toMatchObject({ kind: "checkout.completed", sessionId: "cs_2" });
  });

  it("finds the invoice a refunded or disputed payment paid", async () => {
    const { stripe: s2, pay: p2, reqs } = fakeStripe({
      "GET /v1/invoice_payments": (r) => ({ object: "list", has_more: false,
        data: r.params.get("payment[payment_intent]") === "pi_sub" ? [{ id: "inpay_1", invoice: "in_sub", amount_paid: 9900 }] : [] }) });
    const sign = async (type: string, o: Record<string, unknown>) => { const x = await signed(s2, type, o); return p2.parseWebhook(x.payload, x.header); };
    expect(await sign("charge.refunded", { id: "ch_1", payment_intent: "pi_sub", amount_refunded: 9900 }))
      .toMatchObject({ kind: "charge.refunded", invoice: { id: "in_sub", paidCents: 9900 } });
    expect(reqs[0].params.get("payment[type]")).toBe("payment_intent");
    expect(await sign("charge.dispute.closed", { id: "dp_1", status: "lost", payment_intent: "pi_sub", amount: 9900 }))
      .toMatchObject({ kind: "dispute.lost", invoice: { id: "in_sub", paidCents: 9900 } });
    expect((await sign("charge.refunded", { id: "ch_2", payment_intent: "pi_checkout", amount_refunded: 100 }) as any).invoice).toBeUndefined();
    // A failed lookup only skips the clawback; the refund event still goes through.
    const { stripe: s3, pay: p3 } = fakeStripe();
    const x = await signed(s3, "charge.refunded", { id: "ch_3", payment_intent: "pi_sub", amount_refunded: 1 });
    const errors = console.error; console.error = () => {};
    try { expect(await p3.parseWebhook(x.payload, x.header)).toMatchObject({ kind: "charge.refunded", amountCents: 1, invoice: undefined }); }
    finally { console.error = errors; }
  });

  it("maps invoices, refunds and disputes", async () => {
    expect(await parse("invoice.paid", { id: "in_1", customer: "cus_1", amount_paid: 900, metadata: { milestone_id: "ms_1" } }))
      .toMatchObject({ kind: "invoice.paid", invoiceId: "in_1", customerId: "cus_1", amountCents: 900, metadata: { milestone_id: "ms_1" } });
    expect(await parse("invoice.payment_failed", { id: "in_2", customer: "cus_1", parent: { subscription_details: { subscription: "sub_9" } } }))
      .toMatchObject({ kind: "invoice.failed", providerSubscriptionId: "sub_9" });
    expect(await parse("invoice.payment_failed", { id: "in_3", customer: "cus_1", subscription: "sub_8" }))
      .toMatchObject({ providerSubscriptionId: "sub_8" });
    expect(await parse("charge.refunded", { id: "ch_1", payment_intent: "pi_1", amount_refunded: 700 }))
      .toMatchObject({ kind: "charge.refunded", paymentIntentId: "pi_1", amountCents: 700 });
    expect(await parse("charge.dispute.closed", { id: "dp_1", status: "lost", payment_intent: "pi_1", amount: 2500 }))
      .toMatchObject({ kind: "dispute.lost", amountCents: 2500 });
    expect((await parse("charge.dispute.closed", { id: "dp_2", status: "won", payment_intent: "pi_1", amount: 2500 })).kind).toBe("ignored");
    expect(await parse("customer.created", { id: "cus_1" })).toMatchObject({ kind: "ignored", type: "customer.created" });
  });
});

describe("StripePayments outbound calls", () => {
  it("builds a subscription checkout with the plan price and one metered price per product meter", async () => {
    const { pay, reqs } = fakeStripe({ ...priceRoutes,
      "POST /v1/checkout/sessions": () => ({ id: "cs_sub", url: "https://checkout.stripe.test/cs_sub" }) });
    const out = await pay.subscriptionCheckout({ customerId: "cus_1", orgId: "org_1", planId: "scalvs_pro", quantity: 1, trialDays: 14,
      successUrl: "https://scalvs.app/?billing=success", cancelUrl: "https://scalvs.app/?billing=cancelled" });
    expect(out).toEqual({ id: "cs_sub", url: "https://checkout.stripe.test/cs_sub" });
    const s = reqs.find((r) => r.path === "/v1/checkout/sessions")!;
    expect(s.params.get("mode")).toBe("subscription");
    expect(s.params.get("line_items[0][price]")).toBe("price_inf_scalvs_pro");
    expect(s.params.get("line_items[1][price]")).toBe("price_inf_meter_scalvs_agent_task");
    expect(s.params.get("line_items[1][quantity]")).toBeNull(); // metered prices take no quantity
    expect(s.params.get("subscription_data[trial_period_days]")).toBe("14");
    expect(s.params.get("subscription_data[metadata][org_id]")).toBe("org_1");
    expect(s.params.get("metadata[purpose]")).toBe("subscription");

    // Price ids are cached per process.
    const lookups = reqs.filter((r) => r.path === "/v1/prices").length;
    await pay.subscriptionCheckout({ customerId: "cus_1", orgId: "org_1", planId: "scalvs_pro", quantity: 1, successUrl: "https://a", cancelUrl: "https://b" });
    expect(reqs.filter((r) => r.path === "/v1/prices").length).toBe(lookups);
  });

  it("explains a missing price lookup key", async () => {
    const { pay } = fakeStripe({ "GET /v1/prices": () => ({ object: "list", data: [], has_more: false }) });
    await expect(pay.subscriptionCheckout({ customerId: "c", orgId: "o", planId: "scalvs_pro", quantity: 1, successUrl: "https://a", cancelUrl: "https://b" }))
      .rejects.toThrow(/stripe:sync/);
  });

  it("puts purpose and ref on both the session and the payment intent", async () => {
    const { pay, reqs } = fakeStripe({ "POST /v1/checkout/sessions": () => ({ id: "cs_pay", url: "https://checkout.stripe.test/cs_pay" }) });
    await pay.paymentCheckout({ customerId: "cus_1", orgId: "org_1", purpose: "order", ref: "ord_1",
      items: [{ name: "Throne Book", amountCents: 129900, quantity: 2 }], successUrl: "https://a", cancelUrl: "https://b" });
    const p = reqs[0].params;
    expect(p.get("mode")).toBe("payment");
    expect(p.get("line_items[0][price_data][unit_amount]")).toBe("129900");
    expect(p.get("line_items[0][quantity]")).toBe("2");
    expect(p.get("metadata[ref]")).toBe("ord_1");
    expect(p.get("payment_intent_data[metadata][purpose]")).toBe("order");
  });

  it("sends idempotency keys for customers, transfers and refunds", async () => {
    const { pay, reqs } = fakeStripe({
      "POST /v1/customers": () => ({ id: "cus_new" }),
      "POST /v1/transfers": () => ({ id: "tr_1" }),
      "POST /v1/refunds": () => ({ id: "re_1" }),
    });
    expect(await pay.ensureCustomer({ id: "org_1", name: "Acme", email: "a@x.test" })).toBe("cus_new");
    expect(await pay.ensureCustomer({ id: "org_1", name: "Acme", providerCustomerId: "cus_old" })).toBe("cus_old");
    expect(await pay.transfer({ destination: "acct_1", amountCents: 1500, idempotencyKey: "payout_1" })).toEqual({ id: "tr_1" });
    expect(await pay.refund({ paymentIntentId: "pi_1", amountCents: 500, idempotencyKey: "refund_1" })).toEqual({ id: "re_1" });
    expect(reqs.map((r) => [r.path, r.headers["idempotency-key"]])).toEqual([
      ["/v1/customers", "customer_org_1"], ["/v1/transfers", "payout_1"], ["/v1/refunds", "refund_1"]]);
    expect(reqs[0].params.get("metadata[org_id]")).toBe("org_1");
    expect(reqs[1].params.get("destination")).toBe("acct_1");
  });

  it("reports meter events keyed by the usage event id", async () => {
    const { pay, reqs } = fakeStripe({ "POST /v1/billing/meter_events": () => ({ object: "billing.meter_event" }) });
    await pay.reportUsage({ customerId: "cus_1", meter: "scalvs_agent_task", quantity: 12, identifier: "use_1", timestamp: new Date(1_700_000_000_500) });
    const p = reqs[0].params;
    expect(p.get("event_name")).toBe("scalvs_agent_task");
    expect(p.get("identifier")).toBe("use_1");
    expect(p.get("timestamp")).toBe("1700000000");
    expect(p.get("payload[stripe_customer_id]")).toBe("cus_1");
    expect(p.get("payload[value]")).toBe("12");
  });

  it("tells an unknown transfer outcome apart from a refusal", async () => {
    const errorRoute = (status: number, type: string) => fakeStripe({ "POST /v1/transfers": () => ({ __status: status, error: { type, message: "x" } }) });
    for (const [status, type, ambiguous] of [[500, "api_error", true], [409, "idempotency_error", true], [400, "invalid_request_error", false]] as const) {
      const { pay } = errorRoute(status, type);
      const err = await pay.transfer({ destination: "acct_1", amountCents: 100, idempotencyKey: "k" }).catch((e) => e);
      expect(err instanceof AmbiguousPaymentError, `${status} ${type}`).toBe(ambiguous);
    }
    const down = new StripePayments(new Stripe("sk_test_x", { maxNetworkRetries: 0,
      httpClient: Stripe.createFetchHttpClient((async () => { throw new TypeError("fetch failed"); }) as any) }), WHSEC);
    expect(await down.transfer({ destination: "acct_1", amountCents: 100, idempotencyKey: "k" }).catch((e) => e)).toBeInstanceOf(AmbiguousPaymentError);
  });

  it("creates, finalizes and sends an invoice, each step keyed", async () => {
    const { pay, reqs } = fakeStripe({
      "POST /v1/invoices": () => ({ id: "in_1", status: "draft" }),
      "GET /v1/invoices/in_1": () => ({ id: "in_1", status: "draft" }),
      "POST /v1/invoiceitems": () => ({ id: "ii_1" }),
      "POST /v1/invoices/in_1/finalize": () => ({ id: "in_1", status: "open", hosted_invoice_url: "https://invoice.stripe.test/in_1" }),
      "POST /v1/invoices/in_1/send": () => ({ id: "in_1", status: "open" }),
    });
    const out = await pay.sendInvoice({ customerId: "cus_1", description: "Milestone 1", amountCents: 500000, dueDays: 30,
      metadata: { milestone_id: "ms_1" }, idempotencyKey: "milestone_ms_1" });
    expect(out).toEqual({ id: "in_1", url: "https://invoice.stripe.test/in_1" });
    expect(reqs.map((r) => `${r.method} ${r.path} ${r.headers["idempotency-key"] ?? ""}`.trim())).toEqual([
      "POST /v1/invoices milestone_ms_1:create", "GET /v1/invoices/in_1", "POST /v1/invoiceitems milestone_ms_1:item",
      "POST /v1/invoices/in_1/finalize milestone_ms_1:finalize", "POST /v1/invoices/in_1/send milestone_ms_1:send"]);
    expect(reqs[0].params.get("collection_method")).toBe("send_invoice");
    expect(reqs[0].params.get("metadata[milestone_id]")).toBe("ms_1");
    expect(reqs[2].params.get("amount")).toBe("500000");
  });

  it("creates a retainer as an invoiced subscription on its own product, each step keyed, and ends it at period end", async () => {
    const { pay, reqs } = fakeStripe({
      "POST /v1/products": () => ({ id: "prod_r" }),
      "POST /v1/subscriptions": () => ({ id: "sub_r", status: "active" }),
      "POST /v1/subscriptions/sub_r": () => ({ id: "sub_r", cancel_at_period_end: true }),
    });
    expect(await pay.createRetainer({ customerId: "cus_1", orgId: "org_1", retainerId: "ret_1", name: "Ops: managed SOC", amountCents: 1200000,
      interval: "month", dueDays: 15, idempotencyKey: "retainer_ret_1" })).toEqual({ id: "sub_r" });
    expect(reqs.map((r) => `${r.method} ${r.path} ${r.headers["idempotency-key"]}`)).toEqual([
      "POST /v1/products retainer_ret_1:product", "POST /v1/subscriptions retainer_ret_1:subscription"]);
    const sub = reqs[1].params;
    expect(Object.fromEntries([...sub.entries()])).toMatchObject({
      customer: "cus_1", collection_method: "send_invoice", days_until_due: "15",
      "items[0][price_data][product]": "prod_r", "items[0][price_data][unit_amount]": "1200000",
      "items[0][price_data][recurring][interval]": "month", "items[0][price_data][currency]": "usd",
      "metadata[retainer_id]": "ret_1", "metadata[org_id]": "org_1" });
    // Refused outright: the product made for it is archived rather than left in the catalog.
    const refused = fakeStripe({
      "POST /v1/products": () => ({ id: "prod_x" }),
      "POST /v1/subscriptions": () => ({ __status: 400, error: { type: "invalid_request_error", message: "No payment method" } }),
      "POST /v1/products/prod_x": () => ({ id: "prod_x", active: false }),
    });
    await expect(refused.pay.createRetainer({ customerId: "c", orgId: "o", retainerId: "ret_x", name: "n", amountCents: 1, interval: "month",
      dueDays: 30, idempotencyKey: "retainer_ret_x" })).rejects.not.toBeInstanceOf(AmbiguousPaymentError);
    expect(refused.reqs.at(-1)).toMatchObject({ method: "POST", path: "/v1/products/prod_x" });
    expect(refused.reqs.at(-1)!.params.get("active")).toBe("false");
    // A 5xx is ambiguous: nothing is archived, and the caller is told so it can resume.
    const down = fakeStripe({ "POST /v1/products": () => ({ id: "prod_y" }), "POST /v1/subscriptions": () => ({ __status: 500, error: { type: "api_error" } }) });
    await expect(down.pay.createRetainer({ customerId: "c", orgId: "o", retainerId: "ret_y", name: "n", amountCents: 1, interval: "month",
      dueDays: 30, idempotencyKey: "retainer_ret_y" })).rejects.toBeInstanceOf(AmbiguousPaymentError);
    expect(down.reqs.map((r) => r.path)).toEqual(["/v1/products", "/v1/subscriptions"]);

    await pay.endRetainer("sub_r");
    expect(reqs[2]).toMatchObject({ method: "POST", path: "/v1/subscriptions/sub_r" });
    expect(reqs[2].params.get("cancel_at_period_end")).toBe("true");
  });

  it("resumes an invoice that was finalized before a failure, without adding a second item", async () => {
    const { pay, reqs } = fakeStripe({
      "POST /v1/invoices": () => ({ id: "in_1", status: "draft" }), // the replayed create
      "GET /v1/invoices/in_1": () => ({ id: "in_1", status: "open", hosted_invoice_url: "https://invoice.stripe.test/in_1" }),
      "POST /v1/invoices/in_1/send": () => ({ id: "in_1", status: "open" }),
    });
    expect(await pay.sendInvoice({ customerId: "cus_1", description: "x", amountCents: 100, dueDays: 14, metadata: {}, idempotencyKey: "order_balance_o1" }))
      .toEqual({ id: "in_1", url: "https://invoice.stripe.test/in_1" });
    expect(reqs.map((r) => r.path)).toEqual(["/v1/invoices", "/v1/invoices/in_1", "/v1/invoices/in_1/send"]);
  });

  it("onboards a new Express account, or reuses an existing one", async () => {
    const { pay, reqs } = fakeStripe({
      "POST /v1/accounts": () => ({ id: "acct_new" }),
      "POST /v1/account_links": (r) => ({ url: `https://connect.stripe.test/${r.params.get("account")}` }),
    });
    expect(await pay.connectOnboarding({ email: "c@x.test", returnUrl: "https://a" })).toEqual({ accountId: "acct_new", url: "https://connect.stripe.test/acct_new" });
    expect(await pay.connectOnboarding({ existingAccountId: "acct_old", returnUrl: "https://a" })).toEqual({ accountId: "acct_old", url: "https://connect.stripe.test/acct_old" });
    expect(reqs.filter((r) => r.path === "/v1/accounts").length).toBe(1);
    expect(reqs[0].params.get("type")).toBe("express");
  });
});

describe("app wired to StripePayments", () => {
  let ctx: Ctx, app: ReturnType<typeof createApp>, stripe: Stripe;
  beforeEach(async () => {
    const db = await pgliteDb();
    await migrate(db);
    const f = fakeStripe({ ...priceRoutes,
      "POST /v1/customers": () => ({ id: "cus_live" }),
      "POST /v1/checkout/sessions": () => ({ id: "cs_live", url: "https://checkout.stripe.test/cs_live" }) });
    stripe = f.stripe;
    ctx = { db, pay: f.pay, config: { publicUrl: "https://infinitum.test", returnHosts: ["scalvs.app"], adminApiKey: "a".repeat(40), tokenPayoutsEnabled: false } };
    app = createApp(ctx);
  });

  const post = (path: string, body: string, headers: Record<string, string>) =>
    app.request(path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body });

  it("buys credits end to end with a signed webhook, once", async () => {
    const su = await (await post("/v1/signup", JSON.stringify({ name: "Acme" }), {})).json() as any;
    const auth = { authorization: `Bearer ${su.apiKey}` };
    const co = await (await post("/v1/credits/checkout", JSON.stringify({ packId: "credits_100" }), auth)).json() as any;
    expect(co.url).toBe("https://checkout.stripe.test/cs_live");

    const { payload, header } = await signed(stripe, "checkout.session.completed", { id: "cs_live", mode: "payment", payment_status: "paid",
      payment_intent: "pi_live", amount_total: 10000, metadata: { org_id: su.orgId, purpose: "credits", ref: "credits_100" } }, "evt_live_1");
    expect((await post("/v1/webhooks/payments", payload, { "stripe-signature": header })).status).toBe(200);
    expect(await (await post("/v1/webhooks/payments", payload, { "stripe-signature": header })).json()).toMatchObject({ duplicate: true });
    expect((await post("/v1/webhooks/payments", payload, { "stripe-signature": "t=1,v1=bad" })).status).toBe(400);

    const ent = await (await app.request("/v1/me/entitlements", { headers: auth })).json() as any;
    expect(ent.credits_cents).toBe(10500);
  });
});
