import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { migrate, pgliteDb, type Db } from "../src/db.js";
import { AmbiguousPaymentError, FakePayments } from "../src/payments.js";
import type { Ctx } from "../src/context.js";

let db: Db, app: ReturnType<typeof createApp>, pay: FakePayments, evt = 0;

beforeEach(async () => {
  db = await pgliteDb();
  await migrate(db);
  pay = new FakePayments();
  const ctx: Ctx = { db, pay, config: { publicUrl: "https://infinitum.test", adminApiKey: "a".repeat(40), tokenPayoutsEnabled: false } };
  app = createApp(ctx);
});

async function call(method: string, path: string, key?: string, body?: unknown) {
  const res = await app.request(path, { method, headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as any };
}
const webhook = (e: Record<string, unknown>) => app.request("/v1/webhooks/payments", { method: "POST", headers: { "stripe-signature": "test" },
  body: JSON.stringify({ eventId: `evt_${++evt}`, ...e }) });
const signup = async (name: string, kind = "business") =>
  (await call("POST", "/v1/signup", undefined, { name, kind })).body as { orgId: string; apiKey: string };
const hash = (c: string) => "sha256:" + c.repeat(64);

describe("the org's own marketplace records", () => {
  it("lets a buyer find and review a mission's submissions, and both sides follow along", async () => {
    const buyer = await signup("Buyer");
    const seller = await signup("Seller", "individual");
    const other = await signup("Other");

    const m = (await call("POST", "/v1/missions", buyer.apiKey, { product: "hrvst", title: "Ramps", brief: "Photograph ramps",
      permittedUse: "accessibility_mapping", rewardCents: 1000, slots: 1 })).body;
    await webhook({ kind: "checkout.completed", sessionId: "cs", paymentIntentId: "pi_v", purpose: "mission", ref: m.missionId, orgId: buyer.orgId, amountCents: 1200 });

    await call("POST", "/v1/consents", seller.apiKey, { product: "hrvst" });
    const asset = (await call("POST", "/v1/marketplace/assets", seller.apiKey, { product: "hrvst", title: "Ramp 1", description: "North door",
      permittedUses: ["accessibility_mapping"], priceCents: 500, contentHash: hash("a") })).body;
    const sub = (await call("POST", `/v1/missions/${m.missionId}/submissions`, seller.apiKey, { assetId: asset.id })).body;

    const mine = (await call("GET", "/v1/missions", buyer.apiKey)).body;
    expect(mine).toEqual([expect.objectContaining({ id: m.missionId, status: "open", awaiting_review: 1, submissions: 1 })]);

    const queue = (await call("GET", `/v1/missions/${m.missionId}/submissions?status=submitted`, buyer.apiKey)).body;
    expect(queue).toEqual([expect.objectContaining({ id: sub.id, asset_id: asset.id, title: "Ramp 1", description: "North door", content_hash: hash("a") })]);
    expect(JSON.stringify(queue)).not.toContain(seller.orgId);
    // Only the buyer sees a mission's submissions.
    expect((await call("GET", `/v1/missions/${m.missionId}/submissions`, other.apiKey)).status).toBe(404);
    expect((await call("GET", `/v1/missions/${m.missionId}/submissions?status=bogus`, buyer.apiKey)).status).toBe(400);

    expect((await call("POST", `/v1/submissions/${queue[0].id}/review`, buyer.apiKey, { accept: true })).body.status).toBe("accepted");
    expect((await call("GET", `/v1/missions/${m.missionId}/submissions?status=submitted`, buyer.apiKey)).body).toEqual([]);
    expect((await call("GET", "/v1/missions", buyer.apiKey)).body[0]).toMatchObject({ status: "closed", slots_filled: 1, awaiting_review: 0 });

    expect((await call("GET", "/v1/me/submissions", seller.apiKey)).body).toEqual([
      expect.objectContaining({ id: sub.id, mission_id: m.missionId, mission_title: "Ramps", status: "accepted" })]);
    expect((await call("GET", "/v1/me/licences", buyer.apiKey)).body).toEqual([
      expect.objectContaining({ asset_id: asset.id, title: "Ramp 1", permitted_use: "accessibility_mapping", status: "active" })]);
    expect((await call("GET", "/v1/me/assets", seller.apiKey)).body).toEqual([expect.objectContaining({ id: asset.id, status: "listed", licences_sold: 1 })]);
    expect((await call("GET", "/v1/earnings/history", seller.apiKey)).body).toEqual([
      expect.objectContaining({ delta_cents: 1000, source: "mission", ref: sub.id })]);
    // Nothing leaks across orgs.
    for (const p of ["/v1/missions", "/v1/me/assets", "/v1/me/licences", "/v1/me/submissions", "/v1/earnings/history"])
      expect((await call("GET", p, other.apiKey)).body).toEqual([]);
  });

  it("shows assets as withdrawn once consent goes, and expired past their date", async () => {
    const seller = await signup("Lister", "individual");
    await call("POST", "/v1/consents", seller.apiKey, { product: "hrvst" });
    const live = (await call("POST", "/v1/marketplace/assets", seller.apiKey, { product: "hrvst", title: "Live",
      permittedUses: ["retail_analytics"], priceCents: 500, contentHash: hash("b") })).body;
    const old = (await call("POST", "/v1/marketplace/assets", seller.apiKey, { product: "hrvst", title: "Old",
      permittedUses: ["retail_analytics"], priceCents: 500, contentHash: hash("c"), expiresAt: "2026-01-01T00:00:00Z" })).body;
    const status = async () => Object.fromEntries((await call("GET", "/v1/me/assets", seller.apiKey)).body.map((a: any) => [a.id, a.status]));
    expect(await status()).toEqual({ [live.id]: "listed", [old.id]: "expired" });
    await call("DELETE", "/v1/consents/hrvst", seller.apiKey);
    expect(await status()).toEqual({ [live.id]: "withdrawn", [old.id]: "withdrawn" });
  });

  it("takes one listing down without touching the others or licences already sold", async () => {
    const seller = await signup("Delister", "individual");
    const buyer = await signup("Holder");
    await call("POST", "/v1/consents", seller.apiKey, { product: "hrvst" });
    const list = (title: string, c: string) => call("POST", "/v1/marketplace/assets", seller.apiKey, { product: "hrvst", title,
      permittedUses: ["retail_analytics"], priceCents: 500, contentHash: hash(c) }).then((r) => r.body);
    const a = await list("A", "d"), b = await list("B", "e");
    const lic = (await call("POST", `/v1/marketplace/assets/${a.id}/licence`, buyer.apiKey, { use: "retail_analytics" })).body;
    await webhook({ kind: "checkout.completed", sessionId: "cs_w", paymentIntentId: "pi_w", purpose: "licence", ref: lic.licenceId, orgId: buyer.orgId, amountCents: 500 });

    expect((await call("DELETE", `/v1/marketplace/assets/${a.id}`, buyer.apiKey)).status).toBe(404); // not theirs
    expect((await call("DELETE", `/v1/marketplace/assets/${a.id}`, seller.apiKey)).body).toEqual({ id: a.id, status: "withdrawn" });
    expect((await call("DELETE", `/v1/marketplace/assets/${a.id}`, seller.apiKey)).status).toBe(200);
    expect((await call("GET", "/v1/marketplace/hrvst/assets", buyer.apiKey)).body.map((x: any) => x.id)).toEqual([b.id]);
    expect((await call("POST", `/v1/marketplace/assets/${a.id}/licence`, buyer.apiKey, { use: "retail_analytics" })).status).toBe(404);
    expect((await call("GET", "/v1/me/licences", buyer.apiKey)).body[0]).toMatchObject({ asset_id: a.id, status: "active" });
  });

  it("won't accept a submission whose contributor has since withdrawn consent", async () => {
    const buyer = await signup("Consentful");
    const seller = await signup("Changed Mind", "individual");
    const m = (await call("POST", "/v1/missions", buyer.apiKey, { product: "hrvst", title: "Ramps", brief: "B",
      permittedUse: "accessibility_mapping", rewardCents: 1000, slots: 1 })).body;
    await webhook({ kind: "checkout.completed", sessionId: "cs", paymentIntentId: "pi_cw", purpose: "mission", ref: m.missionId, orgId: buyer.orgId, amountCents: 1200 });
    await call("POST", "/v1/consents", seller.apiKey, { product: "hrvst" });
    const asset = (await call("POST", "/v1/marketplace/assets", seller.apiKey, { product: "hrvst", title: "R",
      permittedUses: ["accessibility_mapping"], priceCents: 500, contentHash: hash("f") })).body;
    const sub = (await call("POST", `/v1/missions/${m.missionId}/submissions`, seller.apiKey, { assetId: asset.id })).body;
    await call("DELETE", "/v1/consents/hrvst", seller.apiKey);

    const r = await call("POST", `/v1/submissions/${sub.id}/review`, buyer.apiKey, { accept: true });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe("asset_withdrawn");
    expect((await call("GET", "/v1/me/licences", buyer.apiKey)).body).toEqual([]);
    expect((await call("GET", "/v1/missions", buyer.apiKey)).body[0]).toMatchObject({ slots_filled: 0, status: "open" });
    expect((await call("POST", `/v1/submissions/${sub.id}/review`, buyer.apiKey, { accept: false })).body.status).toBe("rejected");
  });

  it("refunds a licence paid for after the contributor withdrew consent, and credits nothing", async () => {
    const seller = await signup("Withdrawer", "individual");
    const buyer = await signup("Late Payer");
    await call("POST", "/v1/consents", seller.apiKey, { product: "hrvst" });
    const a = (await call("POST", "/v1/marketplace/assets", seller.apiKey, { product: "hrvst", title: "Aisles",
      permittedUses: ["retail_analytics"], priceCents: 10000, contentHash: hash("7") })).body;
    const lic = (await call("POST", `/v1/marketplace/assets/${a.id}/licence`, buyer.apiKey, { use: "retail_analytics" })).body;
    await call("DELETE", "/v1/consents/hrvst", seller.apiKey); // while the buyer is on the Checkout page

    const paid = await (await webhook({ kind: "checkout.completed", sessionId: "cs_wd", paymentIntentId: "pi_wd", purpose: "licence",
      ref: lic.licenceId, orgId: buyer.orgId, amountCents: 10000 })).json() as any;
    expect(paid.refunded).toEqual({ ref: lic.licenceId, refundId: expect.stringMatching(/^re_/) });
    expect((await call("GET", "/v1/me/licences", buyer.apiKey)).body[0].status).toBe("refunded");
    expect((await db.query("select * from automatic_refunds where ref=$1", [lic.licenceId]))[0])
      .toMatchObject({ reason: "asset_withdrawn", payment_intent_id: "pi_wd", status: "sent", attempts: 1 });
    expect((await call("GET", "/v1/earnings", seller.apiKey)).body).toEqual({ availableCents: 0, pendingCents: 0 });

    // Stripe's charge.refunded for that refund comes back: nothing to take from the contributor.
    await webhook({ kind: "charge.refunded", paymentIntentId: "pi_wd", amountCents: 10000 });
    expect((await call("GET", "/v1/earnings", seller.apiKey)).body).toEqual({ availableCents: 0, pendingCents: 0 });
    // A redelivered checkout event doesn't refund again.
    const again = await (await webhook({ eventId: "evt_dupe_wd", kind: "checkout.completed", sessionId: "cs_wd", paymentIntentId: "pi_wd", purpose: "licence",
      ref: lic.licenceId, orgId: buyer.orgId, amountCents: 10000 })).json() as any;
    expect(again.refunded).toBeUndefined();
  });

  it("refunds a mission paid for after the buyer cancelled it", async () => {
    const buyer = await signup("Changed Plans");
    const m = (await call("POST", "/v1/missions", buyer.apiKey, { product: "hrvst", title: "T", brief: "B",
      permittedUse: "accessibility_mapping", rewardCents: 1000, slots: 2 })).body;
    expect((await call("POST", `/v1/missions/${m.missionId}/cancel`, buyer.apiKey)).body).toMatchObject({ refundDueCents: 0, refundIssued: true });
    // Its Checkout is closed, so normally it can't be paid at all.
    expect(pay.calls.filter((c) => c.op === "expireCheckout").map((c) => c.args.sessionId))
      .toEqual([(await db.query("select provider_session_id from missions where id=$1", [m.missionId]))[0].provider_session_id]);
    const paid = await (await webhook({ kind: "checkout.completed", sessionId: "cs_mc", paymentIntentId: "pi_mc", purpose: "mission",
      ref: m.missionId, orgId: buyer.orgId, amountCents: 2400 })).json() as any;
    expect(paid.refunded).toEqual({ ref: m.missionId, refundId: expect.stringMatching(/^re_/) });
    expect((await call("GET", "/v1/missions", buyer.apiKey)).body[0].status).toBe("cancelled");
    expect((await call("GET", "/v1/marketplace/hrvst/missions", buyer.apiKey)).body).toEqual([]);
  });

  it("keeps an owed refund until it goes through, and hands refusals to a person", async () => {
    const seller = await signup("Flaky", "individual");
    const buyer = await signup("Owed");
    await call("POST", "/v1/consents", seller.apiKey, { product: "hrvst" });
    const list = async (c: string) => (await call("POST", "/v1/marketplace/assets", seller.apiKey, { product: "hrvst", title: c,
      permittedUses: ["retail_analytics"], priceCents: 1000, contentHash: hash(c) })).body;
    const a1 = await list("1"), a2 = await list("2");
    const l1 = (await call("POST", `/v1/marketplace/assets/${a1.id}/licence`, buyer.apiKey, { use: "retail_analytics" })).body;
    const l2 = (await call("POST", `/v1/marketplace/assets/${a2.id}/licence`, buyer.apiKey, { use: "retail_analytics" })).body;
    await call("DELETE", "/v1/consents/hrvst", seller.apiKey);

    const refund = pay.refund.bind(pay);
    const errors = console.error, warn = console.warn; console.error = () => {}; console.warn = () => {};
    try {
      // Stripe times out on the first; refuses the second outright.
      pay.refund = async () => { throw new AmbiguousPaymentError(new Error("timeout")); };
      const r1 = await (await webhook({ kind: "checkout.completed", sessionId: "cs1", paymentIntentId: "pi_1", purpose: "licence", ref: l1.licenceId, orgId: buyer.orgId, amountCents: 1000 })).json() as any;
      expect(r1.refunded).toEqual({ ref: l1.licenceId, refundId: null });
      pay.refund = async () => { throw new Error("charge already refunded"); };
      await webhook({ kind: "checkout.completed", sessionId: "cs2", paymentIntentId: "pi_2", purpose: "licence", ref: l2.licenceId, orgId: buyer.orgId, amountCents: 1000 });

      const statuses = async () => Object.fromEntries((await call("GET", "/v1/me/licences", buyer.apiKey)).body.map((l: any) => [l.id, l.status]));
      expect(await statuses()).toEqual({ [l1.licenceId]: "refund_pending", [l2.licenceId]: "refund_pending" });
      const admin = (path: string, method = "GET") => call(method, path, "a".repeat(40));
      expect((await admin("/v1/admin/refunds?status=needs_review")).body.map((r: any) => r.ref)).toEqual([l2.licenceId]);

      // The cron (or an operator) retries the pending one under the same key.
      pay.refund = refund;
      expect((await admin("/v1/admin/refunds/retry", "POST")).body).toMatchObject({ sent: 1, failed: 0, needsReview: 1 });
      expect((await statuses())[l1.licenceId]).toBe("refunded");
      const keys = pay.calls.filter((c) => c.op === "refund").map((c) => c.args.idempotencyKey);
      expect(keys).toEqual([`auto_refund_${l1.licenceId}`]);
      expect((await admin("/v1/admin/refunds/retry", "POST")).body).toMatchObject({ sent: 0 });
    } finally { console.error = errors; console.warn = warn; }
  });
});
