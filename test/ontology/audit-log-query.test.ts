import { beforeEach, describe, expect, it } from "vitest";
import { migrate, pgliteDb } from "../../src/db.js";
import type { ActionEngine } from "../../src/ontology/actions.js";
import type { Principal } from "../../src/ontology/policy.js";
import { buildRevenueOntology } from "../../src/ontology/revenue.js";
import { buildRevenueActions, registerCreditNoteType } from "../../src/ontology/revenue-actions.js";
import { OntologyStore } from "../../src/ontology/store.js";

const finance: Principal = { id: "user:fin", roles: ["finance"] };
const viewer: Principal = { id: "user:view", roles: ["viewer"] };
let actions: ActionEngine;
let store: OntologyStore;

beforeEach(async () => {
  const db = await pgliteDb();
  await migrate(db);
  const reg = registerCreditNoteType(buildRevenueOntology());
  store = new OntologyStore(db, reg);
  let t = Date.parse("2026-12-20T15:00:00.000Z");
  let n = 0;
  actions = buildRevenueActions(db, reg, { now: () => new Date((t += 1000)), newId: (p: string) => `${p}_${++n}` });
});

describe("audit log queries", () => {
  it("verifies an empty chain as ok with zero entries", async () => {
    expect(await actions.verifyAudit()).toEqual({ ok: true, checked: 0 });
    expect(await actions.auditLog()).toEqual([]);
  });

  it("filters by actor and action, pages by afterSeq and clamps limit", async () => {
    await store.createObject("Customer", { id: "org_a", name: "Acme", kind: "business", createdAt: "2026-12-01T00:00:00.000Z" });
    await store.createObject("Invoice", { id: "in_1", orgId: "org_a", status: "open", currency: "usd", amountDueCents: 4900, amountPaidCents: 0, createdAt: "2026-12-01T00:00:00.000Z" });
    const params = { amountCents: 100, reason: "goodwill" };
    await actions.dryRun(finance, "issue_credit", "in_1", params).catch(() => undefined);
    await actions.dryRun(viewer, "issue_credit", "in_1", params).catch(() => undefined);
    await actions.dryRun(finance, "issue_credit", "in_1", params).catch(() => undefined);

    const all = await actions.auditLog();
    expect(all.length).toBe(3);
    expect(all.map((e) => e.seq)).toEqual([1, 2, 3]);
    expect((await actions.auditLog({ actor: viewer.id })).map((e) => e.seq)).toEqual([2]);
    expect((await actions.auditLog({ actor: finance.id })).map((e) => e.seq)).toEqual([1, 3]);
    expect(await actions.auditLog({ action: "no_such_action" })).toEqual([]);
    expect((await actions.auditLog({ afterSeq: 1, limit: 1 })).map((e) => e.seq)).toEqual([2]);
    expect((await actions.auditLog({ limit: 0 })).length).toBe(1);
    expect(await actions.verifyAudit()).toEqual({ ok: true, checked: 3 });
  });
});
