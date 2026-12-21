import { beforeEach, describe, expect, it } from "vitest";
import { PLANS, type Plan } from "../../src/catalog.js";
import { migrate, pgliteDb, type Db } from "../../src/db.js";
import { MetricEngine } from "../../src/ontology/metrics.js";
import { buildRevenueOntology } from "../../src/ontology/revenue.js";
import { OntologyStore } from "../../src/ontology/store.js";
import { syncRevenueOntology } from "../../src/ontology/sync.js";

// Importing the product's real tables and plan catalog into the ontology store.

let db: Db, store: OntologyStore;

const T0 = "2026-12-01T10:00:00Z";

async function seedTables() {
  await db.query("insert into orgs (id, name, email, kind, provider_customer_id, created_at) values ($1,$2,$3,$4,$5,$6)",
    ["org_a", "Acme", "ops@acme.test", "business", "cus_a", T0]);
  await db.query("insert into orgs (id, name, email, kind, created_at) values ($1,$2,$3,$4,$5)",
    ["org_b", "Bea", "bea@bea.test", "individual", T0]);
  await db.query(`insert into subscriptions (id, org_id, plan_id, product, status, quantity, current_period_end, cancel_at_period_end)
    values ($1,$2,$3,$4,$5,$6,$7,$8), ($9,$10,$11,$12,$13,$14,$15,$16)`,
    ["sub_1", "org_a", "scalvs_pro", "scalvs", "active", 1, T0, false,
      "sub_2", "org_b", "cumulus_sovereign", "cumulus", "canceled", 1, T0, true]);
  await db.query(`insert into payments (payment_intent_id, org_id, purpose, ref, amount_cents, refunded_cents, created_at)
    values ($1,$2,$3,$4,$5,$6,$7), ($8,$9,$10,$11,$12,$13,$14)`,
    ["pi_1", "org_a", "credits", "pack_50", "2900", "0", T0,
      "pi_2", "org_a", "invoice", "in_1", "4900", "0", T0]);
  await db.query(`insert into usage_events (id, org_id, meter, quantity, billed_as, cost_cents, idempotency_key, occurred_at)
    values ($1,$2,$3,$4,$5,$6,$7,$8)`,
    ["u_1", "org_a", "scalvs_agent_task", "1200", "overage", "2400", "k1", T0]);
}

const report = (reports: Awaited<ReturnType<typeof syncRevenueOntology>>, type: string) => reports.find((r) => r.type === type)!;

beforeEach(async () => {
  db = await pgliteDb();
  await migrate(db);
  store = new OntologyStore(db, buildRevenueOntology());
});

