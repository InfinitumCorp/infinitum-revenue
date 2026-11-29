/**
 * The Worker talks to Postgres across an ocean (servers in the USA, data in Ireland), so every
 * query on a hot path costs a round trip. These budgets keep the hottest routes from regressing.
 */
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { migrate, pgliteDb, type Db } from "../src/db.js";
import { FakePayments } from "../src/payments.js";

async function setup() {
  const raw = await pgliteDb();
  await migrate(raw);
  let n = 0;
  const counted = (d: Db): Db => ({ ...d, query: (q, p) => { n++; return d.query(q, p); }, tx: (fn) => d.tx((t) => fn(counted(t))) });
  const app = createApp({ db: counted(raw), pay: new FakePayments(), config: { publicUrl: "https://x.test", adminApiKey: "", tokenPayoutsEnabled: false } });
  const req = async (method: string, path: string, key?: string, body?: unknown) => {
    const res = await app.request(path, { method, headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as any };
  };
  const { apiKey, orgId } = (await req("POST", "/v1/signup", undefined, { name: "Ada", kind: "business" })).body;
  return { raw, apiKey, orgId, req, count: async <T>(fn: () => Promise<T>) => { n = 0; await fn(); return n; } };
}

describe("query budgets", () => {
  it("serves entitlements in a constant handful of queries, with subscriptions and bundles", async () => {
    const { raw, apiKey, orgId, req, count } = await setup();
    const fresh = await count(() => req("GET", "/v1/me/entitlements", apiKey));
    await raw.query(`insert into subscriptions (id, org_id, plan_id, product, status, quantity, provider_subscription_id, current_period_start, current_period_end)
      values ('sub_a',$1,'scalvs_pro','scalvs','active',1,'ps_a', now() - interval '1 day', now() + interval '29 days'),
             ('sub_b',$1,'firm_suite','firm_wallet','active',1,'ps_b', now() - interval '1 day', now() + interval '29 days')`, [orgId]);
    const subscribed = await count(() => req("GET", "/v1/me/entitlements", apiKey));
    expect(fresh).toBeLessThanOrEqual(4); // key lookup, live subscriptions, usage, credit balance
    expect(subscribed).toBe(fresh);
    const ent = (await req("GET", "/v1/me/entitlements", apiKey)).body.products;
    expect(ent.find((p: any) => p.product === "scalvs")).toMatchObject({ plan: "scalvs_pro", status: "active" });
  });

  it("records usage without a query per product or bundle", async () => {
    const { apiKey, req, count } = await setup();
    const n = await count(() => req("POST", "/v1/usage", apiKey, { meter: "scalvs_agent_task", quantity: 1, idempotencyKey: "q1" }));
    expect(n).toBeLessThanOrEqual(7);
  });
});
