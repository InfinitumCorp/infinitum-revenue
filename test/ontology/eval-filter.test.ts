import { describe, expect, it } from "vitest";
import { evalFilter } from "../../src/ontology/actions.js";

const t: any = { properties: { n: { type: "number" }, at: { type: "timestamp" }, s: { type: "string" } } };

describe("evalFilter", () => {
  it("compares timestamps by instant, not string", () => {
    const o = { at: "2026-01-01T03:00:00+03:00" };
    expect(evalFilter(t, o, { property: "at", op: "eq", value: "2026-01-01T00:00:00Z" })).toBe(true);
    expect(evalFilter(t, o, { property: "at", op: "gt", value: "2025-12-31T23:59:59Z" })).toBe(true);
  });
  it("treats missing values as non-matching except null checks", () => {
    expect(evalFilter(t, {}, { property: "n", op: "gt", value: 0 })).toBe(false);
    expect(evalFilter(t, { n: null }, { property: "n", op: "is_null" })).toBe(true);
    expect(evalFilter(t, { n: 0 }, { property: "n", op: "not_null" })).toBe(true);
  });
  it("supports in, and/or/not combinators", () => {
    const o = { n: 5, s: "a" };
    expect(evalFilter(t, o, { property: "s", op: "in", value: ["a", "b"] })).toBe(true);
    expect(evalFilter(t, o, { and: [{ property: "n", op: "gte", value: 5 }, { not: { property: "s", op: "eq", value: "z" } }] })).toBe(true);
    expect(evalFilter(t, o, { or: [{ property: "n", op: "lt", value: 1 }, { property: "s", op: "neq", value: "a" }] })).toBe(false);
  });
});
