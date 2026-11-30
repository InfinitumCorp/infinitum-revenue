import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { migrate, pgliteDb, type Db } from "../src/db.js";
import { AmbiguousPaymentError, FakePayments } from "../src/payments.js";
import { retryPendingBankPayouts } from "../src/services/marketplace.js";
import type { Ctx } from "../src/context.js";

const ADMIN = "z".repeat(40);
const WALLETS: Record<string, string> = { a1: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin", b1: "4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T" };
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
      expect((await call("POST", "/v1/payout-account", who.apiKey, { method: "token", walletAddress: WALLETS[ref], network: "solana" })).status).toBe(200);
    }
    const pa = (await call("POST", "/v1/payouts", a.apiKey)).body;
    const pb = (await call("POST", "/v1/payouts", b.apiKey)).body;
    expect(pa).toMatchObject({ amountCents: 2500, status: "pending" });

    expect((await call("GET", "/v1/admin/payouts?status=pending", a.apiKey)).status).toBe(401);
    const pending = (await call("GET", "/v1/admin/payouts?status=pending", ADMIN)).body;
    expect(pending.map((p: any) => p.id).sort()).toEqual([pa.id, pb.id].sort());
    expect(pending.find((p: any) => p.id === pa.id)).toMatchObject({ wallet_address: WALLETS.a1, network: "solana" });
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

describe("bank payouts with an unconfirmed transfer", () => {
  it("stays pending instead of returning the money, then the retry sends it with the same idempotency key", async () => {
    const pay = new FakePayments();
    const ctx: Ctx = { db, pay, config: { publicUrl: "https://infinitum.test", adminApiKey: ADMIN, tokenPayoutsEnabled: false } };
    app = createApp(ctx);
    const s = await signup("Erin");
    await earn(s.orgId, 4000, "e1");
    await call("POST", "/v1/payout-account", s.apiKey, { method: "bank" });

    const realTransfer = pay.transfer.bind(pay);
    const keys: string[] = [];
    let mode: "timeout" | "ok" = "timeout";
    pay.transfer = async (a) => { keys.push(a.idempotencyKey); if (mode === "timeout") throw new AmbiguousPaymentError(new Error("socket hang up")); return realTransfer(a); };
    const errors = console.error; console.error = () => {};
    try {
      const p = await call("POST", "/v1/payouts", s.apiKey);
      expect(p.body).toMatchObject({ amountCents: 4000, status: "pending" });
      // The money is not handed back, so it can't be requested again.
      expect((await call("GET", "/v1/earnings", s.apiKey)).body.availableCents).toBe(0);
      expect((await call("POST", "/v1/payouts", s.apiKey)).body.error.code).toBe("below_minimum");

      // Too new to retry: it may still be in flight.
      expect(await retryPendingBankPayouts(ctx)).toMatchObject({ retried: 0 });
      await db.query("update payouts set created_at = now() - interval '10 minutes' where id=$1", [p.body.id]);
      expect(await retryPendingBankPayouts(ctx)).toMatchObject({ retried: 1, pending: 1 });
      mode = "ok";
      expect((await call("POST", "/v1/admin/payouts/retry", ADMIN)).body).toMatchObject({ retried: 1, sent: 1 });
      expect(new Set(keys)).toEqual(new Set([p.body.id]));
      const [row] = await db.query("select status, provider_ref from payouts where id=$1", [p.body.id]);
      expect(row.status).toBe("sent");
      expect(await retryPendingBankPayouts(ctx)).toMatchObject({ retried: 0, needsReview: 0 });
    } finally { console.error = errors; }
  });

  it("returns the money when Stripe refuses the retry, and flags day-old payouts for review", async () => {
    const pay = new FakePayments();
    const ctx: Ctx = { db, pay, config: { publicUrl: "https://infinitum.test", adminApiKey: ADMIN, tokenPayoutsEnabled: false } };
    app = createApp(ctx);
    const s = await signup("Finn");
    await earn(s.orgId, 2000, "f1");
    await call("POST", "/v1/payout-account", s.apiKey, { method: "bank" });
    pay.transfer = async () => { throw new AmbiguousPaymentError(new Error("timeout")); };
    const errors = console.error, warn = console.warn; console.error = () => {}; console.warn = () => {};
    try {
      const p = (await call("POST", "/v1/payouts", s.apiKey)).body;
      await db.query("update payouts set created_at = now() - interval '10 minutes' where id=$1", [p.id]);
      pay.transfer = async () => { throw new Error("No such destination"); };
      expect(await retryPendingBankPayouts(ctx)).toMatchObject({ retried: 1, failed: 1 });
      expect((await call("GET", "/v1/earnings", s.apiKey)).body.availableCents).toBe(2000);

      await earn(s.orgId, 1500, "f2");
      pay.transfer = async () => { throw new AmbiguousPaymentError(new Error("timeout")); };
      const q = (await call("POST", "/v1/payouts", s.apiKey)).body;
      expect(q).toMatchObject({ amountCents: 3500, status: "pending" });
      await db.query("update payouts set created_at = now() - interval '2 days' where id=$1", [q.id]);
      expect(await retryPendingBankPayouts(ctx)).toMatchObject({ retried: 0, needsReview: 1 });
    } finally { console.error = errors; console.warn = warn; }
  });
});

