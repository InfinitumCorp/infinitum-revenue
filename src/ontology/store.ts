// Ontology object store: governed instances of the registry's object types and
// the links between them, persisted in Postgres (PGlite locally and in tests).
//
// Every write is validated against the registry. Links whose type is backed by a
// foreign-key property are derived from that property on every write (and a
// dangling key is rejected); other links are created explicitly and checked
// against their cardinality. Search compiles a governed filter to parameterised
// SQL over jsonb; traversal walks links breadth-first with depth and size limits.

import type { Db } from "../db.js";
import { OntologyRegistry, OntologyValidationError } from "./registry.js";
import type { Filter, LinkType, ObjectType, PropertyType, RegistrySnapshot } from "./types.js";

export type StoreErrorCode = "not_found" | "conflict" | "invalid" | "referenced" | "cardinality";

export class OntologyStoreError extends Error {
  constructor(readonly code: StoreErrorCode, message: string) {
    super(message);
    this.name = "OntologyStoreError";
  }
}

export interface ObjectRef { type: string; pk: string }

export interface StoredObject extends ObjectRef {
  properties: Record<string, unknown>;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface StoredLink {
  linkType: string;
  source: ObjectRef;
  target: ObjectRef;
  createdAt: string;
}

/** "out" walks source->target, "in" target->source. "both" walks out, and in over bidirectional links only. */
export type Direction = "out" | "in" | "both";

export interface Step { linkType: string; direction: "out" | "in"; from: ObjectRef; to: ObjectRef }

export interface SearchOptions {
  filter?: Filter;
  orderBy?: { property: string; direction?: "asc" | "desc" }[];
  limit?: number;
  offset?: number;
}

export interface TraverseOptions { linkTypes?: string[]; direction?: Direction }

export const SEARCH_DEFAULT_LIMIT = 100;
export const SEARCH_MAX_LIMIT = 500;
export const MAX_IN_VALUES = 500;
export const MAX_DEPTH = 6;
export const TRAVERSE_DEFAULT_OBJECTS = 500;
export const TRAVERSE_MAX_OBJECTS = 5000;
export const PATHS_MAX = 100;

const iso = (v: unknown) => (v instanceof Date ? v : new Date(String(v))).toISOString();
const refKey = (r: ObjectRef) => `${r.type}\u0000${r.pk}`;

function rowToObject(r: any): StoredObject {
  return { type: r.object_type, pk: r.pk, properties: r.props, version: Number(r.version), createdAt: iso(r.created_at), updatedAt: iso(r.updated_at) };
}

/** Drop null / undefined: absent and null mean the same thing in the store. */
function compact(props: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(props).filter(([, v]) => v !== null && v !== undefined));
}

function clampInt(v: unknown, def: number, min: number, max: number, name: string): number {
  if (v === undefined) return def;
  if (!Number.isSafeInteger(v) || (v as number) < min || (v as number) > max) {
    throw new OntologyStoreError("invalid", `${name} must be an integer from ${min} to ${max}`);
  }
  return v as number;
}

export class OntologyStore {
  constructor(private readonly db: Db, readonly registry: OntologyRegistry) {}

  // ---------------------------------------------------------------- objects

  private type(name: string, opts: { forWrite?: boolean } = {}): ObjectType {
    const t = this.registry.getObjectType(name);
    if (!t) throw new OntologyStoreError("invalid", `${name} is not a registered object type`);
    if (opts.forWrite && t.deprecated) throw new OntologyStoreError("invalid", `${name} is deprecated: ${t.deprecated.reason}`);
    return t;
  }

  private pkOf(t: ObjectType, props: Record<string, unknown>): string {
    return String(props[t.primaryKey]);
  }

  async getObject(type: string, pk: string): Promise<StoredObject | undefined> {
    this.type(type);
    const [row] = await this.db.query(`select * from ontology_objects where object_type = $1 and pk = $2`, [type, String(pk)]);
    return row && rowToObject(row);
  }

  /** Create a new object. Fails with conflict if one with the same primary key exists. */
  async createObject(type: string, props: Record<string, unknown>): Promise<StoredObject> {
    const t = this.type(type, { forWrite: true });
    this.registry.assertValidObject(type, props);
    const clean = compact(props);
    const pk = this.pkOf(t, clean);
    return this.db.tx(async (db) => {
      const [row] = await db.query(
        `insert into ontology_objects (object_type, pk, props) values ($1, $2, $3::jsonb)
         on conflict (object_type, pk) do nothing returning *`,
        [type, pk, JSON.stringify(clean)],
      );
      if (!row) throw new OntologyStoreError("conflict", `${type} ${pk} already exists`);
      await this.syncForeignKeyLinks(db, t, pk, clean);
      return rowToObject(row);
    });
  }

