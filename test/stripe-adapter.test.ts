/**
 * Exercises the real StripePayments adapter (and the catalog sync) against a fake Stripe HTTP API.
 * The Stripe SDK runs for real: request encoding, idempotency headers, response parsing and
 * webhook signature checks. Only the network is replaced.
 */
import { describe, expect, it } from "vitest";
import Stripe from "stripe";
import { PaymentOutcomeUnknown, StripePayments, syncCatalogToStripe, lookupKey, meterLookupKey } from "../src/payments.js";
import { METERS, PLANS } from "../src/catalog.js";

type Req = { method: string; path: string; query: URLSearchParams; form: URLSearchParams; headers: Headers };
type Handler = (r: Req) => any;

function fakeStripe(routes: Record<string, Handler>) {
  const reqs: Req[] = [];
  const fetchFn = (async (input: any, init: any = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    const r: Req = {
      method: (init.method ?? "GET").toUpperCase(), path: url.pathname, query: url.searchParams,
      form: new URLSearchParams(typeof init.body === "string" ? init.body : ""), headers: new Headers(init.headers),
    };
    reqs.push(r);
    const key = `${r.method} ${r.path}`;
    const h = routes[key] ?? Object.entries(routes).find(([k]) => {
      const [m, p] = k.split(" ");
      return m === r.method && new RegExp(`^${p.replace(/:[^/]+/g, "[^/]+")}$`).test(r.path);
    })?.[1];
    if (!h) return new Response(JSON.stringify({ error: { type: "invalid_request_error", message: `no route ${key}` } }), { status: 404 });
    return new Response(JSON.stringify(h(r)), { status: 200, headers: { "content-type": "application/json", "request-id": "req_test" } });
  }) as typeof fetch;
  const stripe = new Stripe("sk_test_fake", { httpClient: Stripe.createFetchHttpClient(fetchFn), maxNetworkRetries: 0 });
  return { stripe, reqs };
}

const list = (data: any[]) => ({ object: "list", data, has_more: false, url: "/v1/x" });
const priceFor = (r: Req) => list([{ id: `price_${r.query.get("lookup_keys[0]")}`, object: "price" }]);

