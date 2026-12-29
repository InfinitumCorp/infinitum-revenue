import { beforeEach, describe, expect, it } from "vitest";
import { migrate, pgliteDb, type Db } from "../../src/db.js";
import { buildRevenueOntology } from "../../src/ontology/revenue.js";
import { OntologyStore } from "../../src/ontology/store.js";
import { syncRevenueOntology } from "../../src/ontology/sync.js";

let db: Db, store: OntologyStore;
const T0 = "2026-12-01T10:00:00Z";

async function org(id: string) {
  await db.query("insert into orgs (id, name, email, kind, created_at) values ($1,$2,$3,$4,$5)", [id, id, `${id}@x.test`, "business", T0]);
}
async function sub(id: string, orgId: string, status: string, updated: string, planId = "scalvs_pro") {
  await db.query(
    "insert into subscriptions (id, org_id, plan_id, product, status, quantity, updated_at) values ($1,$2,$3,$4,$5,$6,$7)",
    [id, orgId, planId, "scalvs", status, 1, updated]);
}
async function usage(id: string, orgId: string) {
  await db.query(
    `insert into usage_events (id, org_id, meter, quantity, billed_as, cost_cents, idempotency_key, occurred_at)
     values ($1,$2,$3,$4,$5,$6,$7,$8)`, [id, orgId, "scalvs_agent_task", "1", "included", "0", `k_${id}`, T0]);
}
const subOf = async (u: string) => (await store.getObject("UsageRecord", u))!.properties.subscriptionId;

beforeEach(async () => {
  db = await pgliteDb();
  await migrate(db);
  store = new OntologyStore(db, buildRevenueOntology());
});

describe("ontology sync: which subscription usage belongs to", () => {
  it("prefers the most recently updated of several live subscriptions", async () => {
    await org("o1");
    await sub("s_old", "o1", "active", "2026-12-02T00:00:00Z");
    await sub("s_new", "o1", "trialing", "2026-12-10T00:00:00Z");
    await usage("u1", "o1");
    await syncRevenueOntology(db, store);
    expect(await subOf("u1")).toBe("s_new");
  });

  it("falls back to the most recently updated ended subscription when none is live", async () => {
    await org("o2");
    await sub("s_a", "o2", "canceled", "2026-12-02T00:00:00Z");
    await sub("s_b", "o2", "canceled", "2026-12-09T00:00:00Z");
    await usage("u2", "o2");
    await syncRevenueOntology(db, store);
    expect(await subOf("u2")).toBe("s_b");
  });

  it("keeps usage separate per org", async () => {
    await org("o3"); await org("o4");
    await sub("s_o3", "o3", "active", T0);
    await usage("u3", "o4");
    await syncRevenueOntology(db, store);
    expect(await subOf("u3")).toBeUndefined();
  });
});
