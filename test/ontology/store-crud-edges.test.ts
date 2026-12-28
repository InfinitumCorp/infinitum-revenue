import { beforeEach, describe, expect, it } from "vitest";
import { migrate, pgliteDb } from "../../src/db.js";
import { buildRevenueOntology } from "../../src/ontology/revenue.js";
import { OntologyStore, OntologyStoreError } from "../../src/ontology/store.js";

const T0 = "2026-12-01T00:00:00.000Z";
let store: OntologyStore;

beforeEach(async () => {
  const db = await pgliteDb();
  await migrate(db);
  store = new OntologyStore(db, buildRevenueOntology());
  await store.createObject("Customer", { id: "org_a", name: "Acme", kind: "business", createdAt: T0 });
});

describe("ontology store: CRUD edges", () => {
  it("rejects duplicate primary keys with a conflict", async () => {
    await expect(
      store.createObject("Customer", { id: "org_a", name: "Dup", kind: "business", createdAt: T0 }),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  it("rejects unknown object types", async () => {
    await expect(store.createObject("Nope", { id: "x" })).rejects.toBeInstanceOf(OntologyStoreError);
  });

  it("getObject returns undefined for missing keys and delete reports not deleted", async () => {
    expect(await store.getObject("Customer", "missing")).toBeUndefined();
    const r = await store.deleteObject("Customer", "missing").catch((e: OntologyStoreError) => e);
    if (r instanceof OntologyStoreError) expect(r.code).toBe("not_found");
    else expect(r.deleted).toBe(false);
  });

  it("deletes an existing object and it is no longer readable", async () => {
    const r = await store.deleteObject("Customer", "org_a");
    expect(r.deleted).toBe(true);
    expect(await store.getObject("Customer", "org_a")).toBeUndefined();
  });
});
