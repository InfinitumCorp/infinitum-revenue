import { describe, expect, it } from "vitest";
import { OntologyRegistry, OntologyValidationError } from "../../src/ontology/registry.js";
import { buildRevenueOntology } from "../../src/ontology/revenue.js";
import type { ObjectTypeDef } from "../../src/ontology/types.js";

function clock(start = Date.parse("2026-12-20T10:00:00Z")) {
  let t = start;
  return () => new Date((t += 1000));
}

const issuesOf = (fn: () => unknown) => {
  try { fn(); } catch (e) {
    expect(e).toBeInstanceOf(OntologyValidationError);
    return (e as OntologyValidationError).issues;
  }
  throw new Error("expected an OntologyValidationError");
};

const widget: ObjectTypeDef = {
  apiName: "Widget", primaryKey: "id",
  properties: {
    id: { type: "string" },
    size: { type: "integer", required: true },
    colour: { type: "enum", values: ["black", "white"] },
    note: { type: "string" },
  },
};

describe("ontology registry: object types", () => {
  it("registers a type at schemaVersion 1, forces the primary key required and logs it", () => {
    const reg = new OntologyRegistry(clock());
    const t = reg.registerObjectType(widget);
    expect(t.schemaVersion).toBe(1);
    expect(t.properties.id.required).toBe(true);
    expect(reg.changelog()).toMatchObject([{ kind: "object_type", apiName: "Widget", version: 1, change: "registered" }]);
    // returned copies cannot mutate the registry
    t.properties.size.type = "string";
    expect(reg.getObjectType("Widget")!.properties.size.type).toBe("integer");
  });

  it("rejects bad names, a missing or non-key primary key, unknown types and bad enums", () => {
    const reg = new OntologyRegistry();
    expect(issuesOf(() => reg.registerObjectType({ ...widget, apiName: "widget" }))[0].path).toBe("apiName");
    expect(issuesOf(() => reg.registerObjectType({ ...widget, primaryKey: "nope" }))[0].path).toBe("primaryKey");
    expect(issuesOf(() => reg.registerObjectType({ ...widget, primaryKey: "colour" }))[0].message).toMatch(/string or integer/);
    expect(issuesOf(() => reg.registerObjectType({ ...widget, properties: { ...widget.properties, x: { type: "float" as never } } }))[0].path)
      .toBe("properties.x");
    expect(issuesOf(() => reg.registerObjectType({ ...widget, properties: { ...widget.properties, colour: { type: "enum", values: [] } } }))[0].path)
      .toBe("properties.colour");
    expect(issuesOf(() => reg.registerObjectType({ ...widget, properties: { ...widget.properties, "Bad-Name": { type: "string" } } }))[0].message)
      .toMatch(/camelCase/);
    expect(issuesOf(() => reg.registerObjectType({ ...widget, properties: {} }))[0].path).toBe("properties");
  });

  it("refuses to register the same type twice", () => {
    const reg = new OntologyRegistry();
    reg.registerObjectType(widget);
    expect(() => reg.registerObjectType(widget)).toThrow(/already registered/);
  });

  it("bumps the version on additive updates and refuses breaking ones without allowBreaking", () => {
    const reg = new OntologyRegistry(clock());
    reg.registerObjectType(widget);
    const v2 = reg.updateObjectType({ ...widget, properties: { ...widget.properties, weight: { type: "number" } } });
    expect(v2.schemaVersion).toBe(2);
    expect(reg.changelog({ apiName: "Widget" }).at(-1)).toMatchObject({ change: "updated", version: 2, detail: ["properties.weight added"] });

    const { note: _note, ...withoutNote } = v2.properties;
    const breaking: [string, ObjectTypeDef][] = [
      ["removed", { ...widget, properties: withoutNote }],
      ["type integer -> number", { ...widget, properties: { ...v2.properties, size: { type: "number", required: true } } }],
      ["enum values removed", { ...widget, properties: { ...v2.properties, colour: { type: "enum", values: ["black"] } } }],
      ["became required", { ...widget, properties: { ...v2.properties, note: { type: "string", required: true } } }],
      ["added as required", { ...widget, properties: { ...v2.properties, sku: { type: "string", required: true } } }],
    ];
    for (const [msg, def] of breaking) {
      expect(issuesOf(() => reg.updateObjectType(def)).map((i) => i.message)).toContain(msg);
    }
    expect(reg.getObjectType("Widget")!.schemaVersion).toBe(2);
    const v3 = reg.updateObjectType(breaking[0][1], { allowBreaking: true });
    expect(v3.schemaVersion).toBe(3);
    expect(v3.properties.note).toBeUndefined();
    expect(reg.changelog({ apiName: "Widget" }).at(-1)!.detail).toContain("properties.note removed (breaking)");
  });

  it("refuses even an allowed breaking change that strands a link or metric", () => {
    const reg = buildRevenueOntology();
    const sub = reg.getObjectType("Subscription")!;
    const { orgId: _o, ...noOrg } = sub.properties;
    const issues = issuesOf(() => reg.updateObjectType({ ...sub, properties: noOrg }, { allowBreaking: true }));
    expect(issues.map((i) => i.path)).toEqual(expect.arrayContaining(["linkTypes.has_subscription", "metrics.paying_customers"]));
    const { monthlyAmountCents: _m, ...noAmount } = sub.properties;
    expect(issuesOf(() => reg.updateObjectType({ ...sub, properties: noAmount }, { allowBreaking: true })).map((i) => i.path))
      .toContain("metrics.mrr");
  });

  it("deprecates with a reason, hides from default listings and blocks new links to it", () => {
    const reg = new OntologyRegistry(clock());
    reg.registerObjectType(widget);
    reg.registerObjectType({ ...widget, apiName: "Gadget" });
    expect(() => reg.deprecateObjectType("Widget", "  ")).toThrow(/reason/);
    expect(() => reg.deprecateObjectType("Widget", "old", "Nope")).toThrow(/replacement/);
    const d = reg.deprecateObjectType("Widget", "replaced by Gadget", "Gadget");
    expect(d.deprecated).toMatchObject({ reason: "replaced by Gadget", replacedBy: "Gadget" });
    expect(reg.listObjectTypes().map((t) => t.apiName)).toEqual(["Gadget"]);
    expect(reg.listObjectTypes({ includeDeprecated: true })).toHaveLength(2);
    expect(issuesOf(() => reg.registerLinkType({ apiName: "has_widget", sourceType: "Gadget", targetType: "Widget", cardinality: "one-to-many" }))[0].message)
      .toMatch(/deprecated/);
  });
});

