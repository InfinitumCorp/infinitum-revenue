// HTTP and agent surface of the revenue ontology.
//
// One router, mounted twice by src/app.ts:
//   /v1/ontology        org API key / Cumulus ID  -> principal "customer", scoped to that org
//   /v1/admin/ontology  admin key                 -> principal "finance" (operator)
// Every object that leaves this router goes through the PolicyEngine: rows the
// caller may not read are dropped and hidden columns are removed. Org callers'
// searches are also scoped in SQL to their own rows, so pagination stays honest.
// Metrics, lineage, multi-hop paths and the audit log are company-wide, so they
// are mounted for the operator only.
//
// Actions default to dry-run: { targetPk, dryRun: false, ...params } applies.

import { Hono, type Context } from "hono";
import { z } from "zod";
import type { Db } from "../db.js";
import { ActionError, type ActionEngine } from "./actions.js";
import { bindActionLineage, buildRevenueActions, registerCreditNoteType } from "./revenue-actions.js";
import { buildRevenueLineage } from "./revenue-lineage.js";
import { buildRevenueOntology } from "./revenue.js";
import { LineageGraph } from "./lineage.js";
import { MetricEngine } from "./metrics.js";
import type { Principal } from "./policy.js";
import { OntologyValidationError, type OntologyRegistry } from "./registry.js";
import { OntologyStore, OntologyStoreError, type StoredObject } from "./store.js";
import type { Filter } from "./types.js";

export interface OntologyState {
  registry: OntologyRegistry;
  store: OntologyStore;
  metrics: MetricEngine;
  lineage: LineageGraph;
  actions: ActionEngine;
}

/** The revenue ontology over a database: registry, store, metrics, lineage and governed actions. */
export function buildOntologyState(db: Db, opts: { now?: () => Date } = {}): OntologyState {
  const registry = registerCreditNoteType(buildRevenueOntology(opts.now));
  const actions = buildRevenueActions(db, registry, { now: opts.now });
  const lineage = buildRevenueLineage(registry, opts.now);
  bindActionLineage(lineage, actions);
  return { registry, store: new OntologyStore(db, registry), metrics: new MetricEngine(db, registry), lineage, actions };
}

export interface OntologyRouteOptions {
  /** Who is calling; decides every policy check. */
  principal: (c: Context<any>) => Principal;
  /** Extra SQL scope on searches for this caller and type (ANDed with the caller's filter). */
  scope?: (c: Context<any>, type: string) => Filter | undefined;
  /** Mount company-wide routes: metrics, lineage, paths, audit. */
  operator?: boolean;
  /** Operator-only maintenance: import the system of record into the store (POST /sync). */
  sync?: () => Promise<unknown>;
}

/** Map ontology errors to the API's { error: { code, message } } shape; undefined for other errors. */
export function ontologyErrorResponse(err: unknown): { status: number; body: Record<string, unknown> } | undefined {
  if (err instanceof ActionError) {
    const status = { invalid: 400, not_found: 404, forbidden: 403, precondition: 422, conflict: 409 }[err.code];
    return { status, body: { error: { code: err.code, message: err.message, issues: err.issues, ...(err.audit ? { audit: err.audit } : {}) } } };
  }
  if (err instanceof OntologyStoreError) {
    const status = { not_found: 404, conflict: 409, invalid: 400, referenced: 409, cardinality: 409 }[err.code];
    return { status, body: { error: { code: err.code, message: err.message } } };
  }
  if (err instanceof OntologyValidationError) return { status: 400, body: { error: { code: "invalid_request", message: err.message, issues: err.issues } } };
  return undefined;
}

/** Org callers: own rows only. Customer by its id, everything carrying orgId by orgId; Plan is public. */
export function orgScope(registry: OntologyRegistry, orgId: string, type: string): Filter | undefined {
  const t = registry.getObjectType(type);
  if (!t) return undefined;
  if (type === "Customer") return { property: t.primaryKey, op: "eq", value: orgId };
  if (t.properties.orgId) return { property: "orgId", op: "eq", value: orgId };
  return undefined;
}

