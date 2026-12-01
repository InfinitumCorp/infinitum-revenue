/**
 * The same flows on real Postgres through postgres.js (the production adapter), not PGlite.
 * Opt-in: set TEST_DATABASE_URL to a scratch database. The `infinitum_revenue` schema in it is
 * dropped and recreated, so never point this at Supabase.
 *
 *   TEST_DATABASE_URL=postgres://rev:rev@127.0.0.1:5432/rev npx vitest run test/postgres.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { DB_SCHEMA, migrate, postgresDb, type Db } from "../src/db.js";
import { FakePayments } from "../src/payments.js";
import type { Ctx } from "../src/context.js";
import { orgForCid } from "../src/services/billing.js";

const url = process.env.TEST_DATABASE_URL;
const ADMIN = "p".repeat(40);

// Node pool, and the Worker's single per-request connection.
describe.skipIf(!url).each([{ perRequest: false }, { perRequest: true }])("on real Postgres (postgres.js, %o)", ({ perRequest }) => {
  let db: Db, app: ReturnType<typeof createApp>, evt = 0;

  beforeAll(async () => {
    if (/supabase/i.test(url!)) throw new Error("TEST_DATABASE_URL must be a scratch database, not Supabase");
    const admin = await postgresDb(url!);
    await admin.exec(`drop schema if exists ${DB_SCHEMA} cascade; create schema ${DB_SCHEMA}`);
    await admin.close?.();
    db = await postgresDb(url!, { perRequest });
    await migrate(db);
    const ctx: Ctx = { db, pay: new FakePayments(), config: { publicUrl: "https://infinitum.test", returnHosts: ["scalvs.app"], adminApiKey: ADMIN, tokenPayoutsEnabled: false } };
    app = createApp(ctx);
  });
  afterAll(async () => { await db?.close?.(); });

  const call = async (method: string, path: string, key?: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await app.request(path, { method, headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: (await res.json().catch(() => null)) as any };
  };
  const webhook = (e: Record<string, unknown>) => call("POST", "/v1/webhooks/payments", undefined, { eventId: `evt_pg_${++evt}`, ...e }, { "stripe-signature": "test" });

  it("signs up, subscribes, meters usage and reports entitlements", async () => {
    const su = await call("POST", "/v1/signup", undefined, { name: "PG Co", kind: "business" });
    expect(su.status).toBe(201);
    const { apiKey, orgId } = su.body;
    await webhook({ kind: "subscription.updated", providerSubscriptionId: "sub_pg", orgId, planId: "scalvs_pro", status: "active", quantity: 1,
      periodStart: new Date(Date.now() - 86400_000).toISOString(), periodEnd: new Date(Date.now() + 29 * 86400_000).toISOString(), cancelAtPeriodEnd: false });
    for (const k of ["a", "b", "a"]) expect((await call("POST", "/v1/usage", apiKey, { meter: "scalvs_agent_task", quantity: 1500, idempotencyKey: k })).status).toBe(200);

    const ent = (await call("GET", "/v1/me/entitlements", apiKey)).body;
    const scalvs = ent.products.find((p: any) => p.product === "scalvs");
    expect(scalvs).toMatchObject({ plan: "scalvs_pro", status: "active", meters: { scalvs_agent_task: { included: 2000, used: 3000 } } });
    expect(ent.products.find((p: any) => p.product === "cumulus")).toMatchObject({ status: "bundled" });
  });

  it("buys and spends credits, refunds them, and approves products with text[] params", async () => {
    const { apiKey, orgId } = (await call("POST", "/v1/signup", undefined, { name: "Credits Co" })).body;
    await call("POST", "/v1/credits/checkout", apiKey, { packId: "credits_25", returnUrl: "https://scalvs.app/" });
    await webhook({ kind: "checkout.completed", sessionId: "cs_pg", paymentIntentId: "pi_pg", purpose: "credits", ref: "credits_25", orgId, amountCents: 2500 });
    expect((await call("GET", "/v1/me/entitlements", apiKey)).body.credits_cents).toBe(2500);
    await webhook({ kind: "charge.refunded", paymentIntentId: "pi_pg", amountCents: 1000 });
    expect((await call("GET", "/v1/me/entitlements", apiKey)).body.credits_cents).toBe(1500);

    const ok = await call("POST", `/v1/admin/orgs/${orgId}/approve`, ADMIN, { products: ["eidetic", "scalvs", "eidetic"] });
    expect(ok.body.approved_products.sort()).toEqual(["eidetic", "scalvs"]);
    expect((await call("GET", "/v1/admin/reports/revenue", ADMIN)).body.liabilities.unspentPrepaidCredits).toBeGreaterThanOrEqual(1500);
  });

  it("runs the marketplace and payouts", async () => {
    const seller = (await call("POST", "/v1/signup", undefined, { name: "Seller", kind: "individual" })).body;
    const buyer = (await call("POST", "/v1/signup", undefined, { name: "Buyer" })).body;
    await call("POST", "/v1/consents", seller.apiKey, { product: "hrvst" });
    const a = await call("POST", "/v1/marketplace/assets", seller.apiKey, { product: "hrvst", title: "Aisles", permittedUses: ["retail_analytics"],
      priceCents: 10000, contentHash: "sha256:" + "c".repeat(64) });
    expect(a.status).toBe(201);
    expect((await call("GET", "/v1/marketplace/hrvst/assets", buyer.apiKey)).body.map((x: any) => x.id)).toContain(a.body.id);
    const lic = await call("POST", `/v1/marketplace/assets/${a.body.id}/licence`, buyer.apiKey, { use: "retail_analytics" });
    await webhook({ kind: "checkout.completed", sessionId: "cs_l", paymentIntentId: "pi_l", purpose: "licence", ref: lic.body.licenceId, orgId: buyer.orgId, amountCents: 10000 });
    expect((await call("GET", "/v1/earnings", seller.apiKey)).body).toEqual({ availableCents: 0, pendingCents: 8500 });
    expect((await call("DELETE", "/v1/consents/hrvst", seller.apiKey)).body.delisted).toBe(1);
  });

  it("holds up under concurrent requests: one payout, no allowance overspend, one credit topup", async () => {
    const seller = (await call("POST", "/v1/signup", undefined, { name: "Racer", kind: "individual" })).body;
    await db.query("insert into earnings_ledger (id, org_id, delta_cents, source, ref, available_at) values ('ern_race',$1,5000,'licence','race', now() - interval '1 day')", [seller.orgId]);
    await call("POST", "/v1/payout-account", seller.apiKey, { method: "bank" });
    const payouts = await Promise.all(Array.from({ length: 6 }, () => call("POST", "/v1/payouts", seller.apiKey)));
    expect(payouts.filter((p) => p.status === 200)).toHaveLength(1);
    expect((await call("GET", "/v1/earnings", seller.apiKey)).body.availableCents).toBe(0);

    // Free tier, no credits: exactly the allowance is accepted, the rest gets 402.
    const user = (await call("POST", "/v1/signup", undefined, { name: "Burst" })).body;
    const uses = await Promise.all(Array.from({ length: 12 }, (_, i) =>
      call("POST", "/v1/usage", user.apiKey, { meter: "scalvs_agent_task", quantity: 10, idempotencyKey: `burst-${i}` })));
    expect(uses.filter((u) => u.status === 200)).toHaveLength(10); // scalvs_free includes 100
    expect(uses.filter((u) => u.status === 402)).toHaveLength(2);

    // The same Stripe event delivered concurrently is applied once.
    const id = `evt_pg_dupe_${perRequest}`;
    const e = { eventId: id, kind: "checkout.completed", sessionId: `cs_d_${perRequest}`, paymentIntentId: `pi_d_${perRequest}`, purpose: "credits", ref: "credits_25", orgId: user.orgId, amountCents: 2500 };
    await Promise.all(Array.from({ length: 4 }, () => call("POST", "/v1/webhooks/payments", undefined, e, { "stripe-signature": "test" })));
    expect((await call("GET", "/v1/me/entitlements", user.apiKey)).body.credits_cents).toBe(2500);
  });

  it("creates one billing org when a new Cumulus ID's first calls arrive together", async () => {
    const ctx = { db, pay: new FakePayments(), config: { publicUrl: "https://infinitum.test", adminApiKey: ADMIN, tokenPayoutsEnabled: false } };
    const sub = `cid-race-${perRequest}`;
    const orgs = await Promise.all(Array.from({ length: 5 }, () => orgForCid(ctx, { sub, name: "First Visit" })));
    expect(new Set(orgs.map((o) => o.id)).size).toBe(1);
    expect((await db.query("select count(*)::int as n from cid_links where subject=$1", [sub]))[0].n).toBe(1);
  });

  it("manages API keys, pages history by cursor and serialises key changes", async () => {
    const o = (await call("POST", "/v1/signup", undefined, { name: "Keys Co" })).body;
    for (let i = 0; i < 5; i++) await call("POST", `/v1/admin/orgs/${o.orgId}/credits`, ADMIN, { amountCents: 10 + i, reason: "promo", ref: `pg-${perRequest}-${i}` });
    // Microsecond timestamps shared by several rows: no row may be lost between pages.
    await db.query("update credit_ledger set created_at = '2026-11-01T00:00:00.654321Z' where org_id=$1 and delta_cents in (11,12,13)", [o.orgId]);
    const seen: number[] = [];
    let cursor: string | null = null;
    do {
      const r: any = (await call("GET", `/v1/credits?limit=2${cursor ? `&cursor=${cursor}` : ""}`, o.apiKey)).body;
      seen.push(...r.data.map((x: any) => x.delta_cents));
      cursor = r.nextCursor;
    } while (cursor);
    expect(seen.sort()).toEqual([10, 11, 12, 13, 14]);

    // Two admin keys revoked at once: one must survive.
    const second = (await call("POST", "/v1/api-keys", o.apiKey, { role: "admin" })).body;
    const keys = (await call("GET", "/v1/api-keys", o.apiKey)).body;
    const r = await Promise.all(keys.map((k: any) => call("DELETE", `/v1/api-keys/${k.id}`, k.id === second.id ? o.apiKey : second.apiKey)));
    expect(r.map((x) => x.status).sort()).toEqual([200, 409]);
  });

  it("invoices expired overage once under concurrent calls", async () => {
    const o = (await call("POST", "/v1/signup", undefined, { name: "Late Usage" })).body;
    await db.query(`insert into usage_events (id, org_id, meter, quantity, billed_as, cost_cents, idempotency_key, occurred_at)
      values ($2,$1,'scalvs_agent_task',100,'overage',200,'late', now() - interval '40 days')`, [o.orgId, `use_late_${perRequest}`]);
    const r = await Promise.all(Array.from({ length: 4 }, () => call("POST", `/v1/admin/orgs/${o.orgId}/usage/expired/invoice`, ADMIN)));
    expect(r.map((x) => x.status).sort()).toEqual([200, 409, 409, 409]);
  });

  it("registers Genesis Drop wallets", async () => {
    const wallet = perRequest ? "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin" : "4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T";
    const r = await call("POST", "/v1/drop/registrations", undefined, { wallet, picks: ["FIRM", "VEIL"] });
    if (r.status === 409) return; // registration has closed
    expect(r.status).toBe(201);
    expect((await call("GET", `/v1/drop/wallets/${wallet}`)).body).toMatchObject({ position: 1, picks: ["FIRM", "VEIL"] });
  });
});
