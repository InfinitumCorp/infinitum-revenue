/**
 * Exercises StripePayments and syncCatalogToStripe against a recording fake `fetch`, so the
 * exact Stripe API calls (paths, form params, idempotency keys) are checked without a network
 * or a Stripe account. Webhooks are signed with the SDK's own test-header helper.
 */
import Stripe from "stripe";
import { beforeEach, describe, expect, it } from "vitest";
import { METERS, PLANS } from "../src/catalog.js";
import { PaymentRejected, StripePayments, lookupKey, meterLookupKey, syncCatalogToStripe } from "../src/payments.js";

interface Req { method: string; path: string; query: URLSearchParams; form: URLSearchParams; headers: Record<string, string> }
type Handler = (r: Req) => unknown;

const WH_SECRET = "whsec_test_secret";
let reqs: Req[];
let routes: [string, RegExp, Handler][];

function route(method: string, path: RegExp, h: Handler) { routes.unshift([method, path, h]); }

const fakeFetch = async (input: any, init: any = {}) => {
  const url = new URL(typeof input === "string" ? input : input.url);
  const headers: Record<string, string> = {};
  new Headers(init.headers).forEach((v, k) => { headers[k] = v; });
  const method = (init.method ?? "GET").toUpperCase();
  const r: Req = { method, path: url.pathname, query: url.searchParams, form: new URLSearchParams(init.body ?? ""), headers };
  reqs.push(r);
  const hit = routes.find(([m, p]) => m === method && p.test(url.pathname));
  const body = hit ? hit[2](r) : { error: { type: "invalid_request_error", message: `no fake route for ${method} ${url.pathname}` } };
  return new Response(JSON.stringify(body), { status: hit ? 200 : 404, headers: { "content-type": "application/json", "request-id": "req_fake" } });
};

const stripe = () => new Stripe("sk_test_fake", { httpClient: Stripe.createFetchHttpClient(fakeFetch as any), maxNetworkRetries: 0, telemetry: false });
let pay: StripePayments;
const calls = (method: string, path: string | RegExp) =>
  reqs.filter((r) => r.method === method && (typeof path === "string" ? r.path === path : path.test(r.path)));
const list = (data: unknown[]) => ({ object: "list", data, has_more: false, url: "/v1/x" });

beforeEach(() => {
  reqs = [];
  routes = [];
  // Every lookup key resolves to a deterministic price id.
  route("GET", /^\/v1\/prices$/, (r) => list([{ id: `price_${r.query.get("lookup_keys[0]")}`, object: "price" }]));
  pay = new StripePayments(stripe(), WH_SECRET);
});

