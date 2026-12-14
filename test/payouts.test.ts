/** Token payout settlement: the operator hand-off, run offline on PGlite with a test-only master key. */
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { Ctx } from "../src/context.js";
import { AtRest } from "../src/crypto/atrest.js";
import { migrate, pgliteDb, type Db } from "../src/db.js";
import { FakePayments } from "../src/payments.js";
import Stripe from "stripe";

const ADMIN = "a".repeat(40);
const WALLET = "So11111111111111111111111111111111111111112";
const OTHER_WALLET = "0x52908400098527886E0F7030069857D2E4169EE7";

let db: Db, ctx: Ctx, app: ReturnType<typeof createApp>;

beforeEach(async () => {
  db = await pgliteDb();
  await migrate(db);
  ctx = { db, pay: new FakePayments(), atrest: new AtRest(new Uint8Array(64).fill(7)),
    config: { publicUrl: "https://infinitum.test", returnHosts: [], adminApiKey: ADMIN, tokenPayoutsEnabled: true } };
  app = createApp(ctx);
});

async function call(method: string, path: string, key?: string, body?: unknown) {
  const res = await app.request(path, { method,
    headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json() as any, headers: res.headers };
}

/** A contributor with $50 available and a pending token payout of it. */
async function pendingPayout() {
  const { orgId, apiKey } = (await call("POST", "/v1/signup", undefined, { name: "Payee", kind: "individual" })).body;
  await db.query("insert into earnings_ledger (id, org_id, delta_cents, source, ref) values ('ern_seed',$1,5000,'mission','seed')", [orgId]);
  await call("POST", "/v1/payout-account", apiKey, { method: "token", walletAddress: WALLET, network: "solana" });
  const p = await call("POST", "/v1/payouts", apiKey);
  expect(p.body).toMatchObject({ amountCents: 5000, status: "pending" });
  return { orgId, apiKey, id: p.body.id as string };
}
const available = async (apiKey: string) => (await call("GET", "/v1/earnings", apiKey)).body.availableCents;
const pending = () => call("GET", "/v1/admin/payouts/pending", ADMIN);

describe("token payout settlement", () => {
  it("never writes the opened wallet address back to the database", async () => {
    const { orgId } = await pendingPayout();
    await pending();
    const [acct] = await db.query("select wallet_address from payout_accounts where org_id=$1", [orgId]);
    const [payout] = await db.query("select destination from payouts where org_id=$1", [orgId]);
    for (const stored of [acct!.wallet_address, payout!.destination]) {
      expect(stored).toMatch(/^inf5:/);
      expect(stored).not.toContain(WALLET);
    }
  });

  it("lists the wallet the payout was requested for, even after the account changes", async () => {
    const { orgId, apiKey, id } = await pendingPayout();
    await call("POST", "/v1/payout-account", apiKey, { method: "token", walletAddress: OTHER_WALLET, network: "base" });
    const res = await pending();
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.body).toEqual([expect.objectContaining({ id, orgId, amountCents: 5000, walletAddress: WALLET, network: "solana" })]);
  });

  it("is closed to anyone without the admin key", async () => {
    const { apiKey, id } = await pendingPayout();
    expect((await call("GET", "/v1/admin/payouts/pending", apiKey)).status).toBe(401);
    expect((await call("POST", `/v1/admin/payouts/${id}/sent`, apiKey, { txRef: "tx1" })).status).toBe(401);
    expect((await call("POST", `/v1/admin/payouts/${id}/failed`, undefined, { reason: "x" })).status).toBe(401);
  });

  it("records a sent payout once and refuses to fail it afterwards", async () => {
    const { apiKey, id } = await pendingPayout();
    expect((await call("POST", `/v1/admin/payouts/${id}/sent`, ADMIN, {})).status).toBe(400);
    expect((await call("POST", `/v1/admin/payouts/${id}/sent`, ADMIN, { txRef: "tx1" })).status).toBe(200);
    expect((await call("POST", `/v1/admin/payouts/${id}/sent`, ADMIN, { txRef: "tx1" })).status).toBe(200);
    expect((await call("POST", `/v1/admin/payouts/${id}/sent`, ADMIN, { txRef: "tx2" })).status).toBe(409);
    expect((await call("POST", `/v1/admin/payouts/${id}/failed`, ADMIN, { reason: "x" })).status).toBe(409);
    expect((await pending()).body).toEqual([]);
    expect(await available(apiKey)).toBe(0);
  });

  it("returns the money once when a payout fails", async () => {
    const { apiKey, id } = await pendingPayout();
    expect((await call("POST", `/v1/admin/payouts/${id}/failed`, ADMIN, { reason: "bad address" })).status).toBe(200);
    expect((await call("POST", `/v1/admin/payouts/${id}/failed`, ADMIN, { reason: "bad address" })).status).toBe(409);
    expect((await call("POST", `/v1/admin/payouts/${id}/sent`, ADMIN, { txRef: "tx1" })).status).toBe(409);
    expect(await available(apiKey)).toBe(5000);
  });

  it("does not let a bank payout be settled by hand", async () => {
    const { orgId } = await pendingPayout();
    await db.query("insert into payouts (id, org_id, amount_cents, method, status) values ('pay_bank',$1,100,'bank','pending')", [orgId]);
    expect((await call("POST", "/v1/admin/payouts/pay_bank/failed", ADMIN, { reason: "x" })).status).toBe(404);
    expect((await pending()).body).toHaveLength(1);
  });

  it("refuses an address that is not well formed for its network, and keeps the saved one", async () => {
    const { orgId, apiKey } = await pendingPayout();
    const [before] = await db.query("select wallet_address, network from payout_accounts where org_id=$1", [orgId]);
    const bad: [string, string][] = [
      ["solana", OTHER_WALLET], ["solana", "x"], ["solana", WALLET.slice(0, 31)], ["solana", `${WALLET} `],
      ["base", WALLET], ["ethereum", OTHER_WALLET.slice(0, -1)], ["ethereum", `0x${"0".repeat(40)}`], ["base", `0x${"g".repeat(40)}`],
    ];
    for (const [network, walletAddress] of bad) {
      const res = await call("POST", "/v1/payout-account", apiKey, { method: "token", walletAddress, network });
      expect([network, walletAddress, res.status, res.body.error?.code]).toEqual([network, walletAddress, 400, "bad_wallet"]);
    }
    const [after] = await db.query("select wallet_address, network from payout_accounts where org_id=$1", [orgId]);
    expect(after).toEqual(before);
  });
});