describe("mission cancellation when the refund call fails", () => {
  it("still cancels, and says the refund is owed instead of failing", async () => {
    const pay = new FakePayments();
    const ctx: Ctx = { db, pay, config: { publicUrl: "https://infinitum.test", adminApiKey: ADMIN, tokenPayoutsEnabled: false } };
    app = createApp(ctx);
    const buyer = await signup("City", "government");
    const m = (await call("POST", "/v1/missions", buyer.apiKey, { product: "hrvst", title: "Ramps", brief: "Photograph ramps",
      permittedUse: "accessibility_mapping", rewardCents: 1000, slots: 2 })).body;
    await app.request("/v1/webhooks/payments", { method: "POST", headers: { "stripe-signature": "test" }, body: JSON.stringify({ eventId: "evt_m",
      kind: "checkout.completed", sessionId: "cs", paymentIntentId: "pi_m", purpose: "mission", ref: m.missionId, orgId: buyer.orgId, amountCents: 2400 }) });
    const refund = pay.refund.bind(pay);
    pay.refund = async () => { throw new AmbiguousPaymentError(new Error("timeout")); };
    const errors = console.error, warn = console.warn; console.error = () => {}; console.warn = () => {};
    try {
      const c = await call("POST", `/v1/missions/${m.missionId}/cancel`, buyer.apiKey);
      expect(c.status).toBe(200);
      expect(c.body).toMatchObject({ refundDueCents: 2400, refundId: null, refundIssued: false });
      // Owed, and queued: the next retry sends it under the same key.
      const owed = (await call("GET", "/v1/admin/refunds?status=pending", ADMIN)).body;
      expect(owed).toEqual([expect.objectContaining({ ref: `mission_cancel:${m.missionId}`, reason: "mission_unspent", payment_intent_id: "pi_m", amount_cents: 2400 })]);
      pay.refund = refund;
      expect((await call("POST", "/v1/admin/refunds/retry", ADMIN)).body).toMatchObject({ sent: 1 });
      expect(pay.calls.find((x) => x.op === "refund")!.args).toMatchObject({ paymentIntentId: "pi_m", amountCents: 2400,
        idempotencyKey: `auto_refund_mission_cancel:${m.missionId}` });
    } finally { console.error = errors; console.warn = warn; }
  });

  it("lists the refund for a person when the mission's payment can't be matched", async () => {
    const buyer = await signup("Town", "government");
    const m = (await call("POST", "/v1/missions", buyer.apiKey, { product: "hrvst", title: "T", brief: "B",
      permittedUse: "accessibility_mapping", rewardCents: 1000, slots: 1 })).body;
    // Funded without a payment intent on record.
    await db.query("update missions set status='open' where id=$1", [m.missionId]);
    const warn = console.warn; console.warn = () => {};
    const c = (await call("POST", `/v1/missions/${m.missionId}/cancel`, buyer.apiKey).finally(() => { console.warn = warn; })).body;
    expect(c).toMatchObject({ refundDueCents: 1200, refundIssued: false });
    expect((await call("GET", "/v1/admin/refunds?status=needs_review", ADMIN)).body.map((r: any) => r.ref)).toEqual([`mission_cancel:${m.missionId}`]);
  });
});