  /** Create or fully replace an object (sync from a system of record). */
  async putObject(type: string, props: Record<string, unknown>): Promise<StoredObject> {
    const t = this.type(type, { forWrite: true });
    this.registry.assertValidObject(type, props);
    const clean = compact(props);
    const pk = this.pkOf(t, clean);
    return this.db.tx(async (db) => {
      const [row] = await db.query(
        `insert into ontology_objects (object_type, pk, props) values ($1, $2, $3::jsonb)
         on conflict (object_type, pk) do update set props = excluded.props,
           version = ontology_objects.version + 1, updated_at = now()
         returning *`,
        [type, pk, JSON.stringify(clean)],
      );
      await this.syncForeignKeyLinks(db, t, pk, clean);
      return rowToObject(row);
    });
  }

  /**
   * Patch an object. null removes an optional property. With expectedVersion the
   * write only happens if nobody changed the object since it was read.
   */
  async updateObject(type: string, pk: string, patch: Record<string, unknown>, opts: { expectedVersion?: number } = {}): Promise<StoredObject> {
    const t = this.type(type, { forWrite: true });
    this.registry.assertValidObject(type, patch, { partial: true });
    return this.db.tx(async (db) => {
      const [cur] = await db.query(`select * from ontology_objects where object_type = $1 and pk = $2 for update`, [type, String(pk)]);
      if (!cur) throw new OntologyStoreError("not_found", `${type} ${pk} does not exist`);
      if (opts.expectedVersion !== undefined && Number(cur.version) !== opts.expectedVersion) {
        throw new OntologyStoreError("conflict", `${type} ${pk} is at version ${cur.version}, not ${opts.expectedVersion}`);
      }
      const merged = compact({ ...cur.props, ...patch });
      this.registry.assertValidObject(type, merged);
      const [row] = await db.query(
        `update ontology_objects set props = $3::jsonb, version = version + 1, updated_at = now()
         where object_type = $1 and pk = $2 returning *`,
        [type, String(pk), JSON.stringify(merged)],
      );
      await this.syncForeignKeyLinks(db, t, String(pk), merged);
      return rowToObject(row);
    });
  }

  /**
   * Delete an object and every link touching it. Refused while another object
   * still points at it through a foreign-key property (change or delete that first).
   */
  async deleteObject(type: string, pk: string): Promise<{ deleted: boolean; linksRemoved: number }> {
    this.type(type);
    pk = String(pk);
    return this.db.tx(async (db) => {
      const [cur] = await db.query(`select pk from ontology_objects where object_type = $1 and pk = $2 for update`, [type, pk]);
      if (!cur) return { deleted: false, linksRemoved: 0 };
      for (const l of this.registry.listLinkTypes({ includeDeprecated: true })) {
        if (!l.foreignKey) continue;
        // The side that is pointed at (not the side holding the key).
        const referencedSide = l.foreignKey.side === "source" ? "target" : "source";
        const referencedType = referencedSide === "source" ? l.sourceType : l.targetType;
        if (referencedType !== type) continue;
        const [hit] = await db.query(
          `select ${l.foreignKey.side}_pk as holder from ontology_links where link_type = $1 and ${referencedSide}_type = $2 and ${referencedSide}_pk = $3 limit 1`,
          [l.apiName, type, pk],
        );
        if (hit) {
          const holderType = l.foreignKey.side === "source" ? l.sourceType : l.targetType;
          throw new OntologyStoreError("referenced", `${type} ${pk} is still referenced by ${holderType} ${hit.holder} (${l.apiName}.${l.foreignKey.property})`);
        }
      }
      const removed = await db.query(
        `delete from ontology_links where (source_type = $1 and source_pk = $2) or (target_type = $1 and target_pk = $2) returning link_type`,
        [type, pk],
      );
      await db.query(`delete from ontology_objects where object_type = $1 and pk = $2`, [type, pk]);
      return { deleted: true, linksRemoved: removed.length };
    });
  }