describe("StripePayments adapter", () => {
  it("creates customers idempotently and reuses existing ones", async () => {
    const { stripe, reqs } = fakeStripe({ "POST /v1/customers": () => ({ id: "cus_1", object: "customer" }) });
    const p = new StripePayments(stripe, "whsec_x", new Map());
    expect(await p.ensureCustomer({ id: "org1", name: "Acme", email: "a@b.co" })).toBe("cus_1");
    expect(reqs[0].form.get("metadata[org_id]")).toBe("org1");
    expect(reqs[0].headers.get("idempotency-key")).toBe("customer_org1");
    expect(await p.ensureCustomer({ id: "org1", name: "Acme", providerCustomerId: "cus_existing" })).toBe("cus_existing");
    expect(reqs).toHaveLength(1);
  });

  it("subscription checkout resolves prices by lookup key, adds overage meters and caches prices", async () => {
    const plan = PLANS.find((p) => p.overage && p.channel !== "contract" && METERS.some((m) => m.product === p.product))!;
    expect(plan).toBeTruthy();
    const { stripe, reqs } = fakeStripe({
      "GET /v1/prices": priceFor,
      "POST /v1/checkout/sessions": () => ({ id: "cs_1", object: "checkout.session", url: "https://checkout.stripe.test/cs_1" }),
    });
    const p = new StripePayments(stripe, "whsec_x", new Map());
    const args = { customerId: "cus_1", orgId: "org1", planId: plan.id, quantity: 3, trialDays: 14,
      successUrl: "https://app.test/ok", cancelUrl: "https://app.test/no" };
    expect(await p.subscriptionCheckout(args)).toEqual({ id: "cs_1", url: "https://checkout.stripe.test/cs_1" });
    const session = reqs.find((r) => r.path === "/v1/checkout/sessions")!;
    expect(session.form.get("mode")).toBe("subscription");
    expect(session.form.get("line_items[0][price]")).toBe(`price_${lookupKey(plan.id)}`);
    expect(session.form.get("line_items[0][quantity]")).toBe("3");
    const meters = METERS.filter((m) => m.product === plan.product);
    meters.forEach((m, i) => expect(session.form.get(`line_items[${i + 1}][price]`)).toBe(`price_${meterLookupKey(m.id)}`));
    // Metered prices must not carry a quantity (Stripe rejects it).
    expect(session.form.get("line_items[1][quantity]")).toBeNull();
    expect(session.form.get("subscription_data[trial_period_days]")).toBe("14");
    expect(session.form.get("subscription_data[metadata][org_id]")).toBe("org1");
    expect(session.form.get("metadata[purpose]")).toBe("subscription");

    const before = reqs.filter((r) => r.path === "/v1/prices").length;
    await p.subscriptionCheckout(args);
    expect(reqs.filter((r) => r.path === "/v1/prices").length).toBe(before);
  });

  it("shares the price cache across provider instances and refreshes it after the TTL", async () => {
    const plan = PLANS.find((p) => p.channel !== "contract" && !p.overage && p.priceCents > 0)!;
    let gen = 1;
    const { stripe, reqs } = fakeStripe({
      "GET /v1/prices": (r) => list([{ id: `price_${r.query.get("lookup_keys[0]")}_v${gen}` }]),
      "POST /v1/checkout/sessions": () => ({ id: "cs", url: "https://c.test" }),
    });
    const cache = new Map();
    let clock = 0;
    const args = { customerId: "c", orgId: "o", planId: plan.id, quantity: 1, successUrl: "https://a.test", cancelUrl: "https://a.test" };
    const priceOf = () => reqs.filter((r) => r.path === "/v1/checkout/sessions").at(-1)!.form.get("line_items[0][price]");
    // One provider per request, as on Workers.
    await new StripePayments(stripe, "w", cache, () => clock).subscriptionCheckout(args);
    await new StripePayments(stripe, "w", cache, () => clock).subscriptionCheckout(args);
    expect(reqs.filter((r) => r.path === "/v1/prices")).toHaveLength(1);
    gen = 2; // stripe:sync replaced the price
    clock += 11 * 60_000;
    await new StripePayments(stripe, "w", cache, () => clock).subscriptionCheckout(args);
    expect(priceOf()).toBe(`price_${lookupKey(plan.id)}_v2`);
  });

  it("names the sync script when a price lookup key is missing", async () => {
    const { stripe } = fakeStripe({ "GET /v1/prices": () => list([]) });
    const plan = PLANS.find((p) => p.channel !== "contract")!;
    await expect(new StripePayments(stripe, "whsec_x", new Map()).subscriptionCheckout({ customerId: "cus_1", orgId: "o", planId: plan.id,
      quantity: 1, successUrl: "https://a.test", cancelUrl: "https://a.test" })).rejects.toThrow(/stripe:sync/);
  });

  it("payment checkout uses inline USD price data and tags the payment intent", async () => {
    const { stripe, reqs } = fakeStripe({ "POST /v1/checkout/sessions": () => ({ id: "cs_2", url: "https://c.test/cs_2" }) });
    await new StripePayments(stripe, "whsec_x", new Map()).paymentCheckout({ customerId: "cus_1", orgId: "org1", purpose: "order", ref: "ord_1",
      items: [{ name: "Device", amountCents: 49900, quantity: 2 }], successUrl: "https://a.test/s", cancelUrl: "https://a.test/c" });
    const f = reqs[0].form;
    expect(f.get("mode")).toBe("payment");
    expect(f.get("line_items[0][price_data][currency]")).toBe("usd");
    expect(f.get("line_items[0][price_data][unit_amount]")).toBe("49900");
    expect(f.get("line_items[0][quantity]")).toBe("2");
    expect(f.get("payment_intent_data[metadata][ref]")).toBe("ord_1");
    expect(f.get("metadata[purpose]")).toBe("order");
  });

  it("sends an invoice: create, add item, finalize, send", async () => {
    const { stripe, reqs } = fakeStripe({
      "POST /v1/invoices": () => ({ id: "in_1", object: "invoice" }),
      "POST /v1/invoiceitems": () => ({ id: "ii_1", object: "invoiceitem" }),
      "POST /v1/invoices/:id/finalize": () => ({ id: "in_1", object: "invoice", hosted_invoice_url: "https://inv.test/in_1" }),
      "POST /v1/invoices/:id/send": () => ({ id: "in_1", object: "invoice" }),
    });
    const out = await new StripePayments(stripe, "whsec_x", new Map()).sendInvoice({ customerId: "cus_1", description: "Milestone 1",
      amountCents: 250000, dueDays: 30, metadata: { milestone_id: "m1" } });
    expect(out).toEqual({ id: "in_1", url: "https://inv.test/in_1" });
    expect(reqs.map((r) => r.path)).toEqual(["/v1/invoices", "/v1/invoiceitems", "/v1/invoices/in_1/finalize", "/v1/invoices/in_1/send"]);
    expect(reqs[0].form.get("collection_method")).toBe("send_invoice");
    expect(reqs[0].form.get("days_until_due")).toBe("30");
    expect(reqs[0].form.get("metadata[milestone_id]")).toBe("m1");
    expect(reqs[1].form.get("invoice")).toBe("in_1");
    expect(reqs[1].form.get("amount")).toBe("250000");
  });

  it("reports usage as a billing meter event", async () => {
    const { stripe, reqs } = fakeStripe({ "POST /v1/billing/meter_events": () => ({ object: "billing.meter_event" }) });
    await new StripePayments(stripe, "whsec_x", new Map()).reportUsage({ customerId: "cus_1", meter: "m_x", quantity: 7, identifier: "u_1",
      timestamp: new Date("2026-11-01T00:00:10Z") });
    const f = reqs[0].form;
    expect(f.get("event_name")).toBe("m_x");
    expect(f.get("identifier")).toBe("u_1");
    expect(f.get("timestamp")).toBe(String(Date.UTC(2026, 10, 1, 0, 0, 10) / 1000));
    expect(f.get("payload[stripe_customer_id]")).toBe("cus_1");
    expect(f.get("payload[value]")).toBe("7");
  });

  it("opens the portal, onboards Connect accounts, transfers and refunds with idempotency keys", async () => {
    const { stripe, reqs } = fakeStripe({
      "POST /v1/billing_portal/sessions": () => ({ url: "https://portal.test" }),
      "POST /v1/accounts": () => ({ id: "acct_1" }),
      "POST /v1/account_links": () => ({ url: "https://connect.test/acct" }),
      "POST /v1/transfers": () => ({ id: "tr_1" }),
      "POST /v1/refunds": () => ({ id: "re_1" }),
    });
    const p = new StripePayments(stripe, "whsec_x", new Map());
    expect(await p.billingPortal("cus_1", "https://a.test/b")).toBe("https://portal.test");
    expect(await p.connectOnboarding({ email: "c@d.co", returnUrl: "https://a.test/r" })).toEqual({ accountId: "acct_1", url: "https://connect.test/acct" });
    const acct = reqs.find((r) => r.path === "/v1/accounts")!;
    expect(acct.form.get("type")).toBe("express");
    expect(acct.form.get("capabilities[transfers][requested]")).toBe("true");
    const n = reqs.length;
    expect((await p.connectOnboarding({ existingAccountId: "acct_9", returnUrl: "https://a.test/r" })).accountId).toBe("acct_9");
    expect(reqs.slice(n).map((r) => r.path)).toEqual(["/v1/account_links"]);
    expect(await p.transfer({ destination: "acct_1", amountCents: 1234, idempotencyKey: "payout_1" })).toEqual({ id: "tr_1" });
    expect(reqs.at(-1)!.headers.get("idempotency-key")).toBe("payout_1");
    expect(reqs.at(-1)!.form.get("currency")).toBe("usd");
    expect(await p.refund({ paymentIntentId: "pi_1", amountCents: 500, idempotencyKey: "refund_1" })).toEqual({ id: "re_1" });
    expect(reqs.at(-1)!.headers.get("idempotency-key")).toBe("refund_1");
    expect(reqs.at(-1)!.form.get("payment_intent")).toBe("pi_1");
  });
});

