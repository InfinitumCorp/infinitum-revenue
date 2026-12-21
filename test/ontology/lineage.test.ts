import { describe, expect, it } from "vitest";
import { migrate, pgliteDb } from "../../src/db.js";
import { LineageGraph, loadLineage, nodeId, saveLineage } from "../../src/ontology/lineage.js";
import { OntologyValidationError } from "../../src/ontology/registry.js";
import { buildRevenueOntology } from "../../src/ontology/revenue.js";
import { buildRevenueLineage, REVENUE_TABLE_MAPPINGS } from "../../src/ontology/revenue-lineage.js";
import { SCHEMA_SQL } from "../../src/schema.js";

const clock = () => {
  let t = Date.parse("2026-12-20T12:00:00.000Z");
  return () => new Date((t += 1000));
};

function invalid(fn: () => unknown, match?: RegExp) {
  let err: unknown;
  try { fn(); } catch (e) { err = e; }
  expect(err).toBeInstanceOf(OntologyValidationError);
  if (match) expect(JSON.stringify((err as OntologyValidationError).issues)).toMatch(match);
}

describe("ontology lineage: registry-derived edges", () => {
  it("derives object -> field, key fields -> links and field/metric -> metric", () => {
    const g = new LineageGraph(buildRevenueOntology());
    expect(g.node("object:Customer")?.kind).toBe("object");
    expect(g.listEdges({ from: "object:Customer", to: "field:Customer.name" })).toHaveLength(1);
    // has_subscription is backed by Subscription.orgId and joins Customer.id
    const intoLink = g.listEdges({ to: "link:has_subscription" }).map((e) => e.from).sort();
    expect(intoLink).toEqual(["field:Customer.id", "field:Subscription.id", "field:Subscription.orgId"]);
    // mrr reads monthlyAmountCents, filters on status, groups by product/planId/status
    const intoMrr = g.listEdges({ to: "metric:mrr" }).map((e) => `${e.kind} ${e.from}`).sort();
    expect(intoMrr).toEqual([
      "computes field:Subscription.monthlyAmountCents",
      "computes field:Subscription.planId",
      "computes field:Subscription.product",
      "computes field:Subscription.status",
    ]);
    // a count with no property reads the object itself; composites compose
    expect(g.listEdges({ to: "metric:churned_subscriptions" }).map((e) => e.from)).toContain("field:Subscription.status");
    expect(g.listEdges({ to: "metric:ltv" }).map((e) => `${e.kind} ${e.from}`)).toEqual(expect.arrayContaining(["composes metric:arpa", "composes metric:churn_rate"]));
    expect(g.listEdges({ origin: "declared" })).toEqual([]);
  });

  it("follows registry changes on refresh", () => {
    const reg = buildRevenueOntology();
    const g = new LineageGraph(reg);
    reg.registerMetric({
      apiName: "overage_cost", description: "Overage usage cost.", unit: "cents",
      computation: { kind: "aggregate", objectType: "UsageRecord", fn: "sum", property: "costCents", filter: { property: "billedAs", op: "eq", value: "overage" } },
    });
    expect(g.node("metric:overage_cost")).toBeUndefined();
    g.refresh();
    expect(g.listEdges({ to: "metric:overage_cost" }).map((e) => e.from).sort()).toEqual(["field:UsageRecord.billedAs", "field:UsageRecord.costCents"]);
    reg.deprecateMetric("overage_cost", "test");
    g.refresh();
    expect(g.node("metric:overage_cost")?.deprecated).toBe(true);
  });
});