describe("finding an org", () => {
  it("searches by id, name, email, Stripe customer or Cumulus ID, and shows its audit trail", async () => {
    const mk = async (name: string, email: string, kind = "business") =>
      (await call("POST", "/v1/signup", undefined, { name, email, kind })).body as { orgId: string; apiKey: string };
    const acme = await mk("Acme Rockets", "ops@acme.test");
    const pct = await mk("100% Juice_Co", "hi@juice.test", "individual");
    await db.query("update orgs set provider_customer_id='cus_acme' where id=$1", [acme.orgId]);
    await db.query("insert into cid_links (subject, org_id) values ('cid-juice', $1)", [pct.orgId]);
    const find = async (qs: string) => (await call("GET", `/v1/admin/orgs${qs}`, ADMIN)).body.map((o: any) => o.id);

    expect(await find("?q=rocket")).toEqual([acme.orgId]);
    expect(await find("?q=ACME.TEST")).toEqual([acme.orgId]);
    expect(await find(`?q=${acme.orgId}`)).toEqual([acme.orgId]);
    expect(await find("?q=cus_acme")).toEqual([acme.orgId]);
    expect(await find("?q=cid-juice")).toEqual([pct.orgId]);
    // % and _ are matched literally, not as wildcards.
    // Unescaped, each of these would match every org.
    expect(await find("?q=" + encodeURIComponent("%"))).toEqual([pct.orgId]);
    expect(await find("?q=_")).toEqual([pct.orgId]);
    expect(await find("?kind=individual")).toEqual([pct.orgId]);
    expect((await find("")).sort()).toEqual([acme.orgId, pct.orgId].sort());
    expect((await call("GET", "/v1/admin/orgs?q=rocket", acme.apiKey)).status).toBe(401);
    expect((await call("GET", "/v1/admin/orgs?kind=alien", ADMIN)).status).toBe(400);

    await call("POST", "/v1/me/org", acme.apiKey, { name: "Acme Space" });
    const trail = (await call("GET", `/v1/admin/orgs/${acme.orgId}/audit`, ADMIN)).body;
    expect(trail.map((e: any) => e.action)).toEqual(["org.updated", "org.created"]);
    expect((await call("GET", `/v1/admin/orgs/${acme.orgId}/audit?limit=1`, ADMIN)).body).toHaveLength(1);
    expect((await call("GET", "/v1/admin/orgs/org_nope/audit", ADMIN)).status).toBe(404);
  });
});

describe("payout wallets", () => {
  it("only accepts an address that fits the network", async () => {
    const a = await signup("Wally");
    const set = (walletAddress: string, network: string) => call("POST", "/v1/payout-account", a.apiKey, { method: "token", walletAddress, network });
    for (const [w, n] of [["wallet-a1", "solana"], [WALLETS.a1, "ethereum"], ["0x1234", "base"], ["0x" + "g".repeat(40), "ethereum"], [WALLETS.a1 + "1", "solana"]]) {
      const r = await set(w, n);
      expect(r.status, `${w} on ${n}`).toBe(400);
      expect(r.body.error.code).toBe("bad_wallet");
    }
    expect((await set(` ${WALLETS.b1} `, "solana")).status).toBe(200);
    expect((await set("0x52908400098527886E0F7030069857D2E4169EE7", "base")).status).toBe(200);
    const trail = (await call("GET", `/v1/admin/orgs/${a.orgId}/audit`, ADMIN)).body.filter((e: any) => e.action === "payout_account.updated");
    expect(trail.map((e: any) => e.detail.walletAddress)).toEqual(["0x52908400098527886E0F7030069857D2E4169EE7", WALLETS.b1]);
  });
});
