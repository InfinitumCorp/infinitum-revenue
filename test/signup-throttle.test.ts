import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { migrate, pgliteDb, type Db } from "../src/db.js";
import { FakePayments } from "../src/payments.js";
import type { Ctx } from "../src/context.js";
import { MAX_SIGNUPS_PER_IP_PER_DAY, pruneSignupIps } from "../src/services/billing.js";

let db: Db, app: ReturnType<typeof createApp>;
beforeEach(async () => {
  db = await pgliteDb();
  await migrate(db);
  const ctx: Ctx = { db, pay: new FakePayments(), config: { publicUrl: "https://infinitum.test", adminApiKey: "a".repeat(40), tokenPayoutsEnabled: false } };
  app = createApp(ctx);
});

async function signup(name: string, headers: Record<string, string> = {}) {
  const res = await app.request("/v1/signup", { method: "POST", headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ name }) });
  return { status: res.status, body: await res.json() as any };
}

describe("public signup per-IP throttle", () => {
  it("refuses with 429 once one IP has created the daily maximum, without creating an org", async () => {
    for (let i = 0; i < MAX_SIGNUPS_PER_IP_PER_DAY; i++) expect((await signup(`Org ${i}`, { "cf-connecting-ip": "203.0.113.9" })).status).toBe(201);
    const blocked = await signup("One too many", { "cf-connecting-ip": "203.0.113.9" });
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe("too_many_signups");
    const [r] = await db.query<{ n: string }>("select count(*)::text as n from orgs");
    expect(Number(r!.n)).toBe(MAX_SIGNUPS_PER_IP_PER_DAY);
    // Another connection is unaffected; x-forwarded-for is honoured when cf-connecting-ip is absent.
    expect((await signup("Other", { "cf-connecting-ip": "198.51.100.4" })).status).toBe(201);
    expect((await signup("Proxy", { "x-forwarded-for": "203.0.113.9, 10.0.0.1" })).status).toBe(429);
  });

  it("counts only the last 24 hours and never stores the raw IP", async () => {
    for (let i = 0; i < MAX_SIGNUPS_PER_IP_PER_DAY; i++) await signup(`Org ${i}`, { "cf-connecting-ip": "203.0.113.10" });
    const rows = await db.query<{ ip_hash: string }>("select ip_hash from signup_ips");
    expect(rows).toHaveLength(MAX_SIGNUPS_PER_IP_PER_DAY);
    for (const row of rows) expect(row.ip_hash).not.toContain("203.0.113.10");
    await db.query("update signup_ips set created_at = now() - interval '25 hours'");
    expect((await signup("Next day", { "cf-connecting-ip": "203.0.113.10" })).status).toBe(201);
  });

  it("does not throttle requests with no client IP (server-side callers, tests)", async () => {
    for (let i = 0; i < MAX_SIGNUPS_PER_IP_PER_DAY + 2; i++) expect((await signup(`Anon ${i}`)).status).toBe(201);
    const [r] = await db.query<{ n: string }>("select count(*)::text as n from signup_ips");
    expect(Number(r!.n)).toBe(0);
  });

  it("prunes only throttle rows older than 24h, keeping the live window intact", async () => {
    for (let i = 0; i < 3; i++) await signup(`Old ${i}`, { "cf-connecting-ip": "203.0.113.11" });
    await db.query("update signup_ips set created_at = now() - interval '25 hours'");
    for (let i = 0; i < 2; i++) await signup(`New ${i}`, { "cf-connecting-ip": "203.0.113.11" });
    expect(await pruneSignupIps(db)).toBe(3);
    const [r] = await db.query<{ n: string }>("select count(*)::text as n from signup_ips");
    expect(Number(r!.n)).toBe(2);
    expect(await pruneSignupIps(db)).toBe(0);
    // Orgs themselves are never touched by pruning.
    const [o] = await db.query<{ n: string }>("select count(*)::text as n from orgs");
    expect(Number(o!.n)).toBe(5);
  });

  it("the cron endpoint reports how many throttle rows it pruned", async () => {
    const saved = process.env.CRON_SECRET;
    process.env.CRON_SECRET = "cron-secret-for-tests-0123456789";
    try {
      await signup("Stale", { "cf-connecting-ip": "203.0.113.12" });
      await db.query("update signup_ips set created_at = now() - interval '2 days'");
      const res = await app.request("/cron/flush-usage", { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ pending: 0, sent: 0, prunedSignupIps: 1 });
    } finally {
      if (saved === undefined) delete process.env.CRON_SECRET; else process.env.CRON_SECRET = saved;
    }
  });
});
