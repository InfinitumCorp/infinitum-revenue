import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { migrate, pgliteDb, type Db } from "../src/db.js";
import { FakePayments } from "../src/payments.js";
import type { Ctx } from "../src/context.js";

const ADMIN = "m".repeat(40);
let db: Db, app: ReturnType<typeof createApp>, evt = 0;

beforeEach(async () => {
  db = await pgliteDb();
  await migrate(db);
  const ctx: Ctx = { db, pay: new FakePayments(), config: { publicUrl: "https://infinitum.test", adminApiKey: ADMIN, tokenPayoutsEnabled: false } };
  app = createApp(ctx);
});

const call = async (method: string, path: string, key?: string, body?: unknown, headers: Record<string, string> = {}) => {
  const res = await app.request(path, { method, headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
};
const signup = async (name: string, kind: string) => (await call("POST", "/v1/signup", undefined, { name, kind })).body as { orgId: string; apiKey: string };
const webhook = (e: Record<string, unknown>) => call("POST", "/v1/webhooks/payments", undefined, { eventId: `evt_m_${++evt}`, ...e }, { "stripe-signature": "test" });

async function fundedMission(slots = 2) {
  const buyer = await signup("City", "government"), seller = await signup("Walker", "individual");
  const m = (await call("POST", "/v1/missions", buyer.apiKey, { product: "hrvst", title: "Ramps", brief: "Photograph ramps",
    permittedUse: "accessibility_mapping", rewardCents: 1500, slots })).body;
  await webhook({ kind: "checkout.completed", sessionId: `cs_${evt}`, paymentIntentId: `pi_${m.missionId}`, purpose: "mission", ref: m.missionId, orgId: buyer.orgId, amountCents: 1 });
  await call("POST", "/v1/consents", seller.apiKey, { product: "hrvst" });
  const asset = async (title: string) => (await call("POST", "/v1/marketplace/assets", seller.apiKey, { product: "hrvst", title,
    permittedUses: ["accessibility_mapping"], priceCents: 500, contentHash: "sha256:" + "a".repeat(64) })).body;
  const submit = async (assetId: string) => (await call("POST", `/v1/missions/${m.missionId}/submissions`, seller.apiKey, { assetId })).body;
  return { buyer, seller, missionId: m.missionId as string, asset, submit };
}

describe("mission review safety", () => {
  it("does not pay a reward after the buyer cancelled the mission", async () => {
    const { buyer, seller, missionId, asset, submit } = await fundedMission();
    const s = await submit((await asset("Ramp 1")).id);
    expect((await call("POST", `/v1/missions/${missionId}/cancel`, buyer.apiKey)).body.refundDueCents).toBeGreaterThan(0);
    const r = await call("POST", `/v1/submissions/${s.id}/review`, buyer.apiKey, { accept: true });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe("mission_not_open");
    expect((await call("GET", "/v1/earnings", seller.apiKey)).body).toEqual({ availableCents: 0, pendingCents: 0 });
    // Rejecting is still allowed, so the contributor hears back.
    expect((await call("POST", `/v1/submissions/${s.id}/review`, buyer.apiKey, { accept: false })).body.status).toBe("rejected");
  });

  it("does not license an asset whose contributor withdrew consent after submitting", async () => {
    const { buyer, seller, asset, submit } = await fundedMission();
    const s = await submit((await asset("Ramp 1")).id);
    await call("DELETE", "/v1/consents/hrvst", seller.apiKey);
    const r = await call("POST", `/v1/submissions/${s.id}/review`, buyer.apiKey, { accept: true });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe("asset_unavailable");
    expect(await db.query("select * from asset_licences")).toEqual([]);
    expect((await call("GET", "/v1/earnings", seller.apiKey)).body.pendingCents).toBe(0);
  });
});

describe("marketplace self views", () => {
  it("shows a buyer their missions with submissions to review, and the licences they hold", async () => {
    const { buyer, seller, missionId, asset, submit } = await fundedMission();
    const a1 = await asset("Ramp 1"), a2 = await asset("Ramp 2");
    const s1 = await submit(a1.id);
    await submit(a2.id);

    const mine = (await call("GET", "/v1/missions", buyer.apiKey)).body;
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ id: missionId, status: "open", slots: 2, slots_filled: 0 });
    expect(mine[0].submissions.map((s: any) => s.asset_title).sort()).toEqual(["Ramp 1", "Ramp 2"]);
    expect(mine[0].submissions[0]).not.toHaveProperty("contributor_org_id");
    expect((await call("GET", "/v1/missions", seller.apiKey)).body).toEqual([]);
    expect((await call("GET", "/v1/missions?status=closed", buyer.apiKey)).body).toEqual([]);
    expect((await call("GET", "/v1/missions?status=bogus", buyer.apiKey)).status).toBe(400);

    await call("POST", `/v1/submissions/${s1.id}/review`, buyer.apiKey, { accept: true });
    const lic = (await call("GET", "/v1/marketplace/licences", buyer.apiKey)).body;
    expect(lic).toEqual([expect.objectContaining({ asset_id: a1.id, asset_title: "Ramp 1", permitted_use: "accessibility_mapping", status: "active",
      content_hash: "sha256:" + "a".repeat(64) })]);
    expect((await call("GET", "/v1/marketplace/licences", seller.apiKey)).body).toEqual([]);
  });

  it("shows a contributor their listings and submissions, and lets them withdraw one listing", async () => {
    const { buyer, seller, asset, submit } = await fundedMission();
    const a1 = await asset("Ramp 1"), a2 = await asset("Ramp 2");
    const s1 = await submit(a1.id);
    await call("POST", `/v1/submissions/${s1.id}/review`, buyer.apiKey, { accept: true });

    const listings = (await call("GET", "/v1/marketplace/assets", seller.apiKey)).body;
    expect(listings.map((a: any) => [a.title, a.status, a.licences_sold]).sort()).toEqual([["Ramp 1", "listed", 1], ["Ramp 2", "listed", 0]]);
    const subs = (await call("GET", "/v1/submissions", seller.apiKey)).body;
    expect(subs).toEqual([expect.objectContaining({ id: s1.id, status: "accepted", mission_title: "Ramps", reward_cents: 1500 })]);

    expect((await call("DELETE", `/v1/marketplace/assets/${a2.id}`, buyer.apiKey)).status).toBe(404);
    expect((await call("DELETE", `/v1/marketplace/assets/${a2.id}`, seller.apiKey)).body).toEqual({ id: a2.id, status: "withdrawn" });
    expect((await call("GET", "/v1/marketplace/hrvst/assets", buyer.apiKey)).body.map((a: any) => a.id)).toEqual([a1.id]);
    // Licences already sold stay active.
    expect((await call("DELETE", `/v1/marketplace/assets/${a1.id}`, seller.apiKey)).status).toBe(200);
    expect((await call("GET", "/v1/marketplace/licences", buyer.apiKey)).body[0].status).toBe("active");
  });
});
