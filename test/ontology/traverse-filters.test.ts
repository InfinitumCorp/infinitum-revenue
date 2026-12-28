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
  await store.createObject("Subscription", { id: "sub_1", orgId: "org_a", planId: "pro_m", product: "core", status: "active", quantity: 1, monthlyAmountCents: 4900 });
  await store.createObject("Subscription", { id: "sub_2", orgId: "org_a", planId: "pro_m", product: "core", status: "active", quantity: 1, monthlyAmountCents: 4900 });
  await store.createObject("Invoice", { id: "in_1", orgId: "org_a", subscriptionId: "sub_1", status: "open", currency: "usd", amountDueCents: 4900, amountPaidCents: 0, createdAt: T0 });
});

describe("ontology store: traversal filters", () => {
  it("neighbours honour direction and limit", async () => {
    const out = await store.neighbours({ type: "Subscription", pk: "sub_1" }, { direction: "out" });
    expect(out.every((n) => n.via.direction === "out" && n.via.from.pk === "sub_1")).toBe(true);
    expect(out.map((n) => n.object.pk)).toContain("pro_m");
    const both = await store.neighbours({ type: "Subscription", pk: "sub_1" }, { direction: "both" });
    expect(both.length).toBeGreaterThan(out.length);
    const one = await store.neighbours({ type: "Subscription", pk: "sub_1" }, { direction: "both", limit: 1 });
    expect(one).toHaveLength(1);
  });

  it("traverse restricted to one link type only follows that link type", async () => {
    const all = await store.traverse({ type: "Customer", pk: "org_a" }, { maxDepth: 3 });
    const first = (await store.neighbours({ type: "Customer", pk: "org_a" }))[0];
    const only = await store.traverse({ type: "Customer", pk: "org_a" }, { maxDepth: 3, linkTypes: [first.via.linkType] });
    expect(only.objects.length).toBeLessThanOrEqual(all.objects.length);
    expect(only.objects.length).toBeGreaterThan(0);
  });

  it("traverse from a leaf with direction out stays within reachable objects", async () => {
    const t = await store.traverse({ type: "Plan", pk: "pro_m" }, { maxDepth: 1, direction: "out" });
    expect(t.objects.every((o) => o.depth === 1)).toBe(true);
  });
});
