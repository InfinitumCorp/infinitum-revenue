import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { migrate, pgliteDb, type Db } from "../../src/db.js";
import { OntologyRegistry, OntologyValidationError } from "../../src/ontology/registry.js";
import { buildRevenueOntology } from "../../src/ontology/revenue.js";
import { loadRegistry, OntologyStore, OntologyStoreError, saveRegistry } from "../../src/ontology/store.js";

const T0 = "2026-12-01T00:00:00.000Z";

async function rejects(p: Promise<unknown>, code: string) {
  const e = await p.then(() => undefined, (err) => err);
  expect(e, "expected a rejection").toBeDefined();
  if (code === "validation") expect(e).toBeInstanceOf(OntologyValidationError);
  else { expect(e).toBeInstanceOf(OntologyStoreError); expect((e as OntologyStoreError).code).toBe(code); }
  return e as Error;
}

/** A small deterministic revenue book: 2 customers, 2 plans, 3 subscriptions, invoices, a payment, usage. */
async function seed(store: OntologyStore) {
  await store.createObject("Customer", { id: "org_a", name: "Acme", kind: "business", email: "ops@acme.test", createdAt: T0 });
  await store.createObject("Customer", { id: "org_b", name: "Bea", kind: "individual", createdAt: T0 });
  await store.createObject("Plan", { id: "pro_m", product: "core", name: "Pro", channel: "self_serve", priceCents: 4900, interval: "month" });
  await store.createObject("Plan", { id: "ent_y", product: "core", name: "Enterprise", channel: "sales_assisted", priceCents: 120000, interval: "year", perSeat: true });
  await store.createObject("Subscription", { id: "sub_1", orgId: "org_a", planId: "pro_m", product: "core", status: "active", quantity: 1, monthlyAmountCents: 4900 });
  await store.createObject("Subscription", { id: "sub_2", orgId: "org_a", planId: "ent_y", product: "core", status: "past_due", quantity: 3, monthlyAmountCents: 30000 });
  await store.createObject("Subscription", { id: "sub_3", orgId: "org_b", planId: "pro_m", product: "core", status: "canceled", quantity: 1, monthlyAmountCents: 4900, canceledAt: "2026-12-10T00:00:00Z" });
  await store.createObject("Invoice", { id: "in_1", orgId: "org_a", subscriptionId: "sub_1", status: "paid", currency: "usd", amountDueCents: 4900, amountPaidCents: 4900, createdAt: T0 });
  await store.createObject("Invoice", { id: "in_2", orgId: "org_b", status: "open", currency: "usd", amountDueCents: 4900, amountPaidCents: 0, createdAt: "2026-12-05T00:00:00Z" });
  await store.createObject("Payment", { paymentIntentId: "pi_1", orgId: "org_a", invoiceId: "in_1", purpose: "subscription", ref: "sub_1", amountCents: 4900, refundedCents: 0, createdAt: T0 });
  await store.createObject("UsageRecord", { id: "u_1", orgId: "org_a", subscriptionId: "sub_2", meter: "api_calls", quantity: 1200, billedAs: "overage", costCents: 360, occurredAt: T0 });
}

let db: Db, store: OntologyStore;
beforeEach(async () => {
  db = await pgliteDb();
  await migrate(db);
  store = new OntologyStore(db, buildRevenueOntology());
});

describe("ontology store: objects", () => {
  it("creates, reads, patches with optimistic versions and fully replaces", async () => {
    await seed(store);
    const c = await store.getObject("Customer", "org_a");
    expect(c).toMatchObject({ type: "Customer", pk: "org_a", version: 1, properties: { name: "Acme", kind: "business" } });
    const up = await store.updateObject("Customer", "org_a", { name: "Acme Ltd", email: null }, { expectedVersion: 1 });
    expect(up.version).toBe(2);
    expect(up.properties).not.toHaveProperty("email"); // null removes an optional property
    await rejects(store.updateObject("Customer", "org_a", { name: "stale" }, { expectedVersion: 1 }), "conflict");
    const put = await store.putObject("Customer", { id: "org_a", name: "Acme", kind: "government", createdAt: T0 });
    expect(put).toMatchObject({ version: 3, properties: { kind: "government" } });
    await rejects(store.updateObject("Customer", "nope", { name: "x" }), "not_found");
  });

  it("validates every write against the registry", async () => {
    await rejects(store.createObject("Customer", { id: "c", name: "x", kind: "alien", createdAt: T0 }), "validation");
    await rejects(store.createObject("Customer", { id: "c", kind: "business", createdAt: T0 }), "validation"); // name required
    await rejects(store.createObject("Customer", { id: "c", name: "x", kind: "business", createdAt: T0, extra: 1 }), "validation");
    await store.createObject("Customer", { id: "c", name: "x", kind: "business", createdAt: T0 });
    await rejects(store.updateObject("Customer", "c", { name: null }), "validation"); // cannot null a required property
    await rejects(store.updateObject("Customer", "c", { id: "d" }), "validation"); // primary key is immutable
    await rejects(store.createObject("Customer", { id: "c", name: "x", kind: "business", createdAt: T0 }), "conflict");
    await rejects(store.createObject("Ghost", { id: "g" }), "invalid");
  });

  it("refuses new writes to a deprecated object type", async () => {
    const reg = buildRevenueOntology();
    reg.deprecateObjectType("UsageRecord", "moved to the metering service");
    const s = new OntologyStore(db, reg);
    await s.createObject("Customer", { id: "org_a", name: "A", kind: "business", createdAt: T0 });
    await rejects(s.createObject("UsageRecord", { id: "u", orgId: "org_a", meter: "m", quantity: 1, billedAs: "included", costCents: 0, occurredAt: T0 }), "invalid");
  });
});