  /** Rebuild the links of every foreign-key-backed link type held by this object. */
  private async syncForeignKeyLinks(db: Db, t: ObjectType, pk: string, props: Record<string, unknown>) {
    for (const l of this.registry.listLinkTypes({ includeDeprecated: true })) {
      if (!l.foreignKey) continue;
      const side = l.foreignKey.side;
      const holderType = side === "source" ? l.sourceType : l.targetType;
      if (holderType !== t.apiName) continue;
      await db.query(`delete from ontology_links where link_type = $1 and ${side}_pk = $2`, [l.apiName, pk]);
      const v = props[l.foreignKey.property];
      if (v === undefined || v === null) continue;
      const otherType = side === "source" ? l.targetType : l.sourceType;
      const otherPk = String(v);
      const [other] = await db.query(`select pk from ontology_objects where object_type = $1 and pk = $2 for share`, [otherType, otherPk]);
      if (!other) {
        throw new OntologyValidationError(`invalid ${t.apiName}`, [{ path: l.foreignKey.property, message: `${otherType} ${otherPk} does not exist` }]);
      }
      const [s, tg] = side === "source" ? [pk, otherPk] : [otherPk, pk];
      await db.query(
        `insert into ontology_links (link_type, source_type, source_pk, target_type, target_pk) values ($1, $2, $3, $4, $5)
         on conflict do nothing`,
        [l.apiName, l.sourceType, s, l.targetType, tg],
      );
    }
  }

  // ---------------------------------------------------------------- explicit links

  private explicitLinkType(name: string): LinkType {
    const l = this.registry.getLinkType(name);
    if (!l) throw new OntologyStoreError("invalid", `${name} is not a registered link type`);
    if (l.foreignKey) {
      throw new OntologyStoreError("invalid", `${name} is managed by ${l.foreignKey.side === "source" ? l.sourceType : l.targetType}.${l.foreignKey.property}; set that property instead`);
    }
    return l;
  }

  /** Link two existing objects, enforcing the link type's cardinality. Idempotent. */
  async link(linkType: string, sourcePk: string, targetPk: string): Promise<{ created: boolean }> {
    const l = this.explicitLinkType(linkType);
    if (l.deprecated) throw new OntologyStoreError("invalid", `${linkType} is deprecated: ${l.deprecated.reason}`);
    const [s, t] = [String(sourcePk), String(targetPk)];
    return this.db.tx(async (db) => {
      // Serialise writers of one link type so two concurrent links cannot both pass the cardinality check.
      await db.query(`select pg_advisory_xact_lock(hashtext($1))`, [`ontology_link:${linkType}`]);
      for (const [type, pk] of [[l.sourceType, s], [l.targetType, t]] as const) {
        const [row] = await db.query(`select pk from ontology_objects where object_type = $1 and pk = $2 for share`, [type, pk]);
        if (!row) throw new OntologyStoreError("not_found", `${type} ${pk} does not exist`);
      }
      const [dup] = await db.query(`select 1 from ontology_links where link_type = $1 and source_pk = $2 and target_pk = $3`, [linkType, s, t]);
      if (dup) return { created: false };
      if (l.cardinality === "one-to-many" || l.cardinality === "one-to-one") {
        const [other] = await db.query(`select source_pk from ontology_links where link_type = $1 and target_pk = $2 limit 1`, [linkType, t]);
        if (other) throw new OntologyStoreError("cardinality", `${l.targetType} ${t} already has a ${linkType} source (${other.source_pk}); ${l.cardinality} allows one`);
      }
      if (l.cardinality === "many-to-one" || l.cardinality === "one-to-one") {
        const [other] = await db.query(`select target_pk from ontology_links where link_type = $1 and source_pk = $2 limit 1`, [linkType, s]);
        if (other) throw new OntologyStoreError("cardinality", `${l.sourceType} ${s} already has a ${linkType} target (${other.target_pk}); ${l.cardinality} allows one`);
      }
      await db.query(
        `insert into ontology_links (link_type, source_type, source_pk, target_type, target_pk) values ($1, $2, $3, $4, $5)`,
        [linkType, l.sourceType, s, l.targetType, t],
      );
      return { created: true };
    });
  }

  async unlink(linkType: string, sourcePk: string, targetPk: string): Promise<{ removed: boolean }> {
    this.explicitLinkType(linkType);
    const rows = await this.db.query(
      `delete from ontology_links where link_type = $1 and source_pk = $2 and target_pk = $3 returning link_type`,
      [linkType, String(sourcePk), String(targetPk)],
    );
    return { removed: rows.length > 0 };
  }

