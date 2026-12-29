import { beforeEach, describe, expect, it } from "vitest";
import { PLANS } from "../../src/catalog.js";
import { migrate, pgliteDb, type Db } from "../../src/db.js";
import { buildRevenueOntology } from "../../src/ontology/revenue.js";
import { OntologyStore } from "../../src/ontology/store.js";
import { syncRevenueOntology } from "../../src/ontology/sync.js";

let db: Db, store: OntologyStore;

beforeEach(async () => {
  db = await pgliteDb();
  await migrate(db);
  store = new OntologyStore(db, buildRevenueOntology());
});

describe("ontology sync: empty source and numeric coercion", () => {
  it("with empty tables only the plan catalog is written, and a rerun changes nothing", async () => {
    const first = await syncRevenueOntology(db, store);
    const plan = first.find((r) => r.type === "Plan")!;
    expect(plan).toMatchObject({ read: PLANS.length, written: PLANS.length, failed: 0 });
    for (const r of first.filter((x) => x.type !== "Plan")) {
      expect(r).toMatchObject({ read: 0, written: 0, unchanged: 0, failed: 0, issues: [] });
    }
    const second = await syncRevenueOntology(db, store);
    expect(second.find((r) => r.type === "Plan")).toMatchObject({ written: 0, unchanged: PLANS.length });
  });

  it("an honoured plans override replaces the catalog source", async () => {
    const only = PLANS.slice(0, 1);
    const reports = await syncRevenueOntology(db, store, { plans: only });
    expect(reports.find((r) => r.type === "Plan")).toMatchObject({ read: 1, written: 1, failed: 0 });
    expect(await store.getObject("Plan", String(PLANS[1]!.id))).toBeUndefined();
  });

  it("a bigint amount string from Postgres is stored as a number", async () => {
    await db.query("insert into orgs (id, name, email, kind) values ($1,$2,$3,$4)", ["org_x", "X", "x@x.test", "business"]);
    await db.query(`insert into payments (payment_intent_id, org_id, purpose, ref, amount_cents) values ($1,$2,$3,$4,$5)`,
      ["pi_ok", "org_x", "credits", "pack_50", "100"]);
    const reports = await syncRevenueOntology(db, store);
    expect(reports.find((r) => r.type === "Payment")).toMatchObject({ read: 1, written: 1, failed: 0 });
    expect((await store.getObject("Payment", "pi_ok"))!.properties.amountCents).toBe(100);
  });
});
