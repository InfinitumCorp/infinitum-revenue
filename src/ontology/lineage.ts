// Lineage and provenance graph for the ontology.
//
// Data flows upstream -> downstream:
//   source (table / API / file) -> column -> transform -> object / field
//   object -> field -> link / metric -> metric -> consumer (agent, action, report)
//
// Two kinds of edges:
//  - "registry" edges are derived from the OntologyRegistry on every refresh:
//    object has_field field, key fields -> link, the fields a metric reads ->
//    metric, metric composes metric. They can't drift from the definitions.
//  - "declared" edges are recorded by whoever wires data in or reads it out
//    (sources, transforms, consumers). They are validated (both ends exist, the
//    kinds may connect, no cycles) and audited (who, when) in an append-only
//    changelog.
//
// impact() walks downstream (what breaks if this changes), provenance() walks
// upstream (where did this come from). Only declared nodes and edges are
// persisted; registry edges are re-derived on load, so a snapshot can never
// carry a stale copy of the registry.

import type { Db } from "../db.js";
import { filterProps, OntologyRegistry, OntologyValidationError } from "./registry.js";
import type { Metric, ValidationIssue } from "./types.js";

export type LineageNodeKind = "source" | "column" | "transform" | "object" | "field" | "link" | "metric" | "consumer";
export type DeclaredNodeKind = "source" | "column" | "transform" | "consumer";

export type LineageEdgeKind =
  | "has_column" // source -> column
  | "feeds" // source/column/transform -> transform/object
  | "maps_to" // column -> field (field-level lineage, optionally via a transform)
  | "derives" // field/column/transform -> transform/field (computed fields)
  | "has_field" // object -> field (registry)
  | "keys" // field -> link (registry: primary or foreign key behind a link)
  | "computes" // field/object -> metric (registry)
  | "composes" // metric -> metric (registry)
  | "reads"; // anything -> consumer

export interface LineageNode {
  id: string;
  kind: LineageNodeKind;
  name: string;
  description?: string;
  owner?: string;
  /** For columns: the source node id they belong to. */
  source?: string;
  /** Source flavour (table, api, file) or consumer flavour (agent, action, report, api). */
  flavor?: string;
  registeredAt?: string;
  deprecated?: boolean;
}

export interface LineageEdge {
  from: string;
  to: string;
  kind: LineageEdgeKind;
  origin: "registry" | "declared";
  /** Field-level edges: the transform that performs the mapping. */
  via?: string;
  recordedAt?: string;
  recordedBy?: string;
}

export interface LineageChange {
  at: string;
  actor: string;
  change: "node_added" | "edge_added" | "edge_removed";
  id: string;
}

export interface LineageSnapshot {
  format: "infinitum.ontology.lineage";
  formatVersion: 1;
  nodes: LineageNode[];
  edges: LineageEdge[];
  changelog: LineageChange[];
}

export interface ReachedNode {
  id: string;
  kind: LineageNodeKind;
  depth: number;
  /** One shortest chain of node ids from the start node to this one (both included). */
  path: string[];
  deprecated?: boolean;
}

export interface LineageWalk {
  root: string;
  nodes: ReachedNode[];
  byKind: Partial<Record<LineageNodeKind, string[]>>;
  truncated: boolean;
}

export const LINEAGE_MAX_DEPTH = 32;
export const LINEAGE_MAX_NODES = 10_000;

const NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,199}$/;
const DECLARED_KINDS: DeclaredNodeKind[] = ["source", "column", "transform", "consumer"];

/** Which node kinds a declared edge kind may connect (from -> to). */
const DECLARED_EDGE_RULES: Partial<Record<LineageEdgeKind, { from: LineageNodeKind[]; to: LineageNodeKind[] }>> = {
  feeds: { from: ["source", "column", "transform"], to: ["transform", "object"] },
  maps_to: { from: ["column"], to: ["field"] },
  derives: { from: ["field", "column", "transform"], to: ["transform", "field"] },
  reads: { from: ["source", "column", "object", "field", "link", "metric", "transform"], to: ["consumer"] },
};

export const nodeId = {
  object: (t: string) => `object:${t}`,
  field: (t: string, p: string) => `field:${t}.${p}`,
  link: (l: string) => `link:${l}`,
  metric: (m: string) => `metric:${m}`,
  source: (s: string) => `source:${s}`,
  column: (s: string, c: string) => `column:${s}.${c}`,
  transform: (t: string) => `transform:${t}`,
  consumer: (c: string) => `consumer:${c}`,
};