describe("ontology registry: object writes", () => {
  const reg = new OntologyRegistry();
  reg.registerObjectType({ ...widget, properties: { ...widget.properties, at: { type: "timestamp" }, meta: { type: "json" }, w: { type: "number" }, ok: { type: "boolean" } } });

  it("accepts a valid object and reports every problem in an invalid one", () => {
    expect(reg.validateObject("Widget", { id: "w1", size: 3, colour: "black", at: "2026-12-20T10:00:00Z", meta: { a: 1 }, w: 1.5, ok: true })).toEqual([]);
    const issues = reg.validateObject("Widget", { size: 1.5, colour: "blue", at: "yesterday", w: Infinity, ok: "yes", extra: 1 });
    expect(Object.fromEntries(issues.map((i) => [i.path, i.message]))).toEqual({
      size: "must be a safe integer",
      colour: "must be one of black, white",
      at: "must be an ISO-8601 timestamp",
      w: "must be a finite number",
      ok: "must be a boolean",
      extra: "is not a property of Widget",
      id: "is required",
    });
  });

  it("allows null only for optional properties and checks patches", () => {
    expect(reg.validateObject("Widget", { id: "w1", size: 1, note: null })).toEqual([]);
    expect(reg.validateObject("Widget", { id: "w1", size: null })).toEqual([{ path: "size", message: "is required" }]);
    expect(reg.validateObject("Widget", { note: "x" }, { partial: true })).toEqual([]);
    expect(reg.validateObject("Widget", { id: "w2" }, { partial: true })[0].message).toMatch(/primary key/);
    expect(reg.validateObject("Nope", {})[0].message).toMatch(/not a registered/);
    expect(reg.validateObject("Widget", [])[0].message).toBe("must be an object");
    expect(() => reg.assertValidObject("Widget", { id: "w1" })).toThrow(OntologyValidationError);
  });
});

