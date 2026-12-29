import { describe, expect, it } from "vitest";
import { ActionError, evalFilter, validateParams, type ActionTypeDef } from "../../src/ontology/actions.js";

const def = {
  apiName: "demo",
  parameters: {
    name: { type: "string", required: true, maxLength: 5 },
    n: { type: "integer", min: 1, max: 10 },
    x: { type: "number" },
    flag: { type: "boolean" },
    kind: { type: "enum", values: ["a", "b"] },
  },
} as unknown as ActionTypeDef;

const issues = (raw: unknown) => {
  try { validateParams(def, raw); } catch (e) { return (e as ActionError).issues?.map((i) => `${i.path}:${i.message}`) ?? [(e as Error).message]; }
  return [];
};

describe("validateParams", () => {
  it("accepts valid input and drops nulls", () => {
    expect(validateParams(def, { name: "abc", n: 3, kind: "a", flag: false, x: null })).toEqual({ name: "abc", n: 3, kind: "a", flag: false });
  });
  it("rejects non-objects and arrays", () => {
    expect(issues(null)).toEqual([":must be an object"]);
    expect(issues([])).toEqual([":must be an object"]);
  });
  it("reports missing required, unknown keys, and type errors together", () => {
    const i = issues({ n: 1.5, bogus: 1, flag: "yes", kind: "z", x: Infinity });
    expect(i).toEqual(expect.arrayContaining([
      "bogus:is not a parameter of demo", "name:is required", "n:must be an integer",
      "flag:must be a boolean", "kind:must be one of a, b", "x:must be a finite number",
    ]));
  });
  it("enforces bounds, length and blank strings", () => {
    expect(issues({ name: "abcdef" })).toEqual(["name:must be at most 5 characters"]);
    expect(issues({ name: "  " })).toEqual(["name:must not be empty"]);
    expect(issues({ name: "a", n: 0 })).toEqual(["n:must be at least 1"]);
    expect(issues({ name: "a", n: 11 })).toEqual(["n:must be at most 10"]);
  });
});

describe("evalFilter", () => {
  const t = { properties: { at: { type: "timestamp" }, v: { type: "integer" } } } as any;
  it("compares timestamps by instant, not string", () => {
    const o = { at: "2026-12-01T03:00:00+03:00" };
    expect(evalFilter(t, o, { property: "at", op: "eq", value: "2026-12-01T00:00:00Z" })).toBe(true);
    expect(evalFilter(t, o, { property: "at", op: "lt", value: "2026-12-02T00:00:00Z" })).toBe(true);
  });
  it("treats missing values as non-matching except null checks", () => {
    expect(evalFilter(t, {}, { property: "v", op: "gt", value: 0 })).toBe(false);
    expect(evalFilter(t, {}, { property: "v", op: "is_null" })).toBe(true);
    expect(evalFilter(t, { v: 0 }, { property: "v", op: "not_null" })).toBe(true);
  });
  it("supports in/and/or/not", () => {
    const f = { and: [{ property: "v", op: "in", value: [1, 2] }, { not: { property: "v", op: "eq", value: 2 } }] } as any;
    expect(evalFilter(t, { v: 1 }, f)).toBe(true);
    expect(evalFilter(t, { v: 2 }, f)).toBe(false);
    expect(evalFilter(t, { v: 3 }, { or: [{ property: "v", op: "gte", value: 3 }] } as any)).toBe(true);
  });
});