const edgeKey = (e: { from: string; to: string; kind: string }) => `${e.from}\u0000${e.to}\u0000${e.kind}`;

function fail(message: string, issues: ValidationIssue[]): never {
  throw new OntologyValidationError(message, issues);
}

export class LineageGraph {
  private declaredNodes = new Map<string, LineageNode>();
  private declaredEdges = new Map<string, LineageEdge>();
  private registryNodes = new Map<string, LineageNode>();
  private registryEdges = new Map<string, LineageEdge>();
  private log: LineageChange[] = [];
  private out = new Map<string, LineageEdge[]>();
  private inc = new Map<string, LineageEdge[]>();

  constructor(readonly registry: OntologyRegistry, private now: () => Date = () => new Date()) {
    this.refresh();
  }

  /** Re-derive the registry nodes and edges (call after the registry changes). Declared edges must still resolve. */
  refresh(): void {
    const nodes = new Map<string, LineageNode>();
    const edges = new Map<string, LineageEdge>();
    const add = (e: Omit<LineageEdge, "origin">) => edges.set(edgeKey(e), { ...e, origin: "registry" });
    const reg = this.registry;
    for (const t of reg.listObjectTypes({ includeDeprecated: true })) {
      const oid = nodeId.object(t.apiName);
      nodes.set(oid, { id: oid, kind: "object", name: t.apiName, description: t.description, registeredAt: t.registeredAt, deprecated: !!t.deprecated });
      for (const [p, def] of Object.entries(t.properties)) {
        const fid = nodeId.field(t.apiName, p);
        nodes.set(fid, { id: fid, kind: "field", name: `${t.apiName}.${p}`, description: def.description, deprecated: !!t.deprecated });
        add({ from: oid, to: fid, kind: "has_field" });
      }
    }
    for (const l of reg.listLinkTypes({ includeDeprecated: true })) {
      const lid = nodeId.link(l.apiName);
      nodes.set(lid, { id: lid, kind: "link", name: l.apiName, description: l.description, registeredAt: l.registeredAt, deprecated: !!l.deprecated });
      const src = reg.getObjectType(l.sourceType)!;
      const tgt = reg.getObjectType(l.targetType)!;
      add({ from: nodeId.field(src.apiName, src.primaryKey), to: lid, kind: "keys" });
      add({ from: nodeId.field(tgt.apiName, tgt.primaryKey), to: lid, kind: "keys" });
      if (l.foreignKey) {
        const side = l.foreignKey.side === "source" ? src : tgt;
        add({ from: nodeId.field(side.apiName, l.foreignKey.property), to: lid, kind: "keys" });
      }
    }
    for (const m of reg.listMetrics({ includeDeprecated: true })) {
      const mid = nodeId.metric(m.apiName);
      nodes.set(mid, { id: mid, kind: "metric", name: m.apiName, description: m.description, owner: m.owner, registeredAt: m.registeredAt, deprecated: !!m.deprecated });
      for (const up of metricInputs(reg, m)) add({ from: up, to: mid, kind: up.startsWith("metric:") ? "composes" : "computes" });
    }
    this.registryNodes = nodes;
    this.registryEdges = edges;
    const issues: ValidationIssue[] = [];
    for (const e of this.declaredEdges.values()) {
      for (const end of [e.from, e.to]) if (!this.node(end)) issues.push({ path: edgeKey(e).replace(/\u0000/g, " "), message: `${end} no longer exists` });
    }
    this.reindex();
    if (issues.length) fail("declared lineage no longer matches the registry", issues);
  }

  private reindex() {
    this.out.clear();
    this.inc.clear();
    for (const e of [...this.registryEdges.values(), ...this.declaredEdges.values()]) {
      (this.out.get(e.from) ?? this.out.set(e.from, []).get(e.from)!).push(e);
      (this.inc.get(e.to) ?? this.inc.set(e.to, []).get(e.to)!).push(e);
    }
  }

  node(id: string): LineageNode | undefined {
    return this.registryNodes.get(id) ?? this.declaredNodes.get(id);
  }

  listNodes(kind?: LineageNodeKind): LineageNode[] {
    const all = [...this.registryNodes.values(), ...this.declaredNodes.values()];
    return kind ? all.filter((n) => n.kind === kind) : all;
  }