describe("ontology store: foreign-key links", () => {
  it("derives links from foreign-key properties and rejects dangling keys", async () => {
    await seed(store);
    expect((await store.listLinks("has_subscription", { sourcePk: "org_a" })).map((l) => l.target.pk)).toEqual(["sub_1", "sub_2"]);
    expect(await store.listLinks("on_plan", { sourcePk: "sub_2" })).toMatchObject([{ source: { type: "Subscription" }, target: { type: "Plan", pk: "ent_y" } }]);
    const e = await rejects(store.createObject("Subscription", { id: "sub_x", orgId: "org_zzz", planId: "pro_m", product: "core", status: "active", quantity: 1 }), "validation");
    expect(e.message).toContain("Customer org_zzz does not exist");
    expect(await store.getObject("Subscription", "sub_x")).toBeUndefined(); // the whole write rolled back
  });

  it("moves the link when the key changes and drops it when the key is removed", async () => {
    await seed(store);
    await store.updateObject("Subscription", "sub_3", { planId: "ent_y" });
    expect((await store.listLinks("on_plan", { sourcePk: "sub_3" })).map((l) => l.target.pk)).toEqual(["ent_y"]);
    await store.updateObject("Payment", "pi_1", { invoiceId: null });
    expect(await store.listLinks("settles")).toEqual([]);
  });

  it("refuses to delete a referenced object, then deletes it with its links once free", async () => {
    await seed(store);
    const e = await rejects(store.deleteObject("Plan", "ent_y"), "referenced");
    expect(e.message).toContain("Subscription sub_2");
    await store.updateObject("Subscription", "sub_2", { planId: "pro_m" });
    expect(await store.deleteObject("Plan", "ent_y")).toEqual({ deleted: true, linksRemoved: 0 });
    // A holder can always be deleted; its outgoing links go with it.
    expect(await store.deleteObject("Payment", "pi_1")).toEqual({ deleted: true, linksRemoved: 1 });
    expect(await store.deleteObject("Payment", "pi_1")).toEqual({ deleted: false, linksRemoved: 0 });
  });

  it("does not allow explicit links on foreign-key link types", async () => {
    await seed(store);
    const e = await rejects(store.link("has_subscription", "org_b", "sub_1"), "invalid");
    expect(e.message).toContain("Subscription.orgId");
  });
});