  async listLinks(linkType: string, opts: { sourcePk?: string; targetPk?: string; limit?: number } = {}): Promise<StoredLink[]> {
    if (!this.registry.getLinkType(linkType)) throw new OntologyStoreError("invalid", `${linkType} is not a registered link type`);
    const limit = clampInt(opts.limit, SEARCH_DEFAULT_LIMIT, 1, SEARCH_MAX_LIMIT, "limit");
    const rows = await this.db.query(
      `select * from ontology_links where link_type = $1 and ($2::text is null or source_pk = $2) and ($3::text is null or target_pk = $3)
       order by source_pk, target_pk limit ${limit}`,
      [linkType, opts.sourcePk ?? null, opts.targetPk ?? null],
    );
    return rows.map((r) => ({ linkType: r.link_type, source: { type: r.source_type, pk: r.source_pk }, target: { type: r.target_type, pk: r.target_pk }, createdAt: iso(r.created_at) }));
  }

  // ---------------------------------------------------------------- search

  /** Filtered, ordered, paginated search over one object type. */
  async search(type: string, opts: SearchOptions = {}): Promise<{ objects: StoredObject[]; nextOffset?: number }> {
    const t = this.type(type);
    const limit = clampInt(opts.limit, SEARCH_DEFAULT_LIMIT, 1, SEARCH_MAX_LIMIT, "limit");
    const offset = clampInt(opts.offset, 0, 0, 1_000_000, "offset");
    const params: unknown[] = [type];
    let where = "object_type = $1";
    if (opts.filter !== undefined) {
      const issues = this.registry.validateFilterFor(type, opts.filter);
      if (issues.length) throw new OntologyValidationError("invalid filter", issues);
      where += ` and ${compileFilter(t, opts.filter, params)}`;
    }
    const order: string[] = [];
    for (const [i, o] of (opts.orderBy ?? []).entries()) {
      const p = t.properties[o?.property];
      if (!p || p.type === "json") throw new OntologyValidationError("invalid orderBy", [{ path: `orderBy[${i}]`, message: `${o?.property} is not an orderable property of ${type}` }]);
      if (o.direction !== undefined && o.direction !== "asc" && o.direction !== "desc") {
        throw new OntologyValidationError("invalid orderBy", [{ path: `orderBy[${i}].direction`, message: "must be asc or desc" }]);
      }
      order.push(`${propExpr(p.type, o.property, params)} ${o.direction === "desc" ? "desc" : "asc"} nulls last`);
    }
    order.push("pk");
    const rows = await this.db.query(
      `select * from ontology_objects where ${where} order by ${order.join(", ")} limit ${limit + 1} offset ${offset}`,
      params,
    );
    const more = rows.length > limit;
    return { objects: rows.slice(0, limit).map(rowToObject), ...(more ? { nextOffset: offset + limit } : {}) };
  }

  // ---------------------------------------------------------------- traversal

  private walkable(opts: TraverseOptions): { out: string[]; in: string[] } {
    const dir = opts.direction ?? "both";
    if (!["out", "in", "both"].includes(dir)) throw new OntologyStoreError("invalid", "direction must be out, in or both");
    let types = this.registry.listLinkTypes({ includeDeprecated: true });
    if (opts.linkTypes !== undefined) {
      if (!Array.isArray(opts.linkTypes)) throw new OntologyStoreError("invalid", "linkTypes must be a list");
      for (const n of opts.linkTypes) if (!types.some((l) => l.apiName === n)) throw new OntologyStoreError("invalid", `${n} is not a registered link type`);
      types = types.filter((l) => opts.linkTypes!.includes(l.apiName));
    }
    return {
      out: dir === "in" ? [] : types.map((l) => l.apiName),
      in: types.filter((l) => dir === "in" || (dir === "both" && l.direction === "bidirectional")).map((l) => l.apiName),
    };
  }

