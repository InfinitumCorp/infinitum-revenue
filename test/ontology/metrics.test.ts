import { beforeEach, describe, expect, it } from "vitest";
import { migrate, pgliteDb, type Db } from "../../src/db.js";
import { MetricEngine } from "../../src/ontology/metrics.js";
import { OntologyValidationError } from "../../src/ontology/registry.js";
import { buildRevenueOntology } from "../../src/ontology/revenue.js";
import { OntologyStore } from "../../src/ontology/store.js";

const T0 = "2026-12-01T00:00:00.000Z";

/** Deterministic book: org_a pays for sub_1 (pro_m, 49.00) and sub_2 (ent_y, 300.00, past_due); org_b churned sub_3. */
async function seed(store: OntologyStore) {
  await store.createObject("Customer", { id: "org_a", name: "Acme", kind: "business", email: "ops@acme.test", createdAt: T0 });
  await store.createObject("Customer", { id: "org_b", name: "Bea", kind: "individual", createdAt: T0 });
  await store.createObject("Plan", { id: "pro_m", product: "core", name: "Pro", channel: "self_serve", priceCents: 4900, interval: "month" });
  await store.createObject("Plan", { id: "ent_y", product: "core", name: "Enterprise", channel: "sales_assisted", priceCents: 120000, interval: "year", perSeat: true });
  await store.createObject("Subscription", { id: "sub_1", orgId: "org_a", planId: "pro_m", product: "core", status: "active", quantity: 1, monthlyAmountCents: 4900 });
  await store.createObject("Subscription", { id: "sub_2", orgId: "org_a", planId: "ent_y", product: "core", status: "past_due", quantity: 3, monthlyAmountCents: 30000 });
  await store.createObject("Subscription", { id: "sub_3", orgId: "org_b", planId: "pro_m", product: "core", status: "canceled", quantity: 1, monthlyAmountCents: 4900 });
  await store.createObject("Invoice", { id: "in_1", orgId: "org_a", status: "paid", currency: "usd", amountDueCents: 4900, amountPaidCents: 4900, createdAt: T0 });
  await store.createObject("Invoice", { id: "in_2", orgId: "org_b", status: "open", currency: "usd", amountDueCents: 4900, amountPaidCents: 0, createdAt: "2026-12-05T00:00:00Z" });
}

async function invalid(p: Promise<unknown>, message: RegExp) {
  const e = await p.then(() => undefined, (err) => err);
  expect(e).toBeInstanceOf(OntologyValidationError);
  expect(JSON.stringify((e as OntologyValidationError).issues)).toMatch(message);
}

let db: Db, store: OntologyStore, engine: MetricEngine;
beforeEach(async () => {
  db = await pgliteDb();
  await migrate(db);
  const reg = buildRevenueOntology();
  store = new OntologyStore(db, reg);
  engine = new MetricEngine(db, reg);
});

