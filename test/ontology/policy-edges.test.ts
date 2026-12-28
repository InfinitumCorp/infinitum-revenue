import { describe, expect, it } from "vitest";
import { PolicyEngine, type Principal } from "../../src/ontology/policy.js";
import { buildRevenueOntology } from "../../src/ontology/revenue.js";

const reg = () => buildRevenueOntology(() => new Date("2026-12-01T00:00:00.000Z"));
const p = (roles: string[], attributes?: Principal["attributes"]): Principal => ({ id: "t", roles, attributes });
const pk = (t: string) => reg().getObjectType(t)!.primaryKey;

describe("PolicyEngine edge cases", () => {
  it("matches row conditions against array-valued attributes", () => {
    const r = reg();
    const e = new PolicyEngine(r, [{ id: "a", effect: "allow", roles: ["*"], operations: ["read"], objectTypes: ["Customer"], row: [{ property: pk("Customer"), attribute: "customers" }] }]);
    const id = "c1";
    const obj = { [pk("Customer")]: id };
    expect(e.decide(p([], { customers: ["c0", id] }), "read", { objectType: "Customer", object: obj }).allowed).toBe(true);
    expect(e.decide(p([], { customers: ["c0"] }), "read", { objectType: "Customer", object: obj }).allowed).toBe(false);
    expect(e.decide(p([]), "read", { objectType: "Customer", object: obj }).allowed).toBe(false);
  });

  it("a row-scoped column deny does not apply to rows outside its condition", () => {
    const r = reg();
    const key = pk("Customer");
    const col = Object.keys(r.getObjectType("Customer")!.properties).find((k) => k !== key)!;
    const e = new PolicyEngine(r, [
      { id: "a", effect: "allow", roles: ["*"], operations: ["read"], objectTypes: ["Customer"], columns: { pii: true } },
      { id: "d", effect: "deny", roles: ["*"], operations: ["read"], objectTypes: ["Customer"], columns: { deny: [col] }, row: [{ property: key, attribute: "locked" }] },
    ]);
    const obj = { [key]: "c1" };
    expect(e.decide(p([], { locked: "c1" }), "read", { objectType: "Customer", object: obj }).hiddenColumns).toContain(col);
    expect(e.decide(p([], { locked: "zzz" }), "read", { objectType: "Customer", object: obj }).hiddenColumns).not.toContain(col);
  });

  it("never hides the primary key, even when a rule denies it", () => {
    const r = reg();
    const key = pk("Customer");
    const e = new PolicyEngine(r, [
      { id: "a", effect: "allow", roles: ["*"], operations: ["read"], objectTypes: ["Customer"], columns: { deny: [key] } },
    ]);
    const d = e.decide(p([]), "read", { objectType: "Customer", object: { [key]: "c1" } });
    expect(d.allowed).toBe(true);
    expect(d.hiddenColumns).not.toContain(key);
  });

  it("denies when a limit attribute is missing or a param is not numeric, and skips absent params", () => {
    const e = new PolicyEngine(reg(), [{ id: "a", effect: "allow", roles: ["r"], operations: ["apply"], actions: ["issue_credit"], maxParam: { amountCents: "creditLimit" } }]);
    const base = { objectType: "Invoice", action: "issue_credit" };
    expect(e.decide(p(["r"]), "apply", { ...base, params: { amountCents: 1 } }).reason).toContain("no creditLimit limit");
    expect(e.decide(p(["r"], { creditLimit: 100 }), "apply", { ...base, params: { amountCents: "5" } }).allowed).toBe(false);
    expect(e.decide(p(["r"], { creditLimit: 100 }), "apply", { ...base, params: { amountCents: 100 } }).allowed).toBe(true);
    expect(e.decide(p(["r"], { creditLimit: 100 }), "apply", { ...base, params: {} }).allowed).toBe(true);
  });
});