describe("StripePayments outbound calls", () => {
  it("creates a customer once per org with an idempotency key, and reuses an existing one", async () => {
    route("POST", /^\/v1\/customers$/, () => ({ id: "cus_new", object: "customer" }));
    expect(await pay.ensureCustomer({ id: "org1", name: "Acme", email: "a@x.test" })).toBe("cus_new");
    const [c] = calls("POST", "/v1/customers");
    expect(c.form.get("name")).toBe("Acme");
    expect(c.form.get("email")).toBe("a@x.test");
    expect(c.form.get("metadata[org_id]")).toBe("org1");
    expect(c.headers["idempotency-key"]).toBe("customer_org1");

    expect(await pay.ensureCustomer({ id: "org1", name: "Acme", providerCustomerId: "cus_old" })).toBe("cus_old");
    expect(calls("POST", "/v1/customers")).toHaveLength(1);
  });

  it("builds a subscription Checkout with the plan price, one metered price per product meter, and a trial", async () => {
    route("POST", /^\/v1\/checkout\/sessions$/, () => ({ id: "cs_sub", object: "checkout.session", url: "https://checkout.stripe.test/cs_sub" }));
    const out = await pay.subscriptionCheckout({ customerId: "cus_1", orgId: "org1", planId: "cndctr_pro", quantity: 3, trialDays: 14,
      successUrl: "https://rchtch.app/ok", cancelUrl: "https://rchtch.app/no" });
    expect(out).toEqual({ id: "cs_sub", url: "https://checkout.stripe.test/cs_sub" });

    const [s] = calls("POST", "/v1/checkout/sessions");
    const f = s.form;
    expect(f.get("mode")).toBe("subscription");
    expect(f.get("customer")).toBe("cus_1");
    expect(f.get("line_items[0][price]")).toBe(`price_${lookupKey("cndctr_pro")}`);
    expect(f.get("line_items[0][quantity]")).toBe("3");
    const meters = METERS.filter((m) => m.product === "cndctr");
    expect(meters.length).toBeGreaterThan(1);
    meters.forEach((m, i) => {
      expect(f.get(`line_items[${i + 1}][price]`)).toBe(`price_${meterLookupKey(m.id)}`);
      // Metered prices must not carry a quantity.
      expect(f.has(`line_items[${i + 1}][quantity]`)).toBe(false);
    });
    expect(f.get("metadata[org_id]")).toBe("org1");
    expect(f.get("metadata[plan_id]")).toBe("cndctr_pro");
    expect(f.get("subscription_data[metadata][org_id]")).toBe("org1");
    expect(f.get("subscription_data[metadata][plan_id]")).toBe("cndctr_pro");
    expect(f.get("subscription_data[trial_period_days]")).toBe("14");
    expect(f.get("success_url")).toBe("https://rchtch.app/ok");
    expect(f.get("automatic_tax[enabled]")).toBe("false");
  });

  it("caches price lookups across checkouts and fails clearly when a price was never synced", async () => {
    route("POST", /^\/v1\/checkout\/sessions$/, () => ({ id: "cs", object: "checkout.session", url: "u" }));
    const args = { customerId: "c", orgId: "o", planId: "scalvs_pro", quantity: 1, successUrl: "s", cancelUrl: "x" };
    await pay.subscriptionCheckout(args);
    const first = calls("GET", "/v1/prices").length;
    await pay.subscriptionCheckout(args);
    expect(calls("GET", "/v1/prices").length).toBe(first);

    route("GET", /^\/v1\/prices$/, () => list([]));
    const fresh = new StripePayments(stripe(), WH_SECRET);
    await expect(fresh.subscriptionCheckout(args)).rejects.toThrow(/inf_scalvs_pro not found. Run npm run stripe:sync/);
  });

  it("builds a one-off payment Checkout with inline prices and metadata on the payment intent", async () => {
    route("POST", /^\/v1\/checkout\/sessions$/, () => ({ id: "cs_pay", object: "checkout.session", url: "https://checkout.stripe.test/cs_pay" }));
    await pay.paymentCheckout({ customerId: "cus_1", orgId: "org1", purpose: "order", ref: "ord_9",
      items: [{ name: "Deposit", amountCents: 12_345, quantity: 2 }], successUrl: "s", cancelUrl: "c" });
    const f = calls("POST", "/v1/checkout/sessions")[0].form;
    expect(f.get("mode")).toBe("payment");
    expect(f.get("line_items[0][price_data][currency]")).toBe("usd");
    expect(f.get("line_items[0][price_data][unit_amount]")).toBe("12345");
    expect(f.get("line_items[0][price_data][product_data][name]")).toBe("Deposit");
    expect(f.get("line_items[0][quantity]")).toBe("2");
    for (const p of ["metadata", "payment_intent_data[metadata]"]) {
      expect(f.get(`${p}[org_id]`)).toBe("org1");
      expect(f.get(`${p}[purpose]`)).toBe("order");
      expect(f.get(`${p}[ref]`)).toBe("ord_9");
    }
  });

  it("creates, fills, finalizes and sends an invoice in that order", async () => {
    route("POST", /^\/v1\/invoices$/, () => ({ id: "in_1", object: "invoice" }));
    route("POST", /^\/v1\/invoiceitems$/, () => ({ id: "ii_1", object: "invoiceitem" }));
    route("POST", /^\/v1\/invoices\/in_1\/finalize$/, () => ({ id: "in_1", object: "invoice", hosted_invoice_url: "https://invoice.stripe.test/in_1" }));
    route("POST", /^\/v1\/invoices\/in_1\/send$/, () => ({ id: "in_1", object: "invoice" }));
    const out = await pay.sendInvoice({ customerId: "cus_1", description: "Milestone 1", amountCents: 500_000, dueDays: 30, metadata: { milestone_id: "m1" } });
    expect(out).toEqual({ id: "in_1", url: "https://invoice.stripe.test/in_1" });
    expect(reqs.map((r) => `${r.method} ${r.path}`)).toEqual([
      "POST /v1/invoices", "POST /v1/invoiceitems", "POST /v1/invoices/in_1/finalize", "POST /v1/invoices/in_1/send"]);
    const [inv, item] = reqs;
    expect(inv.form.get("collection_method")).toBe("send_invoice");
    expect(inv.form.get("days_until_due")).toBe("30");
    expect(inv.form.get("metadata[milestone_id]")).toBe("m1");
    expect(item.form.get("invoice")).toBe("in_1");
    expect(item.form.get("amount")).toBe("500000");
    expect(item.form.get("description")).toBe("Milestone 1");
  });

  it("reports meter events with the customer, value and a unix timestamp", async () => {
    route("POST", /^\/v1\/billing\/meter_events$/, () => ({ object: "billing.meter_event", event_name: "x" }));
    await pay.reportUsage({ customerId: "cus_1", meter: "scalvs_agent_task", quantity: 42, identifier: "u_1", timestamp: new Date("2026-11-01T00:00:10Z") });
    const f = calls("POST", "/v1/billing/meter_events")[0].form;
    expect(f.get("event_name")).toBe("scalvs_agent_task");
    expect(f.get("identifier")).toBe("u_1");
    expect(f.get("timestamp")).toBe(String(Date.parse("2026-11-01T00:00:10Z") / 1000));
    expect(f.get("payload[stripe_customer_id]")).toBe("cus_1");
    expect(f.get("payload[value]")).toBe("42");
  });

  it("opens the portal, onboards Connect accounts, and moves money with idempotency keys", async () => {
    route("POST", /^\/v1\/billing_portal\/sessions$/, () => ({ id: "bps", object: "billing_portal.session", url: "https://portal.stripe.test" }));
    route("POST", /^\/v1\/accounts$/, () => ({ id: "acct_new", object: "account" }));
    route("POST", /^\/v1\/account_links$/, (r) => ({ object: "account_link", url: `https://connect.stripe.test/${r.form.get("account")}` }));
    route("POST", /^\/v1\/transfers$/, () => ({ id: "tr_1", object: "transfer" }));
    route("POST", /^\/v1\/refunds$/, () => ({ id: "re_1", object: "refund" }));

    expect(await pay.billingPortal("cus_1", "https://scalvs.app/billing")).toBe("https://portal.stripe.test");
    expect(calls("POST", "/v1/billing_portal/sessions")[0].form.get("return_url")).toBe("https://scalvs.app/billing");

    expect(await pay.connectOnboarding({ email: "c@x.test", returnUrl: "https://r" })).toEqual({ accountId: "acct_new", url: "https://connect.stripe.test/acct_new" });
    const acct = calls("POST", "/v1/accounts")[0].form;
    expect(acct.get("type")).toBe("express");
    expect(acct.get("capabilities[transfers][requested]")).toBe("true");
    expect(await pay.connectOnboarding({ existingAccountId: "acct_old", returnUrl: "https://r" })).toEqual({ accountId: "acct_old", url: "https://connect.stripe.test/acct_old" });
    expect(calls("POST", "/v1/accounts")).toHaveLength(1);
    expect(calls("POST", "/v1/account_links")[1].form.get("type")).toBe("account_onboarding");

    expect(await pay.transfer({ destination: "acct_old", amountCents: 1500, idempotencyKey: "payout_1" })).toEqual({ id: "tr_1" });
    const tr = calls("POST", "/v1/transfers")[0];
    expect(tr.form.get("amount")).toBe("1500");
    expect(tr.form.get("currency")).toBe("usd");
    expect(tr.form.get("destination")).toBe("acct_old");
    expect(tr.headers["idempotency-key"]).toBe("payout_1");

    expect(await pay.refund({ paymentIntentId: "pi_1", amountCents: 700, idempotencyKey: "refund_m1" })).toEqual({ id: "re_1" });
    const re = calls("POST", "/v1/refunds")[0];
    expect(re.form.get("payment_intent")).toBe("pi_1");
    expect(re.form.get("amount")).toBe("700");
    expect(re.headers["idempotency-key"]).toBe("refund_m1");
  });
});

