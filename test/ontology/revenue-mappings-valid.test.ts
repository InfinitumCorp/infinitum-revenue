import { describe, expect, it } from "vitest";
import { buildRevenueOntology } from "../../src/ontology/revenue.js";
import { REVENUE_TABLE_MAPPINGS } from "../../src/ontology/revenue-lineage.js";

describe("revenue table mappings", () => {
  const reg = buildRevenueOntology();

  it("map to registered object types and declared properties, with no duplicate targets", () => {
    for (const m of REVENUE_TABLE_MAPPINGS) {
      const type = reg.getObjectType(m.type);
      expect(type, `${m.table} -> ${m.type}`).toBeDefined();
      const props = (type as unknown as { properties: Record<string, unknown> | { apiName: string }[] }).properties;
      const names = Array.isArray(props) ? props.map((p) => p.apiName) : Object.keys(props);
      const targets = Object.values(m.columns);
      for (const t of targets) expect(names, `${m.table}.${t}`).toContain(t);
      expect(new Set(targets).size).toBe(targets.length);
    }
  });

  it("covers each table only once", () => {
    const tables = REVENUE_TABLE_MAPPINGS.map((m) => m.table);
    expect(new Set(tables).size).toBe(tables.length);
  });
});