describe("StripePayments transfer errors", () => {
  const transferWith = (status: number, error: any) => {
    const fetchFn = (async () => new Response(JSON.stringify({ error }), { status, headers: { "content-type": "application/json" } })) as typeof fetch;
    const stripe = new Stripe("sk_test_fake", { httpClient: Stripe.createFetchHttpClient(fetchFn), maxNetworkRetries: 0 });
    return new StripePayments(stripe, "w", new Map()).transfer({ destination: "acct_1", amountCents: 100, idempotencyKey: "pay_1" });
  };

  it("reports 5xx and idempotency conflicts as an unknown outcome", async () => {
    await expect(transferWith(500, { type: "api_error", message: "boom" })).rejects.toBeInstanceOf(PaymentOutcomeUnknown);
    await expect(transferWith(409, { type: "idempotency_error", message: "in progress" })).rejects.toBeInstanceOf(PaymentOutcomeUnknown);
  });

  it("passes definite refusals through", async () => {
    const err = await transferWith(400, { type: "invalid_request_error", message: "insufficient funds" }).catch((e) => e);
    expect(err).not.toBeInstanceOf(PaymentOutcomeUnknown);
    expect(err.message).toContain("insufficient funds");
  });

  it("treats a network failure as an unknown outcome", async () => {
    const fetchFn = (async () => { throw new TypeError("fetch failed"); }) as typeof fetch;
    const stripe = new Stripe("sk_test_fake", { httpClient: Stripe.createFetchHttpClient(fetchFn), maxNetworkRetries: 0 });
    await expect(new StripePayments(stripe, "w", new Map()).transfer({ destination: "a", amountCents: 1, idempotencyKey: "k" }))
      .rejects.toBeInstanceOf(PaymentOutcomeUnknown);
  });
});