describe("ontology lineage: declared edges", () => {
  it("validates kinds, endpoints, via transforms and cycles, and audits every change", () => {
    const g = new LineageGraph(buildRevenueOntology(), clock());
    g.addSource({ name: "postgres.orgs", flavor: "table", columns: ["id", "name"] }, "alice");
    g.addNode({ kind: "transform", name: "copy" }, "alice");
    g.addNode({ kind: "consumer", name: "agent.revenue_analyst", flavor: "agent" }, "alice");
    const e = g.mapColumn("postgres.orgs", "name", "Customer", "name", "copy", "bob");
    expect(e).toMatchObject({ kind: "maps_to", via: "transform:copy", origin: "declared", recordedBy: "bob", recordedAt: expect.stringMatching(/^2026-12-20T12:00:\d\d\.000Z$/) });

    invalid(() => g.addEdge({ from: "column:postgres.orgs.name", to: "metric:mrr", kind: "maps_to" }), /cannot end at a metric/);
    invalid(() => g.addEdge({ from: "consumer:agent.revenue_analyst", to: "transform:copy", kind: "feeds" }), /cannot start at a consumer/);
    invalid(() => g.addEdge({ from: "column:postgres.orgs.nope", to: "field:Customer.name", kind: "maps_to" }), /unknown node/);
    invalid(() => g.addEdge({ from: "field:Customer.id", to: "metric:mrr", kind: "computes" }), /derived from the registry/);
    invalid(() => g.addEdge({ from: "column:postgres.orgs.id", to: "field:Customer.id", kind: "maps_to", via: "metric:mrr" }), /not a declared transform/);
    invalid(() => g.addNode({ kind: "object" as never, name: "Customer" }), /source, transform or consumer/);
    invalid(() => g.addNode({ kind: "consumer", name: "bad name; drop" }), /1-200 chars/);
    invalid(() => g.addSource({ name: "postgres.x", flavor: "table", columns: ["ok", "bad-col"] }), /identifiers/);

    // field -> transform -> field is fine; closing the loop is not
    g.addNode({ kind: "transform", name: "t2" });
    g.addEdge({ from: "field:Customer.name", to: "transform:t2", kind: "derives" });
    g.addEdge({ from: "transform:t2", to: "field:Customer.email", kind: "derives" });
    invalid(() => g.addEdge({ from: "field:Customer.email", to: "transform:t2", kind: "derives" }), /cycle/);

    g.addEdge({ from: "metric:mrr", to: "consumer:agent.revenue_analyst", kind: "reads" }, "carol");
    expect(g.removeEdge({ from: "metric:mrr", to: "consumer:agent.revenue_analyst", kind: "reads" }, "carol")).toBe(true);
    expect(g.removeEdge({ from: "metric:mrr", to: "consumer:agent.revenue_analyst", kind: "reads" })).toBe(false);
    invalid(() => g.removeEdge({ from: "object:Customer", to: "field:Customer.name", kind: "has_field" }), /only with the registry/);

    const log = g.changelog();
    expect(log.map((c) => c.change)).toEqual(expect.arrayContaining(["node_added", "edge_added", "edge_removed"]));
    expect(log.at(-1)).toMatchObject({ actor: "carol", change: "edge_removed" });
    for (let i = 1; i < log.length; i++) expect(log[i].at >= log[i - 1].at).toBe(true);
  });
});

describe("ontology lineage: impact and provenance (revenue domain)", () => {
  it("a Plan price change reaches monthly amount, MRR, ARR, ARPA, LTV and the consumers reading them", () => {
    const g = buildRevenueLineage(buildRevenueOntology());
    g.addNode({ kind: "consumer", name: "agent.revenue_analyst", flavor: "agent" });
    g.addEdge({ from: "metric:ltv", to: "consumer:agent.revenue_analyst", kind: "reads" });
    const hit = g.impact(nodeId.column("catalog.PLANS", "priceCents"));
    expect(hit.byKind.field).toEqual(expect.arrayContaining(["field:Plan.priceCents", "field:Subscription.monthlyAmountCents"]));
    expect(hit.byKind.metric?.sort()).toEqual(["metric:arpa", "metric:arr", "metric:ltv", "metric:mrr"]);
    expect(hit.byKind.consumer).toEqual(["consumer:agent.revenue_analyst"]);
    expect(hit.byKind.metric).not.toContain("metric:churn_rate"); // churn does not read prices
    const ltv = hit.nodes.find((n) => n.id === "metric:ltv")!;
    expect(ltv.path[0]).toBe("column:catalog.PLANS.priceCents");
    expect(ltv.path).toContain("transform:normalise_monthly_amount");
    expect(ltv.path.at(-1)).toBe("metric:ltv");
    expect(hit.truncated).toBe(false);

    // Subscription.status feeds churn and MRR, and through them LTV
    const status = g.impact(nodeId.field("Subscription", "status"));
    expect(status.byKind.metric).toEqual(expect.arrayContaining(["metric:mrr", "metric:churn_rate", "metric:ltv", "metric:paid_subscriptions"]));

    // provenance of Invoice.orgId: the Stripe customer and orgs.provider_customer_id
    const prov = g.provenance(nodeId.field("Invoice", "orgId"));
    expect(prov.byKind.column?.sort()).toEqual(["column:postgres.orgs.provider_customer_id", "column:stripe.invoices.customer"]);
    expect(prov.byKind.source?.sort()).toEqual(["source:postgres.orgs", "source:stripe.invoices"]);
    expect(prov.byKind.transform).toContain("transform:resolve_org_by_customer");
    // object-level lineage stays per table: Subscription comes from its own table only
    expect(g.provenance("object:Subscription").byKind.source).toEqual(["source:postgres.subscriptions"]);

    // provenance of LTV ends at real sources
    expect(g.provenance("metric:ltv").byKind.source?.sort()).toEqual(["source:catalog.PLANS", "source:postgres.subscriptions"]);
  });

  it("limits depth honestly and rejects unknown nodes and bad limits", () => {
    const g = buildRevenueLineage(buildRevenueOntology());
    const shallow = g.impact(nodeId.column("catalog.PLANS", "priceCents"), { maxDepth: 2 });
    expect(shallow.nodes.every((n) => n.depth <= 2)).toBe(true);
    expect(shallow.truncated).toBe(true);
    expect(g.impact("metric:ltv").nodes).toEqual([]);
    invalid(() => g.impact("metric:nope"), /unknown node/);
    invalid(() => g.impact("metric:mrr", { maxDepth: 0 }), /maxDepth/);
    invalid(() => g.impact("metric:mrr", { maxNodes: 1e9 }), /maxNodes/);
    expect(g.impact("source:postgres.subscriptions", { maxNodes: 3 })).toMatchObject({ truncated: true });
  });

  it("maps only real Postgres columns and reports the fields that still have no source", () => {
    for (const m of REVENUE_TABLE_MAPPINGS) {
      const body = SCHEMA_SQL.match(new RegExp(`create table if not exists ${m.table} \\(([\\s\\S]*?)\\n\\);`))?.[1];
      expect(body, m.table).toBeDefined();
      for (const col of Object.keys(m.columns)) expect(body, `${m.table}.${col}`).toMatch(new RegExp(`^\\s+${col}\\s`, "m"));
    }
    const g = buildRevenueLineage(buildRevenueOntology());
    expect(g.unsourcedFields()).toEqual(["field:Subscription.canceledAt", "field:UsageRecord.subscriptionId"]);
    // Payment.invoiceId is sourced: payments has no invoice_id column, invoice payments keep it in ref.
    expect(g.provenance("field:Payment.invoiceId").nodes.map((n) => n.id)).toEqual(expect.arrayContaining(["column:postgres.payments.ref", "column:postgres.payments.purpose"]));
  });
});