describe("StripePayments.transfer error mapping", () => {
  let status = 200;
  const failing = (s: number, type: string) => {
    status = s;
    route("POST", /^\/v1\/transfers$/, () => ({ error: { type, message: `boom ${s}`, code: "x" } }));
  };
  const statusFetch = async (input: any, init: any) => {
    const res = await fakeFetch(input, init);
    return new Response(await res.text(), { status, headers: res.headers });
  };
  const payWith = (f: unknown) => new StripePayments(new Stripe("sk_test_fake", { httpClient: Stripe.createFetchHttpClient(f as any), maxNetworkRetries: 0, telemetry: false }), WH_SECRET);
  const args = { destination: "acct_1", amountCents: 1500, idempotencyKey: "pay_1" };

  it("tags the transfer with the payout id", async () => {
    status = 200;
    route("POST", /^\/v1\/transfers$/, () => ({ id: "tr_1", object: "transfer" }));
    await payWith(statusFetch).transfer(args);
    expect(calls("POST", "/v1/transfers")[0].form.get("metadata[payout_id]")).toBe("pay_1");
  });

  it("reports a refused transfer as PaymentRejected", async () => {
    failing(400, "invalid_request_error");
    await expect(payWith(statusFetch).transfer(args)).rejects.toBeInstanceOf(PaymentRejected);
  });

  it("leaves provider errors, rate limits and lost connections ambiguous", async () => {
    failing(500, "api_error");
    expect(await payWith(statusFetch).transfer(args).catch((e) => e)).not.toBeInstanceOf(PaymentRejected);
    failing(429, "rate_limit_error");
    expect(await payWith(statusFetch).transfer(args).catch((e) => e)).not.toBeInstanceOf(PaymentRejected);
    const e = await payWith(async () => { throw new TypeError("fetch failed"); }).transfer(args).catch((x) => x);
    expect(e).toBeInstanceOf(Error);
    expect(e).not.toBeInstanceOf(PaymentRejected);
  });
});