describe("StripePayments webhooks", () => {
  const secret = "whsec_test_secret";
  const { stripe } = fakeStripe({});
  const p = new StripePayments(stripe, secret);
  const sign = (event: any) => {
    const payload = JSON.stringify(event);
    return { payload, sig: stripe.webhooks.generateTestHeaderString({ payload, secret }) };
  };
  const ev = (type: string, object: any) => ({ id: `evt_${type}`, object: "event", type, data: { object } });
  const parse = async (event: any) => { const { payload, sig } = sign(event); return p.parseWebhook(payload, sig); };

  it("rejects missing and forged signatures", async () => {
    const { payload } = sign(ev("invoice.paid", {}));
    await expect(p.parseWebhook(payload, undefined)).rejects.toThrow(/missing/);
    const forged = stripe.webhooks.generateTestHeaderString({ payload, secret: "whsec_other" });
    await expect(p.parseWebhook(payload, forged)).rejects.toThrow();
    const { sig } = sign(ev("invoice.paid", { id: "in_other" }));
    await expect(p.parseWebhook(payload, sig)).rejects.toThrow();
  });

  it("maps subscription events using the plan item's period, not the metered item", async () => {
    const sub = {
      id: "sub_1", status: "active", cancel_at_period_end: true, metadata: { org_id: "org1", plan_id: "plan_a" },
      items: { data: [
        { quantity: undefined, price: { recurring: { meter: "mtr_1" } }, current_period_start: 1, current_period_end: 2 },
        { quantity: 4, price: { recurring: { meter: null } }, current_period_start: 1_700_000_000, current_period_end: 1_702_592_000 },
      ] },
    };
    expect(await parse(ev("customer.subscription.updated", sub))).toEqual({
      kind: "subscription.updated", eventId: "evt_customer.subscription.updated", providerSubscriptionId: "sub_1",
      orgId: "org1", planId: "plan_a", status: "active", quantity: 4,
      periodStart: new Date(1_700_000_000_000), periodEnd: new Date(1_702_592_000_000), cancelAtPeriodEnd: true,
    });
    const deleted = await parse(ev("customer.subscription.deleted", sub));
    expect(deleted).toMatchObject({ kind: "subscription.updated", status: "canceled" });
  });

  it("falls back to subscription-level periods and quantity 1", async () => {
    const out = await parse(ev("customer.subscription.created", { id: "sub_2", status: "trialing", metadata: {},
      current_period_start: 100, current_period_end: 200, items: { data: [] } }));
    expect(out).toMatchObject({ quantity: 1, periodStart: new Date(100_000), periodEnd: new Date(200_000), cancelAtPeriodEnd: false });
  });

  it("only treats paid payment-mode checkouts as completed", async () => {
    const paid = { id: "cs_1", mode: "payment", payment_status: "paid", payment_intent: "pi_1", amount_total: 4200,
      metadata: { purpose: "credits", ref: "pack_1", org_id: "org1" } };
    expect(await parse(ev("checkout.session.completed", paid))).toEqual({ kind: "checkout.completed",
      eventId: "evt_checkout.session.completed", sessionId: "cs_1", paymentIntentId: "pi_1", purpose: "credits", ref: "pack_1",
      orgId: "org1", amountCents: 4200 });
    expect((await parse(ev("checkout.session.completed", { ...paid, payment_status: "unpaid" }))).kind).toBe("ignored");
    expect((await parse(ev("checkout.session.completed", { ...paid, mode: "subscription" }))).kind).toBe("ignored");
  });

  it("finds the payment intent behind a paid invoice, inline or by listing its payments", async () => {
    const { stripe: s2, reqs } = fakeStripe({ "GET /v1/invoice_payments": () => list([
      { status: "canceled", payment: { type: "payment_intent", payment_intent: "pi_old" } },
      { status: "paid", payment: { type: "payment_intent", payment_intent: "pi_listed" } },
    ]) });
    const p2 = new StripePayments(s2, secret);
    const go = async (o: any) => { const payload = JSON.stringify(ev("invoice.paid", o));
      return p2.parseWebhook(payload, s2.webhooks.generateTestHeaderString({ payload, secret })); };
    expect(await go({ id: "in_a", customer: "c", amount_paid: 100,
      payments: { data: [{ status: "paid", payment: { payment_intent: { id: "pi_inline" } } }] } })).toMatchObject({ paymentIntentId: "pi_inline" });
    expect(reqs).toHaveLength(0);
    expect(await go({ id: "in_b", customer: "c", amount_paid: 100 })).toMatchObject({ paymentIntentId: "pi_listed" });
    expect(reqs[0].query.get("invoice")).toBe("in_b");
    expect(reqs[0].query.get("status")).toBe("paid");
    // Zero-amount invoices have no payment; nothing is looked up.
    expect((await go({ id: "in_c", customer: "c", amount_paid: 0 }) as any).paymentIntentId).toBeUndefined();
    expect(reqs).toHaveLength(1);
  });

  it("still parses a paid invoice when the payment lookup fails", async () => {
    const { stripe: s3 } = fakeStripe({});
    const p3 = new StripePayments(s3, secret);
    const payload = JSON.stringify(ev("invoice.paid", { id: "in_x", customer: "c", amount_paid: 100, metadata: {} }));
    const out = await p3.parseWebhook(payload, s3.webhooks.generateTestHeaderString({ payload, secret }));
    expect(out).toMatchObject({ kind: "invoice.paid", invoiceId: "in_x", paymentIntentId: undefined });
  });

  it("maps invoices, refunds and lost disputes", async () => {
    expect(await parse(ev("invoice.paid", { id: "in_1", customer: "cus_1", amount_paid: 0, metadata: { milestone_id: "m" } })))
      .toMatchObject({ kind: "invoice.paid", invoiceId: "in_1", customerId: "cus_1", amountCents: 0, metadata: { milestone_id: "m" } });
    expect(await parse(ev("invoice.payment_failed", { id: "in_2", customer: "cus_1",
      parent: { subscription_details: { subscription: "sub_9" } } }))).toMatchObject({ kind: "invoice.failed", providerSubscriptionId: "sub_9" });
    expect(await parse(ev("invoice.payment_failed", { id: "in_3", customer: "cus_1", subscription: "sub_legacy" })))
      .toMatchObject({ providerSubscriptionId: "sub_legacy" });
    expect(await parse(ev("charge.refunded", { payment_intent: "pi_1", amount_refunded: 300 })))
      .toMatchObject({ kind: "charge.refunded", paymentIntentId: "pi_1", amountCents: 300 });
    expect(await parse(ev("charge.dispute.closed", { payment_intent: "pi_1", amount: 4200, status: "lost" })))
      .toMatchObject({ kind: "dispute.lost", amountCents: 4200 });
    expect((await parse(ev("charge.dispute.closed", { payment_intent: "pi_1", amount: 4200, status: "won" }))).kind).toBe("ignored");
    expect(await parse(ev("customer.created", {}))).toEqual({ kind: "ignored", eventId: "evt_customer.created", type: "customer.created" });
  });
});

