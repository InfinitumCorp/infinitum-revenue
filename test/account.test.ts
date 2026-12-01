import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { migrate, pgliteDb, type Db } from "../src/db.js";
import { FakePayments } from "../src/payments.js";
import type { Ctx } from "../src/context.js";

const ADMIN = "a".repeat(40);
let db: Db, app: ReturnType<typeof createApp>;

beforeEach(async () => {
  db = await pgliteDb();
  await migrate(db);
  const ctx: Ctx = { db, pay: new FakePayments(), config: { publicUrl: "https://infinitum.test", returnHosts: ["scalvs.app"], adminApiKey: ADMIN, tokenPayoutsEnabled: true } };
  app = createApp(ctx);
});

const call = async (method: string, path: string, key?: string, body?: unknown, headers: Record<string, string> = {}) => {
  const res = await app.request(path, { method, headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: (await res.json().catch(() => null)) as any, headers: res.headers };
};
const signup = async (name = "Acme", kind = "business") => (await call("POST", "/v1/signup", undefined, { name, kind })).body as { orgId: string; apiKey: string };

describe("API keys", () => {
  it("creates, lists and revokes keys; the secret is shown once", async () => {
    const o = await signup();
    const list0 = (await call("GET", "/v1/api-keys", o.apiKey)).body;
    expect(list0).toHaveLength(1);
    expect(list0[0]).toMatchObject({ name: "Default", role: "admin", prefix: o.apiKey.slice(0, 9), revoked_at: null });
    expect(JSON.stringify(list0)).not.toContain(o.apiKey);
    expect(list0[0].key_hash).toBeUndefined();

    const made = await call("POST", "/v1/api-keys", o.apiKey, { name: "CI" });
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ name: "CI", role: "member" });
    expect(made.body.apiKey).toMatch(/^ik_/);
    expect(made.body.prefix).toBe(made.body.apiKey.slice(0, 9));

    // The new key works, then stops working once revoked.
    expect((await call("GET", "/v1/me/entitlements", made.body.apiKey)).status).toBe(200);
    expect((await call("DELETE", `/v1/api-keys/${made.body.id}`, o.apiKey)).body).toEqual({ id: made.body.id, revoked: true });
    expect((await call("DELETE", `/v1/api-keys/${made.body.id}`, o.apiKey)).body).toEqual({ id: made.body.id, revoked: true });
    expect((await call("GET", "/v1/me/entitlements", made.body.apiKey)).status).toBe(401);

    const list1 = (await call("GET", "/v1/api-keys", o.apiKey)).body;
    expect(list1.map((k: any) => k.name)).toEqual(["Default", "CI"]); // active first
    expect(list1[1].revoked_at).not.toBeNull();

    const trail = (await call("GET", `/v1/admin/orgs/${o.orgId}/audit`, ADMIN)).body.data.map((r: any) => r.action);
    expect(trail).toEqual(expect.arrayContaining(["api_key.created", "api_key.revoked", "org.created"]));
  });

  it("keeps member keys out of account management", async () => {
    const o = await signup();
    const member = (await call("POST", "/v1/api-keys", o.apiKey, { role: "member" })).body.apiKey;
    expect((await call("GET", "/v1/me/entitlements", member)).status).toBe(200);
    expect((await call("GET", "/v1/credits", member)).status).toBe(200);
    for (const [m, p, b] of [["GET", "/v1/api-keys"], ["POST", "/v1/api-keys", {}], ["POST", "/v1/me/org", { name: "x" }],
      ["POST", "/v1/payouts"], ["POST", "/v1/payout-account", { method: "bank" }], ["POST", "/v1/referral-codes", { code: "ABCDEF" }]] as const) {
      const r = await call(m, p, member, b);
      expect(r.status, `${m} ${p}`).toBe(403);
      expect(r.body.error.code).toBe("admin_key_required");
    }
    const keys = (await call("GET", "/v1/api-keys", o.apiKey)).body;
    expect((await call("DELETE", `/v1/api-keys/${keys[0].id}`, member)).status).toBe(403);
  });

  it("never revokes an org's last admin key, and can't touch another org's keys", async () => {
    const o = await signup(), other = await signup("Other");
    const [only] = (await call("GET", "/v1/api-keys", o.apiKey)).body;
    const r = await call("DELETE", `/v1/api-keys/${only.id}`, o.apiKey);
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe("last_admin_key");

    const second = (await call("POST", "/v1/api-keys", o.apiKey, { name: "rotate", role: "admin" })).body;
    expect((await call("DELETE", `/v1/api-keys/${only.id}`, second.apiKey)).status).toBe(200);
    expect((await call("GET", "/v1/me/entitlements", o.apiKey)).status).toBe(401);

    expect((await call("DELETE", `/v1/api-keys/${second.id}`, other.apiKey)).status).toBe(404);
    expect((await call("GET", "/v1/me/entitlements", second.apiKey)).status).toBe(200);
  });

  it("caps active keys per org", async () => {
    const o = await signup();
    for (let i = 1; i < 25; i++) expect((await call("POST", "/v1/api-keys", o.apiKey, {})).status).toBe(201);
    const r = await call("POST", "/v1/api-keys", o.apiKey, {});
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe("too_many_keys");
  });

  it("allows DELETE from product origins", async () => {
    const r = await app.request("/v1/api-keys/key_x", { method: "OPTIONS", headers: { origin: "https://scalvs.app", "access-control-request-method": "DELETE" } });
    expect(r.headers.get("access-control-allow-methods")).toContain("DELETE");
  });
});

