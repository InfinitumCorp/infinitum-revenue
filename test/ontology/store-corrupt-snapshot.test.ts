import { beforeEach, describe, expect, it } from "vitest";
import { migrate, pgliteDb, type Db } from "../../src/db.js";
import { OntologyValidationError } from "../../src/ontology/registry.js";
import { buildRevenueOntology } from "../../src/ontology/revenue.js";
import { loadRegistry, saveRegistry } from "../../src/ontology/store.js";

let db: Db;
beforeEach(async () => {
  db = await pgliteDb();
  await migrate(db);
});

describe("ontology store: corrupted snapshots", () => {
  it("rejects a snapshot with the wrong format marker", async () => {
    await db.query(`insert into ontology_registry (id, snapshot) values ('bad', $1::jsonb)`, [JSON.stringify({ format: "other", formatVersion: 1 })]);
    await expect(loadRegistry(db, "bad")).rejects.toBeInstanceOf(OntologyValidationError);
  });

  it("rejects a snapshot with a duplicated object type", async () => {
    const snap = buildRevenueOntology().toJSON();
    snap.objectTypes.push(snap.objectTypes[0]);
    await db.query(`insert into ontology_registry (id, snapshot) values ('dup', $1::jsonb)`, [JSON.stringify(snap)]);
    await expect(loadRegistry(db, "dup")).rejects.toBeInstanceOf(OntologyValidationError);
  });

  it("saving again under the same id replaces the snapshot", async () => {
    const reg = buildRevenueOntology();
    await saveRegistry(db, reg);
    await saveRegistry(db, reg);
    const rows = await db.query(`select count(*)::int as n from ontology_registry where id = 'default'`);
    expect(rows[0].n).toBe(1);
  });
});
