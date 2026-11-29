import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { migrate, pgliteDb, type Db } from "../src/db.js";
import { FakePayments } from "../src/payments.js";
import type { Ctx } from "../src/context.js";

let db: Db, pay: FakePayments, app: ReturnType<typeof createApp>, evt = 0;

beforeEach(async () => {
  db = await pgliteDb();
  await migrate(db);
  pay = new FakePayments();
  const ctx: Ctx = { db, pay, config: { publicUrl: "https://infinitum.test", returnHosts: ["hrvst.app", "infinitumcorporation.ai"],
    adminApiKey: "a".repeat(40), tokenPayoutsEnabled: false } };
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
const signup = async (name: string, kind = "business") =>
  (await call("POST", "/v1/signup", undefined, { name, kind })).body as { orgId: string; apiKey: string };
const webhook = (e: Record<string, unknown>) =>
  app.request("/v1/webhooks/payments", { method: "POST", headers: { "stripe-signature": "test" }, body: JSON.stringify({ eventId: `evt_${++evt}`, ...e }) });
const lastCheckout = () => [...pay.calls].reverse().find((c) => c.op.endsWith("Checkout"))!.args;
const hash = (c: string) => "sha256:" + c.repeat(64);

async function fundedMission(buyer: { orgId: string; apiKey: string }, slots = 2) {
  const m = (await call("POST", "/v1/missions", buyer.apiKey, { product: "hrvst", title: "Ramps", brief: "Photograph ramps",
    permittedUse: "accessibility_mapping", rewardCents: 1500, slots })).body;
  await webhook({ kind: "checkout.completed", sessionId: "cs", paymentIntentId: `pi_${m.missionId}`, purpose: "mission", ref: m.missionId, orgId: buyer.orgId, amountCents: 3600 });
  return m.missionId as string;
}
async function listedAsset(seller: { apiKey: string }, c: string, uses = ["accessibility_mapping"]) {
  await call("POST", "/v1/consents", seller.apiKey, { product: "hrvst" });
  return (await call("POST", "/v1/marketplace/assets", seller.apiKey, { product: "hrvst", title: `Asset ${c}`, permittedUses: uses, priceCents: 500, contentHash: hash(c) })).body.id as string;
}

describe("mission review flow", () => {
  it("lets the buyer list a mission's submissions, filter by status, and review them by id", async () => {
    const buyer = await signup("City", "government");
    const s1 = await signup("Walker", "individual"), s2 = await signup("Runner", "individual");
    const missionId = await fundedMission(buyer);
    const a1 = await listedAsset(s1, "a"), a2 = await listedAsset(s2, "b");
    await call("POST", `/v1/missions/${missionId}/submissions`, s1.apiKey, { assetId: a1 });
    await call("POST", `/v1/missions/${missionId}/submissions`, s2.apiKey, { assetId: a2 });

    const subs = await call("GET", `/v1/missions/${missionId}/submissions`, buyer.apiKey);
    expect(subs.status).toBe(200);
    expect(subs.body.map((s: any) => s.asset_content_hash)).toEqual([hash("a"), hash("b")]);
    expect(JSON.stringify(subs.body)).not.toContain(s1.orgId); // contributors stay anonymous to the buyer

    expect((await call("POST", `/v1/submissions/${subs.body[0].id}/review`, buyer.apiKey, { accept: true })).body.status).toBe("accepted");
    expect((await call("POST", `/v1/submissions/${subs.body[1].id}/review`, buyer.apiKey, { accept: false })).body.status).toBe("rejected");
    expect((await call("GET", `/v1/missions/${missionId}/submissions?status=accepted`, buyer.apiKey)).body.map((s: any) => s.asset_id)).toEqual([a1]);
    expect((await call("GET", `/v1/missions/${missionId}/submissions?status=bogus`, buyer.apiKey)).status).toBe(400);

    const mine = (await call("GET", "/v1/missions/mine", buyer.apiKey)).body;
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ id: missionId, status: "open", slots_filled: 1, submissions_pending: 0, submissions_accepted: 1, submissions_rejected: 1 });

    expect((await call("GET", "/v1/submissions/mine", s1.apiKey)).body).toMatchObject([{ mission_id: missionId, status: "accepted", mission_title: "Ramps" }]);
    expect((await call("GET", "/v1/submissions/mine", s2.apiKey)).body).toMatchObject([{ status: "rejected" }]);

    // The buyer holds an active licence for the accepted asset.
    expect((await call("GET", "/v1/marketplace/licences", buyer.apiKey)).body).toMatchObject([{ asset_id: a1, status: "active", permitted_use: "accessibility_mapping" }]);
    expect((await call("GET", "/v1/marketplace/assets/mine", s1.apiKey)).body).toMatchObject([{ id: a1, status: "listed", active_licences: 1 }]);
  });

  it("hides another buyer's submissions and refuses submissions to your own mission", async () => {
    const buyer = await signup("City", "government");
    const other = await signup("Other");
    const missionId = await fundedMission(buyer);
    expect((await call("GET", `/v1/missions/${missionId}/submissions`, other.apiKey)).status).toBe(404);
    expect((await call("GET", "/v1/missions/mine", other.apiKey)).body).toEqual([]);

    const own = await listedAsset(buyer, "c");
    const r = await call("POST", `/v1/missions/${missionId}/submissions`, buyer.apiKey, { assetId: own });
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe("own_mission");
  });
});

