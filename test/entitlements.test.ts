import { beforeEach, describe, expect, it } from "vitest";
import { migrate, pgliteDb, type Db } from "../src/db.js";
import { FakePayments } from "../src/payments.js";
import type { Ctx } from "../src/context.js";
import * as billing from "../src/services/billing.js";

let db: Db, ctx: Ctx, queries = 0;

beforeEach(async () => {
  const inner = await pgliteDb();
  await migrate(inner);
  // Count every statement, inside transactions too.
  const counted = (d: Db): Db => ({
    query: (q, p) => { queries++; return d.query(q, p); },
    exec: (q) => d.exec(q),
    tx: (fn) => d.tx((t) => fn(counted(t))),
  });
  db = counted(inner);
  ctx = { db, pay: new FakePayments(), config: { publicUrl: "https://infinitum.test", adminApiKey: "", tokenPayoutsEnabled: false } };
});

const product = (ent: any, id: string) => ent.products.find((p: any) => p.product === id);

describe("entitlements", () => {
  it("answers in a fixed number of queries, with usage per meter and plan", async () => {
    const { orgId } = await billing.createOrg(ctx, { name: "Acme", kind: "business" });
    const org = await billing.getOrg(db, orgId);
    const start = new Date(Date.now() - 86400_000), end = new Date(Date.now() + 29 * 86400_000);
    await billing.upsertSubscription(db, { providerSubscriptionId: "sub_1", orgId, planId: "scalvs_pro", status: "active", quantity: 1,
      periodStart: start, periodEnd: end, cancelAtPeriodEnd: false });
    await billing.recordUsage(ctx, org, { meter: "scalvs_agent_task", quantity: 30, idempotencyKey: "a" });
    await billing.recordUsage(ctx, org, { meter: "scalvs_agent_task", quantity: 12, idempotencyKey: "b" });
    await billing.recordUsage(ctx, org, { meter: "cumulus_storage_gb_month", quantity: 2, idempotencyKey: "c" });
    // Usage before the subscription period does not count against it.
    await db.query("insert into usage_events (id, org_id, meter, quantity, billed_as, cost_cents, idempotency_key, occurred_at) values ('use_old',$1,'scalvs_agent_task',500,'included',0,'old',$2)",
      [orgId, new Date(start.getTime() - 3 * 86400_000)]);

    queries = 0;
    const ent = await billing.entitlements(db, org);
    expect(queries).toBeLessThanOrEqual(3);

    expect(product(ent, "scalvs")).toMatchObject({ plan: "scalvs_pro", status: "active", overage: true,
      meters: { scalvs_agent_task: { included: 2000, used: 42 } } });
    expect(product(ent, "scalvs").period.start.toISOString()).toBe(start.toISOString());
    expect(product(ent, "cumulus")).toMatchObject({ plan: "cumulus_drive_free", status: "bundled", grantedBy: "firm_suite",
      meters: { cumulus_storage_gb_month: { included: 5, used: 2 } } });
    // Bundled through the $FIRM Suite free tier.
    expect(product(ent, "firmament")).toMatchObject({ plan: "firmament_dev", meters: { firmament_attestation: { used: 0 } } });
  });

  it("follows the most recently updated live subscription and ignores cancelled ones", async () => {
    const { orgId } = await billing.createOrg(ctx, { name: "Beta", kind: "business" });
    const org = await billing.getOrg(db, orgId);
    const e = { orgId, quantity: 1, periodStart: null, periodEnd: null, cancelAtPeriodEnd: false };
    await billing.upsertSubscription(db, { ...e, providerSubscriptionId: "sub_a", planId: "cumulus_drive_200", status: "active" });
    await billing.upsertSubscription(db, { ...e, providerSubscriptionId: "sub_b", planId: "cumulus_drive_2tb", status: "canceled" });
    expect(product(await billing.entitlements(db, org), "cumulus").plan).toBe("cumulus_drive_200");
    // Stripe never revives a canceled subscription; buying again makes a new one, which then wins.
    expect(await billing.upsertSubscription(db, { ...e, providerSubscriptionId: "sub_b", planId: "cumulus_drive_2tb", status: "active" })).toBe(false);
    expect(product(await billing.entitlements(db, org), "cumulus").plan).toBe("cumulus_drive_200");
    await billing.upsertSubscription(db, { ...e, providerSubscriptionId: "sub_c", planId: "cumulus_drive_2tb", status: "active" });
    expect(product(await billing.entitlements(db, org), "cumulus").plan).toBe("cumulus_drive_2tb");
  });
});

describe("usage bounds", () => {
  it("refuses non-finite and absurd quantities before recording anything", async () => {
    const { orgId } = await billing.createOrg(ctx, { name: "Bounds", kind: "business" });
    const org = await billing.getOrg(db, orgId);
    for (const quantity of [1e300, Infinity, NaN, billing.MAX_USAGE_PER_EVENT + 1])
      await expect(billing.recordUsage(ctx, org, { meter: "scalvs_agent_task", quantity, idempotencyKey: `q${quantity}` })).rejects.toMatchObject({ status: 400 });
    expect((await db.query("select count(*)::int as n from usage_events"))[0].n).toBe(0);
  });
});

describe("usage flush", () => {
  it("retries overage Stripe missed, and skips events too old for Stripe instead of blocking on them", async () => {
    const { orgId } = await billing.createOrg(ctx, { name: "Flush", kind: "business" });
    const org = await billing.getOrg(db, orgId);
    await billing.upsertSubscription(db, { providerSubscriptionId: "sub_f", orgId, planId: "scalvs_pro", status: "active", quantity: 1,
      periodStart: new Date(Date.now() - 86400_000), periodEnd: new Date(Date.now() + 29 * 86400_000), cancelAtPeriodEnd: false });
    const pay = ctx.pay as FakePayments;
    const report = pay.reportUsage.bind(pay);
    let down = true;
    pay.reportUsage = async (a) => { if (down) throw new Error("stripe down"); return report(a); };
    const errors = console.error, warn = console.warn;
    console.error = () => {}; console.warn = () => {};
    try {
      // 2000 included, then 50 tasks of overage at 2 cents.
      await billing.recordUsage(ctx, org, { meter: "scalvs_agent_task", quantity: 2050, idempotencyKey: "big" });
      await db.query(`insert into usage_events (id, org_id, meter, quantity, billed_as, cost_cents, idempotency_key, occurred_at)
        values ('use_ancient',$1,'scalvs_agent_task',10,'overage',20,'ancient', now() - interval '40 days')`, [orgId]);

      expect(await billing.flushUnreportedUsage(ctx)).toEqual({ pending: 1, sent: 0, expired: 1, expiredCents: 20 });
      down = false;
      expect(await billing.flushUnreportedUsage(ctx)).toEqual({ pending: 1, sent: 1, expired: 1, expiredCents: 20 });
      expect(pay.calls.filter((c) => c.op === "reportUsage").map((c) => c.args.quantity)).toEqual([50]);
      expect(await billing.flushUnreportedUsage(ctx)).toMatchObject({ pending: 0, sent: 0 });
    } finally { console.error = errors; console.warn = warn; }
  });
});
