import { describe, expect, it } from "vitest";
import { nodeId } from "../../src/ontology/lineage.js";
import { buildRevenueOntology } from "../../src/ontology/revenue.js";
import { buildRevenueLineage } from "../../src/ontology/revenue-lineage.js";

const ids = (w: { nodes: { id: string }[] }) => w.nodes.map((n) => n.id);

describe("revenue lineage: derived-field transforms", () => {
  const g = buildRevenueLineage(buildRevenueOntology());

  it("canceledAt derives from subscriptions.status and updated_at", () => {
    const up = ids(g.provenance(nodeId.field("Subscription", "canceledAt")));
    expect(up).toEqual(expect.arrayContaining([
      "transform:canceled_at_from_status", "column:postgres.subscriptions.status", "column:postgres.subscriptions.updated_at",
    ]));
  });

  it("UsageRecord.subscriptionId derives from usage meter and subscription product", () => {
    const up = ids(g.provenance(nodeId.field("UsageRecord", "subscriptionId")));
    expect(up).toEqual(expect.arrayContaining([
      "transform:usage_to_subscription", "column:postgres.usage_events.meter", "column:postgres.subscriptions.product",
    ]));
  });

  it("changing orgs.provider_customer_id impacts Invoice.orgId", () => {
    expect(ids(g.impact(nodeId.column("postgres.orgs", "provider_customer_id")))).toContain("field:Invoice.orgId");
  });

  it("every registered mapping has a transform that feeds its object", () => {
    for (const t of ["Customer", "Subscription", "Payment", "UsageRecord", "Plan", "Invoice"]) {
      const feeders = g.listEdges({ to: nodeId.object(t) }).filter((e) => e.from.startsWith("transform:"));
      expect(feeders.length, t).toBeGreaterThan(0);
    }
  });
});