describe("ontology metrics: governed KPIs from stored objects", () => {
  it("computes MRR, ARR, churn rate and LTV over the whole book", async () => {
    await seed(store);
    const [mrr, arr, churn, ltv, arpa, paying] = await engine.evaluateMany(["mrr", "arr", "churn_rate", "ltv", "arpa", "paying_customers"]);
    expect(mrr).toMatchObject({ metric: "mrr", unit: "cents", version: 1, total: 34900, groups: [], warnings: [] });
    expect(arr!.total).toBe(34900 * 12);
    expect(churn!.total).toBeCloseTo(1 / 3, 12); // 1 canceled of 3 that ever paid
    expect(paying!.total).toBe(1); // org_a counted once for two subscriptions
    expect(arpa!.total).toBe(34900);
    expect(ltv!.total).toBeCloseTo(34900 * 3, 6);
    expect(arr!.formula).toBe('(sum(Subscription.monthlyAmountCents | status in ["active","past_due"])) x 12');
  });

  it("matches a hand computation over search results (one canonical definition)", async () => {
    await seed(store);
    const { objects } = await store.search("Subscription", { filter: { property: "status", op: "in", value: ["active", "past_due"] } });
    const manual = objects.reduce((s, o) => s + Number(o.properties.monthlyAmountCents), 0);
    expect((await engine.evaluate("mrr")).total).toBe(manual);
    // a write changes the governed number immediately
    await store.updateObject("Subscription", "sub_1", { status: "canceled" });
    expect((await engine.evaluate("mrr")).total).toBe(30000);
    expect((await engine.evaluate("churn_rate")).total).toBeCloseTo(2 / 3, 12);
  });

  it("groups by governed properties and combines composite metrics group by group", async () => {
    await seed(store);
    const ltv = await engine.evaluate("ltv", { groupBy: ["planId"] });
    expect(ltv.groups).toEqual([
      { key: { planId: "ent_y" }, value: null }, // no churn yet: lifetime undefined, not infinite
      { key: { planId: "pro_m" }, value: 9800 }, // 4900 / (1/2)
    ]);
    expect(ltv.total).toBeCloseTo(104700, 6);
    const mrr = await engine.evaluate("mrr", { groupBy: ["product", "status"] });
    expect(mrr.groups).toEqual([
      { key: { product: "core", status: "active" }, value: 4900 },
      { key: { product: "core", status: "past_due" }, value: 30000 },
    ]);
    // a plan with only churned subscriptions still shows up for churn, with 0 MRR parts
    await store.updateObject("Subscription", "sub_1", { status: "canceled" });
    const arpa = await engine.evaluate("arpa", { groupBy: ["planId"] });
    expect(arpa.groups).toEqual([{ key: { planId: "ent_y" }, value: 30000 }]);
    const churn = await engine.evaluate("churn_rate", { groupBy: ["planId"] });
    expect(churn.groups).toEqual([{ key: { planId: "ent_y" }, value: 0 }, { key: { planId: "pro_m" }, value: 1 }]);
  });

  it("scopes with a governed where filter and reports empty populations honestly", async () => {
    await seed(store);
    expect((await engine.evaluate("mrr", { where: { property: "planId", op: "eq", value: "pro_m" } })).total).toBe(4900);
    const none = { property: "product", op: "eq" as const, value: "nothing" };
    expect((await engine.evaluate("mrr", { where: none })).total).toBe(0);
    expect((await engine.evaluate("churn_rate", { where: none })).total).toBeNull(); // 0 / 0
    expect((await engine.evaluate("ltv", { where: none, groupBy: ["planId"] })).groups).toEqual([]);
  });

  it("refuses ungoverned grouping, personal data and bad scopes", async () => {
    await seed(store);
    await invalid(engine.evaluate("nope"), /not a registered metric/);
    await invalid(engine.evaluate("mrr", { groupBy: ["orgId"] }), /cannot be grouped by orgId/);
    await invalid(engine.evaluate("churn_rate", { groupBy: ["status"] }), /cannot be grouped by status/);
    await invalid(engine.evaluate("mrr", { groupBy: ["product", "product"] }), /duplicate/);
    await invalid(engine.evaluate("mrr", { groupBy: "product" as any }), /must be a list/);
    await invalid(engine.evaluate("mrr", { where: { property: "nope", op: "eq", value: 1 } }), /does not exist/);
    await invalid(engine.evaluate("mrr", { where: { property: "quantity", op: "eq", value: "x" } }), /value/);
    await invalid(engine.evaluateMany([]), /1 to 20/);
  });

  it("evaluates timestamp aggregates, products and deprecated metrics with a warning", async () => {
    await seed(store);
    const reg = engine.registry;
    reg.registerMetric({ apiName: "first_invoice_at", description: "Earliest invoice", unit: "number", computation: { kind: "aggregate", objectType: "Invoice", fn: "min", property: "createdAt" } });
    reg.registerMetric({ apiName: "avg_due", description: "Average amount due", unit: "cents", computation: { kind: "aggregate", objectType: "Invoice", fn: "avg", property: "amountDueCents" }, groupableBy: ["status"] });
    reg.registerMetric({ apiName: "invoice_count", description: "Invoices", unit: "count", computation: { kind: "aggregate", objectType: "Invoice", fn: "count" }, groupableBy: ["status"] });
    reg.registerMetric({ apiName: "due_book", description: "avg x count", unit: "cents", computation: { kind: "product", factors: ["avg_due", "invoice_count"] }, groupableBy: ["status"] });
    expect((await engine.evaluate("first_invoice_at")).total).toBe(Date.parse(T0));
    expect((await engine.evaluate("due_book")).total).toBe(9800);
    expect((await engine.evaluate("due_book", { groupBy: ["status"] })).groups).toEqual([
      { key: { status: "open" }, value: 4900 }, { key: { status: "paid" }, value: 4900 },
    ]);
    expect((await engine.evaluate("avg_due", { where: { property: "status", op: "eq", value: "void" } })).total).toBeNull();
    reg.deprecateMetric("avg_due", "use due_book", "due_book");
    expect((await engine.evaluate("avg_due")).warnings).toEqual(["avg_due is deprecated: use due_book (use due_book)"]);
  });
});