  listEdges(filter: { from?: string; to?: string; origin?: LineageEdge["origin"] } = {}): LineageEdge[] {
    let list = filter.from ? this.out.get(filter.from) ?? [] : filter.to ? this.inc.get(filter.to) ?? [] : [...this.registryEdges.values(), ...this.declaredEdges.values()];
    if (filter.from && filter.to) list = list.filter((e) => e.to === filter.to);
    if (filter.origin) list = list.filter((e) => e.origin === filter.origin);
    return list.map((e) => ({ ...e }));
  }

  changelog(): LineageChange[] {
    return this.log.map((c) => ({ ...c }));
  }

  // ---------------------------------------------------------------- declaring

  /** Declare a source, transform or consumer node. Re-declaring an identical node is a no-op. */
  addNode(def: { kind: DeclaredNodeKind; name: string; description?: string; owner?: string; flavor?: string }, actor = "system"): LineageNode {
    if (!DECLARED_KINDS.includes(def.kind) || def.kind === "column") fail("invalid lineage node", [{ path: "kind", message: "declare source, transform or consumer nodes (columns come with addSource)" }]);
    if (typeof def.name !== "string" || !NAME_RE.test(def.name)) fail("invalid lineage node", [{ path: "name", message: "1-200 chars of A-Z a-z 0-9 _ . : -" }]);
    const id = `${def.kind}:${def.name}`;
    return this.putDeclared({ id, kind: def.kind, name: def.name, description: def.description, owner: def.owner, flavor: def.flavor }, actor);
  }

  /** Declare an upstream source and its columns (each gets a has_column edge). Adding columns later is allowed. */
  addSource(def: { name: string; flavor: "table" | "api" | "file"; columns: string[]; description?: string; owner?: string }, actor = "system"): LineageNode {
    const src = this.addNode({ kind: "source", name: def.name, flavor: def.flavor, description: def.description, owner: def.owner }, actor);
    const bad = def.columns.filter((c) => typeof c !== "string" || !/^[A-Za-z_][A-Za-z0-9_]{0,99}$/.test(c));
    if (bad.length) fail("invalid source columns", bad.map((c) => ({ path: `columns.${String(c)}`, message: "column names are identifiers" })));
    for (const c of def.columns) {
      const col = this.putDeclared({ id: nodeId.column(def.name, c), kind: "column", name: `${def.name}.${c}`, source: src.id }, actor);
      this.putEdge({ from: src.id, to: col.id, kind: "has_column" }, actor);
    }
    return src;
  }

  private putDeclared(n: LineageNode, actor: string): LineageNode {
    if (this.registryNodes.has(n.id)) fail("invalid lineage node", [{ path: n.id, message: "ontology nodes come from the registry" }]);
    const prev = this.declaredNodes.get(n.id);
    if (prev) {
      if (prev.kind !== n.kind || prev.source !== n.source) fail("invalid lineage node", [{ path: n.id, message: "already declared differently" }]);
      return { ...prev };
    }
    const node = Object.fromEntries(Object.entries({ ...n, registeredAt: this.now().toISOString() }).filter(([, v]) => v !== undefined)) as unknown as LineageNode;
    this.declaredNodes.set(n.id, node);
    this.log.push({ at: node.registeredAt!, actor, change: "node_added", id: n.id });
    return { ...node };
  }

  /** Declare a lineage edge between existing nodes. Validates kinds, the via transform and acyclicity. */
  addEdge(e: { from: string; to: string; kind: LineageEdgeKind; via?: string }, actor = "system"): LineageEdge {
    const rule = DECLARED_EDGE_RULES[e.kind];
    const issues: ValidationIssue[] = [];
    if (!rule) issues.push({ path: "kind", message: `${String(e.kind)} edges are derived from the registry or sources, not declared` });
    const from = this.node(e.from);
    const to = this.node(e.to);
    if (!from) issues.push({ path: "from", message: `unknown node ${e.from}` });
    if (!to) issues.push({ path: "to", message: `unknown node ${e.to}` });
    if (rule && from && !rule.from.includes(from.kind)) issues.push({ path: "from", message: `${e.kind} cannot start at a ${from.kind}` });
    if (rule && to && !rule.to.includes(to.kind)) issues.push({ path: "to", message: `${e.kind} cannot end at a ${to.kind}` });
    if (e.via !== undefined && this.node(e.via)?.kind !== "transform") issues.push({ path: "via", message: `${e.via} is not a declared transform` });
    if (e.from === e.to) issues.push({ path: "to", message: "an edge cannot loop to itself" });
    if (!issues.length && this.reaches(e.to, e.from)) issues.push({ path: "to", message: `${e.to} already flows into ${e.from}; this edge would make a cycle` });
    if (issues.length) fail("invalid lineage edge", issues);
    return this.putEdge(e, actor);
  }

