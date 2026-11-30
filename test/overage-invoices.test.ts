import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { migrate, pgliteDb, type Db } from "../src/db.js";
import { AmbiguousPaymentError, FakePayments } from "../src/payments.js";
import type { Ctx } from "../src/context.js";
import * as billing from "../src/services/billing.js";

const ADMIN = "a".repeat(40);
let db: Db, pay: FakePayments, ctx: Ctx, app: ReturnType<typeof createApp>, n = 0;
const quiet = { error: console.error, warn: console.warn };

beforeEach(async () => {
  db = await pgliteDb();
  await migrate(db);
  pay = new FakePayments();
  ctx = { db, pay, config: { publicUrl: "https://infinitum.test", adminApiKey: ADMIN, tokenPayoutsEnabled: false } };
  app = createApp(ctx);
  console.error = () => {}; console.warn = () => {};
});
afterEach(() => { console.error = quiet.error; console.warn = quiet.warn; });

const admin = async (path: string, body?: unknown) => {
  const res = await app.request(path, { method: "POST", headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as any };
};
const org = async (name: string) => (await billing.createOrg(ctx, { name, kind: "business" })).orgId;
/** An overage event `days` old, worth `cents`. */
const overage = (orgId: string, days: number, cents: number, extra: { reported?: boolean } = {}) =>
  db.query(`insert into usage_events (id, org_id, meter, quantity, billed_as, cost_cents, idempotency_key, occurred_at, reported_at)
    values ($1,$2,'scalvs_agent_task',$3,'overage',$4,$1, now() - ($5 || ' days')::interval, $6)`,
    [`use_${++n}`, orgId, cents / 2, cents, String(days), extra.reported ? new Date() : null]);
const invoices = () => pay.calls.filter((c) => c.op === "sendInvoice").map((c) => c.args);

describe("late overage invoices", () => {
  it("bills overage too old for Stripe meters on one invoice per org, once", async () => {
    const a = await org("Alpha"), b = await org("Beta"), tiny = await org("Tiny");
    await overage(a, 40, 300); await overage(a, 50, 200.4);
    await overage(a, 10, 999);                 // recent: still the meter flush's job
    await overage(a, 60, 700, { reported: true }); // reached Stripe already
    await overage(b, 37, 120);
    await overage(b, 35.5, 900);               // past Stripe's window, but the flush might still be sending it: not yet
    await overage(tiny, 45, 20);               // below Stripe's minimum charge

    const dry = await admin("/v1/admin/usage/invoice-expired?dryRun=true");
    expect(dry.body).toEqual({ dryRun: true, belowMinimum: 1,
      orgs: expect.arrayContaining([{ orgId: a, events: 2, amountCents: 500 }, { orgId: b, events: 1, amountCents: 120 }]) });
    expect(invoices()).toHaveLength(0);

    const run = await admin("/v1/admin/usage/invoice-expired");
    expect(run.body).toMatchObject({ created: 2, sent: 2, failed: 0, needsReview: 0, belowMinimum: 1 });
    const sent = invoices();
    expect(sent.map((i) => i.amountCents).sort()).toEqual([120, 500]);
    expect(sent.find((i) => i.amountCents === 500)).toMatchObject({ customerId: `cus_${a}`, metadata: { org_id: a } });
    expect(sent[0].idempotencyKey).toMatch(/^overage_ovi_/);

    // Nothing is billed twice, and the meter flush stops counting them as expired.
    expect((await admin("/v1/admin/usage/invoice-expired")).body).toMatchObject({ created: 0, sent: 0 });
    expect(invoices()).toHaveLength(2);
    // Left: Tiny's (below the minimum) and Beta's 35.5-day event, claimable from tomorrow.
    expect(await billing.flushUnreportedUsage(ctx)).toMatchObject({ expired: 2, expiredCents: 920 });

    // The customer pays; the invoice is marked paid.
    const [inv] = await db.query("select * from overage_invoices where org_id=$1", [a]);
    expect(inv).toMatchObject({ status: "sent", events: 2 });
    await app.request("/v1/webhooks/payments", { method: "POST", headers: { "stripe-signature": "test" }, body: JSON.stringify({
      eventId: "evt_ovi", kind: "invoice.paid", invoiceId: inv.provider_invoice_id, customerId: `cus_${a}`, amountCents: 500,
      metadata: { overage_invoice_id: inv.id, org_id: a } }) });
    expect((await db.query("select status from overage_invoices where id=$1", [inv.id]))[0].status).toBe("paid");
    const report = (await (await app.request("/v1/admin/reports/revenue", { headers: { authorization: `Bearer ${ADMIN}` } })).json()) as any;
    expect(report.lateOverage).toEqual({ invoiced: 620, paid: 500, unsent: 0 });
  });

  it("resends an invoice whose outcome was unknown with the same key, and never claims its events twice", async () => {
    const a = await org("Retry");
    await overage(a, 40, 400);
    const send = pay.sendInvoice.bind(pay);
    let down = true;
    pay.sendInvoice = async (x) => { if (down) { pay.calls.push({ op: "sendInvoice", args: x }); throw new AmbiguousPaymentError(new Error("timeout")); } return send(x); };

    expect((await admin("/v1/admin/usage/invoice-expired")).body).toMatchObject({ created: 1, sent: 0, failed: 1 });
    // More late usage arrives before the retry: it gets its own invoice, not folded into the unsent one.
    await overage(a, 41, 100);
    down = false;
    expect((await admin("/v1/admin/usage/invoice-expired")).body).toMatchObject({ created: 1, sent: 2, failed: 0 });

    const keys = invoices().map((i) => `${i.idempotencyKey}:${i.amountCents}`);
    expect(keys).toHaveLength(3);
    expect(keys[0]).toBe(keys[1]); // the failed one went again under the same key and amount
    expect(new Set(keys).size).toBe(2);
    const rows = await db.query("select amount_cents, status from overage_invoices order by amount_cents");
    expect(rows.map((r) => [Number(r.amount_cents), r.status])).toEqual([[100, "sent"], [400, "sent"]]);
  });

  it("hands an invoice still unsent after a day to a person instead of resending it", async () => {
    const a = await org("Stuck");
    await overage(a, 40, 400);
    pay.sendInvoice = async () => { throw new Error("card_declined"); };
    await admin("/v1/admin/usage/invoice-expired");
    await db.query("update overage_invoices set created_at = now() - interval '2 days'");
    expect((await admin("/v1/admin/usage/invoice-expired")).body).toMatchObject({ created: 0, sent: 0, failed: 0, needsReview: 1 });
  });

  it("keeps the Stripe invoice id when the invoice is paid before the send is recorded", async () => {
    const a = await org("Prepaid");
    await overage(a, 40, 400);
    const send = pay.sendInvoice.bind(pay);
    // A customer balance pays the invoice on finalize; Stripe's invoice.paid lands before sendInvoice returns.
    pay.sendInvoice = async (x) => {
      const out = await send(x);
      await db.query("update overage_invoices set status='paid', paid_at=now() where id=$1", [x.metadata.overage_invoice_id]);
      return out;
    };
    await admin("/v1/admin/usage/invoice-expired");
    const [row] = await db.query("select status, provider_invoice_id from overage_invoices where org_id=$1", [a]);
    expect(row.status).toBe("paid");
    expect(row.provider_invoice_id).toMatch(/^in_/);
  });

  it("is admin-only", async () => {
    const res = await app.request("/v1/admin/usage/invoice-expired", { method: "POST", headers: { authorization: "Bearer nope" } });
    expect(res.status).toBe(401);
  });
});