describe("ontology store: explicit links and cardinality", () => {
  function teamRegistry() {
    const reg = new OntologyRegistry();
    reg.registerObjectType({ apiName: "Person", primaryKey: "id", properties: { id: { type: "string" } } });
    reg.registerObjectType({ apiName: "Team", primaryKey: "id", properties: { id: { type: "string" } } });
    reg.registerLinkType({ apiName: "leads", sourceType: "Person", targetType: "Team", cardinality: "one-to-one" });
    reg.registerLinkType({ apiName: "owns", sourceType: "Team", targetType: "Person", cardinality: "one-to-many" });
    reg.registerLinkType({ apiName: "member_of", sourceType: "Person", targetType: "Team", cardinality: "many-to-many", direction: "bidirectional" });
    return reg;
  }

  it("enforces one-to-one, one-to-many and lets many-to-many through; link is idempotent", async () => {
    const s = new OntologyStore(db, teamRegistry());
    for (const id of ["ann", "bob"]) await s.createObject("Person", { id });
    for (const id of ["red", "blue"]) await s.createObject("Team", { id });
    expect(await s.link("leads", "ann", "red")).toEqual({ created: true });
    expect(await s.link("leads", "ann", "red")).toEqual({ created: false });
    await rejects(s.link("leads", "ann", "blue"), "cardinality"); // ann already leads a team
    await rejects(s.link("leads", "bob", "red"), "cardinality"); // red already has a lead
    await s.link("owns", "red", "ann");
    await rejects(s.link("owns", "blue", "ann"), "cardinality"); // ann already has an owner
    await s.link("owns", "red", "bob"); // one team owns many people
    await s.link("member_of", "ann", "red");
    await s.link("member_of", "ann", "blue");
    await s.link("member_of", "bob", "red");
    expect(await s.listLinks("member_of")).toHaveLength(3);
    await rejects(s.link("member_of", "ann", "green"), "not_found");
    expect(await s.unlink("member_of", "ann", "blue")).toEqual({ removed: true });
    // explicit links are removed with the object
    expect(await s.deleteObject("Person", "ann")).toEqual({ deleted: true, linksRemoved: 3 });
  });

  it("serialises concurrent links so cardinality holds", async () => {
    const s = new OntologyStore(db, teamRegistry());
    await s.createObject("Person", { id: "ann" });
    for (const id of ["t1", "t2", "t3", "t4"]) await s.createObject("Team", { id });
    const results = await Promise.allSettled(["t1", "t2", "t3", "t4"].map((t) => s.link("leads", "ann", t)));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await s.listLinks("leads")).toHaveLength(1);
  });
});

describe("ontology store: search", () => {
  it("filters with typed comparisons, in, null checks and boolean logic", async () => {
    await seed(store);
    const ids = async (type: string, filter: any, extra: any = {}) => (await store.search(type, { filter, ...extra })).objects.map((o) => o.pk);
    expect(await ids("Subscription", { property: "status", op: "in", value: ["active", "past_due"] })).toEqual(["sub_1", "sub_2"]);
    expect(await ids("Subscription", { property: "monthlyAmountCents", op: "gt", value: 5000 })).toEqual(["sub_2"]);
    expect(await ids("Subscription", { and: [{ property: "orgId", op: "eq", value: "org_a" }, { not: { property: "status", op: "eq", value: "active" } }] })).toEqual(["sub_2"]);
    expect(await ids("Subscription", { or: [{ property: "quantity", op: "gte", value: 3 }, { property: "canceledAt", op: "not_null" }] })).toEqual(["sub_2", "sub_3"]);
    expect(await ids("Invoice", { property: "createdAt", op: "gt", value: "2026-12-02T00:00:00Z" })).toEqual(["in_2"]);
    expect(await ids("Invoice", { property: "subscriptionId", op: "is_null" })).toEqual(["in_2"]);
    expect(await ids("Plan", { property: "perSeat", op: "eq", value: true })).toEqual(["ent_y"]);
    // missing property: neq matches, eq does not
    expect(await ids("Plan", { property: "perSeat", op: "neq", value: true })).toEqual(["pro_m"]);
  });

  it("orders, paginates and rejects invalid filters without touching SQL", async () => {
    await seed(store);
    const page1 = await store.search("Subscription", { orderBy: [{ property: "monthlyAmountCents", direction: "desc" }], limit: 2 });
    expect(page1.objects.map((o) => o.pk)).toEqual(["sub_2", "sub_1"]);
    expect(page1.nextOffset).toBe(2);
    const page2 = await store.search("Subscription", { orderBy: [{ property: "monthlyAmountCents", direction: "desc" }], limit: 2, offset: 2 });
    expect(page2).toEqual({ objects: [expect.objectContaining({ pk: "sub_3" })] });
    await rejects(store.search("Subscription", { filter: { property: "nope", op: "eq", value: 1 } }), "validation");
    await rejects(store.search("Subscription", { filter: { property: "quantity", op: "eq", value: "1; drop table ontology_objects" } }), "validation");
    await rejects(store.search("Subscription", { filter: { property: "status", op: "eq", value: "x' or '1'='1" } }), "validation");
    await rejects(store.search("Subscription", { limit: 10_000 }), "invalid");
    await rejects(store.search("Subscription", { orderBy: [{ property: "status", direction: "sideways" as any }] }), "validation");
    // an injection attempt in a free-text value is just a value
    expect((await store.search("Customer", { filter: { property: "name", op: "eq", value: "x' or '1'='1" } })).objects).toEqual([]);
  });
});