describe("ontology registry: link types", () => {
  it("checks endpoints, cardinality and the foreign key type and side", () => {
    const reg = new OntologyRegistry();
    reg.registerObjectType(widget);
    reg.registerObjectType({ apiName: "Box", primaryKey: "id", properties: { id: { type: "string" }, widgetId: { type: "string" }, n: { type: "integer" } } });
    const base = { apiName: "holds", sourceType: "Box", targetType: "Widget", cardinality: "many-to-one" as const };
    expect(issuesOf(() => reg.registerLinkType({ ...base, targetType: "Ghost" }))[0].path).toBe("targetType");
    expect(issuesOf(() => reg.registerLinkType({ ...base, cardinality: "lots" as never }))[0].path).toBe("cardinality");
    expect(issuesOf(() => reg.registerLinkType({ ...base, apiName: "Holds" }))[0].path).toBe("apiName");
    expect(issuesOf(() => reg.registerLinkType({ ...base, foreignKey: { side: "source", property: "nope" } }))[0].message).toMatch(/does not exist/);
    expect(issuesOf(() => reg.registerLinkType({ ...base, foreignKey: { side: "source", property: "n" } }))[0].message).toMatch(/does not match/);
    // a single FK column cannot hold many targets
    expect(issuesOf(() => reg.registerLinkType({ ...base, cardinality: "one-to-many", foreignKey: { side: "source", property: "widgetId" } }))[0].message)
      .toMatch(/cannot back one-to-many/);
    expect(issuesOf(() => reg.registerLinkType({ ...base, cardinality: "many-to-many", foreignKey: { side: "source", property: "widgetId" } }))[0].path)
      .toBe("foreignKey");
    const l = reg.registerLinkType({ ...base, foreignKey: { side: "source", property: "widgetId" } });
    expect(l).toMatchObject({ direction: "directed", version: 1 });
    expect(() => reg.registerLinkType(base)).toThrow(/already registered/);
    // many-to-many without an FK is fine (join edges)
    expect(reg.registerLinkType({ apiName: "related", sourceType: "Widget", targetType: "Widget", cardinality: "many-to-many" }).cardinality).toBe("many-to-many");
    expect(reg.listLinkTypes({ objectType: "Box" }).map((x) => x.apiName)).toEqual(["holds"]);
    reg.deprecateLinkType("related", "unused");
    expect(reg.listLinkTypes().map((x) => x.apiName)).toEqual(["holds"]);
  });
});

describe("ontology registry: metrics", () => {
  it("rejects metrics on unknown types, wrong aggregates, bad filters and pii grouping", () => {
    const reg = buildRevenueOntology();
    const agg = (c: object, extra: object = {}) => () => reg.registerMetric({
      apiName: "m", description: "d", unit: "number",
      computation: { kind: "aggregate", objectType: "Subscription", fn: "sum", property: "quantity", ...c } as never, ...extra,
    });
    expect(issuesOf(agg({ objectType: "Ghost" }))[0].path).toBe("computation.objectType");
    expect(issuesOf(agg({ property: "product" }))[0].message).toMatch(/numeric/);
    expect(issuesOf(agg({ fn: "count" }))[0].message).toMatch(/no property/);
    expect(issuesOf(agg({ fn: "median" }))[0].path).toBe("computation.fn");
    expect(issuesOf(agg({ filter: { property: "status", op: "eq", value: "gone" } }))[0].message).toMatch(/one of/);
    expect(issuesOf(agg({ filter: { property: "nope", op: "eq", value: 1 } }))[0].message).toMatch(/does not exist/);
    expect(issuesOf(agg({ filter: { property: "status", op: "gt", value: "active" } }))[0].message).toMatch(/ordered/);
    expect(issuesOf(agg({ filter: { and: [] } }))[0].message).toMatch(/non-empty/);
    expect(issuesOf(agg({ filter: { property: "status", op: "in", value: [] } }))[0].message).toMatch(/non-empty/);
    expect(issuesOf(agg({}, { groupableBy: ["nope"] }))[0].path).toBe("groupableBy");
    expect(issuesOf(() => reg.registerMetric({
      apiName: "m", description: "d", unit: "count", groupableBy: ["email"],
      computation: { kind: "aggregate", objectType: "Customer", fn: "count" },
    }))[0].message).toMatch(/personal data/);
    expect(issuesOf(() => reg.registerMetric({ apiName: "m", description: " ", unit: "count", computation: { kind: "aggregate", objectType: "Customer", fn: "count" } }))[0].path)
      .toBe("description");
    let deep: object = { property: "status", op: "eq", value: "active" };
    for (let i = 0; i < 10; i++) deep = { not: deep };
    expect(issuesOf(agg({ filter: deep }))[0].message).toMatch(/too deeply/);
    expect(agg({ filter: { or: [{ property: "status", op: "eq", value: "active" }, { not: { property: "canceledAt", op: "is_null" } }] } })().version).toBe(1);
  });

  it("keeps exactly one canonical definition per metric and versions changes", () => {
    const reg = buildRevenueOntology(clock());
    const mrr = reg.getMetric("mrr")!;
    expect(() => reg.registerMetric(mrr)).toThrow(/canonical definition/);
    const v2 = reg.updateMetric({ ...mrr, computation: { ...mrr.computation, filter: { property: "status", op: "eq", value: "active" } } as never });
    expect(v2.version).toBe(2);
    expect(reg.changelog({ kind: "metric", apiName: "mrr" }).at(-1)!.detail![0]).toMatch(/past_due/);
  });

  it("checks composite references, refuses cycles and grouping across object types", () => {
    const reg = buildRevenueOntology();
    expect(issuesOf(() => reg.registerMetric({ apiName: "x", description: "d", unit: "ratio", computation: { kind: "ratio", numerator: "mrr", denominator: "nope" } }))[0].path)
      .toBe("computation.denominator");
    expect(issuesOf(() => reg.registerMetric({ apiName: "x", description: "d", unit: "number", computation: { kind: "scale", metric: "mrr", factor: 0 } }))[0].path)
      .toBe("computation.factor");
    expect(issuesOf(() => reg.registerMetric({ apiName: "x", description: "d", unit: "number", computation: { kind: "product", factors: ["mrr"] } }))[0].message)
      .toMatch(/two/);
    const arr = reg.getMetric("arr")!;
    expect(issuesOf(() => reg.updateMetric({ ...arr, computation: { kind: "scale", metric: "arr", factor: 2 } })).map((i) => i.message))
      .toContain("a metric cannot reference itself");
    const mrr = reg.getMetric("mrr")!;
    expect(issuesOf(() => reg.updateMetric({ ...mrr, computation: { kind: "scale", metric: "arr", factor: 1 } })).map((i) => i.message))
      .toContain("would create a cycle");
    reg.registerMetric({ apiName: "customers", description: "all customers", unit: "count", computation: { kind: "aggregate", objectType: "Customer", fn: "count" } });
    expect(issuesOf(() => reg.registerMetric({
      apiName: "mixed", description: "d", unit: "ratio", groupableBy: ["product"],
      computation: { kind: "ratio", numerator: "mrr", denominator: "customers" },
    }))[0].message).toMatch(/single object type/);
    reg.deprecateMetric("customers", "not governed");
    expect(issuesOf(() => reg.registerMetric({ apiName: "y", description: "d", unit: "number", computation: { kind: "scale", metric: "customers", factor: 2 } }))[0].message)
      .toMatch(/deprecated/);
  });
});