const name = z.string().min(1).max(100);
const pkParam = z.string().min(1).max(200);
const direction = z.enum(["out", "in", "both"]);
const orderBy = z.array(z.object({ property: name, direction: z.enum(["asc", "desc"]).optional() })).max(5);
const searchBody = z.object({
  filter: z.unknown().optional(),
  orderBy: orderBy.optional(),
  limit: z.number().int().optional(),
  offset: z.number().int().optional(),
}).strict();
const traverseBody = z.object({
  linkTypes: z.array(name).max(50).optional(),
  direction: direction.optional(),
  maxDepth: z.number().int().optional(),
  maxObjects: z.number().int().optional(),
}).strict();
const actionBody = z.object({ targetPk: pkParam, dryRun: z.boolean().default(true) }).catchall(z.unknown());
const metricBody = z.object({ groupBy: z.array(name).max(10).optional(), where: z.unknown().optional() }).strict();
const pathsBody = z.object({
  from: z.object({ type: name, pk: pkParam }),
  to: z.object({ type: name, pk: pkParam }),
  linkTypes: z.array(name).max(50).optional(),
  direction: direction.optional(),
  maxDepth: z.number().int().optional(),
  limit: z.number().int().optional(),
}).strict();

function filterProps(f: unknown, out: Set<string> = new Set()): Set<string> {
  if (!f || typeof f !== "object") return out;
  const o = f as Record<string, unknown>;
  if (Array.isArray(o.and)) for (const x of o.and) filterProps(x, out);
  if (Array.isArray(o.or)) for (const x of o.or) filterProps(x, out);
  if (o.not) filterProps(o.not, out);
  if (typeof o.property === "string") out.add(o.property);
  return out;
}

/** Read-only tool descriptors for agents, next to the action tools. */
type ToolDescriptor = { name: string; description: string; inputSchema: Record<string, unknown> };

function readToolDescriptors(operator: boolean): ToolDescriptor[] {
  const ref = { type: { type: "string" }, pk: { type: "string" } };
  const tools: ToolDescriptor[] = [
    { name: "ontology_get_object", description: "Fetch one ontology object by type and primary key (policy-filtered).",
      inputSchema: { type: "object", additionalProperties: false, required: ["type", "pk"], properties: ref } },
    { name: "ontology_search", description: "Filtered, ordered, paginated search over one object type. Filters: {property, op, value} with eq/neq/gt/gte/lt/lte/in/is_null/not_null, combined with and/or/not.",
      inputSchema: { type: "object", additionalProperties: false, required: ["type"], properties: {
        type: { type: "string" }, filter: { type: "object" }, orderBy: { type: "array" }, limit: { type: "integer", maximum: 500 }, offset: { type: "integer" } } } },
    { name: "ontology_traverse", description: "Breadth-first walk over links from one object (maxDepth up to 6).",
      inputSchema: { type: "object", additionalProperties: false, required: ["type", "pk"], properties: {
        ...ref, linkTypes: { type: "array", items: { type: "string" } }, direction: { enum: ["out", "in", "both"] }, maxDepth: { type: "integer", maximum: 6 } } } },
  ];
  if (operator) tools.push(
    { name: "ontology_metric", description: "Evaluate a governed metric (e.g. mrr, arr, churn_rate, ltv), optionally grouped by its governed properties.",
      inputSchema: { type: "object", additionalProperties: false, required: ["metric"], properties: {
        metric: { type: "string" }, groupBy: { type: "array", items: { type: "string" } }, where: { type: "object" } } } },
    { name: "ontology_impact", description: "Everything downstream of a lineage node (e.g. field:Subscription.planId).",
      inputSchema: { type: "object", additionalProperties: false, required: ["node"], properties: { node: { type: "string" }, maxDepth: { type: "integer" } } } },
    { name: "ontology_provenance", description: "Everything upstream of a lineage node: the sources and transformations it is derived from.",
      inputSchema: { type: "object", additionalProperties: false, required: ["node"], properties: { node: { type: "string" }, maxDepth: { type: "integer" } } } },
    { name: "ontology_paths", description: "Multi-hop link paths between two objects (maxDepth limited).",
      inputSchema: { type: "object", additionalProperties: false, required: ["from", "to"], properties: {
        from: { type: "object", required: ["type", "pk"], properties: ref }, to: { type: "object", required: ["type", "pk"], properties: ref },
        linkTypes: { type: "array", items: { type: "string" } }, direction: { enum: ["out", "in", "both"] }, maxDepth: { type: "integer" }, limit: { type: "integer" } } } },
  );
  return tools;
}