describe("ontology store: traversal", () => {
  it("returns neighbours both ways over bidirectional links", async () => {
    await seed(store);
    const n = await store.neighbours({ type: "Customer", pk: "org_a" });
    expect(n.map((x) => `${x.via.linkType}:${x.via.direction}:${x.object.type}:${x.object.pk}`)).toEqual([
      "billed_to:in:Invoice:in_1",
      "has_subscription:out:Subscription:sub_1",
      "has_subscription:out:Subscription:sub_2",
    ]);
    const only = await store.neighbours({ type: "Customer", pk: "org_a" }, { direction: "out" });
    expect(only.every((x) => x.via.linkType === "has_subscription")).toBe(true);
    await rejects(store.neighbours({ type: "Customer", pk: "nope" }), "not_found");
    await rejects(store.neighbours({ type: "Customer", pk: "org_a" }, { linkTypes: ["nope"] }), "invalid");
  });

  it("walks multiple hops breadth-first within the depth limit", async () => {
    await seed(store);
    const two = await store.traverse({ type: "Customer", pk: "org_a" }, { maxDepth: 2 });
    const at = (d: number) => two.objects.filter((o) => o.depth === d).map((o) => `${o.object.type}:${o.object.pk}`).sort();
    expect(at(1)).toEqual(["Invoice:in_1", "Subscription:sub_1", "Subscription:sub_2"]);
    expect(at(2)).toEqual(["Payment:pi_1", "Plan:ent_y", "Plan:pro_m", "UsageRecord:u_1"]);
    expect(two.truncated).toBe(false);
    // depth 3 reaches the other customer through the shared plan
    const three = await store.traverse({ type: "Customer", pk: "org_a" }, { maxDepth: 3 });
    expect(three.objects.some((o) => o.object.pk === "sub_3" && o.depth === 3)).toBe(true);
    const capped = await store.traverse({ type: "Customer", pk: "org_a" }, { maxDepth: 3, maxObjects: 2 });
    expect(capped).toMatchObject({ truncated: true });
    expect(capped.objects).toHaveLength(2);
    await rejects(store.traverse({ type: "Customer", pk: "org_a" }, { maxDepth: 7 }), "invalid");
  });

  it("finds every shortest path between two objects", async () => {
    await seed(store);
    const p = await store.paths({ type: "Payment", pk: "pi_1" }, { type: "Customer", pk: "org_b" }, { maxDepth: 6 });
    // pi_1 -> in_1 -> org_a -> sub_1 -> pro_m -> sub_3 -> org_b
    expect(p).toHaveLength(1);
    expect(p[0].steps.map((s) => s.to.pk)).toEqual(["in_1", "org_a", "sub_1", "pro_m", "sub_3", "org_b"]);
    expect(await store.paths({ type: "Payment", pk: "pi_1" }, { type: "Customer", pk: "org_b" }, { maxDepth: 3 })).toEqual([]);
    expect(await store.paths({ type: "Customer", pk: "org_a" }, { type: "Customer", pk: "org_a" })).toEqual([{ steps: [] }]);
    // two equally short routes from the customer to the pro plan? only sub_1 is on it; ent_y via sub_2
    const toPlan = await store.paths({ type: "Customer", pk: "org_a" }, { type: "Plan", pk: "pro_m" });
    expect(toPlan.map((x) => x.steps.map((s) => s.to.pk))).toEqual([["sub_1", "pro_m"]]);
    // directed walking only: the payment cannot be reached from the invoice without walking settles backwards
    expect(await store.paths({ type: "Invoice", pk: "in_1" }, { type: "Payment", pk: "pi_1" }, { direction: "out" })).toEqual([]);
  });
});

describe("ontology store: persistence", () => {
  it("round-trips the registry snapshot through Postgres", async () => {
    const reg = buildRevenueOntology();
    await saveRegistry(db, reg);
    const loaded = await loadRegistry(db);
    expect(loaded!.toJSON()).toEqual(reg.toJSON());
    expect(await loadRegistry(db, "other")).toBeUndefined();
  });

  it("keeps objects and links across a restart of an on-disk database", async () => {
    const dir = mkdtempSync(join(tmpdir(), "onto-"));
    try {
      const d1 = await pgliteDb(dir);
      await migrate(d1);
      const s1 = new OntologyStore(d1, buildRevenueOntology());
      await seed(s1);
      await s1.saveRegistry();
      await d1.close!();

      const d2 = await pgliteDb(dir);
      const reg = await loadRegistry(d2);
      const s2 = new OntologyStore(d2, reg!);
      expect((await s2.getObject("Subscription", "sub_2"))!.properties).toMatchObject({ quantity: 3, status: "past_due" });
      expect((await s2.paths({ type: "Payment", pk: "pi_1" }, { type: "Customer", pk: "org_a" }))[0].steps).toHaveLength(2);
      await d2.close!();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
