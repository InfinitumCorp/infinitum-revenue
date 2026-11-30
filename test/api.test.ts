import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { migrate, pgliteDb, type Db } from "../src/db.js";
import { FakePayments, type PaymentEvent } from "../src/payments.js";
import type { Ctx } from "../src/context.js";

const ADMIN = "a".repeat(40);
let db: Db, pay: FakePayments, ctx: Ctx, app: ReturnType<typeof createApp>, evt = 0;

beforeEach(async () => {
  db = await pgliteDb();
  await migrate(db);
  pay = new FakePayments();
  ctx = { db, pay, config: { publicUrl: "https://infinitum.test", returnHosts: ["rchtch.app", "scalvs.app"], adminApiKey: ADMIN, tokenPayoutsEnabled: false } };
  app = createApp(ctx);
});

async function call(method: string, path: string, key?: string, body?: unknown) {
  const res = await app.request(path, {
    method, headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any; try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, body: json };
}
const webhook = (e: Omit<PaymentEvent, "eventId"> & { eventId?: string }) =>
  (app.request("/v1/webhooks/payments", { method: "POST", headers: { "stripe-signature": "test" },
    body: JSON.stringify({ eventId: e.eventId ?? `evt_${++evt}`, ...e }) }) as Promise<Response>).then((r) => r.json() as any);
const signup = async (name: string, kind = "business", referralCode?: string) =>
  (await call("POST", "/v1/signup", undefined, { name, kind, email: `${name.toLowerCase()}@x.test`, referralCode })).body as { orgId: string; apiKey: string };
const lastCheckout = () => [...pay.calls].reverse().find((c) => c.op.endsWith("Checkout"))!.args;

describe("catalog & auth", () => {
  it("publishes the catalog and rejects bad keys", async () => {
    const cat = await call("GET", "/v1/catalog");
    expect(cat.body.plans.length).toBeGreaterThan(30);
    expect(cat.body.hardware.some((h: any) => h.id === "throne_book_14")).toBe(true);
    expect((await call("GET", "/v1/me/entitlements", "ik_nope")).status).toBe(401);
    expect((await call("GET", "/v1/admin/reports/revenue", "wrong")).status).toBe(401);
  });
});

describe("$FIRM Suite", () => {
  it("comes with Cumulus://ID, Mail and Drive; a paid Drive plan still takes precedence", async () => {
    const cat = await call("GET", "/v1/catalog");
    const suite = cat.body.plans.find((p: any) => p.id === "firm_suite");
    expect(suite.features).toEqual(expect.arrayContaining(["cumulus_id", "cumulus_mail", "cumulus_drive", "any_token_swap"]));
    expect(suite.bundle).toContain("cumulus_drive_free");

    const { apiKey, orgId } = await signup("Satoshi", "individual");
    const ent = (await call("GET", "/v1/me/entitlements", apiKey)).body.products;
    const firm = ent.find((p: any) => p.product === "firm_wallet");
    expect(firm.plan).toBe("firm_suite");
    expect(firm.features).toEqual(expect.arrayContaining(["cumulus_id", "cumulus_mail", "cumulus_drive"]));
    const drive = ent.find((p: any) => p.product === "cumulus");
    expect(drive).toMatchObject({ plan: "cumulus_drive_free", grantedBy: "firm_suite", status: "bundled" });

    const co = await call("POST", "/v1/subscriptions/checkout", apiKey, { planId: "cumulus_drive_200" });
    expect(co.status).toBe(200);
    await webhook({ kind: "subscription.updated", orgId, planId: "cumulus_drive_200", status: "active", quantity: 1,
      providerSubscriptionId: "sub_drive", periodStart: new Date(), periodEnd: new Date(Date.now() + 864e5), cancelAtPeriodEnd: false } as any);
    const after = (await call("GET", "/v1/me/entitlements", apiKey)).body.products.find((p: any) => p.product === "cumulus");
    expect(after).toMatchObject({ plan: "cumulus_drive_200", grantedBy: null });
  });
});

describe("usage, free tiers and prepaid credits", () => {
  it("allows free allowance, blocks beyond it, then draws on credits; idempotent", async () => {
    const { apiKey, orgId } = await signup("Ada", "individual");
    const ok = await call("POST", "/v1/usage", apiKey, { meter: "scalvs_agent_task", quantity: 100, idempotencyKey: "u1" });
    expect(ok.body.billed_as).toBe("included");
    const blocked = await call("POST", "/v1/usage", apiKey, { meter: "scalvs_agent_task", quantity: 10, idempotencyKey: "u2" });
    expect(blocked.status).toBe(402);

    const co = await call("POST", "/v1/credits/checkout", apiKey, { packId: "credits_25" });
    expect(co.body.url).toContain("https://pay.test/");
    await webhook({ kind: "checkout.completed", sessionId: co.body.id, purpose: "credits", ref: "credits_25", orgId, amountCents: 2500 } as any);

    const paid = await call("POST", "/v1/usage", apiKey, { meter: "scalvs_agent_task", quantity: 10, idempotencyKey: "u2" });
    expect(paid.body.billed_as).toBe("credits");
    expect(Number(paid.body.cost_cents)).toBe(20);
    const replay = await call("POST", "/v1/usage", apiKey, { meter: "scalvs_agent_task", quantity: 10, idempotencyKey: "u2" });
    expect(replay.body.replay).toBe(true);
    const ent = await call("GET", "/v1/me/entitlements", apiKey);
    expect(ent.body.credits_cents).toBe(2480);
  });
});

describe("subscriptions", () => {
  it("checks out, activates via webhook, bills overage to the provider", async () => {
    const { apiKey, orgId } = await signup("Acme");
    const co = await call("POST", "/v1/subscriptions/checkout", apiKey, { planId: "scalvs_pro" });
    expect(co.status).toBe(200);
    expect(lastCheckout().trialDays).toBe(14);

    const sub = { kind: "subscription.updated", providerSubscriptionId: "sub_1", orgId, planId: "scalvs_pro", status: "active",
      quantity: 1, periodStart: new Date(Date.now() - 86400000), periodEnd: new Date(Date.now() + 86400000 * 29), cancelAtPeriodEnd: false };
    await webhook({ ...sub, eventId: "evt_sub" } as any);
    expect((await webhook({ ...sub, eventId: "evt_sub" } as any)).duplicate).toBe(true);

    const dup = await call("POST", "/v1/subscriptions/checkout", apiKey, { planId: "scalvs_pro" });
    expect(dup.status).toBe(409);

    await call("POST", "/v1/usage", apiKey, { meter: "scalvs_agent_task", quantity: 1990, idempotencyKey: "a" });
    const over = await call("POST", "/v1/usage", apiKey, { meter: "scalvs_agent_task", quantity: 30, idempotencyKey: "b" });
    expect(over.body.billed_as).toBe("overage");
    const reported = pay.calls.filter((c) => c.op === "reportUsage");
    expect(reported).toHaveLength(1);
    expect(reported[0].args.quantity).toBe(20); // only the part beyond the 2,000 allowance

    const report = await call("GET", "/v1/admin/reports/revenue", ADMIN);
    expect(report.body.recurring.byProduct.scalvs).toBe(2900);
  });

  it("applies subscription events in the order Stripe created them, not the order they arrive", async () => {
    const { apiKey, orgId } = await signup("LateMail");
    const base = { kind: "subscription.updated", providerSubscriptionId: "sub_ooo", orgId, planId: "scalvs_pro", quantity: 1,
      periodStart: new Date(Date.now() - 864e5), periodEnd: new Date(Date.now() + 29 * 864e5), cancelAtPeriodEnd: false };
    const t = (s: number) => new Date(Date.UTC(2026, 10, 1, 0, 0, s)).toISOString();
    const plan = async () => (await call("GET", "/v1/me/entitlements", apiKey)).body.products.find((p: any) => p.product === "scalvs");

    await webhook({ ...base, status: "trialing", occurredAt: t(0) } as any);
    await webhook({ ...base, status: "canceled", occurredAt: t(20) } as any);
    // The "now active" update from t=10 shows up last; it must not bring the subscription back.
    const late = await webhook({ ...base, status: "active", occurredAt: t(10) } as any);
    expect(late.stale).toBe(true);
    expect(await plan()).toMatchObject({ plan: "scalvs_free", status: "free" });

    // A canceled subscription stays canceled even if an equally timed or untimed update arrives.
    await webhook({ ...base, status: "active", occurredAt: t(20) } as any);
    await webhook({ ...base, status: "active" } as any);
    expect((await db.query("select status from subscriptions where provider_subscription_id='sub_ooo'"))[0].status).toBe("canceled");

    // A late payment failure leaves it canceled too, and out of MRR.
    await webhook({ kind: "invoice.failed", invoiceId: "in_late", customerId: "cus_x", providerSubscriptionId: "sub_ooo" } as any);
    expect((await db.query("select status from subscriptions where provider_subscription_id='sub_ooo'"))[0].status).toBe("canceled");
    expect((await call("GET", "/v1/admin/reports/revenue", ADMIN)).body.recurring.byProduct.scalvs).toBeUndefined();
  });

  it("flags a customer billed by two subscriptions for one product", async () => {
    const { orgId } = await signup("TwoTabs");
    const sub = (id: string) => ({ kind: "subscription.updated", providerSubscriptionId: id, orgId, planId: "scalvs_pro", status: "active", quantity: 1,
      periodStart: new Date(), periodEnd: new Date(Date.now() + 864e5), cancelAtPeriodEnd: false });
    expect((await webhook(sub("sub_tab1") as any)).duplicateSubscriptions).toBeUndefined();
    expect((await webhook(sub("sub_tab2") as any)).duplicateSubscriptions).toEqual(["sub_tab2", "sub_tab1"]);
    const dupes = (await call("GET", "/v1/admin/subscriptions/duplicates", ADMIN)).body;
    expect(dupes).toEqual([{ org_id: orgId, product: "scalvs", subscriptions: ["sub_tab1", "sub_tab2"] }]);
    // A renewal of either one while the pair is still live doesn't raise it again.
    expect((await webhook(sub("sub_tab1") as any)).duplicateSubscriptions).toBeUndefined();
    const flagged = await db.query("select count(*)::int as n from audit_log where org_id=$1 and action='subscription.duplicate'", [orgId]);
    expect(flagged[0].n).toBe(1);
    await webhook({ ...sub("sub_tab2"), status: "canceled" } as any);
    expect((await call("GET", "/v1/admin/subscriptions/duplicates", ADMIN)).body).toEqual([]);
  });

  it("won't open a second subscription while the first is behind on payment", async () => {
    const { apiKey, orgId } = await signup("Overdue");
    await webhook({ kind: "subscription.updated", providerSubscriptionId: "sub_due", orgId, planId: "scalvs_pro", status: "active", quantity: 1,
      periodStart: new Date(), periodEnd: new Date(Date.now() + 864e5), cancelAtPeriodEnd: false } as any);
    await webhook({ kind: "invoice.failed", invoiceId: "in_due", customerId: `cus_${orgId}`, providerSubscriptionId: "sub_due" } as any);
    const again = await call("POST", "/v1/subscriptions/checkout", apiKey, { planId: "scalvs_pro" });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe("payment_overdue");
    // Other products are unaffected, and once it is canceled a new subscription is fine.
    expect((await call("POST", "/v1/subscriptions/checkout", apiKey, { planId: "cumulus_drive_200" })).status).toBe(200);
    await webhook({ kind: "subscription.updated", providerSubscriptionId: "sub_due", orgId, planId: "scalvs_pro", status: "canceled", quantity: 1,
      periodStart: null, periodEnd: null, cancelAtPeriodEnd: false } as any);
    expect((await call("POST", "/v1/subscriptions/checkout", apiKey, { planId: "scalvs_pro" })).status).toBe(200);
  });

  it("doesn't step back to incomplete when created and updated share a second", async () => {
    const { apiKey, orgId } = await signup("SameSecond");
    const base = { kind: "subscription.updated", providerSubscriptionId: "sub_tie", orgId, planId: "scalvs_pro", quantity: 1,
      periodStart: new Date(Date.now() - 864e5), periodEnd: new Date(Date.now() + 29 * 864e5), cancelAtPeriodEnd: false, occurredAt: "2026-11-05T10:00:00Z" };
    await webhook({ ...base, status: "active" } as any);       // customer.subscription.updated arrives first
    expect((await webhook({ ...base, status: "incomplete" } as any)).stale).toBe(true); // then .created, same second
    const scalvs = (await call("GET", "/v1/me/entitlements", apiKey)).body.products.find((p: any) => p.product === "scalvs");
    expect(scalvs).toMatchObject({ plan: "scalvs_pro", status: "active" });
    // Same second, moving forward (active → past_due) still applies.
    await webhook({ ...base, status: "past_due" } as any);
    expect((await db.query("select status from subscriptions where provider_subscription_id='sub_tie'"))[0].status).toBe("past_due");
  });

  it("skips an older update to a live subscription but takes newer ones", async () => {
    const { apiKey, orgId } = await signup("SeatsCo");
    const base = { kind: "subscription.updated", providerSubscriptionId: "sub_seats", orgId, planId: "scalvs_pro", status: "active",
      periodStart: new Date(Date.now() - 864e5), periodEnd: new Date(Date.now() + 29 * 864e5), cancelAtPeriodEnd: false };
    await webhook({ ...base, quantity: 5, occurredAt: "2026-11-02T00:00:00Z" } as any);
    await webhook({ ...base, quantity: 2, occurredAt: "2026-11-01T00:00:00Z" } as any);
    const seats = async () => (await call("GET", "/v1/me/entitlements", apiKey)).body.products.find((p: any) => p.product === "scalvs").seats;
    expect(await seats()).toBe(5);
    await webhook({ ...base, quantity: 7, occurredAt: "2026-11-03T00:00:00Z" } as any);
    expect(await seats()).toBe(7);
  });

  it("won't switch an org to a kind that can't hold its plan", async () => {
    const { apiKey, orgId } = await signup("TeamCo");
    await webhook({ kind: "subscription.updated", providerSubscriptionId: "sub_team", orgId, planId: "scalvs_team", status: "active", quantity: 3,
      periodStart: null, periodEnd: null, cancelAtPeriodEnd: false } as any);
    const r = await call("POST", "/v1/me/org", apiKey, { kind: "individual" });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe("plan_not_available");
    expect((await call("POST", "/v1/me/org", apiKey, { name: "TeamCo Ltd" })).body).toMatchObject({ name: "TeamCo Ltd", kind: "business" });
    await webhook({ kind: "subscription.updated", providerSubscriptionId: "sub_team", orgId, planId: "scalvs_team", status: "canceled", quantity: 3,
      periodStart: null, periodEnd: null, cancelAtPeriodEnd: false } as any);
    expect((await call("POST", "/v1/me/org", apiKey, { kind: "individual" })).body.kind).toBe("individual");
  });

  it("enforces channels: sales-assisted needs approval, contract plans never self-serve, kinds are respected", async () => {
    const { apiKey, orgId } = await signup("Bank");
    expect((await call("POST", "/v1/subscriptions/checkout", apiKey, { planId: "eidetic_enterprise" })).body.error.code).toBe("approval_required");
    await call("POST", `/v1/admin/orgs/${orgId}/approve`, ADMIN, { products: ["eidetic"] });
    expect((await call("POST", "/v1/subscriptions/checkout", apiKey, { planId: "eidetic_enterprise" })).status).toBe(200);
    expect((await call("POST", `/v1/admin/orgs/${orgId}/unapprove`, ADMIN, { products: ["eidetic"] })).body.approved_products).toEqual([]);
    expect((await call("POST", "/v1/subscriptions/checkout", apiKey, { planId: "eidetic_enterprise" })).body.error.code).toBe("approval_required");
    expect((await call("POST", "/v1/admin/orgs/org_nope/unapprove", ADMIN, { products: ["eidetic"] })).status).toBe(404);
    await call("POST", `/v1/admin/orgs/${orgId}/approve`, ADMIN, { products: ["eidetic"] });
    expect((await call("POST", "/v1/subscriptions/checkout", apiKey, { planId: "odin_suite" })).body.error.code).toBe("plan_not_available");
    const person = await signup("Bob", "individual");
    expect((await call("POST", "/v1/subscriptions/checkout", person.apiKey, { planId: "spectre_starter" })).status).toBe(403);
  });
});

describe("hardware", () => {
  it("takes a deposit, invoices the balance, then fulfils", async () => {
    const { apiKey, orgId } = await signup("Ops");
    const o = await call("POST", "/v1/orders", apiKey, { items: [{ sku: "orbis_kit", quantity: 2 }] });
    expect(o.body).toMatchObject({ totalCents: 499800, dueNowCents: 99960, balanceCents: 399840 });
    await webhook({ kind: "checkout.completed", sessionId: "cs", purpose: "order", ref: o.body.orderId, orgId, amountCents: 99960 } as any);
    expect((await call("GET", "/v1/orders", apiKey)).body[0].status).toBe("deposit_paid");
    expect((await call("POST", `/v1/admin/orders/${o.body.orderId}/fulfil`, ADMIN)).status).toBe(409);

    await call("POST", `/v1/admin/orders/${o.body.orderId}/invoice-balance`, ADMIN);
    await webhook({ kind: "invoice.paid", invoiceId: "in_1", customerId: `cus_${orgId}`, amountCents: 399840, metadata: { order_id: o.body.orderId } } as any);
    expect((await call("POST", `/v1/admin/orders/${o.body.orderId}/fulfil`, ADMIN)).body.status).toBe("fulfilled");
    expect((await call("POST", "/v1/orders", apiKey, { items: [{ sku: "daemon_warden_site", quantity: 1 }] })).body.error.code).toBe("contact_sales");
  });

  it("closes orders, missions and licences whose Checkout expired unpaid", async () => {
    const buyer = await signup("Abandoner");
    const seller = await signup("Waiting", "individual");
    const o = (await call("POST", "/v1/orders", buyer.apiKey, { items: [{ sku: "orbis_kit", quantity: 1 }] })).body;
    const oSession = lastCheckout();
    const m = (await call("POST", "/v1/missions", buyer.apiKey, { product: "hrvst", title: "T", brief: "B", permittedUse: "accessibility_mapping", rewardCents: 500, slots: 1 })).body;
    await call("POST", "/v1/consents", seller.apiKey, { product: "hrvst" });
    const a = (await call("POST", "/v1/marketplace/assets", seller.apiKey, { product: "hrvst", title: "A", permittedUses: ["retail_analytics"], priceCents: 500, contentHash: "sha256:" + "9".repeat(64) })).body;
    const l = (await call("POST", `/v1/marketplace/assets/${a.id}/licence`, buyer.apiKey, { use: "retail_analytics" })).body;
    const sessionOf = async (table: string, id: string) => (await db.query(`select provider_session_id from ${table} where id=$1`, [id]))[0].provider_session_id;

    // An expiry for some other session of the same order (say, an earlier attempt) changes nothing.
    expect((await webhook({ kind: "checkout.expired", sessionId: "cs_other", purpose: "order", ref: o.orderId, orgId: buyer.orgId } as any)).closed).toBe(false);
    for (const [purpose, ref, table] of [["order", o.orderId, "orders"], ["mission", m.missionId, "missions"], ["licence", l.licenceId, "asset_licences"]])
      expect((await webhook({ kind: "checkout.expired", sessionId: await sessionOf(table, ref), purpose, ref, orgId: buyer.orgId } as any)).closed).toBe(true);
    expect(oSession.ref).toBe(o.orderId);

    expect((await call("GET", "/v1/orders", buyer.apiKey)).body[0].status).toBe("cancelled");
    expect((await call("GET", "/v1/missions", buyer.apiKey)).body[0].status).toBe("cancelled");
    expect((await call("GET", "/v1/me/licences", buyer.apiKey)).body).toEqual([]);
    // A paid order is never cancelled by a stray expiry.
    const paid = (await call("POST", "/v1/orders", buyer.apiKey, { items: [{ sku: "orbis_kit", quantity: 1 }] })).body;
    const ps = await sessionOf("orders", paid.orderId);
    await webhook({ kind: "checkout.completed", sessionId: ps, purpose: "order", ref: paid.orderId, orgId: buyer.orgId, amountCents: paid.dueNowCents } as any);
    expect((await webhook({ kind: "checkout.expired", sessionId: ps, purpose: "order", ref: paid.orderId, orgId: buyer.orgId } as any)).closed).toBe(false);
  });
});

describe("data marketplace", () => {
  it("requires consent, splits revenue, holds earnings, delists on withdrawal", async () => {
    const seller = await signup("Seller", "individual");
    const buyer = await signup("Retailer");
    const asset = { product: "hrvst", title: "Shelf gaps, 40 stores", permittedUses: ["retail_analytics"], priceCents: 10000, contentHash: "sha256:" + "f".repeat(64) };
    expect((await call("POST", "/v1/marketplace/assets", seller.apiKey, asset)).body.error.code).toBe("consent_required");
    await call("POST", "/v1/consents", seller.apiKey, { product: "hrvst" });
    const a = await call("POST", "/v1/marketplace/assets", seller.apiKey, asset);
    expect(a.status).toBe(201);

    expect((await call("POST", `/v1/marketplace/assets/${a.body.id}/licence`, buyer.apiKey, { use: "ad_targeting" })).body.error.code).toBe("use_not_permitted");
    const lic = await call("POST", `/v1/marketplace/assets/${a.body.id}/licence`, buyer.apiKey, { use: "retail_analytics" });
    await webhook({ kind: "checkout.completed", sessionId: "cs", purpose: "licence", ref: lic.body.licenceId, orgId: buyer.orgId, amountCents: 10000 } as any);
    expect((await call("GET", "/v1/earnings", seller.apiKey)).body).toEqual({ availableCents: 0, pendingCents: 8500 });

    const w = await call("DELETE", "/v1/consents/hrvst", seller.apiKey);
    expect(w.body.delisted).toBe(1);
    expect((await call("GET", "/v1/marketplace/hrvst/assets", buyer.apiKey)).body).toHaveLength(0);

    const report = await call("GET", "/v1/admin/reports/revenue", ADMIN);
    expect(report.body.marketplace).toMatchObject({ gmv: 10000, licenceTake: 1500 });
  });

  it("runs a funded mission end to end and pays out after the hold", async () => {
    const buyer = await signup("City", "government");
    const seller = await signup("Walker", "individual");
    const m = await call("POST", "/v1/missions", buyer.apiKey, { product: "hrvst", title: "Accessible entrances", brief: "Photograph ramps on Main St",
      permittedUse: "accessibility_mapping", rewardCents: 1500, slots: 2 });
    expect(m.body).toMatchObject({ budgetCents: 3000, feeCents: 600 });
    await webhook({ kind: "checkout.completed", sessionId: "cs", paymentIntentId: "pi_mission", purpose: "mission", ref: m.body.missionId, orgId: buyer.orgId, amountCents: 3600 } as any);

    await call("POST", "/v1/consents", seller.apiKey, { product: "hrvst" });
    const a = await call("POST", "/v1/marketplace/assets", seller.apiKey, { product: "hrvst", title: "Ramp at 12 Main", permittedUses: ["accessibility_mapping"], priceCents: 500, contentHash: "sha256:" + "a".repeat(64) });
    const s = await call("POST", `/v1/missions/${m.body.missionId}/submissions`, seller.apiKey, { assetId: a.body.id });
    expect((await call("POST", `/v1/submissions/${s.body.id}/review`, buyer.apiKey, { accept: true })).body.status).toBe("accepted");

    expect((await call("POST", "/v1/payout-account", seller.apiKey, { method: "token", walletAddress: "x", network: "solana" })).body.error.code).toBe("token_payouts_disabled");
    await call("POST", "/v1/payout-account", seller.apiKey, { method: "bank" });
    expect((await call("POST", "/v1/payouts", seller.apiKey)).body.error.code).toBe("below_minimum");
    await db.query("update earnings_ledger set available_at = now() - interval '1 day'"); // hold period passes
    const p = await call("POST", "/v1/payouts", seller.apiKey);
    expect(p.body).toMatchObject({ amountCents: 1500, status: "sent" });
    expect((await call("GET", "/v1/earnings", seller.apiKey)).body.availableCents).toBe(0);

    const c = await call("POST", `/v1/missions/${m.body.missionId}/cancel`, buyer.apiKey);
    expect(c.body.refundDueCents).toBe(1500 + 300);
    expect(c.body.refundIssued).toBe(true);
    expect(pay.calls.find((x) => x.op === "refund")!.args).toMatchObject({ paymentIntentId: "pi_mission", amountCents: 1800 });
  });

  it("won't let a buyer submit to their own mission", async () => {
    const buyer = await signup("SelfDeal", "business");
    const m = await call("POST", "/v1/missions", buyer.apiKey, { product: "hrvst", title: "Mine", brief: "B",
      permittedUse: "accessibility_mapping", rewardCents: 1000, slots: 1 });
    await webhook({ kind: "checkout.completed", sessionId: "cs", paymentIntentId: "pi_self", purpose: "mission", ref: m.body.missionId, orgId: buyer.orgId, amountCents: 1200 } as any);
    await call("POST", "/v1/consents", buyer.apiKey, { product: "hrvst" });
    const a = await call("POST", "/v1/marketplace/assets", buyer.apiKey, { product: "hrvst", title: "Own", permittedUses: ["accessibility_mapping"], priceCents: 500, contentHash: "sha256:" + "e".repeat(64) });
    const s = await call("POST", `/v1/missions/${m.body.missionId}/submissions`, buyer.apiKey, { assetId: a.body.id });
    expect(s.status).toBe(400);
    expect(s.body.error.code).toBe("own_mission");
  });

  it("won't pay a reward from a mission whose budget was refunded on cancel", async () => {
    const buyer = await signup("Metro", "government");
    const seller = await signup("Lens", "individual");
    const m = await call("POST", "/v1/missions", buyer.apiKey, { product: "hrvst", title: "Bus stops", brief: "Photograph shelters",
      permittedUse: "accessibility_mapping", rewardCents: 1000, slots: 1 });
    await webhook({ kind: "checkout.completed", sessionId: "cs", paymentIntentId: "pi_m2", purpose: "mission", ref: m.body.missionId, orgId: buyer.orgId, amountCents: 1200 } as any);
    await call("POST", "/v1/consents", seller.apiKey, { product: "hrvst" });
    const a = await call("POST", "/v1/marketplace/assets", seller.apiKey, { product: "hrvst", title: "Shelter 4", permittedUses: ["accessibility_mapping"], priceCents: 500, contentHash: "sha256:" + "d".repeat(64) });
    const s = await call("POST", `/v1/missions/${m.body.missionId}/submissions`, seller.apiKey, { assetId: a.body.id });

    const c = await call("POST", `/v1/missions/${m.body.missionId}/cancel`, buyer.apiKey);
    expect(c.body.refundDueCents).toBe(1200);
    const r = await call("POST", `/v1/submissions/${s.body.id}/review`, buyer.apiKey, { accept: true });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe("mission_not_open");
    expect((await call("GET", "/v1/earnings", seller.apiKey)).body).toEqual({ availableCents: 0, pendingCents: 0 });
    // Rejecting is still allowed, so the contributor hears back.
    expect((await call("POST", `/v1/submissions/${s.body.id}/review`, buyer.apiKey, { accept: false })).body.status).toBe("rejected");
  });

  it("does not pay the same earnings twice when recording a successful transfer fails", async () => {
    const seller = await signup("Payee", "individual");
    await call("POST", "/v1/payout-account", seller.apiKey, { method: "bank" });
    await db.query(
      "insert into earnings_ledger (id, org_id, delta_cents, source, ref, available_at) values ($1,$2,$3,'mission',$4, now() - interval '1 day')",
      ["ern_seed", seller.orgId, 5000, "seed"],
    );
    const original = ctx.db.query.bind(ctx.db);
    let tripped = false;
    ctx.db.query = ((sql: string, params?: unknown[]) => {
      if (!tripped && sql.includes("status='sent'")) {
        tripped = true;
        throw new Error("db blip");
      }
      return original(sql, params);
    }) as typeof ctx.db.query;
    const res = await call("POST", "/v1/payouts", seller.apiKey);
    ctx.db.query = original;
    expect(res.status).toBe(500);
    expect(pay.calls.filter((c) => c.op === "transfer")).toHaveLength(1);
    expect((await call("GET", "/v1/earnings", seller.apiKey)).body.availableCents).toBe(0);
    const [row] = await db.query<{ status: string }>("select status from payouts where org_id=$1", [seller.orgId]);
    expect(row.status).toBe("sent");
  });

  it("restores earnings when the bank transfer itself fails", async () => {
    const seller = await signup("Payee", "individual");
    await call("POST", "/v1/payout-account", seller.apiKey, { method: "bank" });
    await db.query(
      "insert into earnings_ledger (id, org_id, delta_cents, source, ref, available_at) values ($1,$2,$3,'mission',$4, now() - interval '1 day')",
      ["ern_seed", seller.orgId, 5000, "seed"],
    );
    pay.transfer = async () => { throw new Error("Your destination account needs to have the transfers capability enabled"); };
    const errors = console.error; console.error = () => {};
    const res = await call("POST", "/v1/payouts", seller.apiKey).finally(() => { console.error = errors; });
    // A refusal is the contributor's to fix (usually unfinished onboarding), so it's a 409, not a 500.
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("payout_failed");
    expect((await call("GET", "/v1/earnings", seller.apiKey)).body.availableCents).toBe(5000);
    const [row] = await db.query<{ status: string }>("select status from payouts where org_id=$1", [seller.orgId]);
    expect(row.status).toBe("failed");
  });
});

describe("contracts, licences, referrals", () => {
  it("restricts ODIN° to verified defense orgs and bills milestones", async () => {
    const corp = await signup("Corp");
    const r = await call("POST", "/v1/admin/engagements", ADMIN, { orgId: corp.orgId, practice: "odin", title: "x", milestones: [{ title: "m", amountCents: 100 }] });
    expect(r.body.error.code).toBe("defense_only");

    const army = await signup("Army", "military");
    await call("POST", `/v1/admin/orgs/${army.orgId}/verify-defense`, ADMIN);
    const e = await call("POST", "/v1/admin/engagements", ADMIN, { orgId: army.orgId, practice: "odin", title: "ODIN° pilot",
      milestones: [{ title: "01 Assessment", amountCents: 25000000 }] });
    expect(e.body.confidential).toBe(true);
    const ms = e.body.milestones[0];
    await call("POST", `/v1/admin/milestones/${ms.id}/invoice`, ADMIN);
    expect(pay.calls.find((c) => c.op === "sendInvoice")!.args.description).not.toContain("ODIN");
    await webhook({ kind: "invoice.paid", invoiceId: "in_m", customerId: `cus_${army.orgId}`, amountCents: 25000000, metadata: { milestone_id: ms.id } } as any);
    expect((await call("GET", "/v1/engagements", army.apiKey)).body[0]).toMatchObject({ status: "completed", milestones: [{ status: "paid" }] });
  });

  it("voids milestones that won't be billed and closes the engagement when nothing is left", async () => {
    const corp = await signup("Scoped");
    const e = (await call("POST", "/v1/admin/engagements", ADMIN, { orgId: corp.orgId, practice: "it_consulting", title: "Rollout",
      milestones: [{ title: "1 Design", amountCents: 100000 }, { title: "2 Build", amountCents: 200000 }, { title: "3 Train", amountCents: 50000 }] })).body;
    const [design, build, train] = e.milestones;
    await call("POST", `/v1/admin/milestones/${design.id}/invoice`, ADMIN);
    expect((await call("POST", `/v1/admin/milestones/${design.id}/void`, ADMIN, { reason: "x" })).body.error.code).toBe("bad_state");
    expect((await call("POST", `/v1/admin/milestones/${build.id}/void`, ADMIN, {})).status).toBe(400); // reason required
    expect((await call("POST", `/v1/admin/milestones/${build.id}/void`, ADMIN, { reason: "Client builds in-house" })).body.status).toBe("active");
    await webhook({ kind: "invoice.paid", invoiceId: "in_d", customerId: `cus_${corp.orgId}`, amountCents: 100000, metadata: { milestone_id: design.id } } as any);
    expect((await call("GET", "/v1/engagements", corp.apiKey)).body[0].status).toBe("active"); // training still to bill
    const done = (await call("POST", `/v1/admin/milestones/${train.id}/void`, ADMIN, { reason: "Dropped" })).body;
    expect(done.status).toBe("completed");
    expect(done.milestones.map((m: any) => m.status)).toEqual(["paid", "void", "void"]);
    expect((await call("GET", "/v1/admin/reports/revenue", ADMIN)).body.services).toEqual({ paid: 100000, outstanding: 0 });

    // Voided while its invoice was being sent: the milestone stays void and the operator is told.
    const e3 = (await call("POST", "/v1/admin/engagements", ADMIN, { orgId: corp.orgId, practice: "training", title: "Race",
      milestones: [{ title: "Only", amountCents: 1000 }, { title: "Other", amountCents: 1000 }] })).body;
    const racing = e3.milestones[0];
    const send = pay.sendInvoice.bind(pay);
    pay.sendInvoice = async (x) => { const out = await send(x); await call("POST", `/v1/admin/milestones/${racing.id}/void`, ADMIN, { reason: "cut" }); return out; };
    const conflict = await call("POST", `/v1/admin/milestones/${racing.id}/invoice`, ADMIN);
    pay.sendInvoice = send;
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe("milestone_changed");
    expect((await db.query("select status from milestones where id=$1", [racing.id]))[0].status).toBe("void");

    // Nothing ever billed: voiding everything cancels it.
    const e2 = (await call("POST", "/v1/admin/engagements", ADMIN, { orgId: corp.orgId, practice: "training", title: "Workshop",
      milestones: [{ title: "Day 1", amountCents: 30000 }] })).body;
    expect((await call("POST", `/v1/admin/milestones/${e2.milestones[0].id}/void`, ADMIN, { reason: "Cancelled" })).body.status).toBe("cancelled");
    const support = (await call("GET", `/v1/admin/orgs/${corp.orgId}`, ADMIN)).body;
    expect(support.engagements.map((x: any) => x.status).sort()).toEqual(["active", "cancelled", "completed"]); // "Race" still has a milestone to bill
    expect(support.orders).toEqual([]);
  });

  it("lets the org fetch its own licence tokens while they are in force", async () => {
    const o = await signup("Racks");
    const other = await signup("Nosy");
    const keep = (await call("POST", "/v1/admin/licences", ADMIN, { orgId: o.orgId, product: "throne", edition: "rack_onprem", seats: 5, days: 30 })).body;
    const gone = (await call("POST", "/v1/admin/licences", ADMIN, { orgId: o.orgId, product: "throne", edition: "rack_onprem", seats: 1, days: 30 })).body;
    await call("DELETE", `/v1/admin/licences/${gone.licenceId}`, ADMIN);
    const old = (await call("POST", "/v1/admin/licences", ADMIN, { orgId: o.orgId, product: "throne", edition: "rack_onprem", seats: 1, days: 1 })).body;
    await db.query("update licence_keys set expires_at = now() - interval '1 day' where id=$1", [old.licenceId]);

    const mine = (await call("GET", "/v1/me/licence-keys", o.apiKey)).body;
    const byId = Object.fromEntries(mine.map((k: any) => [k.id, k]));
    expect(byId[keep.licenceId]).toMatchObject({ status: "active", seats: 5, token: keep.token });
    expect(byId[gone.licenceId].status).toBe("revoked");
    expect(byId[gone.licenceId].token).toBeUndefined();
    expect(byId[old.licenceId]).toMatchObject({ status: "expired" });
    expect(byId[old.licenceId].token).toBeUndefined();
    expect((await call("POST", "/v1/licences/verify", undefined, { token: byId[keep.licenceId].token })).body.valid).toBe(true);
    expect((await call("GET", "/v1/me/licence-keys", other.apiKey)).body).toEqual([]);
    expect((await call("GET", `/v1/admin/orgs/${o.orgId}/licences`, ADMIN)).body).toHaveLength(3);
    expect((await call("GET", `/v1/admin/orgs/${o.orgId}/licences`, o.apiKey)).status).toBe(401);
  });

  it("issues verifiable licences and detects tampering and revocation", async () => {
    const o = await signup("DC");
    const l = await call("POST", "/v1/admin/licences", ADMIN, { orgId: o.orgId, product: "throne", edition: "rack_onprem", seats: 50, days: 365 });
    expect((await call("POST", "/v1/licences/verify", undefined, { token: l.body.token })).body.valid).toBe(true);
    const tampered = l.body.token.replace(/^./, (c: string) => (c === "e" ? "f" : "e"));
    expect((await call("POST", "/v1/licences/verify", undefined, { token: tampered })).body.valid).toBe(false);
    await call("DELETE", `/v1/admin/licences/${l.body.licenceId}`, ADMIN);
    expect((await call("POST", "/v1/licences/verify", undefined, { token: l.body.token })).body.reason).toBe("revoked");
  });

  it("pays referral commission on referred invoices", async () => {
    const partner = await signup("Partner");
    await call("POST", "/v1/referral-codes", partner.apiKey, { code: "veil-launch" });
    const referred = await signup("NewCo", "business", "VEIL-LAUNCH");
    await call("POST", "/v1/billing/portal", referred.apiKey); // creates the customer
    await webhook({ kind: "invoice.paid", invoiceId: "in_r", customerId: `cus_${referred.orgId}`, amountCents: 9900, metadata: {} } as any);
    expect((await call("GET", "/v1/earnings", partner.apiKey)).body.pendingCents).toBe(1980);

    // The code works however it is typed at signup.
    const lower = await signup("LowerCo", "business", " veil-launch ");
    await call("POST", "/v1/billing/portal", lower.apiKey);
    await webhook({ kind: "invoice.paid", invoiceId: "in_r2", customerId: `cus_${lower.orgId}`, amountCents: 10000, metadata: {} } as any);
    expect((await call("GET", "/v1/earnings", partner.apiKey)).body.pendingCents).toBe(3980);
  });
});

describe("refunds and disputes", () => {
  it("takes a refunded milestone invoice out of paid revenue, only when refunded in full", async () => {
    const corp = await signup("Refundee");
    const e = (await call("POST", "/v1/admin/engagements", ADMIN, { orgId: corp.orgId, practice: "it_consulting", title: "Audit",
      milestones: [{ title: "Report", amountCents: 80000 }] })).body;
    const ms = e.milestones[0];
    const inv = (await call("POST", `/v1/admin/milestones/${ms.id}/invoice`, ADMIN)).body;
    await webhook({ kind: "invoice.paid", invoiceId: inv.id, customerId: `cus_${corp.orgId}`, amountCents: 80000, metadata: { milestone_id: ms.id } } as any);
    const paid = async () => (await call("GET", "/v1/admin/reports/revenue", ADMIN)).body.services.paid;
    expect(await paid()).toBe(80000);

    const invoice = { id: inv.id, paidCents: 80000 };
    const partial = await webhook({ kind: "charge.refunded", paymentIntentId: "pi_inv", amountCents: 30000, invoice } as any);
    expect(partial.invoice).toMatchObject({ milestoneId: ms.id, full: false, statusChanged: false });
    expect(await paid()).toBe(80000);
    const full = await webhook({ kind: "charge.refunded", paymentIntentId: "pi_inv", amountCents: 80000, invoice } as any);
    expect(full.invoice).toMatchObject({ milestoneId: ms.id, full: true, statusChanged: true });
    expect(await paid()).toBe(0);
    expect((await call("GET", "/v1/engagements", corp.apiKey)).body[0].milestones[0].status).toBe("refunded");
    // An invoice that isn't ours is left alone.
    expect((await webhook({ kind: "charge.refunded", paymentIntentId: "pi_x", amountCents: 100, invoice: { id: "in_other", paidCents: 100 } } as any)).invoice).toBeUndefined();
  });

  it("counts a partial refund and a later lost dispute together on a milestone invoice", async () => {
    const corp = await signup("TwoStep");
    const e = (await call("POST", "/v1/admin/engagements", ADMIN, { orgId: corp.orgId, practice: "training", title: "Course",
      milestones: [{ title: "All", amountCents: 10000 }] })).body;
    const ms = e.milestones[0];
    const inv = (await call("POST", `/v1/admin/milestones/${ms.id}/invoice`, ADMIN)).body;
    await webhook({ kind: "invoice.paid", invoiceId: inv.id, customerId: `cus_${corp.orgId}`, amountCents: 10000, metadata: { milestone_id: ms.id } } as any);
    const invoice = { id: inv.id, paidCents: 10000 };
    expect((await webhook({ kind: "charge.refunded", paymentIntentId: "pi_2s", amountCents: 3000, invoice } as any)).invoice).toMatchObject({ refundedCents: 3000, full: false });
    expect((await webhook({ kind: "dispute.lost", paymentIntentId: "pi_2s", amountCents: 7000, invoice } as any)).invoice)
      .toMatchObject({ refundedCents: 10000, full: true, statusChanged: true });
    expect((await call("GET", "/v1/engagements", corp.apiKey)).body[0].milestones[0]).toMatchObject({ status: "refunded", refunded_cents: 10000 });
    expect((await call("GET", "/v1/admin/reports/revenue", ADMIN)).body.refunds).toEqual({ checkout: 0, invoices: 10000 });
  });

  it("marks a late-overage invoice refunded when its charge is lost in a dispute", async () => {
    const { orgId } = await signup("Disputer");
    await db.query(`insert into usage_events (id, org_id, meter, quantity, billed_as, cost_cents, idempotency_key, occurred_at)
      values ('use_d',$1,'scalvs_agent_task',300,'overage',600,'d', now() - interval '40 days')`, [orgId]);
    const run = (await call("POST", "/v1/admin/usage/invoice-expired", ADMIN)).body;
    const { id, providerInvoiceId } = run.invoices[0];
    await webhook({ kind: "invoice.paid", invoiceId: providerInvoiceId, customerId: `cus_${orgId}`, amountCents: 600, metadata: { overage_invoice_id: id } } as any);
    const lost = await webhook({ kind: "dispute.lost", paymentIntentId: "pi_ovd", amountCents: 600, invoice: { id: providerInvoiceId, paidCents: 600 } } as any);
    expect(lost.invoice).toMatchObject({ overageInvoiceId: id, full: true, statusChanged: true });
    expect((await db.query("select status from overage_invoices where id=$1", [id]))[0].status).toBe("refunded");
  });

  it("reverses the contributor share and ends the licence on a full refund, exactly once", async () => {
    const seller = await signup("S", "individual");
    const buyer = await signup("B");
    await call("POST", "/v1/consents", seller.apiKey, { product: "hrvst" });
    const a = await call("POST", "/v1/marketplace/assets", seller.apiKey, { product: "hrvst", title: "t", permittedUses: ["research"], priceCents: 10000, contentHash: "sha256:" + "b".repeat(64) });
    const lic = await call("POST", `/v1/marketplace/assets/${a.body.id}/licence`, buyer.apiKey, { use: "research" });
    await webhook({ kind: "checkout.completed", sessionId: "cs", paymentIntentId: "pi_l", purpose: "licence", ref: lic.body.licenceId, orgId: buyer.orgId, amountCents: 10000 } as any);

    const r = await webhook({ kind: "charge.refunded", eventId: "evt_ref1", paymentIntentId: "pi_l", amountCents: 10000 } as any);
    expect(r.refund).toMatchObject({ applied: true, contributorReversedCents: 8500, full: true });
    expect((await webhook({ kind: "charge.refunded", eventId: "evt_ref1", paymentIntentId: "pi_l", amountCents: 10000 } as any)).duplicate).toBe(true);
    expect((await webhook({ kind: "charge.refunded", paymentIntentId: "pi_l", amountCents: 10000 } as any)).refund.applied).toBe(false);

    const e = (await call("GET", "/v1/earnings", seller.apiKey)).body;
    expect(e.availableCents + e.pendingCents).toBe(0); // the held 7,000 is cancelled out by the reversal
    const report = await call("GET", "/v1/admin/reports/revenue", ADMIN);
    expect(report.body.marketplace.gmv).toBe(0);
  });

  it("claws back credits pro rata on a partial refund, blocking paid usage when negative", async () => {
    const { apiKey, orgId } = await signup("C", "individual");
    await webhook({ kind: "checkout.completed", sessionId: "cs_c", paymentIntentId: "pi_c", purpose: "credits", ref: "credits_100", orgId, amountCents: 10000 } as any);
    expect((await call("GET", "/v1/me/entitlements", apiKey)).body.credits_cents).toBe(10500);
    await webhook({ kind: "charge.refunded", paymentIntentId: "pi_c", amountCents: 5000 } as any);
    expect((await call("GET", "/v1/me/entitlements", apiKey)).body.credits_cents).toBe(5250);
    await webhook({ kind: "charge.refunded", paymentIntentId: "pi_c", amountCents: 10000 } as any);
    expect((await call("GET", "/v1/me/entitlements", apiKey)).body.credits_cents).toBe(0);
  });

  it("marks an order refunded when a chargeback is lost", async () => {
    const { apiKey, orgId } = await signup("D");
    const o = await call("POST", "/v1/orders", apiKey, { items: [{ sku: "eon_wearable", quantity: 1 }] });
    await webhook({ kind: "checkout.completed", sessionId: "cs", paymentIntentId: "pi_o", purpose: "order", ref: o.body.orderId, orgId, amountCents: o.body.dueNowCents } as any);
    await webhook({ kind: "dispute.lost", paymentIntentId: "pi_o", amountCents: o.body.dueNowCents } as any);
    expect((await call("GET", "/v1/orders", apiKey)).body[0].status).toBe("refunded");
  });
});

describe("app return URLs and CORS", () => {
  it("sends Checkout back to an allow-listed product URL", async () => {
    const { apiKey } = await signup("Ret");
    const co = await call("POST", "/v1/subscriptions/checkout", apiKey, { planId: "scalvs_pro", returnUrl: "https://scalvs.app/account?tab=plan#x" });
    expect(co.status).toBe(200);
    expect(lastCheckout().successUrl).toBe("https://scalvs.app/account?tab=plan&billing=success&session_id={CHECKOUT_SESSION_ID}");
    expect(lastCheckout().cancelUrl).toBe("https://scalvs.app/account?tab=plan&billing=cancelled");

    await call("POST", "/v1/credits/checkout", apiKey, { packId: "credits_25", returnUrl: "https://www.rchtch.app/" });
    expect(lastCheckout().successUrl).toBe("https://www.rchtch.app/?billing=success&session_id={CHECKOUT_SESSION_ID}");

    await call("POST", "/v1/billing/portal", apiKey, { returnUrl: "https://rchtch.app/settings" });
    expect([...pay.calls].reverse().find((c) => c.op === "billingPortal")!.args.returnUrl).toBe("https://rchtch.app/settings");
  });

  it("falls back to the API's own pages and rejects foreign or insecure return URLs", async () => {
    const { apiKey } = await signup("Ret2");
    await call("POST", "/v1/credits/checkout", apiKey, { packId: "credits_25" });
    expect(lastCheckout().successUrl).toBe("https://infinitum.test/billing/success?session_id={CHECKOUT_SESSION_ID}");
    for (const returnUrl of ["https://evil.example/", "http://scalvs.app/", "https://scalvs.app.evil.example/", "https://u:p@scalvs.app/", "nope"]) {
      const r = await call("POST", "/v1/subscriptions/checkout", apiKey, { planId: "scalvs_pro", returnUrl });
      expect(r.status, returnUrl).toBe(400);
    }
    const page = await app.request("/billing/success");
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Payment complete");
  });

  it("returns orders, licences, missions and payout onboarding to the app, or to pages this API serves", async () => {
    const buyer = await signup("RetBuyer");
    const seller = await signup("RetSeller", "individual");
    const back = "https://rchtch.app/shop";
    await call("POST", "/v1/orders", buyer.apiKey, { items: [{ sku: "eon_wearable", quantity: 1 }], returnUrl: back });
    expect(lastCheckout().successUrl).toBe("https://rchtch.app/shop?billing=success&session_id={CHECKOUT_SESSION_ID}");
    await call("POST", "/v1/orders", buyer.apiKey, { items: [{ sku: "eon_wearable", quantity: 1 }] });
    expect(lastCheckout()).toMatchObject({ successUrl: "https://infinitum.test/billing/success?session_id={CHECKOUT_SESSION_ID}",
      cancelUrl: "https://infinitum.test/billing/cancelled" });

    await call("POST", "/v1/consents", seller.apiKey, { product: "hrvst" });
    const a = await call("POST", "/v1/marketplace/assets", seller.apiKey, { product: "hrvst", title: "Aisles", permittedUses: ["retail_analytics"], priceCents: 1000, contentHash: "sha256:" + "b".repeat(64) });
    await call("POST", `/v1/marketplace/assets/${a.body.id}/licence`, buyer.apiKey, { use: "retail_analytics", returnUrl: back });
    expect(lastCheckout().cancelUrl).toBe("https://rchtch.app/shop?billing=cancelled");
    await call("POST", "/v1/missions", buyer.apiKey, { product: "hrvst", title: "T", brief: "B", permittedUse: "retail_analytics", rewardCents: 500, slots: 1, returnUrl: back });
    expect(lastCheckout().successUrl).toContain("https://rchtch.app/shop?billing=success");

    await call("POST", "/v1/payout-account", seller.apiKey, { method: "bank" });
    const onboard = () => [...pay.calls].reverse().find((c) => c.op === "connectOnboarding")!.args.returnUrl;
    expect(onboard()).toBe("https://infinitum.test/billing/payouts");
    expect((await app.request("/billing/payouts")).status).toBe(200);
    await call("POST", "/v1/payout-account", seller.apiKey, { method: "bank", returnUrl: "https://rchtch.app/earnings" });
    expect(onboard()).toBe("https://rchtch.app/earnings");

    // A foreign return URL is refused before anything is created.
    const before = (await call("GET", "/v1/orders", buyer.apiKey)).body.length;
    const bad = await call("POST", "/v1/orders", buyer.apiKey, { items: [{ sku: "eon_wearable", quantity: 1 }], returnUrl: "https://evil.example/" });
    expect(bad.status).toBe(400);
    expect((await call("GET", "/v1/orders", buyer.apiKey)).body.length).toBe(before);
    expect((await call("POST", `/v1/marketplace/assets/${a.body.id}/licence`, buyer.apiKey, { use: "retail_analytics", returnUrl: "http://rchtch.app/" })).status).toBe(400);
    expect((await call("POST", "/v1/payout-account", seller.apiKey, { method: "bank", returnUrl: "https://evil.example/" })).status).toBe(400);
  });

  it("grants CORS only to allow-listed origins and never on admin routes", async () => {
    const pre = (path: string, origin: string) => app.request(path, { method: "OPTIONS",
      headers: { origin, "access-control-request-method": "POST" } });
    expect((await pre("/v1/subscriptions/checkout", "https://scalvs.app")).headers.get("access-control-allow-origin")).toBe("https://scalvs.app");
    expect((await pre("/v1/subscriptions/checkout", "https://evil.example")).headers.get("access-control-allow-origin")).toBeNull();
    expect((await pre("/v1/admin/reports/revenue", "https://scalvs.app")).headers.get("access-control-allow-origin")).toBeNull();
  });

  it("allow-lists METATRON¹⁰⁰ at mttrn.app in the deployed RETURN_HOSTS", async () => {
    const vars = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8").match(/"RETURN_HOSTS":\s*"([^"]+)"/);
    const returnHosts = vars![1].split(",");
    expect(returnHosts).toContain("mttrn.app");
    const mttrn = createApp({ ...ctx, config: { ...ctx.config, returnHosts } });
    const pre = await mttrn.request("/v1/subscriptions/checkout", { method: "OPTIONS",
      headers: { origin: "https://mttrn.app", "access-control-request-method": "POST" } });
    expect(pre.headers.get("access-control-allow-origin")).toBe("https://mttrn.app");
  });
});

describe("cron flush route", () => {
  it("needs the exact cron secret", async () => {
    const prev = process.env.CRON_SECRET;
    try {
      delete process.env.CRON_SECRET;
      expect((await call("GET", "/cron/flush-usage", "")).status).toBe(401);
      process.env.CRON_SECRET = "cron-secret-value";
      expect((await call("GET", "/cron/flush-usage", "cron-secret-valuX")).status).toBe(401);
      expect((await call("GET", "/cron/flush-usage", "cron")).status).toBe(401);
      const ok = await call("GET", "/cron/flush-usage", "cron-secret-value");
      expect(ok).toMatchObject({ status: 200, body: { pending: 0, sent: 0 } });
      expect((await call("GET", "/cron/run", "cron")).status).toBe(401);
      const all = await call("GET", "/cron/run", "cron-secret-value");
      expect(all.status).toBe(200);
      expect(Object.keys(all.body)).toEqual(["flush-usage", "retry-payouts", "automatic-refunds"]);
      expect(all.body["retry-payouts"]).toMatchObject({ retried: 0 });
      // A failing job turns the whole run into a 500, with every job's result still in the body.
      const query = db.query.bind(db);
      db.query = (async (q: string, p?: unknown[]) => { if (q.includes("from payouts p")) throw new Error("db down"); return query(q, p); }) as any;
      const errors = console.error; console.error = () => {};
      const broken = await call("GET", "/cron/run", "cron-secret-value").finally(() => { db.query = query; console.error = errors; });
      expect(broken.status).toBe(500);
      expect(broken.body["retry-payouts"]).toEqual({ error: "db down" });
      expect(broken.body["flush-usage"]).toMatchObject({ pending: 0 });
    } finally {
      if (prev === undefined) delete process.env.CRON_SECRET; else process.env.CRON_SECRET = prev;
    }
  });
});
