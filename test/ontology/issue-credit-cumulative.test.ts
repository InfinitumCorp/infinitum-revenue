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
  await store.createObject("Invoice", { id: "in_p", orgId: "org_a", status: "paid", currency: "usd", amountDueCents: 5000, amountPaidCents: 5000, createdAt: "2026-12-01T00:00:00.000Z" });
});

describe("issue_credit cumulative limit", () => {
  it("counts earlier pending notes against what is left", async () => {
    await actions.apply(finance, "issue_credit", "in_p", { amountCents: 3000, reason: "first" });
    const e = await actions.dryRun(finance, "issue_credit", "in_p", { amountCents: 2500, reason: "second" }).then(() => undefined, (err) => err);
    expect(e).toBeInstanceOf(ActionError);
    expect((e as ActionError).code).toBe("precondition");
    expect((e as ActionError).message).toMatch(/only 2000 cents .* left to credit \(3000 already credited\)/);
    const ok = await actions.dryRun(finance, "issue_credit", "in_p", { amountCents: 2000, reason: "rest" });
    expect(ok.plan.effects?.[0]).toBe("0 cents left to credit on in_p");
  });
});
