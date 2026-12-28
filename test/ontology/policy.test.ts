import { describe, expect, it } from "vitest";
import { PolicyEngine, validateRules, type Principal, type PolicyRule } from "../../src/ontology/policy.js";
import { OntologyValidationError } from "../../src/ontology/registry.js";
import { buildRevenueOntology } from "../../src/ontology/revenue.js";

const T0 = "2026-12-01T00:00:00.000Z";
const reg = () => buildRevenueOntology(() => new Date(T0));
const p = (roles: string[], attributes?: Principal["attributes"]): Principal => ({ id: "t", roles, attributes });

describe("PolicyEngine", () => {
  it("fails closed with no matching rule", () => {
    const e = new PolicyEngine(reg(), []);
    const d = e.decide(p(["x"]), "read", { objectType: "Customer" });
    expect(d.allowed).toBe(false);
    expect(d.reason).toContain("no rule allows read on Customer");
  });

  it("denies unknown object types", () => {
    const e = new PolicyEngine(reg(), [{ id: "a", effect: "allow", roles: ["*"], operations: ["read"] }]);
    expect(e.decide(p([]), "read", { objectType: "Nope" }).allowed).toBe(false);
  });

  it("wildcard role allows, and deny always wins", () => {
    const e = new PolicyEngine(reg(), [
      { id: "a", effect: "allow", roles: ["*"], operations: ["read"] },
      { id: "d", effect: "deny", roles: ["intern"], operations: ["read"], objectTypes: ["Payment"] },
    ]);
    expect(e.decide(p(["intern"]), "read", { objectType: "Customer" }).allowed).toBe(true);
    const d = e.decide(p(["intern"]), "read", { objectType: "Payment" });
    expect(d.allowed).toBe(false);
    expect(d.ruleId).toBe("d");
  });

  it("limits action rules to the named actions and never applies them to reads incorrectly", () => {
    const e = new PolicyEngine(reg(), [{ id: "a", effect: "allow", roles: ["r"], operations: ["apply"], actions: ["change_plan"] }]);
    expect(e.decide(p(["r"]), "apply", { objectType: "Subscription", action: "change_plan" }).allowed).toBe(true);
    expect(e.decide(p(["r"]), "apply", { objectType: "Subscription", action: "issue_credit" }).allowed).toBe(false);
    expect(e.decide(p(["r"]), "apply", { objectType: "Subscription" }).allowed).toBe(false);
  });

  it("enforces row conditions from caller attributes and misses on absent properties", () => {
    const e = new PolicyEngine(reg(), [{ id: "a", effect: "allow", roles: ["r"], operations: ["read"], row: [{ property: "orgId", attribute: "orgIds" }] }]);
    const caller = p(["r"], { orgIds: ["org_a", "org_b"] });
    expect(e.decide(caller, "read", { objectType: "Subscription", object: { orgId: "org_b" } }).allowed).toBe(true);
    const no = e.decide(caller, "read", { objectType: "Subscription", object: { orgId: "org_z" } });
    expect(no.allowed).toBe(false);
    expect(no.reason).toContain("orgId=org_z");
    expect(e.decide(caller, "read", { objectType: "Subscription", object: {} }).allowed).toBe(false);
    expect(e.decide(caller, "read", { objectType: "Subscription" }).allowed).toBe(false);
  });

  it("enforces numeric parameter limits", () => {
    const e = new PolicyEngine(reg(), [{ id: "a", effect: "allow", roles: ["r"], operations: ["apply"], maxParam: { amountCents: "max" } }]);
    const req = (v: unknown) => ({ objectType: "Invoice", action: "x", params: { amountCents: v } });
    expect(e.decide(p(["r"], { max: 100 }), "apply", req(100)).allowed).toBe(true);
    expect(e.decide(p(["r"], { max: 100 }), "apply", req(101)).reason).toContain("over the caller's max of 100");
    expect(e.decide(p(["r"]), "apply", req(1)).reason).toContain("no max limit");
    expect(e.decide(p(["r"], { max: 100 }), "apply", req("5")).allowed).toBe(false);
  });

  it("redacts rows and hides columns from reads", () => {
    const r = reg();
    const piiProp = Object.entries(r.getObjectType("Customer")!.properties).find(([, d]) => d.pii)?.[0];
    const e = new PolicyEngine(r, [{ id: "a", effect: "allow", roles: ["r"], operations: ["read"], objectTypes: ["Customer"] }]);
    const row = { id: "c1", ...(piiProp ? { [piiProp]: "secret" } : {}) };
    const out = e.redact(p(["r"]), "Customer", row)!;
    expect(out.id).toBe("c1");
    if (piiProp) expect(piiProp in out).toBe(false);
    expect(e.redact(p(["none"]), "Customer", row)).toBeUndefined();
    if (piiProp) {
      const e2 = new PolicyEngine(r, [{ id: "a", effect: "allow", roles: ["r"], operations: ["read"], columns: { pii: true } }]);
      expect(e2.redact(p(["r"]), "Customer", row)![piiProp]).toBe("secret");
    }
  });

  it("blocks actions touching denied columns", () => {
    const r = reg();
    const prop = Object.keys(r.getObjectType("Subscription")!.properties).find((k) => k !== r.getObjectType("Subscription")!.primaryKey)!;
    const e = new PolicyEngine(r, [
      { id: "a", effect: "allow", roles: ["r"], operations: ["apply"] },
      { id: "d", effect: "deny", roles: ["*"], operations: ["apply"], columns: { deny: [prop] } },
    ]);
    const d = e.decide(p(["r"]), "apply", { objectType: "Subscription", touches: [prop] });
    expect(d.allowed).toBe(false);
    expect(d.reason).toContain("not writable");
    expect(e.decide(p(["r"]), "apply", { objectType: "Subscription", touches: [] }).hiddenColumns).toContain(prop);
  });

  it("list() returns defensive copies", () => {
    const e = new PolicyEngine(reg(), [{ id: "a", effect: "allow", roles: ["*"], operations: ["read"] }]);
    e.list()[0]!.roles.push("hack");
    expect(e.list()[0]!.roles).toEqual(["*"]);
  });
});

