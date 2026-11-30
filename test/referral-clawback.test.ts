import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { migrate, pgliteDb, type Db } from "../src/db.js";
import { FakePayments } from "../src/payments.js";
import type { Ctx } from "../src/context.js";

let db: Db, app: ReturnType<typeof createApp>, evt = 0;

beforeEach(async () => {
  db = await pgliteDb();
  await migrate(db);
  const ctx: Ctx = { db, pay: new FakePayments(), config: { publicUrl: "https://infinitum.test", adminApiKey: "a".repeat(40), tokenPayoutsEnabled: false } };
  app = createApp(ctx);
});

const call = async (method: string, path: string, key?: string, body?: unknown) => {
  const res = await app.request(path, { method, headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body) });
  return (await res.json()) as any;
};
const webhook = async (e: Record<string, unknown>) => (await app.request("/v1/webhooks/payments", { method: "POST", headers: { "stripe-signature": "test" },
  body: JSON.stringify({ eventId: `evt_${++evt}`, ...e }) })).json() as Promise<any>;
const total = async (key: string) => { const e = await call("GET", "/v1/earnings", key); return e.availableCents + e.pendingCents; };

async function referredCustomer() {
  const partner = await call("POST", "/v1/signup", undefined, { name: "Partner" });
  await call("POST", "/v1/referral-codes", partner.apiKey, { code: "PARTNER20" });
  const customer = await call("POST", "/v1/signup", undefined, { name: "Customer", referralCode: "partner20" });
  await call("POST", "/v1/billing/portal", customer.apiKey); // creates the payment customer
  return { partner, customer };
}

describe("referral commission on refunded invoices", () => {
  it("is taken back in proportion to the refund, once per event, never past the commission", async () => {
    const { partner, customer } = await referredCustomer();
    await webhook({ kind: "invoice.paid", invoiceId: "in_1", customerId: `cus_${customer.orgId}`, amountCents: 10000, metadata: {} });
    expect(await total(partner.apiKey)).toBe(2000);

    const half = { kind: "charge.refunded", eventId: "evt_half", paymentIntentId: "pi_in_1", amountCents: 5000, invoice: { id: "in_1", paidCents: 10000 } };
    expect((await webhook(half)).referral).toEqual({ reversedCents: 1000 });
    expect(await total(partner.apiKey)).toBe(1000);
    expect((await webhook(half)).duplicate).toBe(true);
    expect(await total(partner.apiKey)).toBe(1000);

    // Stripe reports the cumulative refund; overshooting is capped at what was paid.
    await webhook({ ...half, eventId: "evt_rest", amountCents: 12000 });
    expect(await total(partner.apiKey)).toBe(0);
    await webhook({ ...half, eventId: "evt_again", amountCents: 10000 });
    expect(await total(partner.apiKey)).toBe(0);
  });

  it("is taken back when a dispute on the invoice is lost, on top of earlier refunds", async () => {
    const { partner, customer } = await referredCustomer();
    await webhook({ kind: "invoice.paid", invoiceId: "in_2", customerId: `cus_${customer.orgId}`, amountCents: 20000, metadata: {} });
    expect(await total(partner.apiKey)).toBe(4000);
    await webhook({ kind: "charge.refunded", paymentIntentId: "pi_in_2", amountCents: 5000, invoice: { id: "in_2", paidCents: 20000 } });
    expect(await total(partner.apiKey)).toBe(3000);
    const r = await webhook({ kind: "dispute.lost", paymentIntentId: "pi_in_2", amountCents: 15000, invoice: { id: "in_2", paidCents: 20000 } });
    expect(r.referral).toEqual({ reversedCents: 3000 });
    expect(await total(partner.apiKey)).toBe(0);
  });

  it("leaves unrelated refunds and invoices without commission alone", async () => {
    const { partner } = await referredCustomer();
    const r = await webhook({ kind: "charge.refunded", paymentIntentId: "pi_x", amountCents: 500, invoice: { id: "in_none", paidCents: 500 } });
    expect(r.refund).toMatchObject({ applied: false, reason: "unmatched" });
    expect(r.referral).toBeUndefined();
    expect(await total(partner.apiKey)).toBe(0);
  });
});

describe("partner view", () => {
  it("shows each code's signups and the partner's net commission", async () => {
    const { partner, customer } = await referredCustomer();
    await call("POST", "/v1/referral-codes", partner.apiKey, { code: "QUIET" });
    await call("POST", "/v1/signup", undefined, { name: "Old", referralCode: "PARTNER20" });
    await db.query("update referral_attributions set created_at = now() - interval '13 months' where org_id <> $1", [customer.orgId]);
    await webhook({ kind: "invoice.paid", invoiceId: "in_s", customerId: `cus_${customer.orgId}`, amountCents: 10000, metadata: {} });
    await webhook({ kind: "charge.refunded", paymentIntentId: "pi_s", amountCents: 2500, invoice: { id: "in_s", paidCents: 10000 } });

    const stats = await call("GET", "/v1/referral-codes", partner.apiKey);
    expect(stats.codes).toEqual([
      expect.objectContaining({ code: "PARTNER20", commission_bps: 2000, months: 12, signups: 2, in_window: 1 }),
      expect.objectContaining({ code: "QUIET", signups: 0, in_window: 0 }),
    ]);
    expect(stats.commission).toEqual({ earnedCents: 2000, reversedCents: 500, netCents: 1500 });

    await webhook({ kind: "subscription.updated", providerSubscriptionId: "sub_ref", orgId: customer.orgId, planId: "scalvs_pro", status: "active",
      quantity: 1, periodStart: null, periodEnd: null, cancelAtPeriodEnd: false });
    const report = await call("GET", "/v1/admin/reports/revenue", "a".repeat(40));
    expect(report.customers).toEqual({ orgs: 3, paying: 1, newThisMonth: 3, referred: 2, referredPaying: 1 });
    expect((await call("GET", "/v1/referral-codes", customer.apiKey))).toEqual({ codes: [], commission: { earnedCents: 0, reversedCents: 0, netCents: 0 } });
  });
});