describe("syncCatalogToStripe", () => {
  it("creates every meter, metered price and plan price on an empty account, then does nothing on a second run", async () => {
    const meters: any[] = [];
    const prices: any[] = [];
    const { stripe, reqs } = fakeStripe({
      "GET /v1/billing/meters": () => list(meters),
      "POST /v1/billing/meters": (r) => { const m = { id: `mtr_${meters.length}`, event_name: r.form.get("event_name") }; meters.push(m); return m; },
      "GET /v1/prices": (r) => list(prices.filter((x) => x.lookup_key === r.query.get("lookup_keys[0]")
        && (r.query.get("active") !== "true" || x.active))),
      "POST /v1/prices": (r) => {
        const x = { id: `price_${prices.length}`, lookup_key: r.form.get("lookup_key"), active: true,
          unit_amount: r.form.get("unit_amount") ? Number(r.form.get("unit_amount")) : null };
        prices.push(x); return x;
      },
    });
    const logs: string[] = [];
    await syncCatalogToStripe(stripe, (s) => logs.push(s));
    const sellable = PLANS.filter((p) => p.channel !== "contract");
    expect(meters).toHaveLength(METERS.length);
    expect(prices).toHaveLength(METERS.length + sellable.length);

    const meterCreate = reqs.find((r) => r.method === "POST" && r.path === "/v1/billing/meters")!;
    expect(meterCreate.form.get("customer_mapping[event_payload_key]")).toBe("stripe_customer_id");
    expect(meterCreate.form.get("value_settings[event_payload_key]")).toBe("value");
    const metered = reqs.find((r) => r.method === "POST" && r.path === "/v1/prices" && r.form.get("recurring[usage_type]") === "metered")!;
    expect(metered.form.get("recurring[meter]")).toMatch(/^mtr_/);
    expect(metered.form.get("unit_amount_decimal")).toBe(String(METERS[0].unitPriceCents));
    const planPrice = reqs.find((r) => r.method === "POST" && r.path === "/v1/prices" && r.form.get("lookup_key") === lookupKey(sellable[0].id))!;
    expect(planPrice.form.get("unit_amount")).toBe(String(sellable[0].priceCents));
    expect(planPrice.form.get("transfer_lookup_key")).toBe("true");

    const posts = reqs.filter((r) => r.method === "POST").length;
    await syncCatalogToStripe(stripe, () => {});
    expect(reqs.filter((r) => r.method === "POST").length).toBe(posts);
  });

  it("replaces archived prices, since checkout only resolves active ones", async () => {
    const plan = PLANS.find((p) => p.channel !== "contract")!;
    const archived = [lookupKey(plan.id), meterLookupKey(METERS[0].id)];
    const created: { key: string; transfer: string | null }[] = [];
    const { stripe } = fakeStripe({
      "GET /v1/billing/meters": () => list(METERS.map((m, i) => ({ id: `mtr_${i}`, event_name: m.id }))),
      "GET /v1/prices": (r) => {
        const k = r.query.get("lookup_keys[0]")!;
        if (archived.includes(k)) return list(r.query.get("active") === "true" ? [] : [{ id: "p_old", lookup_key: k, active: false }]);
        const unit = PLANS.find((p) => lookupKey(p.id) === k)?.priceCents ?? null;
        return list([{ id: "p", lookup_key: k, active: true, unit_amount: unit }]);
      },
      "POST /v1/prices": (r) => { created.push({ key: r.form.get("lookup_key")!, transfer: r.form.get("transfer_lookup_key") }); return { id: "p_new" }; },
    });
    await syncCatalogToStripe(stripe, () => {});
    expect(created.map((c) => c.key).sort()).toEqual([...archived].sort());
    expect(created.every((c) => c.transfer === "true")).toBe(true);
  });

  it("replaces a plan price whose amount changed", async () => {
    const plan = PLANS.find((p) => p.channel !== "contract")!;
    const prices: any[] = [{ id: "price_old", lookup_key: lookupKey(plan.id), unit_amount: plan.priceCents + 1 }];
    const created: string[] = [];
    const { stripe } = fakeStripe({
      "GET /v1/billing/meters": () => list(METERS.map((m, i) => ({ id: `mtr_${i}`, event_name: m.id }))),
      "GET /v1/prices": (r) => {
        const k = r.query.get("lookup_keys[0]")!;
        return list(k.startsWith("inf_meter_") ? [{ id: "p", lookup_key: k }] : prices.filter((x) => x.lookup_key === k));
      },
      "POST /v1/prices": (r) => { created.push(r.form.get("lookup_key")!); return { id: "price_new" }; },
    });
    const logs: string[] = [];
    await syncCatalogToStripe(stripe, (s) => logs.push(s));
    expect(created).toContain(lookupKey(plan.id));
    expect(logs).toContain(`price replaced ${lookupKey(plan.id)}`);
  });
});