  /** One hop from every object in the frontier. */
  private async expand(frontier: ObjectRef[], walk: { out: string[]; in: string[] }): Promise<Step[]> {
    if (!frontier.length) return [];
    const rows = await this.db.query(
      `select l.link_type, 'out' as dir, l.source_type as from_type, l.source_pk as from_pk, l.target_type as to_type, l.target_pk as to_pk
         from ontology_links l join jsonb_to_recordset($1::jsonb) as f(t text, k text) on l.source_type = f.t and l.source_pk = f.k
        where l.link_type in (select jsonb_array_elements_text($2::jsonb))
       union all
       select l.link_type, 'in' as dir, l.target_type, l.target_pk, l.source_type, l.source_pk
         from ontology_links l join jsonb_to_recordset($1::jsonb) as f(t text, k text) on l.target_type = f.t and l.target_pk = f.k
        where l.link_type in (select jsonb_array_elements_text($3::jsonb))
       order by 1, 2, 5, 6`,
      [JSON.stringify(frontier.map((r) => ({ t: r.type, k: r.pk }))), JSON.stringify(walk.out), JSON.stringify(walk.in)],
    );
    return rows.map((r) => ({ linkType: r.link_type, direction: r.dir, from: { type: r.from_type, pk: r.from_pk }, to: { type: r.to_type, pk: r.to_pk } }));
  }

  private async fetchObjects(refs: ObjectRef[]): Promise<Map<string, StoredObject>> {
    if (!refs.length) return new Map();
    const rows = await this.db.query(
      `select o.* from ontology_objects o join jsonb_to_recordset($1::jsonb) as f(t text, k text) on o.object_type = f.t and o.pk = f.k`,
      [JSON.stringify(refs.map((r) => ({ t: r.type, k: r.pk })))],
    );
    return new Map(rows.map((r) => { const o = rowToObject(r); return [refKey(o), o]; }));
  }

  private async start(ref: ObjectRef): Promise<ObjectRef> {
    const r = { type: ref?.type, pk: String(ref?.pk) };
    if (!(await this.getObject(r.type, r.pk))) throw new OntologyStoreError("not_found", `${r.type} ${r.pk} does not exist`);
    return r;
  }

  /** Objects one link away, with the link that reaches each. */
  async neighbours(ref: ObjectRef, opts: TraverseOptions & { limit?: number } = {}): Promise<{ via: Step; object: StoredObject }[]> {
    const limit = clampInt(opts.limit, SEARCH_DEFAULT_LIMIT, 1, SEARCH_MAX_LIMIT, "limit");
    const from = await this.start(ref);
    const steps = (await this.expand([from], this.walkable(opts))).slice(0, limit);
    const objects = await this.fetchObjects(steps.map((s) => s.to));
    return steps.flatMap((s) => { const o = objects.get(refKey(s.to)); return o ? [{ via: s, object: o }] : []; });
  }

  /**
   * Breadth-first walk up to maxDepth hops. Each object appears once, at the
   * depth it is first reached, with the step that reached it.
   */
  async traverse(ref: ObjectRef, opts: TraverseOptions & { maxDepth?: number; maxObjects?: number } = {}) {
    const maxDepth = clampInt(opts.maxDepth, 2, 1, MAX_DEPTH, "maxDepth");
    const maxObjects = clampInt(opts.maxObjects, TRAVERSE_DEFAULT_OBJECTS, 1, TRAVERSE_MAX_OBJECTS, "maxObjects");
    const walk = this.walkable(opts);
    const root = await this.start(ref);
    const seen = new Set([refKey(root)]);
    const reached: { depth: number; via: Step; ref: ObjectRef }[] = [];
    let frontier = [root], truncated = false;
    for (let depth = 1; depth <= maxDepth && frontier.length && !truncated; depth++) {
      const next: ObjectRef[] = [];
      for (const s of await this.expand(frontier, walk)) {
        if (seen.has(refKey(s.to))) continue;
        if (reached.length >= maxObjects) { truncated = true; break; }
        seen.add(refKey(s.to));
        reached.push({ depth, via: s, ref: s.to });
        next.push(s.to);
      }
      frontier = next;
    }
    const objects = await this.fetchObjects(reached.map((r) => r.ref));
    return {
      root,
      truncated,
      objects: reached.flatMap((r) => { const o = objects.get(refKey(r.ref)); return o ? [{ depth: r.depth, via: r.via, object: o }] : []; }),
    };
  }

