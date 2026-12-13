import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { migrate, pgliteDb, type Db } from "../src/db.js";
import { FakePayments } from "../src/payments.js";
import type { Ctx } from "../src/context.js";

let db: Db, app: ReturnType<typeof createApp>, pay: FakePayments;

beforeEach(async () => {
  db = await pgliteDb();
  await migrate(db);
  pay = new FakePayments();
  const ctx: Ctx = { db, pay, config: { publicUrl: "https://infinitum.test", adminApiKey: "a".repeat(40), tokenPayoutsEnabled: false } };
  app = createApp(ctx);
});

async function call(method: string, path: string, key?: string, body?: unknown) {
  const res = await app.request(path, {
    method, headers: { "content-type": "application/json", "stripe-signature": "test", ...(key ? { authorization: `Bearer ${key}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() as any };
}
const signup = async (name: string, kind: string) =>
  (await call("POST", "/v1/signup", undefined, { name, kind })).body as { orgId: string; apiKey: string };

/** A funded two-slot mission with one submission waiting for review. */
async function submitted() {
  const buyer = await signup("City", "government");
  const seller = await signup("Walker", "individual");
  const m = await call("POST", "/v1/missions", buyer.apiKey, { product: "hrvst", title: "Ramps", brief: "Photograph ramps",
    permittedUse: "accessibility_mapping", rewardCents: 1500, slots: 2 });
  await call("POST", "/v1/webhooks/payments", undefined, { eventId: "evt_fund", kind: "checkout.completed", sessionId: "cs",
    paymentIntentId: "pi_mission", purpose: "mission", ref: m.body.missionId, orgId: buyer.orgId, amountCents: 3600 });
  await call("POST", "/v1/consents", seller.apiKey, { product: "hrvst" });
  const a = await call("POST", "/v1/marketplace/assets", seller.apiKey, { product: "hrvst", title: "Ramp", permittedUses: ["accessibility_mapping"],
    priceCents: 500, contentHash: "sha256:" + "a".repeat(64) });
  const s = await call("POST", `/v1/missions/${m.body.missionId}/submissions`, seller.apiKey, { assetId: a.body.id });
  const review = (accept: boolean) => call("POST", `/v1/submissions/${s.body.id}/review`, buyer.apiKey, { accept });
  return { buyer, seller, missionId: m.body.missionId as string, assetId: a.body.id as string, review };
}

/** Nothing was licensed, earned or counted against the mission. */
async function expectUntouched(missionId: string) {
  expect(await db.query("select id from asset_licences")).toHaveLength(0);
  expect(await db.query("select id from earnings_ledger")).toHaveLength(0);
  const [m] = await db.query("select slots_filled from missions where id=$1", [missionId]);
  expect(m!.slots_filled).toBe(0);
}

describe("mission submission review", () => {
  it("cannot accept after the mission was cancelled and refunded", async () => {
    const { buyer, missionId, review } = await submitted();
    const c = await call("POST", `/v1/missions/${missionId}/cancel`, buyer.apiKey);
    expect(c.body.refundDueCents).toBe(3600);

    const r = await review(true);
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe("mission_unavailable");
    await expectUntouched(missionId);
  });

  it("cannot license an asset after the contributor withdrew consent", async () => {
    const { seller, missionId, review } = await submitted();
    await call("DELETE", "/v1/consents/hrvst", seller.apiKey);

    const r = await review(true);
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe("asset_unavailable");
    await expectUntouched(missionId);
    // The buyer can still clear it from the queue.
    expect((await review(false)).body.status).toBe("rejected");
  });

  it("cannot license an asset that expired after it was submitted", async () => {
    const { assetId, missionId, review } = await submitted();
    await db.query("update data_assets set expires_at = now() - interval '1 minute' where id=$1", [assetId]);

    expect((await review(true)).body.error.code).toBe("asset_unavailable");
    await expectUntouched(missionId);
  });

  // PGlite runs transactions one at a time, so this checks the outcome only, not the Postgres row lock.
  it("counts one slot when the same submission is accepted twice at once", async () => {
    const { missionId, review } = await submitted();
    const results = await Promise.all([review(true), review(true)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const [m] = await db.query("select slots_filled from missions where id=$1", [missionId]);
    expect(m!.slots_filled).toBe(1);
    expect(await db.query("select id from asset_licences")).toHaveLength(1);
  });
});

const refundCalls = () => pay.calls.filter((c) => c.op === "refund");
const missionStatus = async (id: string) => (await db.query("select status from missions where id=$1", [id]))[0]!.status;

describe("mission payments and refunds", () => {
  const completed = (eventId: string, missionId: string, orgId: string) => call("POST", "/v1/webhooks/payments", undefined,
    { eventId, kind: "checkout.completed", sessionId: "cs_late", paymentIntentId: "pi_late", purpose: "mission", ref: missionId, orgId, amountCents: 1800 });

  it("refunds in full, once, a payment that arrives after the mission was cancelled", async () => {
    const buyer = await signup("City", "government");
    const m = await call("POST", "/v1/missions", buyer.apiKey, { product: "hrvst", title: "Ramps", brief: "Photograph ramps",
      permittedUse: "accessibility_mapping", rewardCents: 1500, slots: 1 });
    const c = await call("POST", `/v1/missions/${m.body.missionId}/cancel`, buyer.apiKey);
    expect(c.body.refundDueCents).toBe(0);

    await completed("evt_late", m.body.missionId, buyer.orgId);
    await completed("evt_late", m.body.missionId, buyer.orgId);

    expect(await missionStatus(m.body.missionId)).toBe("cancelled");
    expect(refundCalls()).toHaveLength(1);
    expect(refundCalls()[0]!.args).toMatchObject({ paymentIntentId: "pi_late", amountCents: 1800,
      idempotencyKey: `mission_unfunded_${m.body.missionId}` });
    expect(await db.query("select id from audit_log where action='mission.refused'")).toHaveLength(1);
  });

  it("cancels an open mission when its payment is fully refunded, but not on a partial refund", async () => {
    const { missionId, review } = await submitted();
    const refund = (eventId: string, amountCents: number) => call("POST", "/v1/webhooks/payments", undefined,
      { eventId, kind: "charge.refunded", paymentIntentId: "pi_mission", amountCents });

    await refund("evt_part", 100);
    expect(await missionStatus(missionId)).toBe("open");
    await refund("evt_full", 3600);
    expect(await missionStatus(missionId)).toBe("cancelled");

    expect((await review(true)).body.error.code).toBe("mission_unavailable");
    await expectUntouched(missionId);
  });

  it("records a refund that matches no payment in the audit log", async () => {
    const r = await call("POST", "/v1/webhooks/payments", undefined,
      { eventId: "evt_orphan", kind: "charge.refunded", paymentIntentId: "pi_unknown", amountCents: 500 });
    expect(r.body.refund).toMatchObject({ applied: false, reason: "unmatched" });
    expect(await db.query("select id from audit_log where action='refund.unmatched'")).toHaveLength(1);
  });
});