describe("StripePayments.parseWebhook", () => {
  const signed = async (type: string, object: Record<string, unknown>, id = "evt_1") => {
    const payload = JSON.stringify({ id, object: "event", type, data: { object } });
    const header = await stripe().webhooks.generateTestHeaderStringAsync({ payload, secret: WH_SECRET });
    return pay.parseWebhook(payload, header);
  };

  it("rejects a missing or wrong signature", async () => {
    await expect(pay.parseWebhook("{}", undefined)).rejects.toThrow(/missing stripe-signature/);
    const payload = JSON.stringify({ id: "evt_x", object: "event", type: "invoice.paid", data: { object: {} } });
    const header = await stripe().webhooks.generateTestHeaderStringAsync({ payload, secret: "whsec_other" });
    await expect(pay.parseWebhook(payload, header)).rejects.toThrow();
    await expect(pay.parseWebhook(payload.replace("evt_x", "evt_y"), await stripe().webhooks.generateTestHeaderStringAsync({ payload, secret: WH_SECRET }))).rejects.toThrow();
  });

  it("maps subscriptions using the licensed item's period, not the metered one", async () => {
    const e = await signed("customer.subscription.updated", {
      id: "sub_1", status: "active", cancel_at_period_end: true, metadata: { org_id: "org1", plan_id: "scalvs_team" },
      items: { data: [
        { quantity: 1, price: { recurring: { meter: "mtr_1" } }, current_period_start: 1, current_period_end: 2 },
        { quantity: 7, price: { recurring: { meter: null } }, current_period_start: 1_700_000_000, current_period_end: 1_702_592_000 },
      ] },
    });
    expect(e).toEqual({ kind: "subscription.updated", eventId: "evt_1", providerSubscriptionId: "sub_1", orgId: "org1", planId: "scalvs_team",
      status: "active", quantity: 7, periodStart: new Date(1_700_000_000_000), periodEnd: new Date(1_702_592_000_000), cancelAtPeriodEnd: true });
  });

  it("treats a deleted subscription as canceled and falls back to top-level periods", async () => {
    const e: any = await signed("customer.subscription.deleted", {
      id: "sub_2", status: "active", current_period_start: 10, current_period_end: 20, metadata: { org_id: "o", plan_id: "p" }, items: { data: [] } });
    expect(e).toMatchObject({ kind: "subscription.updated", status: "canceled", quantity: 1, periodStart: new Date(10_000), periodEnd: new Date(20_000), cancelAtPeriodEnd: false });
  });

  it("maps paid payment-mode checkouts and ignores subscription or unpaid ones", async () => {
    expect(await signed("checkout.session.completed", { id: "cs_1", mode: "payment", payment_status: "paid", payment_intent: "pi_1",
      amount_total: 9900, metadata: { org_id: "org1", purpose: "credits", ref: "pack_1" } }))
      .toEqual({ kind: "checkout.completed", eventId: "evt_1", sessionId: "cs_1", paymentIntentId: "pi_1", purpose: "credits", ref: "pack_1", orgId: "org1", amountCents: 9900 });
    expect(await signed("checkout.session.completed", { id: "cs_2", mode: "subscription", payment_status: "paid" }))
      .toEqual({ kind: "ignored", eventId: "evt_1", type: "checkout.session.completed" });
    expect((await signed("checkout.session.completed", { id: "cs_3", mode: "payment", payment_status: "unpaid" })).kind).toBe("ignored");
  });

  it("maps invoices, refunds and lost disputes", async () => {
    expect(await signed("invoice.paid", { id: "in_1", customer: "cus_1", amount_paid: 500, metadata: { milestone_id: "m1" } }))
      .toEqual({ kind: "invoice.paid", eventId: "evt_1", invoiceId: "in_1", customerId: "cus_1", amountCents: 500, metadata: { milestone_id: "m1" } });
    expect(await signed("invoice.payment_failed", { id: "in_2", customer: "cus_1", parent: { subscription_details: { subscription: "sub_9" } } }))
      .toMatchObject({ kind: "invoice.failed", invoiceId: "in_2", providerSubscriptionId: "sub_9" });
    expect(await signed("invoice.payment_failed", { id: "in_3", customer: "cus_1", subscription: "sub_legacy" }))
      .toMatchObject({ providerSubscriptionId: "sub_legacy" });
    expect(await signed("charge.refunded", { id: "ch_1", payment_intent: "pi_1", amount_refunded: 300 }))
      .toEqual({ kind: "charge.refunded", eventId: "evt_1", paymentIntentId: "pi_1", amountCents: 300 });
    expect(await signed("charge.dispute.closed", { id: "dp_1", status: "lost", payment_intent: "pi_1", amount: 900 }))
      .toEqual({ kind: "dispute.lost", eventId: "evt_1", paymentIntentId: "pi_1", amountCents: 900 });
    expect((await signed("charge.dispute.closed", { id: "dp_2", status: "won", payment_intent: "pi_1", amount: 900 })).kind).toBe("ignored");
    expect(await signed("customer.created", { id: "cus_x" })).toEqual({ kind: "ignored", eventId: "evt_1", type: "customer.created" });
  });
});