describe("validateRules", () => {
  const bad = (r: Partial<PolicyRule>) => validateRules(reg(), [{ id: "ok", effect: "allow", roles: ["r"], operations: ["read"], ...r }]);
  it("accepts a valid rule", () => expect(bad({})).toEqual([]));
  it("rejects bad ids, effects, roles, operations", () => {
    expect(bad({ id: "Bad Id" }).length).toBeGreaterThan(0);
    expect(bad({ effect: "maybe" as never }).length).toBeGreaterThan(0);
    expect(bad({ roles: [] }).length).toBeGreaterThan(0);
    expect(bad({ operations: ["write" as never] }).length).toBeGreaterThan(0);
    expect(bad({ operations: [] }).length).toBeGreaterThan(0);
  });
  it("rejects unknown types, properties and misplaced deny options", () => {
    expect(bad({ objectTypes: ["Nope"] }).length).toBeGreaterThan(0);
    expect(bad({ row: [{ property: "nope", attribute: "a" }] }).length).toBeGreaterThan(0);
    expect(bad({ columns: { deny: ["nope"] } }).length).toBeGreaterThan(0);
    expect(bad({ effect: "deny", columns: { pii: true } }).length).toBeGreaterThan(0);
  });
  it("rejects duplicate ids and the constructor throws", () => {
    const r: PolicyRule = { id: "x", effect: "allow", roles: ["r"], operations: ["read"] };
    expect(validateRules(reg(), [r, r]).some((i) => i.message.includes("duplicate"))).toBe(true);
    expect(() => new PolicyEngine(reg(), [r, r])).toThrow(OntologyValidationError);
  });
});
