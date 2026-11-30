import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { migrate, pgliteDb, type Db } from "../src/db.js";
import { FakePayments } from "../src/payments.js";
import type { Ctx } from "../src/context.js";

let db: Db, app: ReturnType<typeof createApp>;

beforeEach(async () => {
  db = await pgliteDb();
  await migrate(db);
  const ctx: Ctx = { db, pay: new FakePayments(), config: { publicUrl: "https://infinitum.test", adminApiKey: "a".repeat(40), tokenPayoutsEnabled: false } };
  app = createApp(ctx);
});

async function call(method: string, path: string, key?: string, body?: unknown) {
  const res = await app.request(path, { method, headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as any };
}
const signup = async () => (await call("POST", "/v1/signup", undefined, { name: "History" })).body as { orgId: string; apiKey: string };
const day = (ago: number) => new Date(Date.now() - ago * 86400_000).toISOString().slice(0, 10);

describe("usage and credit history", () => {
  it("totals usage per day, meter and billing, over a window", async () => {
    const { apiKey, orgId } = await signup();
    await call("POST", "/v1/usage", apiKey, { meter: "scalvs_agent_task", quantity: 30, idempotencyKey: "t1" });
    await call("POST", "/v1/usage", apiKey, { meter: "scalvs_agent_task", quantity: 20, idempotencyKey: "t2" });
    await db.query(`insert into usage_events (id, org_id, meter, quantity, billed_as, cost_cents, idempotency_key, occurred_at) values
      ('use_a',$1,'scalvs_agent_task',5,'credits',10,'old1', now() - interval '3 days'),
      ('use_b',$1,'scalvs_agent_task',7,'included',0,'old2', now() - interval '45 days')`, [orgId]);

    const h = (await call("GET", "/v1/me/usage", apiKey)).body;
    expect(h.days).toBe(30);
    expect(h.rows).toEqual([
      { day: day(0), meter: "scalvs_agent_task", billed_as: "included", quantity: 50, cost_cents: 0, events: 2 },
      { day: day(3), meter: "scalvs_agent_task", billed_as: "credits", quantity: 5, cost_cents: 10, events: 1 },
    ]);
    expect((await call("GET", "/v1/me/usage?days=1", apiKey)).body.rows).toHaveLength(1);
    expect((await call("GET", "/v1/me/usage?days=60", apiKey)).body.rows).toHaveLength(3);
    expect((await call("GET", "/v1/me/usage?meter=cndctr_execution_credit", apiKey)).body.rows).toEqual([]);
    expect((await call("GET", "/v1/me/usage?meter=nope", apiKey)).status).toBe(404);
    expect((await call("GET", "/v1/me/usage?days=0", apiKey)).status).toBe(400);
    expect((await call("GET", "/v1/me/usage?days=abc", apiKey)).status).toBe(400);
  });

  it("lists the credit ledger with the balance", async () => {
    const { apiKey, orgId } = await signup();
    expect((await call("GET", "/v1/me/credits", apiKey)).body).toEqual({ balanceCents: 0, entries: [] });
    await app.request("/v1/webhooks/payments", { method: "POST", headers: { "stripe-signature": "test" }, body: JSON.stringify({
      eventId: "evt_c", kind: "checkout.completed", sessionId: "cs_c", paymentIntentId: "pi_c", purpose: "credits", ref: "credits_25", orgId, amountCents: 2500 }) });
    await call("POST", "/v1/usage", apiKey, { meter: "scalvs_agent_task", quantity: 150, idempotencyKey: "over" }); // 50 beyond the free 100
    const c = (await call("GET", "/v1/me/credits", apiKey)).body;
    expect(c.entries.map((e: any) => [e.reason, e.delta_cents]).sort()).toEqual([["topup", 2500], ["usage", -100]]);
    expect(c.balanceCents).toBe(2400);
  });
});