describe("history", () => {
  it("pages the credit ledger newest first with a cursor", async () => {
    const o = await signup();
    for (let i = 0; i < 5; i++)
      expect((await call("POST", `/v1/admin/orgs/${o.orgId}/credits`, ADMIN, { amountCents: 100 + i, reason: "promo", ref: `p${i}` })).status).toBe(201);
    // Same timestamp for several rows must not drop any of them across pages.
    await db.query("update credit_ledger set created_at = '2026-11-01T00:00:00.123456Z' where org_id=$1 and ref in ('p1','p2','p3')", [o.orgId]);

    const seen: number[] = [];
    let cursor: string | null = null, pages = 0;
    do {
      const r: any = (await call("GET", `/v1/credits?limit=2${cursor ? `&cursor=${cursor}` : ""}`, o.apiKey)).body;
      expect(r.balanceCents).toBe(510);
      seen.push(...r.data.map((x: any) => x.delta_cents));
      cursor = r.nextCursor;
      pages++;
    } while (cursor);
    expect(pages).toBe(3);
    expect(seen.sort()).toEqual([100, 101, 102, 103, 104]);
    expect((await call("GET", "/v1/credits?cursor=garbage", o.apiKey)).status).toBe(400);
    // A session in another time zone renders timestamps with an offset; such cursors still work.
    const ist = Buffer.from("2026-11-01 05:30:00.123456+05:30|cred_zzz").toString("base64url");
    expect((await call("GET", `/v1/credits?cursor=${ist}`, o.apiKey)).body.data.map((x: any) => x.delta_cents).sort()).toEqual([101, 102, 103]);
  });

  it("summarises usage by meter and how it was paid for", async () => {
    const o = await signup();
    await call("POST", `/v1/admin/orgs/${o.orgId}/credits`, ADMIN, { amountCents: 100000, reason: "promo", ref: "start" });
    for (const k of ["a", "b", "c"]) expect((await call("POST", "/v1/usage", o.apiKey, { meter: "scalvs_agent_task", quantity: 40, idempotencyKey: k })).status).toBe(200);
    const u = (await call("GET", "/v1/usage?meter=scalvs_agent_task", o.apiKey)).body;
    expect(u.data).toHaveLength(3);
    const total = u.totals.reduce((s: number, t: any) => s + t.quantity, 0);
    expect(total).toBe(120);
    expect(u.totals.every((t: any) => t.meter === "scalvs_agent_task")).toBe(true);
    expect((await call("GET", "/v1/usage?meter=nope", o.apiKey)).status).toBe(404);
    expect((await call("GET", "/v1/usage?from=yesterday", o.apiKey)).status).toBe(400);
    expect((await call("GET", `/v1/usage?from=${new Date(Date.now() + 3600_000).toISOString()}`, o.apiKey)).body.data).toEqual([]);
  });

  it("shows a contributor their payouts and earnings ledger", async () => {
    const o = await signup("Contrib", "individual");
    await db.query("insert into earnings_ledger (id, org_id, delta_cents, source, ref, available_at) values ('e1',$1,2500,'licence','l1', now() - interval '1 day')", [o.orgId]);
    await call("POST", "/v1/payout-account", o.apiKey, { method: "bank" });
    const p = (await call("POST", "/v1/payouts", o.apiKey)).body;
    const payouts = (await call("GET", "/v1/payouts", o.apiKey)).body;
    expect(payouts).toEqual([expect.objectContaining({ id: p.id, amount_cents: 2500, method: "bank" })]);
    const ledger = (await call("GET", "/v1/earnings/ledger", o.apiKey)).body.data;
    expect(ledger.map((e: any) => e.delta_cents).sort()).toEqual([-2500, 2500]);
  });
});