describe("app return URLs for orders, licences and missions", () => {
  it("sends each Checkout back to an allow-listed app URL, and keeps the old pages without one", async () => {
    const buyer = await signup("Retailer");
    const seller = await signup("Seller", "individual");

    const viaApp = await call("POST", "/v1/orders", buyer.apiKey, { items: [{ sku: "throne_book_14", quantity: 1 }], returnUrl: "https://infinitumcorporation.ai/shop" });
    expect(lastCheckout().successUrl).toBe(`https://infinitumcorporation.ai/shop?order=${viaApp.body.orderId}&billing=success&session_id={CHECKOUT_SESSION_ID}`);
    const o = await call("POST", "/v1/orders", buyer.apiKey, { items: [{ sku: "throne_book_14", quantity: 1 }] });
    expect(lastCheckout().successUrl).toBe(`https://infinitum.test/orders/${o.body.orderId}?paid=1`);

    const asset = await listedAsset(seller, "d", ["retail_analytics"]);
    await call("POST", `/v1/marketplace/assets/${asset}/licence`, buyer.apiKey, { use: "retail_analytics", returnUrl: "https://hrvst.app/buy" });
    expect(lastCheckout().cancelUrl).toMatch(/^https:\/\/hrvst\.app\/buy\?licence=lic_[\w-]+&billing=cancelled$/);

    await call("POST", "/v1/missions", buyer.apiKey, { product: "hrvst", title: "T", brief: "B", permittedUse: "x", rewardCents: 100, slots: 1, returnUrl: "https://hrvst.app/missions" });
    expect(lastCheckout().successUrl).toMatch(/^https:\/\/hrvst\.app\/missions\?mission=msn_[\w-]+&billing=success/);

    const bad = await call("POST", "/v1/orders", buyer.apiKey, { items: [{ sku: "throne_book_14", quantity: 1 }], returnUrl: "https://evil.test/" });
    expect(bad.body.error.code).toBe("return_url_not_allowed");
  });
});

describe("delayed payments that fail", () => {
  it("cancels the order or mission that was waiting on the money", async () => {
    const buyer = await signup("Retailer");
    const o = (await call("POST", "/v1/orders", buyer.apiKey, { items: [{ sku: "throne_book_14", quantity: 1 }] })).body;
    const m = (await call("POST", "/v1/missions", buyer.apiKey, { product: "hrvst", title: "T", brief: "B", permittedUse: "x", rewardCents: 100, slots: 1 })).body;
    await webhook({ kind: "checkout.failed", sessionId: "cs_o", purpose: "order", ref: o.orderId, orgId: buyer.orgId });
    await webhook({ kind: "checkout.failed", sessionId: "cs_m", purpose: "mission", ref: m.missionId, orgId: buyer.orgId });
    expect((await call("GET", "/v1/orders", buyer.apiKey)).body[0].status).toBe("cancelled");
    expect((await call("GET", "/v1/missions/mine", buyer.apiKey)).body[0].status).toBe("cancelled");
    const audit = await db.query("select count(*)::int as n from audit_log where action='checkout.payment_failed'");
    expect(audit[0].n).toBe(2);
  });
});

describe("order balance", () => {
  it("is invoiced once", async () => {
    const buyer = await signup("Lab");
    const deposit = (await call("GET", "/v1/catalog")).body.hardware.find((h: any) => h.depositRatio < 1 && h.channel === "self_serve");
    const o = (await call("POST", "/v1/orders", buyer.apiKey, { items: [{ sku: deposit.id, quantity: 1 }] })).body;
    await webhook({ kind: "checkout.completed", sessionId: "cs", paymentIntentId: "pi_o", purpose: "order", ref: o.orderId, orgId: buyer.orgId, amountCents: o.dueNowCents });
    const ADMIN = "a".repeat(40);
    expect((await call("POST", `/v1/admin/orders/${o.orderId}/invoice-balance`, ADMIN)).status).toBe(200);
    const again = await call("POST", `/v1/admin/orders/${o.orderId}/invoice-balance`, ADMIN);
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe("already_invoiced");
    expect(pay.calls.filter((c) => c.op === "sendInvoice")).toHaveLength(1);
  });
});

describe("order and entitlement lookups", () => {
  it("shows one order to its owner only, and entitlements to the operator", async () => {
    const a = await signup("A"), b = await signup("B");
    const o = (await call("POST", "/v1/orders", a.apiKey, { items: [{ sku: "throne_book_14", quantity: 1 }] })).body;
    expect((await call("GET", `/v1/orders/${o.orderId}`, a.apiKey)).body).toMatchObject({ id: o.orderId, status: "pending_payment" });
    expect((await call("GET", `/v1/orders/${o.orderId}`, b.apiKey)).status).toBe(404);

    const ADMIN = "a".repeat(40);
    const ent = await call("GET", `/v1/admin/orgs/${a.orgId}/entitlements`, ADMIN);
    expect(ent.body).toEqual((await call("GET", "/v1/me/entitlements", a.apiKey)).body);
    expect((await call("GET", `/v1/admin/orgs/${a.orgId}/entitlements`, a.apiKey)).status).toBe(401);
    expect((await call("GET", "/v1/admin/orgs/org_nope/entitlements", ADMIN)).status).toBe(404);
  });
});