  private putEdge(e: { from: string; to: string; kind: LineageEdgeKind; via?: string }, actor: string): LineageEdge {
    const k = edgeKey(e);
    const prev = this.declaredEdges.get(k);
    if (prev) return { ...prev };
    const edge: LineageEdge = { from: e.from, to: e.to, kind: e.kind, origin: "declared", recordedAt: this.now().toISOString(), recordedBy: actor };
    if (e.via) edge.via = e.via;
    this.declaredEdges.set(k, edge);
    this.log.push({ at: edge.recordedAt!, actor, change: "edge_added", id: k.replace(/\u0000/g, " ") });
    this.reindex();
    return { ...edge };
  }

  removeEdge(e: { from: string; to: string; kind: LineageEdgeKind }, actor = "system"): boolean {
    const k = edgeKey(e);
    if (this.registryEdges.has(k)) fail("invalid lineage edge", [{ path: k.replace(/\u0000/g, " "), message: "registry edges change only with the registry" }]);
    if (!this.declaredEdges.delete(k)) return false;
    this.log.push({ at: this.now().toISOString(), actor, change: "edge_removed", id: k.replace(/\u0000/g, " ") });
    this.reindex();
    return true;
  }

  /** Field-level shorthand: column maps to field, optionally through a transform. */
  mapColumn(source: string, column: string, type: string, property: string, via?: string, actor = "system"): LineageEdge {
    return this.addEdge({ from: nodeId.column(source, column), to: nodeId.field(type, property), kind: "maps_to", via: via && nodeId.transform(via) }, actor);
  }

  private reaches(from: string, to: string): boolean {
    const seen = new Set([from]);
    const stack = [from];
    while (stack.length) {
      const id = stack.pop()!;
      if (id === to) return true;
      for (const e of this.out.get(id) ?? []) if (!seen.has(e.to)) { seen.add(e.to); stack.push(e.to); }
    }
    return false;
  }

  // ---------------------------------------------------------------- analysis

  /** Everything downstream of a node: what may break or change if it changes. */
  impact(id: string, opts: { maxDepth?: number; maxNodes?: number } = {}): LineageWalk {
    return this.walk(id, "down", opts);
  }

  /** Everything upstream of a node: where its data comes from. */
  provenance(id: string, opts: { maxDepth?: number; maxNodes?: number } = {}): LineageWalk {
    return this.walk(id, "up", opts);
  }

  private walk(root: string, dir: "down" | "up", opts: { maxDepth?: number; maxNodes?: number }): LineageWalk {
    if (!this.node(root)) fail("unknown lineage node", [{ path: "id", message: `unknown node ${root}` }]);
    const maxDepth = limit(opts.maxDepth, LINEAGE_MAX_DEPTH, "maxDepth");
    const maxNodes = limit(opts.maxNodes, LINEAGE_MAX_NODES, "maxNodes");
    const paths = new Map<string, string[]>([[root, [root]]]);
    const reached: ReachedNode[] = [];
    let frontier = [root];
    let truncated = false;
    for (let depth = 1; depth <= maxDepth && frontier.length && !truncated; depth++) {
      const next: string[] = [];
      for (const id of frontier) {
        const edges = dir === "down" ? this.out.get(id) ?? [] : this.inc.get(id) ?? [];
        for (const e of edges) {
          const other = dir === "down" ? e.to : e.from;
          if (paths.has(other)) continue;
          if (reached.length >= maxNodes) { truncated = true; break; }
          const path = [...paths.get(id)!, other];
          paths.set(other, path);
          const n = this.node(other)!;
          reached.push({ id: other, kind: n.kind, depth, path, ...(n.deprecated ? { deprecated: true } : {}) });
          next.push(other);
        }
        if (truncated) break;
      }
      frontier = next;
      if (depth === maxDepth && frontier.some((id) => (dir === "down" ? this.out.get(id) : this.inc.get(id))?.some((e) => !paths.has(dir === "down" ? e.to : e.from)))) truncated = true;
    }
    reached.sort((a, b) => a.depth - b.depth || a.id.localeCompare(b.id));
    const byKind: LineageWalk["byKind"] = {};
    for (const r of reached) (byKind[r.kind] ??= []).push(r.id);
    return { root, nodes: reached, byKind, truncated };
  }

