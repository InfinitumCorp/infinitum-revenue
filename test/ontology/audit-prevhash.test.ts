import { beforeEach, describe, expect, it } from "vitest";
import { migrate, pgliteDb, type Db } from "../../src/db.js";
import type { ActionEngine } from "../../src/ontology/actions.js";
import type { Principal } from "../../src/ontology/policy.js";
import { buildRevenueOntology } from "../../src/ontology/revenue.js";
import { buildRevenueActions, registerCreditNoteType } from "../../src/ontology/revenue-actions.js";
import { OntologyStore } from "../../src/ontology/store.js";

const finance: Principal = { id: "user:fin", roles: ["finance"] };
const T0 = "2026-12-01T00:00:00.000Z";
let db: Db;
let actions: ActionEngine;

beforeEach(async () => {
  db = await pgliteDb();
  await migrate(db);
  const reg = registerCreditNoteType(buildRevenueOntology());
  const store = new OntologyStore(db, reg);
  await store.createObject("Customer", { id: "org_a", name: "Acme", kind: "business", createdAt: T0 });
  await store.createObject("Invoice", { id: "in_1", orgId: "org_a", status: "open", currency: "usd", amountDueCents: 4900, amountPaidCents: 0, createdAt: T0 });
  actions = buildRevenueActions(db, reg);
});

describe("audit chain linkage", () => {
  it("detects a broken prevHash link even when entry content is untouched", async () => {
    await actions.apply(finance, "issue_credit", "in_1", { amountCents: 100, reason: "a" });
    await actions.apply(finance, "issue_credit", "in_1", { amountCents: 100, reason: "b" });
    await db.exec(`alter table ontology_audit disable trigger ontology_audit_no_change`);
    await db.query(`update ontology_audit set prev_hash = 'deadbeef' where seq = 2`);
    expect(await actions.verifyAudit()).toMatchObject({ ok: false, brokenAt: 2, problem: "prevHash does not match the previous entry" });
  });
});
