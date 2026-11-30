import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { migrate, pgliteDb, type Db } from "../src/db.js";
import { FakePayments } from "../src/payments.js";

const ADMIN = "a".repeat(40);
let db: Db, pay: FakePayments, app: ReturnType<typeof createApp>, evt = 0;

beforeEach(async () => {
  db = await pgliteDb();
  await migrate(db);
  pay = new FakePayments();
  app = createApp({ db, pay, config: { publicUrl: "https://infinitum.test", adminApiKey: ADMIN, tokenPayoutsEnabled: false } });
});

async function call(method: string, path: string, key?: string, body?: unknown) {
  const res = await app.request(path, { method, headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as any };
}
const webhook = async (e: Record<string, unknown>) => (await (await app.request("/v1/webhooks/payments",
  { method: "POST", headers: { "stripe-signature": "test" }, body: JSON.stringify({ eventId: `evt_${++evt}`, ...e }) })).json()) as any;
const subEvent = (retainerId: string, status: string, occurredAt: string, extra: Record<string, unknown> = {}) => ({
  kind: "subscription.updated", providerSubscriptionId: `sub_retainer_${retainerId}`, orgId: "x", planId: undefined, status, quantity: 1,
  periodStart: null, periodEnd: "2026-12-31T00:00:00Z", cancelAtPeriodEnd: false, occurredAt, retainerId, ...extra });

describe("managed-service retainers", () => {
  it("hands an engagement over as a recurring invoiced subscription, counts it in MRR, and ends it", async () => {
    const { orgId, apiKey } = (await call("POST", "/v1/signup", undefined, { name: "Client" })).body;
    const e = (await call("POST", "/v1/admin/engagements", ADMIN, { orgId, practice: "managed_services", title: "SOC rollout",
      milestones: [{ title: "Rollout", amountCents: 500000 }] })).body;

    const r = await call("POST", `/v1/admin/engagements/${e.id}/retainer`, ADMIN, { title: "Managed SOC", amountCents: 1200000, dueDays: 15 });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ engagement_id: e.id, org_id: orgId, amount_cents: 1200000, interval: "month", status: "incomplete",
      provider_subscription_id: `sub_retainer_${r.body.id}` });
    expect(pay.calls.find((c) => c.op === "createRetainer")!.args).toMatchObject({ customerId: `cus_${orgId}`, name: "SOC rollout: Managed SOC",
      amountCents: 1200000, interval: "month", dueDays: 15, idempotencyKey: `retainer_${r.body.id}` });
    // One live retainer per engagement.
    expect((await call("POST", `/v1/admin/engagements/${e.id}/retainer`, ADMIN, { title: "Again", amountCents: 1 })).body.error.code).toBe("retainer_exists");

    // Not counted until Stripe says it is active; out-of-order events are skipped.
    const mrr = async () => (await call("GET", "/v1/admin/reports/revenue", ADMIN)).body.recurring;
    expect((await mrr()).retainers).toEqual({ mrr: 0, count: 0 });
    await webhook(subEvent(r.body.id, "active", "2026-11-30T10:00:01Z"));
    expect((await webhook(subEvent(r.body.id, "incomplete", "2026-11-30T10:00:00Z"))).stale).toBe(true);
    expect(await mrr()).toMatchObject({ mrr: 1200000, retainers: { mrr: 1200000, count: 1 } });
    // A retainer event never creates a catalog subscription.
    expect((await db.query("select count(*)::int as n from subscriptions"))[0].n).toBe(0);

    // The client sees it on the engagement.
    const mine = (await call("GET", "/v1/engagements", apiKey)).body[0];
    expect(mine.retainers).toEqual([expect.objectContaining({ id: r.body.id, title: "Managed SOC", status: "active", amount_cents: 1200000 })]);

    const ending = await call("POST", `/v1/admin/retainers/${r.body.id}/end`, ADMIN);
    expect(ending.body.cancel_at_period_end).toBe(true);
    expect(pay.calls.find((c) => c.op === "endRetainer")!.args).toEqual({ subscriptionId: r.body.provider_subscription_id });
    await webhook(subEvent(r.body.id, "canceled", "2026-12-31T00:00:00Z"));
    expect((await mrr()).retainers).toEqual({ mrr: 0, count: 0 });
    expect((await call("POST", `/v1/admin/retainers/${r.body.id}/end`, ADMIN)).status).toBe(409);
    // Once it has ended, a new one can start.
    expect((await call("POST", `/v1/admin/engagements/${e.id}/retainer`, ADMIN, { title: "Year two", amountCents: 12000000, interval: "year" })).status).toBe(201);
  });

  it("names a confidential engagement's retainer neutrally, and cleans up when Stripe refuses", async () => {
    const { orgId } = (await call("POST", "/v1/signup", undefined, { name: "Quiet" })).body;
    const e = (await call("POST", "/v1/admin/engagements", ADMIN, { orgId, practice: "irregular_warfare", title: "Project X",
      milestones: [{ title: "Phase 1", amountCents: 100000 }] })).body;
    const create = pay.createRetainer.bind(pay);
    pay.createRetainer = async () => { throw new Error("card_declined"); };
    const errors = console.error; console.error = () => {};
    const failed = await call("POST", `/v1/admin/engagements/${e.id}/retainer`, ADMIN, { title: "Ongoing", amountCents: 50000 });
    console.error = errors;
    expect(failed.status).toBe(500);
    expect((await db.query("select count(*)::int as n from retainers"))[0].n).toBe(0);
    pay.createRetainer = create;
    const ok = await call("POST", `/v1/admin/engagements/${e.id}/retainer`, ADMIN, { title: "Ongoing", amountCents: 50000 });
    expect(ok.status).toBe(201);
    expect(pay.calls.find((c) => c.op === "createRetainer")!.args.name).toBe(`Managed services — ref ${e.id}`);
    expect((await call("POST", "/v1/admin/engagements/eng_nope/retainer", ADMIN, { title: "x", amountCents: 1 })).status).toBe(404);
  });
});
