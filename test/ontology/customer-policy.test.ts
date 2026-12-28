import { beforeEach, describe, expect, it } from "vitest";
import { migrate, pgliteDb } from "../../src/db.js";
import { ActionEngine, ActionError } from "../../src/ontology/actions.js";
import { PolicyEngine, type Principal } from "../../src/ontology/policy.js";
import { buildRevenueOntology } from "../../src/ontology/revenue.js";
import { REVENUE_ACTIONS, REVENUE_POLICIES, registerCreditNoteType } from "../../src/ontology/revenue-actions.js";
import { OntologyStore } from "../../src/ontology/store.js";

const T0 = "2026-12-01T00:00:00.000Z";
const customer: Principal = { id: "org:org_a", roles: ["customer"], attributes: { orgIds: ["org_a"] } };

let store: OntologyStore, actions: ActionEngine, policies: PolicyEngine;
beforeEach(async () => {
  const db = await pgliteDb();
  await migrate(db);
  const reg = registerCreditNoteType(buildRevenueOntology());
  store = new OntologyStore(db, reg);
  policies = new PolicyEngine(reg, REVENUE_POLICIES);
  actions = new ActionEngine(db, reg, policies);
  for (const a of REVENUE_ACTIONS) actions.register(a);
  await store.createObject("Customer", { id: "org_a", name: "Acme", kind: "business", createdAt: T0 });
  await store.createObject("Customer", { id: "org_b", name: "Bea", kind: "individual", createdAt: T0 });
  await store.createObject("Plan", { id: "pro_m", product: "core", name: "Pro", channel: "self_serve", priceCents: 4900, interval: "month" });
  await store.createObject("Plan", { id: "team_m", product: "core", name: "Team", channel: "self_serve", priceCents: 9900, interval: "month" });
  await store.createObject("Subscription", { id: "sub_a", orgId: "org_a", planId: "pro_m", product: "core", status: "active", quantity: 1, monthlyAmountCents: 4900 });
  await store.createObject("Subscription", { id: "sub_b", orgId: "org_b", planId: "pro_m", product: "core", status: "active", quantity: 1, monthlyAmountCents: 4900 });
  await store.createObject("Invoice", { id: "in_a", orgId: "org_a", status: "paid", currency: "usd", amountDueCents: 4900, amountPaidCents: 4900, createdAt: T0 });
});

describe("customer role policy", () => {
  it("may dry-run change_plan on its own subscription only", async () => {
    const dry = await actions.dryRun(customer, "change_plan", "sub_a", { planId: "team_m" });
    expect(dry.mode).toBe("dry_run");
    const e = await actions.dryRun(customer, "change_plan", "sub_b", { planId: "team_m" }).then(() => undefined, (x) => x);
    expect(e).toBeInstanceOf(ActionError);
    expect((e as ActionError).code).toBe("forbidden");
  });

  it("can apply nothing, and nothing is written", async () => {
    for (const [name, pk, params] of [
      ["change_plan", "sub_a", { planId: "team_m" }],
      ["issue_credit", "in_a", { amountCents: 100, reason: "x" }],
    ] as const) {
      const e = await actions.apply(customer, name, pk, { ...params }).then(() => undefined, (x) => x);
      expect((e as ActionError).code).toBe("forbidden");
    }
    expect((await store.getObject("Subscription", "sub_a"))!.version).toBe(1);
    expect((await store.search("CreditNote", {})).objects).toEqual([]);
  });

  it("cannot dry-run issue_credit", async () => {
    const e = await actions.dryRun(customer, "issue_credit", "in_a", { amountCents: 100, reason: "x" }).then(() => undefined, (x) => x);
    expect((e as ActionError).code).toBe("forbidden");
  });
});
