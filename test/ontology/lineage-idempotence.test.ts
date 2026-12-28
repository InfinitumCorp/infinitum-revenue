import { describe, expect, it } from "vitest";
import { LineageGraph } from "../../src/ontology/lineage.js";
import { OntologyValidationError } from "../../src/ontology/registry.js";
import { buildRevenueOntology } from "../../src/ontology/revenue.js";

function invalid(fn: () => unknown, match: RegExp) {
  let err: unknown;
  try { fn(); } catch (e) { err = e; }
  expect(err).toBeInstanceOf(OntologyValidationError);
  expect(JSON.stringify((err as OntologyValidationError).issues)).toMatch(match);
}

describe("ontology lineage: idempotence and collisions", () => {
  it("re-declaring an identical node or edge is a no-op and adds no audit entries", () => {
    const g = new LineageGraph(buildRevenueOntology());
    g.addSource({ name: "pg.orgs", flavor: "table", columns: ["id"] }, "a");
    g.mapColumn("pg.orgs", "id", "Customer", "id", undefined, "a");
    const before = g.changelog().length;
    g.addSource({ name: "pg.orgs", flavor: "table", columns: ["id"] }, "b");
    g.mapColumn("pg.orgs", "id", "Customer", "id", undefined, "b");
    expect(g.changelog()).toHaveLength(before);
  });

  it("keeps same-named nodes of different kinds separate and refuses a source column clash", () => {
    const g = new LineageGraph(buildRevenueOntology());
    g.addNode({ kind: "transform", name: "x" });
    g.addNode({ kind: "consumer", name: "x" });
    expect(g.node("consumer:x")?.kind).toBe("consumer");
    expect(g.node("transform:x")?.kind).toBe("transform");
    invalid(() => g.addSource({ name: "pg.t", flavor: "table", columns: ["a", "1bad"] }), /identifiers/);
  });

  it("rejects self-loop edges", () => {
    const g = new LineageGraph(buildRevenueOntology());
    g.addNode({ kind: "transform", name: "loop" });
    invalid(() => g.addEdge({ from: "transform:loop", to: "transform:loop", kind: "feeds" }), /loop to itself/);
  });

  it("changelog() returns copies that cannot alter the audit trail", () => {
    const g = new LineageGraph(buildRevenueOntology());
    g.addNode({ kind: "transform", name: "t" }, "alice");
    const log = g.changelog();
    log[0].actor = "mallory";
    log.pop();
    expect(g.changelog()).toHaveLength(1);
    expect(g.changelog()[0].actor).toBe("alice");
  });
});
