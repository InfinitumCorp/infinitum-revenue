import { describe, expect, it } from "vitest";
import { validateRules, type PolicyRule } from "../../src/ontology/policy.js";
import { buildRevenueOntology } from "../../src/ontology/revenue.js";

const reg = () => buildRevenueOntology(() => new Date("2026-12-01T00:00:00.000Z"));
const ok: PolicyRule = { id: "ok", effect: "allow", roles: ["*"], operations: ["read"] };

describe("validateRules", () => {
  it("accepts a well-formed rule", () => {
    expect(validateRules(reg(), [ok])).toEqual([]);
  });
  it("flags bad and duplicate ids, effect, roles and operations", () => {
    const issues = validateRules(reg(), [
      { ...ok, id: "Bad Id" },
      ok,
      { ...ok },
      { ...ok, id: "e", effect: "maybe" as any },
      { ...ok, id: "r", roles: [] },
      { ...ok, id: "o", operations: ["write" as any] },
    ]);
    const paths = issues.map((i) => i.path);
    expect(paths).toContain("rules[0].id");
    expect(issues.some((i) => i.path === "rules[2].id" && /duplicate/.test(i.message))).toBe(true);
    expect(paths).toContain("rules[3].effect");
    expect(paths).toContain("rules[4].roles");
    expect(paths).toContain("rules[5].operations");
  });
  it("flags unknown object types, row properties and denied columns", () => {
    const issues = validateRules(reg(), [
      { ...ok, id: "t", objectTypes: ["Nope"] },
      { ...ok, id: "c", row: [{ property: "ghost", attribute: "a" }], columns: { deny: ["ghost2"] } },
    ]);
    const paths = issues.map((i) => i.path);
    expect(paths).toContain("rules[0].objectTypes");
    expect(paths).toContain("rules[1].row");
    expect(paths).toContain("rules[1].columns.deny");
  });
  it("rejects pii/maxParam on deny rules", () => {
    const issues = validateRules(reg(), [{ ...ok, id: "d", effect: "deny", columns: { pii: true } }]);
    expect(issues.map((i) => i.path)).toContain("rules[0]");
  });
});
