import { describe, expect, it } from "vitest";
import { buildRevenueOntology } from "../../src/ontology/revenue.js";
import { CREDIT_REASON_MAX, PLAN_CHANGE_STATUSES, REVENUE_ACTIONS, registerCreditNoteType } from "../../src/ontology/revenue-actions.js";
import { OntologyValidationError } from "../../src/ontology/registry.js";

describe("registerCreditNoteType", () => {
  it("adds CreditNote and its two links on top of the six core types", () => {
    const reg = buildRevenueOntology();
    expect(reg.getObjectType("CreditNote")).toBeUndefined();
    registerCreditNoteType(reg);
    expect(reg.getObjectType("CreditNote")?.apiName).toBe("CreditNote");
    expect(reg.getLinkType("credited_to")?.targetType).toBe("Customer");
    expect(reg.getLinkType("credits_invoice")?.targetType).toBe("Invoice");
  });

  it("refuses to register twice", () => {
    const reg = registerCreditNoteType(buildRevenueOntology());
    expect(() => registerCreditNoteType(reg)).toThrow(OntologyValidationError);
  });

  it("validates credit note objects", () => {
    const reg = registerCreditNoteType(buildRevenueOntology());
    const ok = { id: "cn_1", orgId: "o", invoiceId: "i", amountCents: 100, currency: "usd", reason: "r", status: "pending", issuedBy: "u", createdAt: "2026-12-01T00:00:00Z" };
    expect(reg.validateObject("CreditNote", ok)).toEqual([]);
    expect(reg.validateObject("CreditNote", { ...ok, status: "bogus" }).length).toBeGreaterThan(0);
  });

  it("exposes the two revenue actions and sane constants", () => {
    expect(REVENUE_ACTIONS.map((a) => a.apiName).sort()).toEqual(["change_plan", "issue_credit"]);
    expect(PLAN_CHANGE_STATUSES).not.toContain("canceled");
    expect(CREDIT_REASON_MAX).toBeGreaterThan(0);
  });
});
