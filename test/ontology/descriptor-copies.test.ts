import { beforeEach, describe, expect, it } from "vitest";
import { migrate, pgliteDb } from "../../src/db.js";
import type { ActionEngine } from "../../src/ontology/actions.js";
import { buildRevenueOntology } from "../../src/ontology/revenue.js";
import { buildRevenueActions, registerCreditNoteType } from "../../src/ontology/revenue-actions.js";

let actions: ActionEngine;

beforeEach(async () => {
  const db = await pgliteDb();
  await migrate(db);
  actions = buildRevenueActions(db, registerCreditNoteType(buildRevenueOntology()));
});

describe("action descriptors are defensive copies", () => {
  it("does not let callers mutate registered actions via get()", () => {
    const d = actions.get("issue_credit")!;
    const originalDescription = d.description;
    d.description = "tampered";
    d.parameters.amountCents.max = 1;
    const again = actions.get("issue_credit")!;
    expect(again.description).toBe(originalDescription);
    expect(again.parameters.amountCents.max).not.toBe(1);
  });

  it("does not let callers mutate registered actions via list()", () => {
    const before = actions.list().map((a) => a.apiName);
    actions.list().pop();
    actions.list()[0].apiName = "x";
    expect(actions.list().map((a) => a.apiName)).toEqual(before);
  });

  it("returns undefined for unknown actions", () => {
    expect(actions.get("nope")).toBeUndefined();
  });
});
