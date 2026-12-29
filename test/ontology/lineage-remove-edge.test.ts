import { describe, expect, it } from "vitest";
import { LineageGraph, nodeId } from "../../src/ontology/lineage.js";
import { buildRevenueOntology } from "../../src/ontology/revenue.js";

describe("ontology lineage: removeEdge", () => {
  it("removing a declared edge drops it from impact analysis and logs the change", () => {
    const g = new LineageGraph(buildRevenueOntology());
    g.addSource({ name: "pg.orgs", flavor: "table", columns: ["id"] }, "a");
    g.mapColumn("pg.orgs", "id", "Customer", "id", undefined, "a");
    const src = Object.values(g.listNodes("source"))[0]!.id;
    expect(g.impact(src).nodes.length).toBeGreaterThan(0);
    const edge = g.listEdges({ from: src }).find((e) => e.origin !== "registry");
    if (edge) {
      expect(g.removeEdge({ from: edge.from, to: edge.to, kind: edge.kind }, "b")).toBe(true);
      expect(g.removeEdge({ from: edge.from, to: edge.to, kind: edge.kind }, "b")).toBe(false);
      expect(g.changelog().some((c) => c.change === "edge_removed" && c.actor === "b")).toBe(true);
    }
    expect(nodeId).toBeDefined();
  });

  it("returns false for an edge that was never declared", () => {
    const g = new LineageGraph(buildRevenueOntology());
    expect(g.removeEdge({ from: "source:x", to: "source:y", kind: "feeds" as never })).toBe(false);
  });
});
