import { describe, expect, it } from "vitest";
import { describeFilter } from "../../src/ontology/metrics.js";

describe("describeFilter", () => {
  it("renders comparison ops with JSON-quoted values", () => {
    expect(describeFilter({ property: "status", op: "eq", value: "active" })).toBe('status eq "active"');
    expect(describeFilter({ property: "amountCents", op: "gte", value: 100 })).toBe("amountCents gte 100");
    expect(describeFilter({ property: "status", op: "in", value: ["a", "b"] })).toBe('status in ["a","b"]');
  });
  it("renders null checks without a value", () => {
    expect(describeFilter({ property: "endedAt", op: "is_null" })).toBe("endedAt is_null");
    expect(describeFilter({ property: "endedAt", op: "not_null" })).toBe("endedAt not_null");
  });
  it("renders and/or/not composition with grouping", () => {
    const f = {
      and: [
        { property: "a", op: "eq" as const, value: 1 },
        { or: [{ property: "b", op: "lt" as const, value: 2 }, { not: { property: "c", op: "is_null" as const } }] },
      ],
    };
    expect(describeFilter(f)).toBe("a eq 1 and (b lt 2 or not (c is_null))");
  });
});