describe("bank transfers with an unknown outcome", () => {
  /** A contributor with $50 available whose bank transfer throws `err`. */
  async function failedTransfer(err: Error) {
    const { orgId, apiKey } = (await call("POST", "/v1/signup", undefined, { name: "Payee", kind: "individual" })).body;
    await db.query("insert into earnings_ledger (id, org_id, delta_cents, source, ref) values ('ern_seed',$1,5000,'mission','seed')", [orgId]);
    await call("POST", "/v1/payout-account", apiKey, { method: "bank" });
    ctx.pay.transfer = async () => { throw err; };
    const res = await call("POST", "/v1/payouts", apiKey);
    const [row] = await db.query("select id, status from payouts where org_id=$1", [orgId]);
    return { orgId, apiKey, res, id: row!.id as string, status: row!.status as string };
  }

  for (const [name, err] of [
    ["a dropped connection", new Stripe.errors.StripeConnectionError({ message: "timeout" } as any)],
    ["a Stripe server error", new Stripe.errors.StripeAPIError({ message: "boom" } as any)],
  ] as const) {
    it(`holds the earnings after ${name}`, async () => {
      const { apiKey, res, id, status, orgId } = await failedTransfer(err);
      expect(res.body).toMatchObject({ id, amountCents: 5000, status: "pending" });
      expect(status).toBe("pending");
      expect(await available(apiKey)).toBe(0);
      expect((await call("POST", "/v1/payouts", apiKey)).body.error.code).toBe("below_minimum");
      expect((await pending()).body).toEqual([expect.objectContaining({ id, orgId, method: "bank", amountCents: 5000 })]);
    });
  }

  it("returns the earnings when Stripe rejects the transfer", async () => {
    const { apiKey, status } = await failedTransfer(new Stripe.errors.StripeInvalidRequestError({ message: "no capability" } as any));
    expect(status).toBe("failed");
    expect(await available(apiKey)).toBe(5000);
    expect((await pending()).body).toEqual([]);
  });

  it("keeps a rejected payout recoverable when returning the earnings fails", async () => {
    const failingReversal = (d: Db): Db => ({ ...d,
      query: (q: string, p?: unknown[]) => q.includes("'reversal'") ? Promise.reject(new Error("db down")) : d.query<any>(q, p),
      tx: (fn) => d.tx((t) => fn(failingReversal(t))) });
    ctx.db = failingReversal(db);
    const { apiKey, id, res, status } = await failedTransfer(new Stripe.errors.StripeInvalidRequestError({ message: "no capability" } as any));
    expect(res.status).toBe(500);
    // Neither write happened, so the payout is not left 'failed' with the earnings still taken.
    expect(status).toBe("pending");
    ctx.db = db;
    await db.query("update payouts set created_at = now() - interval '16 minutes' where id=$1", [id]);
    expect((await call("POST", `/v1/admin/payouts/${id}/failed`, ADMIN, { reason: "rejected by Stripe" })).status).toBe(200);
    expect(await available(apiKey)).toBe(5000);
  });

  it("lets the operator record that the transfer did happen", async () => {
    const { apiKey, id } = await failedTransfer(new Stripe.errors.StripeConnectionError({ message: "timeout" } as any));
    for (let i = 0; i < 2; i++)
      expect((await call("POST", `/v1/admin/payouts/${id}/sent`, ADMIN, { txRef: "tr_1" })).status).toBe(200);
    expect((await call("POST", `/v1/admin/payouts/${id}/failed`, ADMIN, { reason: "x" })).status).toBe(409);
    expect((await pending()).body).toEqual([]);
    expect(await available(apiKey)).toBe(0);
  });

  it("returns the earnings once when the operator finds no transfer", async () => {
    const { apiKey, id } = await failedTransfer(new Stripe.errors.StripeConnectionError({ message: "timeout" } as any));
    expect((await call("POST", `/v1/admin/payouts/${id}/failed`, ADMIN, { reason: "not in Stripe" })).status).toBe(200);
    expect((await call("POST", `/v1/admin/payouts/${id}/failed`, ADMIN, { reason: "not in Stripe" })).status).toBe(409);
    expect(await available(apiKey)).toBe(5000);
  });
});

