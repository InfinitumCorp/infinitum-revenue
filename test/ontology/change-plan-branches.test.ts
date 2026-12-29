import { beforeEach, describe, expect, it } from "vitest";
import { migrate, pgliteDb } from "../../src/db.js";
import { ActionError, type ActionEngine } from "../../src/ontology/actions.js";
import type { Principal } from "../../src/ontology/policy.js";
import { buildRevenueOntology } from "../../src/ontology/revenue.js";
import { buildRevenueActions, registerCreditNoteType } from "../../src/ontology/revenue-actions.js";
import { OntologyStore } from "../../src/ontology/store.js";

const finance: Principal = { id: "user:fin", roles: ["finance"] };
let store: OntologyStore;
let actions: ActionEngine;

beforeEach(async () => {
  const db = await pgliteDb();
  await migrate(db);
  const reg = registerCreditNoteType(buildRevenueOntology());
  store = new OntologyStore(db, reg);
  actions = buildRevenueActions(db, reg);
  await store.createObject("Customer", { id: "org_a", name: "Acme", kind: "business", createdAt: "2026-12-01T00:00:00.000Z" });
  await store.createObject("Plan", { id: "pro_m", product: "core", name: "Pro", channel: "self_serve", priceCents: 4900, interval: "month" });
  await store.createObject("Plan", { id: "team_m", product: "core", name: "Team", channel: "self_serve", priceCents: 9900, interval: "month" });
  await store.createObject("Plan", { id: "vault_m", product: "vault", name: "Vault", channel: "self_serve", priceCents: 900, interval: "month" });
  await store.createObject("Subscription", { id: "sub_t", orgId: "org_a", planId: "pro_m", product: "core", status: "trialing", quantity: 1, monthlyAmountCents: 4900 });
});

describe("change_plan branches", () => {
  it("refuses a plan of another product", async () => {
    const e = await actions.dryRun(finance, "change_plan", "sub_t", { planId: "vault_m" }).then(() => undefined, (err) => err);
    expect(e).toBeInstanceOf(ActionError);
    expect((e as ActionError).code).toBe("precondition");
    expect((e as ActionError).message).toMatch(/is for vault, not core/);
  });

  it("reports no MRR change while trialing", async () => {
    const dry = await actions.dryRun(finance, "change_plan", "sub_t", { planId: "team_m" });
    expect(dry.plan.effects?.[0]).toBe("no MRR change while trialing");
  });
});