  /** Every shortest path (up to `limit`) from one object to another within maxDepth hops. */
  async paths(from: ObjectRef, to: ObjectRef, opts: TraverseOptions & { maxDepth?: number; limit?: number } = {}): Promise<{ steps: Step[] }[]> {
    const maxDepth = clampInt(opts.maxDepth, 4, 1, MAX_DEPTH, "maxDepth");
    const limit = clampInt(opts.limit, 10, 1, PATHS_MAX, "limit");
    const walk = this.walkable(opts);
    const root = await this.start(from);
    const goal = await this.start(to);
    if (refKey(root) === refKey(goal)) return [{ steps: [] }];
    // BFS keeping every parent step at the depth a node is first reached.
    const depthOf = new Map([[refKey(root), 0]]);
    const parents = new Map<string, Step[]>();
    let frontier = [root];
    for (let depth = 1; depth <= maxDepth && frontier.length && !parents.has(refKey(goal)); depth++) {
      const next: ObjectRef[] = [];
      for (const s of await this.expand(frontier, walk)) {
        const k = refKey(s.to);
        const d = depthOf.get(k);
        if (d === undefined) {
          if (depthOf.size >= TRAVERSE_MAX_OBJECTS) continue;
          depthOf.set(k, depth);
          parents.set(k, [s]);
          next.push(s.to);
        } else if (d === depth) {
          parents.get(k)!.push(s);
        }
      }
      frontier = next;
    }
    const out: { steps: Step[] }[] = [];
    const build = (k: string, suffix: Step[]) => {
      if (out.length >= limit) return;
      if (k === refKey(root)) { out.push({ steps: suffix }); return; }
      for (const s of parents.get(k) ?? []) build(refKey(s.from), [s, ...suffix]);
    };
    build(refKey(goal), []);
    return out;
  }

  // ---------------------------------------------------------------- registry persistence

  async saveRegistry(id = "default"): Promise<void> {
    await saveRegistry(this.db, this.registry, id);
  }
}

export async function saveRegistry(db: Db, reg: OntologyRegistry, id = "default"): Promise<void> {
  await db.query(
    `insert into ontology_registry (id, snapshot) values ($1, $2::jsonb)
     on conflict (id) do update set snapshot = excluded.snapshot, updated_at = now()`,
    [id, JSON.stringify(reg.toJSON())],
  );
}

/** Load and re-validate a saved registry; undefined if none was saved under this id. */
export async function loadRegistry(db: Db, id = "default"): Promise<OntologyRegistry | undefined> {
  const [row] = await db.query(`select snapshot from ontology_registry where id = $1`, [id]);
  return row ? OntologyRegistry.fromJSON(row.snapshot as RegistrySnapshot) : undefined;
}

// ---------------------------------------------------------------- filter -> SQL

const CAST: Record<PropertyType, string> = {
  integer: "numeric", number: "numeric", timestamp: "timestamptz", boolean: "boolean", string: "text", enum: "text", json: "jsonb",
};

function push(params: unknown[], v: unknown): string {
  params.push(v);
  return `$${params.length}`;
}

function propExpr(type: PropertyType, name: string, params: unknown[]): string {
  const k = push(params, name);
  if (type === "json") return `(props->${k})`;
  if (type === "string" || type === "enum") return `(props->>${k})`;
  return `(props->>${k})::${CAST[type]}`;
}

const CMP = { eq: "=", gt: ">", gte: ">=", lt: "<", lte: "<=" } as const;

/**
 * A filter the registry has already validated, as a SQL boolean. Every leaf is
 * coalesced to false, so a missing property never matches eq/gt/in (and so
 * `not` of it does match). Property names and values are bound parameters.
 */
export function compileFilter(t: ObjectType, f: Filter, params: unknown[]): string {
  if ("and" in f) return `(${f.and.map((g) => compileFilter(t, g, params)).join(" and ")})`;
  if ("or" in f) return `(${f.or.map((g) => compileFilter(t, g, params)).join(" or ")})`;
  if ("not" in f) return `(not ${compileFilter(t, f.not, params)})`;
  const p = t.properties[f.property];
  if (f.op === "is_null") return `(props->${push(params, f.property)} is null)`;
  if (f.op === "not_null") return `(props->${push(params, f.property)} is not null)`;
  const e = propExpr(p.type, f.property, params);
  const cast = CAST[p.type];
  if (f.op === "in") {
    const list = f.value as unknown[];
    if (list.length > MAX_IN_VALUES) throw new OntologyValidationError("invalid filter", [{ path: f.property, message: `in takes at most ${MAX_IN_VALUES} values` }]);
    const v = push(params, JSON.stringify(list.map(String)));
    return `coalesce(${e} in (select x::${cast} from jsonb_array_elements_text(${v}::jsonb) as x), false)`;
  }
  const v = `${push(params, String(f.value))}::${cast}`;
  if (f.op === "neq") return `(${e} is distinct from ${v})`;
  return `coalesce(${e} ${CMP[f.op as keyof typeof CMP]} ${v}, false)`;
}