describe("ontology lineage: persistence", () => {
  it("round-trips through Postgres, keeps audit stamps and re-derives registry edges", async () => {
    const db = await pgliteDb();
    await migrate(db);
    const reg = buildRevenueOntology();
    const g = buildRevenueLineage(reg, clock());
    g.addNode({ kind: "consumer", name: "action.change_plan", flavor: "action" }, "ops");
    g.addEdge({ from: "field:Subscription.planId", to: "consumer:action.change_plan", kind: "reads" }, "ops");
    await saveLineage(db, g);
    const snap = g.toJSON();
    expect(snap.edges.every((e) => e.origin === "declared")).toBe(true);

    const back = (await loadLineage(db, reg))!;
    expect(back.toJSON()).toEqual(snap);
    expect(back.listEdges().length).toBe(g.listEdges().length);
    expect(back.impact("field:Plan.priceCents").byKind).toEqual(g.impact("field:Plan.priceCents").byKind);
    expect(back.listEdges({ to: "consumer:action.change_plan" })[0]).toMatchObject({ recordedBy: "ops" });
    expect(await loadLineage(db, reg, "missing")).toBeUndefined();
    await saveLineage(db, back); // upsert
    expect((await db.query(`select count(*)::int as n from ontology_lineage`))[0].n).toBe(1);
  });

  it("refuses tampered or stale snapshots", () => {
    const reg = buildRevenueOntology();
    const snap = buildRevenueLineage(reg).toJSON();
    invalid(() => LineageGraph.fromJSON({ ...snap, format: "x" as never }, reg), /format/);
    invalid(() => LineageGraph.fromJSON({ ...snap, nodes: [...snap.nodes, { id: "object:Evil", kind: "object", name: "Evil" }] }, reg), /not persisted/);
    const cyclic = { ...snap, edges: [...snap.edges, { from: "field:Subscription.monthlyAmountCents", to: "transform:normalise_monthly_amount", kind: "derives" as const, origin: "declared" as const }] };
    invalid(() => LineageGraph.fromJSON(cyclic, reg), /cycle/);
    const moved = { ...snap, edges: snap.edges.map((e) => (e.kind === "has_column" && e.to === "column:postgres.orgs.name" ? { ...e, from: "source:stripe.invoices" } : e)) };
    invalid(() => LineageGraph.fromJSON(moved, reg), /has_column/);
    // a snapshot pointing at a field the registry does not have
    const stale = { ...snap, edges: [...snap.edges, { from: "column:postgres.orgs.name", to: "field:Customer.legacyName", kind: "maps_to" as const, origin: "declared" as const }] };
    invalid(() => LineageGraph.fromJSON(stale, reg), /unknown node field:Customer.legacyName/);
  });
});