  /** Ontology fields with no upstream source (no maps_to / derives edge): gaps in provenance. */
  unsourcedFields(): string[] {
    return this.listNodes("field")
      .filter((f) => !(this.inc.get(f.id) ?? []).some((e) => e.kind === "maps_to" || e.kind === "derives"))
      .map((f) => f.id)
      .sort();
  }

  // ---------------------------------------------------------------- persistence

  toJSON(): LineageSnapshot {
    return {
      format: "infinitum.ontology.lineage",
      formatVersion: 1,
      nodes: [...this.declaredNodes.values()].map((n) => ({ ...n })),
      edges: [...this.declaredEdges.values()].map((e) => ({ ...e })),
      changelog: this.changelog(),
    };
  }

  /** Rebuild from a snapshot against a registry; every declared node and edge is re-validated. */
  static fromJSON(snap: LineageSnapshot, registry: OntologyRegistry, now?: () => Date): LineageGraph {
    if (snap?.format !== "infinitum.ontology.lineage" || snap.formatVersion !== 1) fail("invalid lineage snapshot", [{ path: "format", message: "not an infinitum.ontology.lineage v1 snapshot" }]);
    const g = new LineageGraph(registry, now);
    const sources = new Set(snap.nodes.filter((n) => n.kind === "source").map((n) => n.id));
    for (const n of snap.nodes) {
      if (!DECLARED_KINDS.includes(n.kind as DeclaredNodeKind)) fail("invalid lineage snapshot", [{ path: n.id, message: `${n.kind} nodes are not persisted` }]);
      const expectId = n.kind === "column" ? `column:${n.name}` : `${n.kind}:${n.name}`;
      if (n.id !== expectId || !NAME_RE.test(n.name) || g.node(n.id)) fail("invalid lineage snapshot", [{ path: n.id, message: "id does not match kind and name, or is declared twice" }]);
      if (n.kind === "column" && !sources.has(n.source ?? "")) fail("invalid lineage snapshot", [{ path: n.id, message: "column without its source" }]);
      g.declaredNodes.set(n.id, { ...n });
    }
    for (const e of snap.edges) {
      if (e.kind === "has_column") {
        if (g.node(e.to)?.source !== e.from) fail("invalid lineage snapshot", [{ path: e.to, message: "has_column does not match the column's source" }]);
        g.declaredEdges.set(edgeKey(e), { ...e, origin: "declared" });
        g.reindex();
        continue;
      }
      g.addEdge(e, e.recordedBy);
      g.declaredEdges.set(edgeKey(e), { ...e, origin: "declared" }); // keep the original audit stamp
    }
    g.reindex();
    g.log = (snap.changelog ?? []).map((c) => ({ ...c }));
    return g;
  }
}

function limit(v: number | undefined, max: number, name: string): number {
  if (v === undefined) return max;
  if (!Number.isSafeInteger(v) || v < 1 || v > max) fail("invalid lineage query", [{ path: name, message: `must be an integer from 1 to ${max}` }]);
  return v;
}

/** The nodes a metric directly reads: its property, filter properties and groupable properties, or other metrics. */
export function metricInputs(reg: OntologyRegistry, m: Metric): string[] {
  const c = m.computation;
  const out = new Set<string>();
  if (c.kind === "aggregate") {
    if (c.property) out.add(nodeId.field(c.objectType, c.property));
    else out.add(nodeId.object(c.objectType));
    for (const p of filterProps(c.filter)) out.add(nodeId.field(c.objectType, p));
  } else if (c.kind === "ratio") {
    out.add(nodeId.metric(c.numerator));
    out.add(nodeId.metric(c.denominator));
  } else if (c.kind === "product") {
    for (const f of c.factors) out.add(nodeId.metric(f));
  } else {
    out.add(nodeId.metric(c.metric));
  }
  const base = reg.metricBase(m);
  if (base) for (const g of m.groupableBy ?? []) out.add(nodeId.field(base.apiName, g));
  return [...out];
}

export async function saveLineage(db: Db, g: LineageGraph, id = "default"): Promise<void> {
  await db.query(
    `insert into ontology_lineage (id, snapshot) values ($1, $2::jsonb)
     on conflict (id) do update set snapshot = excluded.snapshot, updated_at = now()`,
    [id, JSON.stringify(g.toJSON())],
  );
}

export async function loadLineage(db: Db, registry: OntologyRegistry, id = "default", now?: () => Date): Promise<LineageGraph | undefined> {
  const [row] = await db.query(`select snapshot from ontology_lineage where id = $1`, [id]);
  return row ? LineageGraph.fromJSON(row.snapshot as LineageSnapshot, registry, now) : undefined;
}