describe("ontology registry: revenue domain and snapshots", () => {
  it("seeds the six revenue object types, five links and the governed KPIs", () => {
    const reg = buildRevenueOntology();
    expect(reg.listObjectTypes().map((t) => t.apiName).sort()).toEqual(["Customer", "Invoice", "Payment", "Plan", "Subscription", "UsageRecord"]);
    expect(reg.listLinkTypes().map((l) => `${l.sourceType}-${l.apiName}-${l.targetType}`).sort()).toEqual([
      "Customer-has_subscription-Subscription", "Invoice-billed_to-Customer", "Payment-settles-Invoice",
      "Subscription-on_plan-Plan", "UsageRecord-for_subscription-Subscription",
    ]);
    for (const k of ["mrr", "arr", "churn_rate", "ltv"]) expect(reg.getMetric(k)?.tags).toContain("kpi");
    expect(reg.metricBase(reg.getMetric("ltv"))!.apiName).toBe("Subscription");
    expect(reg.validateObject("Subscription", {
      id: "sub_1", orgId: "org_1", planId: "scalvs_pro", product: "scalvs", status: "active", quantity: 1, monthlyAmountCents: 2900,
    })).toEqual([]);
  });

  it("round-trips through JSON, including deprecations and the changelog", () => {
    const reg = buildRevenueOntology(clock());
    reg.deprecateMetric("arpa", "kept for ltv only");
    reg.deprecateObjectType("UsageRecord", "moved");
    const snap = JSON.parse(JSON.stringify(reg.toJSON()));
    const back = OntologyRegistry.fromJSON(snap);
    expect(back.toJSON()).toEqual(reg.toJSON());
    expect(back.getMetric("arpa")!.deprecated!.reason).toBe("kept for ltv only");
    // the restored registry is live: validation still works
    expect(back.validateObject("Plan", { id: "p" })).not.toEqual([]);
  });

  it("refuses tampered or foreign snapshots", () => {
    const snap = buildRevenueOntology().toJSON();
    expect(() => OntologyRegistry.fromJSON({ ...snap, formatVersion: 2 as never })).toThrow(/format v1/);
    const badLink = structuredClone(snap);
    badLink.linkTypes[0].targetType = "Ghost";
    expect(() => OntologyRegistry.fromJSON(badLink)).toThrow(OntologyValidationError);
    const cycle = structuredClone(snap);
    cycle.metrics.find((m) => m.apiName === "mrr")!.computation = { kind: "scale", metric: "arr", factor: 1 };
    expect(() => OntologyRegistry.fromJSON(cycle)).toThrow(/cycle/);
    const dupe = structuredClone(snap);
    dupe.objectTypes.push(dupe.objectTypes[0]);
    expect(() => OntologyRegistry.fromJSON(dupe)).toThrow(/duplicate/);
  });
});