describe("ontology sync: revenue system of record", () => {
  it("imports the plan catalog and the tables, with typed properties and derived links", async () => {
    await seedTables();
    const reports = await syncRevenueOntology(db, store);

    // Every catalog plan, contract-channel ones included.
    expect(report(reports, "Plan")).toMatchObject({ read: PLANS.length, written: PLANS.length, failed: 0 });
    expect(reports.every((r) => r.failed === 0), JSON.stringify(reports.flatMap((r) => r.issues))).toBe(true);
    expect(report(reports, "Customer")).toMatchObject({ read: 2, written: 2 });
    expect(report(reports, "Subscription")).toMatchObject({ read: 2, written: 2 });
    expect(report(reports, "Payment")).toMatchObject({ read: 2, written: 2 });
    expect(report(reports, "UsageRecord")).toMatchObject({ read: 1, written: 1 });

    const plan = (await store.getObject("Plan", "cumulus_sovereign"))!;
    expect(plan.properties).toMatchObject({ channel: "contract", interval: "year", priceCents: 0 });
    const org = (await store.getObject("Customer", "org_a"))!;
    expect(org.properties).toMatchObject({ name: "Acme", kind: "business", providerCustomerId: "cus_a", createdAt: "2026-12-01T10:00:00.000Z" });

    // bigint/numeric columns arrive as strings from Postgres; they are stored as numbers.
    const pay = (await store.getObject("Payment", "pi_1"))!;
    expect(pay.properties).toMatchObject({ orgId: "org_a", purpose: "credits", ref: "pack_50", amountCents: 2900, refundedCents: 0 });
    const usage = (await store.getObject("UsageRecord", "u_1"))!;
    expect(usage.properties).toMatchObject({ quantity: 1200, costCents: 2400, billedAs: "overage" });

    // Links are derived from the foreign-key properties.
    const neighbours = await store.neighbours({ type: "Customer", pk: "org_a" }, { linkTypes: ["has_subscription"] });
    expect(neighbours.map((n) => n.object.pk)).toEqual(["sub_1"]);
    const planOf = await store.neighbours({ type: "Subscription", pk: "sub_1" }, { linkTypes: ["on_plan"] });
    expect(planOf.map((n) => n.object.pk)).toEqual(["scalvs_pro"]);
  });

  it("computes the derived monthlyAmountCents so MRR works on synced data", async () => {
    await seedTables();
    // per seat, monthly: 4900 x 3 seats.
    await db.query(`insert into subscriptions (id, org_id, plan_id, product, status, quantity) values ($1,$2,$3,$4,$5,$6)`,
      ["sub_seats", "org_a", "scalvs_team", "scalvs", "active", 3]);
    // A yearly, per-seat plan: 1200 cents per seat per year x 3 seats / 12 = 300 cents a month.
    const yearly: Plan = { id: "custom_y", product: "scalvs", name: "Custom yearly", channel: "sales_assisted", priceCents: 1200, interval: "year", perSeat: true };
    await db.query(`insert into subscriptions (id, org_id, plan_id, product, status, quantity) values ($1,$2,$3,$4,$5,$6)`,
      ["sub_y", "org_a", "custom_y", "scalvs", "active", 3]);
    await syncRevenueOntology(db, store, { plans: [...PLANS, yearly] });

    expect((await store.getObject("Subscription", "sub_seats"))!.properties.monthlyAmountCents).toBe(4900 * 3);
    expect((await store.getObject("Subscription", "sub_y"))!.properties.monthlyAmountCents).toBe(300);
    const metrics = new MetricEngine(db, store.registry);
    const mrr = await metrics.evaluate("mrr");
    // sub_1 (scalvs_pro, 2900) + sub_seats + sub_y; sub_2 is canceled.
    expect(mrr.total).toBe(2900 + 4900 * 3 + 300);
  });

  it("derives canceledAt from updated_at for canceled subscriptions only", async () => {
    await seedTables();
    await db.query("update subscriptions set updated_at = $1 where id = 'sub_2'", ["2026-12-05T08:00:00Z"]);
    await syncRevenueOntology(db, store);
    const canceled = (await store.getObject("Subscription", "sub_2"))!.properties;
    expect(new Date(String(canceled.canceledAt)).toISOString()).toBe("2026-12-05T08:00:00.000Z");
    expect((await store.getObject("Subscription", "sub_1"))!.properties.canceledAt).toBeUndefined();
  });

  it("derives UsageRecord.subscriptionId from the meter's product and the org's live subscription", async () => {
    await seedTables();
    // A canceled and a live subscription to the same product: the live one wins.
    await db.query(`insert into subscriptions (id, org_id, plan_id, product, status, quantity, updated_at) values ($1,$2,$3,$4,$5,$6,$7)`,
      ["sub_old", "org_a", "scalvs_pro", "scalvs", "canceled", 1, "2026-12-30T00:00:00Z"]);
    // Usage on a product the org does not subscribe to, and on an unknown meter, stays unlinked.
    await db.query(`insert into usage_events (id, org_id, meter, quantity, billed_as, cost_cents, idempotency_key, occurred_at)
      values ($1,$2,$3,$4,$5,$6,$7,$8), ($9,$10,$11,$12,$13,$14,$15,$16)`,
      ["u_2", "org_a", "cndctr_execution_credit", "5", "included", "0", "k2", T0, "u_3", "org_a", "legacy_meter", "1", "included", "0", "k3", T0]);
    await syncRevenueOntology(db, store);
    expect((await store.getObject("UsageRecord", "u_1"))!.properties.subscriptionId).toBe("sub_1");
    expect((await store.getObject("UsageRecord", "u_2"))!.properties.subscriptionId).toBeUndefined();
    expect((await store.getObject("UsageRecord", "u_3"))!.properties.subscriptionId).toBeUndefined();
  });

  it("is idempotent: unchanged rows keep their version, changed rows replace the object", async () => {
    await seedTables();
    await syncRevenueOntology(db, store);
    const before = (await store.getObject("Customer", "org_a"))!;
    const subBefore = (await store.getObject("Subscription", "sub_1"))!;

    const again = await syncRevenueOntology(db, store);
    expect(report(again, "Customer")).toMatchObject({ written: 0, unchanged: 2, failed: 0 });
    expect(report(again, "Subscription")).toMatchObject({ written: 0, unchanged: 2 });
    expect((await store.getObject("Customer", "org_a"))!.version).toBe(before.version);
    expect((await store.getObject("Subscription", "sub_1"))!.version).toBe(subBefore.version);

    await db.query("update orgs set name = $2 where id = $1", ["org_a", "Acme Holdings"]);
    const third = await syncRevenueOntology(db, store);
    expect(report(third, "Customer")).toMatchObject({ written: 1, unchanged: 1 });
    const after = (await store.getObject("Customer", "org_a"))!;
    expect(after.properties.name).toBe("Acme Holdings");
    expect(after.version).toBe(before.version + 1);
  });

  it("reports rows the ontology rejects instead of coercing or dropping them silently", async () => {
    await seedTables();
    await db.query(`insert into payments (payment_intent_id, org_id, purpose, ref, amount_cents) values ($1,$2,$3,$4,$5)`,
      ["pi_bad", "org_a", "mystery", "x", "100"]);
    // A subscription whose plan is not in the catalog: the plan foreign key cannot resolve.
    await db.query(`insert into subscriptions (id, org_id, plan_id, product, status, quantity) values ($1,$2,$3,$4,$5,$6)`,
      ["sub_orphan", "org_a", "gone_plan", "scalvs", "active", 1]);

    const reports = await syncRevenueOntology(db, store);
    const pay = report(reports, "Payment");
    expect(pay).toMatchObject({ read: 3, written: 2, failed: 1 });
    expect(pay.issues).toEqual([expect.objectContaining({ type: "Payment", pk: "pi_bad", message: expect.stringMatching(/purpose/) })]);
    expect(await store.getObject("Payment", "pi_bad")).toBeUndefined();

    const subs = report(reports, "Subscription");
    expect(subs).toMatchObject({ read: 3, written: 2, failed: 1 });
    expect(subs.issues[0]).toMatchObject({ pk: "sub_orphan" });
    expect(subs.issues[0]!.message).toMatch(/Plan gone_plan does not exist/);
    expect(await store.getObject("Subscription", "sub_orphan")).toBeUndefined();
  });

  it("links an invoice payment to its Invoice when the ontology knows it", async () => {
    await seedTables();
    await store.createObject("Customer", { id: "org_a", name: "Acme", kind: "business", createdAt: T0 });
    await store.createObject("Invoice", { id: "in_1", orgId: "org_a", status: "paid", currency: "usd", amountDueCents: 4900, amountPaidCents: 4900, createdAt: T0 });
    await syncRevenueOntology(db, store);

    const pay = (await store.getObject("Payment", "pi_2"))!;
    expect(pay.properties).toMatchObject({ purpose: "invoice", ref: "in_1", invoiceId: "in_1" });
    const settles = await store.neighbours({ type: "Payment", pk: "pi_2" }, { linkTypes: ["settles"] });
    expect(settles.map((n) => n.object.pk)).toEqual(["in_1"]);
    // pi_1 (credits) is not linked to an invoice.
    expect((await store.getObject("Payment", "pi_1"))!.properties.invoiceId).toBeUndefined();
  });
});
