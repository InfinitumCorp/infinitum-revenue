import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { migrate, pgliteDb, type Db } from "../src/db.js";
import { FakePayments } from "../src/payments.js";
import type { Ctx } from "../src/context.js";

const ADMIN = "z".repeat(40);
let db: Db, app: ReturnType<typeof createApp>;

beforeEach(async () => {
  db = await pgliteDb();
  await migrate(db);
  const ctx: Ctx = { db, pay: new FakePayments(), config: { publicUrl: "https://infinitum.test", adminApiKey: ADMIN, tokenPayoutsEnabled: true } };
  app = createApp(ctx);
});

const call = async (method: string, path: string, key?: string, body?: unknown) => {
  const res = await app.request(path, { method, headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as any };
};
const signup = async (name: string, kind = "individual") => (await call("POST", "/v1/signup", undefined, { name, kind })).body as { orgId: string; apiKey: string };
const earn = (orgId: string, cents: number, ref: string) =>
  db.query("insert into earnings_ledger (id, org_id, delta_cents, source, ref, available_at) values ($1,$2,$3,'licence',$4, now() - interval '1 day')",
    [`ern_${ref}`, orgId, cents, ref]);

describe("token payout settlement", () => {
  it("lists pending token payouts and records them as sent or failed", async () => {
    const a = await signup("Alice"), b = await signup("Bob");
    for (const [who, ref] of [[a, "a1"], [b, "b1"]] as const) {
      await earn(who.orgId, 2500, ref);
      expect((await call("POST", "/v1/payout-account", who.apiKey, { method: "token", walletAddress: `wallet-${ref}`, network: "solana" })).status).toBe(200);
    }
    const pa = (await call("POST", "/v1/payouts", a.apiKey)).body;
    const pb = (await call("POST", "/v1/payouts", b.apiKey)).body;
    expect(pa).toMatchObject({ amountCents: 2500, status: "pending" });

    expect((await call("GET", "/v1/admin/payouts?status=pending", a.apiKey)).status).toBe(401);
    const pending = (await call("GET", "/v1/admin/payouts?status=pending", ADMIN)).body;
    expect(pending.map((p: any) => p.id).sort()).toEqual([pa.id, pb.id].sort());
    expect(pending.find((p: any) => p.id === pa.id)).toMatchObject({ wallet_address: "wallet-a1", network: "solana" });
    expect((await call("GET", "/v1/admin/payouts?status=bogus", ADMIN)).status).toBe(400);

    expect((await call("POST", `/v1/admin/payouts/${pa.id}/settle`, ADMIN, { txRef: "5h1pP3dSoLanaTx" })).body).toMatchObject({ status: "sent", provider_ref: "5h1pP3dSoLanaTx" });
    expect((await call("POST", `/v1/admin/payouts/${pa.id}/fail`, ADMIN, { reason: "late" })).body.error.code).toBe("bad_state");
    expect((await call("GET", "/v1/earnings", a.apiKey)).body.availableCents).toBe(0);

    // A failed payout puts the money back, once.
    expect((await call("POST", `/v1/admin/payouts/${pb.id}/fail`, ADMIN, { reason: "wallet rejected transfer" })).body.status).toBe("failed");
    expect((await call("POST", `/v1/admin/payouts/${pb.id}/fail`, ADMIN, { reason: "again" })).status).toBe(409);
    expect((await call("GET", "/v1/earnings", b.apiKey)).body.availableCents).toBe(2500);

    expect((await call("GET", "/v1/admin/payouts?status=pending", ADMIN)).body).toEqual([]);
    expect((await call("GET", "/v1/admin/payouts", ADMIN)).body).toHaveLength(2);
    expect((await call("POST", "/v1/admin/payouts/pay_nope/settle", ADMIN, { txRef: "12345678" })).status).toBe(404);
  });

  it("leaves bank payouts to Stripe", async () => {
    const c = await signup("Carol");
    await earn(c.orgId, 3000, "c1");
    await call("POST", "/v1/payout-account", c.apiKey, { method: "bank" });
    const p = (await call("POST", "/v1/payouts", c.apiKey)).body;
    expect(p.status).toBe("sent");
    expect((await call("POST", `/v1/admin/payouts/${p.id}/fail`, ADMIN, { reason: "x" })).body.error.code).toBe("not_token_payout");
  });
});

describe("admin org view", () => {
  it("shows an org's plans, credits, earnings, subscriptions and payouts", async () => {
    const o = await signup("Dana", "business");
    await call("POST", "/v1/admin/orgs/" + o.orgId + "/approve", ADMIN, { products: ["eidetic"] });
    const v = await call("GET", `/v1/admin/orgs/${o.orgId}`, ADMIN);
    expect(v.status).toBe(200);
    expect(v.body.org).toMatchObject({ id: o.orgId, name: "Dana", kind: "business", approved_products: ["eidetic"] });
    expect(v.body).toMatchObject({ creditsCents: 0, earnings: { availableCents: 0, pendingCents: 0 }, subscriptions: [], payouts: [] });
    expect(v.body.entitlements.some((e: any) => e.product === "scalvs")).toBe(true);
    expect((await call("GET", "/v1/admin/orgs/org_missing", ADMIN)).status).toBe(404);
    expect((await call("GET", `/v1/admin/orgs/${o.orgId}`, o.apiKey)).status).toBe(401);
  });
});