describe("abandoned bank payouts", () => {
  /** A bank payout left as a stopped process leaves it: recorded, earnings held, no transfer result. */
  async function abandonedPayout() {
    const { orgId, apiKey } = (await call("POST", "/v1/signup", undefined, { name: "Payee", kind: "individual" })).body;
    await db.query(`insert into earnings_ledger (id, org_id, delta_cents, source, ref) values
      ('ern_seed',$1,5000,'mission','seed'), ('ern_hold',$1,-5000,'payout','pay_lost')`, [orgId]);
    await db.query("insert into payouts (id, org_id, amount_cents, method, status) values ('pay_lost',$1,5000,'bank','pending')", [orgId]);
    return { apiKey, id: "pay_lost" };
  }
  const age = (id: string) => db.query("update payouts set created_at = now() - interval '16 minutes' where id=$1", [id]);

  it("leaves a payout that may still be in flight alone", async () => {
    const { apiKey, id } = await abandonedPayout();
    expect((await pending()).body).toEqual([]);
    expect((await call("POST", `/v1/admin/payouts/${id}/failed`, ADMIN, { reason: "x" })).status).toBe(404);
    expect((await call("POST", `/v1/admin/payouts/${id}/sent`, ADMIN, { txRef: "tr_1" })).status).toBe(404);
    expect(await available(apiKey)).toBe(0);
  });

  it("lists an old one and returns the earnings once when it is failed", async () => {
    const { apiKey, id } = await abandonedPayout();
    await age(id);
    expect((await pending()).body).toEqual([expect.objectContaining({ id, method: "bank", amountCents: 5000 })]);
    expect((await call("POST", `/v1/admin/payouts/${id}/failed`, ADMIN, { reason: "no transfer in Stripe" })).status).toBe(200);
    expect((await call("POST", `/v1/admin/payouts/${id}/failed`, ADMIN, { reason: "again" })).status).toBe(409);
    expect(await available(apiKey)).toBe(5000);
    expect((await pending()).body).toEqual([]);
  });

  it("records the transfer found in Stripe and keeps the earnings paid out", async () => {
    const { apiKey, id } = await abandonedPayout();
    await age(id);
    expect((await call("POST", `/v1/admin/payouts/${id}/sent`, ADMIN, { txRef: "tr_1" })).status).toBe(200);
    expect(await available(apiKey)).toBe(0);
    expect((await pending()).body).toEqual([]);
  });
});
