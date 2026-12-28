import { beforeEach, describe, expect, it } from "vitest";
import { migrate, pgliteDb } from "../../src/db.js";
import { buildRevenueOntology } from "../../src/ontology/revenue.js";
import { OntologyStore } from "../../src/ontology/store.js";

const T0 = "2026-12-01T00:00:00.000Z";
let store: OntologyStore;

beforeEach(async () => {
  const db = await pgliteDb();
  await migrate(db);
  store = new OntologyStore(db, buildRevenueOntology());
  await store.createObject("Customer", { id: "org_a", name: "Acme", kind: "business", createdAt: T0 });
  await store.createObject("Plan", { id: "pro_m", product: "core", name: "Pro", channel: "self_serve", priceCents: 4900, interval: "month" });
  for (const id of ["sub_1", "sub_2"]) {
    await store.createObject("Subscription", { id, orgId: "org_a", planId: "pro_m", product: "core", status: "active", quantity: 1, monthlyAmountCents: 4900 });
  }
});

const A = { type: "Customer", pk: "org_a" };
const P = { type: "Plan", pk: "pro_m" };

describe("ontology store: paths limits", () => {
  it("returns every shortest path and honours the limit", async () => {
    const all = await store.paths(A, P);
    expect(all).toHaveLength(2);
    expect(all.every((p) => p.steps.length === 2)).toBe(true);
    expect(new Set(all.map((p) => p.steps[0].to.pk))).toEqual(new Set(["sub_1", "sub_2"]));
    expect(await store.paths(A, P, { limit: 1 })).toHaveLength(1);
  });

  it("rejects out-of-range maxDepth and limit", async () => {
    await expect(store.paths(A, P, { maxDepth: 0 })).rejects.toThrow(/maxDepth/);
    await expect(store.paths(A, P, { maxDepth: 99 })).rejects.toThrow(/maxDepth/);
    await expect(store.paths(A, P, { limit: 0 })).rejects.toThrow(/limit/);
    await expect(store.paths(A, P, { limit: 101 })).rejects.toThrow(/limit/);
  });

  it("fails for unknown endpoints", async () => {
    await expect(store.paths({ type: "Customer", pk: "nope" }, P)).rejects.toThrow();
    await expect(store.paths(A, { type: "Plan", pk: "nope" })).rejects.toThrow();
  });
});