describe("syncCatalogToStripe", () => {
  it("creates missing meters and prices, skips up-to-date ones, and replaces a changed price", async () => {
    const synced = PLANS.filter((p) => p.channel !== "contract");
    const [stale, current] = synced;
    route("GET", /^\/v1\/billing\/meters$/, () => list([{ id: "mtr_existing", object: "billing.meter", event_name: METERS[0].id }]));
    route("POST", /^\/v1\/billing\/meters$/, (r) => ({ id: `mtr_${r.form.get("event_name")}`, object: "billing.meter" }));
    route("POST", /^\/v1\/prices$/, () => ({ id: "price_new", object: "price" }));
    route("GET", /^\/v1\/prices$/, (r) => {
      const key = r.query.get("lookup_keys[0]");
      if (key === meterLookupKey(METERS[0].id)) return list([{ id: "price_m0", object: "price" }]);
      if (key === lookupKey(stale.id)) return list([{ id: "price_stale", object: "price", unit_amount: stale.priceCents + 1 }]);
      if (key === lookupKey(current.id)) return list([{ id: "price_cur", object: "price", unit_amount: current.priceCents }]);
      return list([]);
    });

    const logs: string[] = [];
    await syncCatalogToStripe(stripe(), (m) => logs.push(m));

    const meterCreates = calls("POST", "/v1/billing/meters");
    expect(meterCreates.map((r) => r.form.get("event_name"))).toEqual(METERS.slice(1).map((m) => m.id));
    expect(meterCreates[0].form.get("customer_mapping[event_payload_key]")).toBe("stripe_customer_id");
    expect(meterCreates[0].form.get("value_settings[event_payload_key]")).toBe("value");

    const priceCreates = calls("POST", "/v1/prices");
    const keys = priceCreates.map((r) => r.form.get("lookup_key"));
    expect(keys).not.toContain(meterLookupKey(METERS[0].id));
    expect(keys).not.toContain(lookupKey(current.id));
    expect(keys).toContain(lookupKey(stale.id));
    expect(priceCreates).toHaveLength(METERS.length - 1 + synced.length - 1);

    const m1 = priceCreates.find((r) => r.form.get("lookup_key") === meterLookupKey(METERS[1].id))!.form;
    expect(m1.get("recurring[usage_type]")).toBe("metered");
    expect(m1.get("recurring[meter]")).toBe(`mtr_${METERS[1].id}`);
    expect(m1.get("unit_amount_decimal")).toBe(String(METERS[1].unitPriceCents));

    const replaced = priceCreates.find((r) => r.form.get("lookup_key") === lookupKey(stale.id))!.form;
    expect(replaced.get("transfer_lookup_key")).toBe("true");
    expect(replaced.get("unit_amount")).toBe(String(stale.priceCents));
    expect(replaced.get("recurring[interval]")).toBe(stale.interval);
    expect(logs).toContain(`price replaced ${lookupKey(stale.id)}`);
  });

  it("labels :\\ARCHITECT\\ products by their customer-facing name", async () => {
    route("GET", /^\/v1\/billing\/meters$/, () => list([]));
    route("POST", /^\/v1\/billing\/meters$/, (r) => ({ id: `mtr_${r.form.get("event_name")}`, object: "billing.meter" }));
    route("POST", /^\/v1\/prices$/, () => ({ id: "price_new", object: "price" }));
    route("GET", /^\/v1\/prices$/, () => list([]));
    await syncCatalogToStripe(stripe(), () => {});
    const cndctr = METERS.find((m) => m.product === "cndctr")!;
    const meter = calls("POST", "/v1/billing/meters").find((r) => r.form.get("event_name") === cndctr.id)!;
    expect(meter.form.get("display_name")).toMatch(/^:\\ARCHITECT\\ · /);
  });
});