describe("admin credit grants", () => {
  it("grants once per ref, refuses conflicts and overdrafts", async () => {
    const o = await signup();
    const url = `/v1/admin/orgs/${o.orgId}/credits`;
    expect((await call("POST", url, o.apiKey, { amountCents: 500, reason: "promo", ref: "x" })).status).toBe(401);
    expect((await call("POST", url, ADMIN, { amountCents: 500, reason: "promo", ref: "launch" })).body).toMatchObject({ replay: false, balanceCents: 500 });
    expect((await call("POST", url, ADMIN, { amountCents: 500, reason: "promo", ref: "launch" })).body).toMatchObject({ replay: true, balanceCents: 500 });
    expect((await call("POST", url, ADMIN, { amountCents: 900, reason: "promo", ref: "launch" })).body.error.code).toBe("ref_conflict");
    expect((await call("POST", url, ADMIN, { amountCents: -100, reason: "promo", ref: "neg" })).status).toBe(400);
    expect((await call("POST", url, ADMIN, { amountCents: -600, reason: "adjustment", ref: "fix1" })).body.error.code).toBe("insufficient_credits");
    expect((await call("POST", url, ADMIN, { amountCents: -200, reason: "adjustment", ref: "fix1", note: "double grant" })).body.balanceCents).toBe(300);
    expect((await call("POST", `/v1/admin/orgs/org_missing/credits`, ADMIN, { amountCents: 1, reason: "promo", ref: "m" })).status).toBe(404);
    expect((await call("GET", "/v1/me/entitlements", o.apiKey)).body.credits_cents).toBe(300);
    expect((await call("GET", "/v1/admin/reports/revenue", ADMIN)).body.liabilities).toMatchObject({ unspentPrepaidCredits: 300, grantedCreditsNet: 300 });

    const audit = (await call("GET", `/v1/admin/orgs/${o.orgId}/audit?limit=1`, ADMIN)).body;
    expect(audit.data[0]).toMatchObject({ actor: "admin", action: "credits.adjustment", detail: { amountCents: -200, note: "double grant" } });
    expect(audit.nextCursor).toBeTruthy();
  });
});

describe("expired overage", () => {
  it("lists overage too old for Stripe and invoices it once", async () => {
    const o = await signup();
    const sub = { eventId: "evt_sub", kind: "subscription.updated", providerSubscriptionId: "sub_x", orgId: o.orgId, planId: "scalvs_pro", status: "active",
      quantity: 1, periodStart: new Date(Date.now() - 86400_000).toISOString(), periodEnd: new Date(Date.now() + 29 * 86400_000).toISOString(), cancelAtPeriodEnd: false };
    await call("POST", "/v1/webhooks/payments", undefined, sub, { "stripe-signature": "test" });
    // Old overage that never reached Stripe, plus fresh overage the flush still handles.
    await db.query(`insert into usage_events (id, org_id, meter, quantity, billed_as, cost_cents, idempotency_key, occurred_at) values
      ('use_old1',$1,'scalvs_agent_task',100,'overage',200,'o1', now() - interval '40 days'),
      ('use_old2',$1,'scalvs_agent_task',51,'overage',102.5,'o2', now() - interval '50 days'),
      ('use_new',$1,'scalvs_agent_task',10,'overage',20,'n1', now() - interval '1 day')`, [o.orgId]);

    const list = (await call("GET", "/v1/admin/usage/expired", ADMIN)).body;
    expect(list).toEqual([expect.objectContaining({ org_id: o.orgId, meter: "scalvs_agent_task", events: 2, cost_cents: 302.5 })]);
    expect((await call("GET", "/v1/admin/reports/revenue", ADMIN)).body.unbilledExpiredOverage).toEqual({ events: 2, cents: 302.5 });

    const inv = await call("POST", `/v1/admin/orgs/${o.orgId}/usage/expired/invoice`, ADMIN);
    expect(inv.status).toBe(200);
    expect(inv.body).toMatchObject({ events: 2, amountCents: 303 });
    expect((await call("GET", "/v1/admin/usage/expired", ADMIN)).body).toEqual([]);
    expect((await call("POST", `/v1/admin/orgs/${o.orgId}/usage/expired/invoice`, ADMIN)).body.error.code).toBe("nothing_to_invoice");
    const [fresh] = await db.query("select reported_at from usage_events where id='use_new'");
    expect(fresh.reported_at).toBeNull();
    expect((await call("POST", "/v1/admin/orgs/org_nope/usage/expired/invoice", ADMIN)).status).toBe(404);
  });
});