/** Hono router for the ontology. getState is called per request so the state can be built lazily. */
export function ontologyRoutes(getState: () => OntologyState, opts: OntologyRouteOptions) {
  const r = new Hono<any>();
  const json = async <T extends z.ZodTypeAny>(c: Context, schema: T): Promise<z.infer<T>> => schema.parse(await c.req.json().catch(() => ({})));
  const intQuery = (c: Context, key: string): number | undefined => {
    const v = c.req.query(key);
    if (v === undefined || v === "") return undefined;
    const n = Number(v);
    if (!Number.isSafeInteger(n)) throw new OntologyStoreError("invalid", `${key} must be an integer`);
    return n;
  };
  const visible = (c: Context, o: StoredObject) => {
    const props = getState().actions.policies.redact(opts.principal(c), o.type, o.properties);
    return props && { type: o.type, pk: o.pk, version: o.version, properties: props, createdAt: o.createdAt, updatedAt: o.updatedAt };
  };
  const mustSee = async (c: Context, type: string, pk: string) => {
    const s = getState();
    if (!s.registry.getObjectType(type)) throw new OntologyStoreError("not_found", `${type} is not a registered object type`);
    const o = await s.store.getObject(type, pk);
    const v = o && visible(c, o);
    // Same answer for missing and not-visible, so callers cannot probe for other orgs' keys.
    if (!v) throw new OntologyStoreError("not_found", `${type} ${pk} does not exist`);
    return v;
  };

  r.get("/schema", (c) => {
    const s = getState();
    return c.json({
      objectTypes: s.registry.listObjectTypes(),
      linkTypes: s.registry.listLinkTypes(),
      metrics: s.registry.listMetrics().map((m) => ({ ...m, formula: s.metrics.formula(m.apiName) })),
      actions: s.actions.list(),
    });
  });

  r.get("/tools", (c) => c.json({ tools: [...readToolDescriptors(!!opts.operator), ...getState().actions.toolDescriptors()] }));

  r.get("/objects/:type/:pk", async (c) => c.json(await mustSee(c, c.req.param("type"), c.req.param("pk"))));

  r.post("/objects/:type/search", async (c) => {
    const s = getState();
    const type = c.req.param("type");
    const b = await json(c, searchBody);
    const scope = opts.scope?.(c, type);
    const filter = (scope && b.filter !== undefined ? { and: [scope, b.filter] } : scope ?? b.filter) as Filter | undefined;
    const res = await s.store.search(type, { filter, orderBy: b.orderBy, limit: b.limit, offset: b.offset });
    // A filter or sort on a column the caller cannot see would leak it through which rows match.
    const used = new Set([...filterProps(b.filter), ...(b.orderBy ?? []).map((o) => o.property)]);
    const p = opts.principal(c);
    const objects = [];
    for (const o of res.objects) {
      const v = visible(c, o);
      if (!v) continue;
      const d = s.actions.policies.decide(p, "read", { objectType: type, object: o.properties });
      const hidden = [...used].filter((k) => d.hiddenColumns.includes(k));
      if (hidden.length) throw new ActionError("forbidden", `cannot filter or sort on hidden column${hidden.length > 1 ? "s" : ""} ${hidden.join(", ")}`);
      objects.push(v);
    }
    return c.json({ objects, ...(res.nextOffset !== undefined ? { nextOffset: res.nextOffset } : {}) });
  });

  r.get("/objects/:type/:pk/neighbours", async (c) => {
    const s = getState();
    const root = await mustSee(c, c.req.param("type"), c.req.param("pk"));
    const linkTypes = c.req.queries("linkType");
    const dir = c.req.query("direction");
    const res = await s.store.neighbours({ type: root.type, pk: root.pk }, {
      linkTypes: linkTypes?.length ? linkTypes : undefined, direction: dir === undefined ? undefined : direction.parse(dir), limit: intQuery(c, "limit"),
    });
    return c.json({ neighbours: res.flatMap((n) => { const v = visible(c, n.object); return v ? [{ via: n.via, object: v }] : []; }) });
  });

  r.post("/objects/:type/:pk/traverse", async (c) => {
    const s = getState();
    const root = await mustSee(c, c.req.param("type"), c.req.param("pk"));
    const b = await json(c, traverseBody);
    const res = await s.store.traverse({ type: root.type, pk: root.pk }, b);
    // Keep only objects the caller may read whose whole path is readable too.
    const seen = new Set([`${root.type}\u0000${root.pk}`]);
    const objects = [];
    for (const o of res.objects) {
      const v = visible(c, o.object);
      if (!v || !seen.has(`${o.via.from.type}\u0000${o.via.from.pk}`)) continue;
      seen.add(`${o.object.type}\u0000${o.object.pk}`);
      objects.push({ depth: o.depth, via: o.via, object: v });
    }
    return c.json({ root: res.root, truncated: res.truncated, objects });
  });

  r.post("/actions/:name", async (c) => {
    const s = getState();
    const { targetPk, dryRun, ...params } = await json(c, actionBody);
    const p = opts.principal(c);
    // A target the caller cannot read answers like a missing one (no existence probing).
    const def = s.actions.get(c.req.param("name"));
    if (def) await mustSee(c, def.objectType, targetPk);
    const res = dryRun ? await s.actions.dryRun(p, c.req.param("name"), targetPk, params) : await s.actions.apply(p, c.req.param("name"), targetPk, params);
    const written = res.written?.flatMap((o) => { const v = visible(c, o); return v ? [v] : []; });
    return c.json({ ...res, ...(written ? { written } : {}) });
  });

  if (!opts.operator) return r;

  r.post("/metrics/:name", async (c) => {
    const b = await json(c, metricBody);
    return c.json(await getState().metrics.evaluate(c.req.param("name"), { groupBy: b.groupBy, where: b.where as Filter | undefined }));
  });

  r.post("/paths", async (c) => {
    const { from, to, ...o } = await json(c, pathsBody);
    return c.json({ paths: await getState().store.paths(from, to, o) });
  });

  const lineageWalk = (kind: "impact" | "provenance") => (c: Context) => {
    const node = c.req.query("node");
    if (!node) throw new OntologyValidationError("node is required", [{ path: "node", message: "is required" }]);
    const g = getState().lineage;
    const o = { maxDepth: intQuery(c, "maxDepth"), maxNodes: intQuery(c, "maxNodes") };
    return c.json(kind === "impact" ? g.impact(node, o) : g.provenance(node, o));
  };
  r.get("/lineage/impact", lineageWalk("impact"));
  r.get("/lineage/provenance", lineageWalk("provenance"));
  r.get("/lineage/unsourced", (c) => c.json({ fields: getState().lineage.unsourcedFields() }));
  r.get("/lineage", (c) => c.json({ nodes: getState().lineage.listNodes(), edges: getState().lineage.listEdges() }));

  r.get("/audit", async (c) => c.json({
    entries: await getState().actions.auditLog({
      afterSeq: intQuery(c, "afterSeq"), limit: intQuery(c, "limit"), action: c.req.query("action") || undefined, actor: c.req.query("actor") || undefined,
    }),
  }));
  r.get("/audit/verify", async (c) => c.json(await getState().actions.verifyAudit()));

  if (opts.sync) {
    const runSync = opts.sync;
    r.post("/sync", async (c) => c.json({ synced: await runSync() }));
  }

  return r;
}
