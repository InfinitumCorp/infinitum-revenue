// Ontology registry: the single governed definition of object types, link
// types and metrics. Every definition is validated on registration; every
// change bumps a version and is written to the changelog. Object writes are
// validated against the registered schema with validateObject().

import type {
  Cardinality, ChangeLogEntry, Deprecation, Filter, LinkType, LinkTypeDef, Metric, MetricComputation,
  MetricDef, ObjectType, ObjectTypeDef, PropertyDef, PropertyType, RegistrySnapshot, ValidationIssue,
} from "./types.js";

export class OntologyValidationError extends Error {
  constructor(message: string, readonly issues: ValidationIssue[]) {
    super(issues.length ? `${message}: ${issues.map((i) => `${i.path} ${i.message}`).join("; ")}` : message);
    this.name = "OntologyValidationError";
  }
}

const OBJECT_NAME = /^[A-Z][A-Za-z0-9]{0,63}$/;
const SNAKE_NAME = /^[a-z][a-z0-9_]{0,63}$/;
const PROPERTY_NAME = /^[a-z][A-Za-z0-9_]{0,63}$/;
const PROPERTY_TYPES: readonly PropertyType[] = ["string", "integer", "number", "boolean", "timestamp", "enum", "json"];
const CARDINALITIES: readonly Cardinality[] = ["one-to-one", "one-to-many", "many-to-one", "many-to-many"];
const FILTER_OPS = ["eq", "neq", "gt", "gte", "lt", "lte", "in", "is_null", "not_null"] as const;
const AGGREGATES = ["sum", "count", "avg", "min", "max", "count_distinct"] as const;
const NUMERIC: readonly PropertyType[] = ["integer", "number"];
const ORDERED: readonly PropertyType[] = ["integer", "number", "timestamp", "string"];
const KEY_TYPES: readonly PropertyType[] = ["string", "integer"];
const MAX_FILTER_DEPTH = 8;

const clone = <T>(v: T): T => structuredClone(v);

function checkValue(def: PropertyDef, value: unknown): string | null {
  switch (def.type) {
    case "string": return typeof value === "string" ? null : "must be a string";
    case "integer": return Number.isSafeInteger(value) ? null : "must be a safe integer";
    case "number": return typeof value === "number" && Number.isFinite(value) ? null : "must be a finite number";
    case "boolean": return typeof value === "boolean" ? null : "must be a boolean";
    case "timestamp":
      return typeof value === "string" && /^\d{4}-\d{2}-\d{2}T/.test(value) && !Number.isNaN(Date.parse(value))
        ? null : "must be an ISO-8601 timestamp";
    case "enum":
      return typeof value === "string" && (def.values ?? []).includes(value)
        ? null : `must be one of ${(def.values ?? []).join(", ")}`;
    case "json":
      try { JSON.stringify(value); return value === undefined ? "must be JSON" : null; } catch { return "must be JSON"; }
  }
}

export class OntologyRegistry {
  private objectTypes = new Map<string, ObjectType>();
  private linkTypes = new Map<string, LinkType>();
  private metrics = new Map<string, Metric>();
  private log: ChangeLogEntry[] = [];

  constructor(private readonly now: () => Date = () => new Date()) {}

  private stamp() { return this.now().toISOString(); }

  private record(e: Omit<ChangeLogEntry, "at">) {
    this.log.push(Object.freeze({ ...e, at: this.stamp() }) as ChangeLogEntry);
  }

  // ---------------------------------------------------------------- object types

  private validateObjectTypeDef(def: ObjectTypeDef): ValidationIssue[] {
    const issues: ValidationIssue[] = [];
    if (typeof def?.apiName !== "string" || !OBJECT_NAME.test(def.apiName)) {
      issues.push({ path: "apiName", message: "must be PascalCase letters/digits (max 64)" });
    }
    const props = def?.properties;
    if (!props || typeof props !== "object" || Array.isArray(props) || Object.keys(props).length === 0) {
      issues.push({ path: "properties", message: "must declare at least one property" });
      return issues;
    }
    for (const [name, p] of Object.entries(props)) {
      const path = `properties.${name}`;
      if (!PROPERTY_NAME.test(name)) issues.push({ path, message: "name must be camelCase or snake_case" });
      if (!p || !PROPERTY_TYPES.includes(p.type)) { issues.push({ path, message: "has an unknown type" }); continue; }
      if (p.type === "enum") {
        if (!Array.isArray(p.values) || p.values.length === 0 || p.values.some((v) => typeof v !== "string")) {
          issues.push({ path, message: "enum needs a non-empty list of string values" });
        } else if (new Set(p.values).size !== p.values.length) {
          issues.push({ path, message: "enum values must be unique" });
        }
      } else if (p.values !== undefined) {
        issues.push({ path, message: "values are only allowed on enum properties" });
      }
    }
    const pk = props[def.primaryKey];
    if (!pk) issues.push({ path: "primaryKey", message: "must name a declared property" });
    else if (!KEY_TYPES.includes(pk.type)) issues.push({ path: "primaryKey", message: "must be a string or integer property" });
    return issues;
  }

  registerObjectType(def: ObjectTypeDef): ObjectType {
    const issues = this.validateObjectTypeDef(def);
    if (issues.length) throw new OntologyValidationError(`invalid object type ${def?.apiName}`, issues);
    if (this.objectTypes.has(def.apiName)) {
      throw new OntologyValidationError(`object type ${def.apiName} already registered (use updateObjectType)`, []);
    }
    const at = this.stamp();
    const type: ObjectType = {
      ...clone(def),
      properties: this.normaliseProps(def),
      schemaVersion: 1, registeredAt: at, updatedAt: at,
    };
    this.objectTypes.set(def.apiName, type);
    this.record({ kind: "object_type", apiName: def.apiName, version: 1, change: "registered" });
    return clone(type);
  }

  private normaliseProps(def: ObjectTypeDef): Record<string, PropertyDef> {
    const props = clone(def.properties);
    props[def.primaryKey] = { ...props[def.primaryKey], required: true };
    return props;
  }

  /**
   * Replace an object type's schema, bumping schemaVersion. Breaking changes
   * (removing or retyping a property, narrowing an enum, making a property
   * required, changing the primary key) need allowBreaking and are refused
   * while a link or metric still depends on the removed property.
   */
  updateObjectType(def: ObjectTypeDef, opts: { allowBreaking?: boolean } = {}): ObjectType {
    const prev = this.objectTypes.get(def?.apiName);
    if (!prev) throw new OntologyValidationError(`object type ${def?.apiName} is not registered`, []);
    const issues = this.validateObjectTypeDef(def);
    if (issues.length) throw new OntologyValidationError(`invalid object type ${def.apiName}`, issues);
    const nextProps = this.normaliseProps(def);
    const detail: string[] = [];
    const breaking: ValidationIssue[] = [];
    if (def.primaryKey !== prev.primaryKey) breaking.push({ path: "primaryKey", message: `changed from ${prev.primaryKey}` });
    for (const [name, old] of Object.entries(prev.properties)) {
      const next = nextProps[name];
      if (!next) { breaking.push({ path: `properties.${name}`, message: "removed" }); continue; }
      if (next.type !== old.type) breaking.push({ path: `properties.${name}`, message: `type ${old.type} -> ${next.type}` });
      else if (old.type === "enum" && (old.values ?? []).some((v) => !(next.values ?? []).includes(v))) {
        breaking.push({ path: `properties.${name}`, message: "enum values removed" });
      } else if (old.type === "enum" && (next.values ?? []).length > (old.values ?? []).length) {
        detail.push(`properties.${name} enum values added`);
      }
      if (next.required && !old.required) breaking.push({ path: `properties.${name}`, message: "became required" });
    }
    for (const name of Object.keys(nextProps)) {
      if (!prev.properties[name]) {
        if (nextProps[name].required) breaking.push({ path: `properties.${name}`, message: "added as required" });
        else detail.push(`properties.${name} added`);
      }
    }
    if (breaking.length && !opts.allowBreaking) {
      throw new OntologyValidationError(`breaking change to ${def.apiName} (pass allowBreaking)`, breaking);
    }
    // Even with allowBreaking, never strand a dependant on a vanished/retyped property.
    const stranded = this.dependantsOfProperties(def.apiName, (prop) => {
      const n = nextProps[prop];
      return !n || n.type !== prev.properties[prop]?.type;
    });
    if (stranded.length) {
      throw new OntologyValidationError(`cannot change ${def.apiName}: still used`, stranded);
    }
    const next: ObjectType = {
      ...clone(def), properties: nextProps,
      schemaVersion: prev.schemaVersion + 1, registeredAt: prev.registeredAt, updatedAt: this.stamp(),
      ...(prev.deprecated ? { deprecated: prev.deprecated } : {}),
    };
    this.objectTypes.set(def.apiName, next);
    this.record({
      kind: "object_type", apiName: def.apiName, version: next.schemaVersion, change: "updated",
      detail: [...breaking.map((b) => `${b.path} ${b.message} (breaking)`), ...detail],
    });
    return clone(next);
  }

  private dependantsOfProperties(objectType: string, gone: (prop: string) => boolean): ValidationIssue[] {
    const out: ValidationIssue[] = [];
    for (const l of this.linkTypes.values()) {
      if (!l.foreignKey) continue;
      const holder = l.foreignKey.side === "source" ? l.sourceType : l.targetType;
      if (holder === objectType && gone(l.foreignKey.property)) {
        out.push({ path: `linkTypes.${l.apiName}`, message: `uses ${objectType}.${l.foreignKey.property}` });
      }
    }
    for (const m of this.metrics.values()) {
      const c = m.computation;
      if (c.kind !== "aggregate" || c.objectType !== objectType) continue;
      const used = new Set<string>([...(c.property ? [c.property] : []), ...filterProps(c.filter), ...(m.groupableBy ?? [])]);
      for (const p of used) if (gone(p)) out.push({ path: `metrics.${m.apiName}`, message: `uses ${objectType}.${p}` });
    }
    return out;
  }

  deprecateObjectType(apiName: string, reason: string, replacedBy?: string): ObjectType {
    const t = this.objectTypes.get(apiName);
    if (!t) throw new OntologyValidationError(`object type ${apiName} is not registered`, []);
    if (replacedBy !== undefined && !this.objectTypes.has(replacedBy)) {
      throw new OntologyValidationError(`replacement ${replacedBy} is not registered`, []);
    }
    t.deprecated = this.deprecation(reason, replacedBy);
    t.updatedAt = t.deprecated.at;
    this.record({ kind: "object_type", apiName, version: t.schemaVersion, change: "deprecated", detail: [reason] });
    return clone(t);
  }

  private deprecation(reason: string, replacedBy?: string): Deprecation {
    if (typeof reason !== "string" || !reason.trim()) throw new OntologyValidationError("a deprecation reason is required", []);
    return { reason: reason.trim(), at: this.stamp(), ...(replacedBy ? { replacedBy } : {}) };
  }

  getObjectType(apiName: string): ObjectType | undefined {
    const t = this.objectTypes.get(apiName);
    return t && clone(t);
  }

  listObjectTypes(opts: { includeDeprecated?: boolean } = {}): ObjectType[] {
    return [...this.objectTypes.values()].filter((t) => opts.includeDeprecated || !t.deprecated).map(clone);
  }

  // ---------------------------------------------------------------- link types

  registerLinkType(def: LinkTypeDef): LinkType {
    const issues: ValidationIssue[] = [];
    if (typeof def?.apiName !== "string" || !SNAKE_NAME.test(def.apiName)) {
      issues.push({ path: "apiName", message: "must be snake_case (max 64)" });
    }
    if (!CARDINALITIES.includes(def?.cardinality)) issues.push({ path: "cardinality", message: "is not a known cardinality" });
    if (def?.direction !== undefined && def.direction !== "directed" && def.direction !== "bidirectional") {
      issues.push({ path: "direction", message: "must be directed or bidirectional" });
    }
    const src = this.objectTypes.get(def?.sourceType), tgt = this.objectTypes.get(def?.targetType);
    for (const [path, name, t] of [["sourceType", def?.sourceType, src], ["targetType", def?.targetType, tgt]] as const) {
      if (!t) issues.push({ path, message: `${name} is not a registered object type` });
      else if (t.deprecated) issues.push({ path, message: `${name} is deprecated` });
    }
    if (def?.foreignKey && src && tgt) {
      const { side, property } = def.foreignKey;
      const holder = side === "source" ? src : side === "target" ? tgt : undefined;
      const other = side === "source" ? tgt : src;
      const prop = holder?.properties[property];
      if (!holder) issues.push({ path: "foreignKey.side", message: "must be source or target" });
      else if (!prop) issues.push({ path: "foreignKey.property", message: `${holder.apiName}.${property} does not exist` });
      else if (prop.type !== other.properties[other.primaryKey].type) {
        issues.push({ path: "foreignKey.property", message: `type ${prop.type} does not match ${other.apiName}.${other.primaryKey}` });
      } else {
        // A foreign key column holds one value, so its holder side can only reach one counterpart.
        const holderMany = side === "source"
          ? def.cardinality === "one-to-many" || def.cardinality === "many-to-many"
          : def.cardinality === "many-to-one" || def.cardinality === "many-to-many";
        if (holderMany) issues.push({ path: "foreignKey", message: `cannot back ${def.cardinality} from the ${side} side` });
      }
    }
    if (issues.length) throw new OntologyValidationError(`invalid link type ${def?.apiName}`, issues);
    if (this.linkTypes.has(def.apiName)) throw new OntologyValidationError(`link type ${def.apiName} already registered`, []);
    const at = this.stamp();
    const link: LinkType = { ...clone(def), direction: def.direction ?? "directed", version: 1, registeredAt: at, updatedAt: at };
    this.linkTypes.set(def.apiName, link);
    this.record({ kind: "link_type", apiName: def.apiName, version: 1, change: "registered" });
    return clone(link);
  }

  deprecateLinkType(apiName: string, reason: string): LinkType {
    const l = this.linkTypes.get(apiName);
    if (!l) throw new OntologyValidationError(`link type ${apiName} is not registered`, []);
    l.deprecated = this.deprecation(reason);
    l.updatedAt = l.deprecated.at;
    this.record({ kind: "link_type", apiName, version: l.version, change: "deprecated", detail: [reason] });
    return clone(l);
  }

  getLinkType(apiName: string): LinkType | undefined {
    const l = this.linkTypes.get(apiName);
    return l && clone(l);
  }

  listLinkTypes(opts: { objectType?: string; includeDeprecated?: boolean } = {}): LinkType[] {
    return [...this.linkTypes.values()]
      .filter((l) => opts.includeDeprecated || !l.deprecated)
      .filter((l) => !opts.objectType || l.sourceType === opts.objectType || l.targetType === opts.objectType)
      .map(clone);
  }

  // ---------------------------------------------------------------- metrics

  /** Validate a filter against an object type's schema (used by the object store's search). */
  validateFilterFor(typeName: string, f: Filter): ValidationIssue[] {
    const type = this.objectTypes.get(typeName);
    if (!type) return [{ path: "", message: `${typeName} is not a registered object type` }];
    const issues: ValidationIssue[] = [];
    this.validateFilter(type, f, "filter", 0, issues);
    return issues;
  }

  private validateFilter(type: ObjectType, f: Filter, path: string, depth: number, issues: ValidationIssue[]) {
    if (depth > MAX_FILTER_DEPTH) { issues.push({ path, message: "filter is nested too deeply" }); return; }
    if (!f || typeof f !== "object") { issues.push({ path, message: "must be a filter object" }); return; }
    if ("and" in f || "or" in f) {
      const list = "and" in f ? f.and : f.or;
      if (!Array.isArray(list) || list.length === 0) { issues.push({ path, message: "and/or needs a non-empty list" }); return; }
      list.forEach((g, i) => this.validateFilter(type, g, `${path}.${"and" in f ? "and" : "or"}[${i}]`, depth + 1, issues));
      return;
    }
    if ("not" in f) { this.validateFilter(type, f.not, `${path}.not`, depth + 1, issues); return; }
    const prop = type.properties[f.property];
    if (!prop) { issues.push({ path, message: `${type.apiName}.${f.property} does not exist` }); return; }
    if (!(FILTER_OPS as readonly string[]).includes(f.op)) { issues.push({ path, message: `unknown op ${String(f.op)}` }); return; }
    if (f.op === "is_null" || f.op === "not_null") return;
    if (prop.type === "json") { issues.push({ path, message: "json properties cannot be compared" }); return; }
    if (["gt", "gte", "lt", "lte"].includes(f.op) && !ORDERED.includes(prop.type)) {
      issues.push({ path, message: `${f.op} needs an ordered property` });
      return;
    }
    const values = f.op === "in" ? f.value : [f.value];
    if (!Array.isArray(values) || values.length === 0) { issues.push({ path, message: "in needs a non-empty list" }); return; }
    for (const v of values) {
      const err = checkValue(prop, v);
      if (err) { issues.push({ path, message: `value ${err}` }); return; }
    }
  }

  private validateMetricDef(def: MetricDef): ValidationIssue[] {
    const issues: ValidationIssue[] = [];
    if (typeof def?.apiName !== "string" || !SNAKE_NAME.test(def.apiName)) issues.push({ path: "apiName", message: "must be snake_case (max 64)" });
    if (typeof def?.description !== "string" || !def.description.trim()) issues.push({ path: "description", message: "is required" });
    const c = def?.computation as MetricComputation | undefined;
    const ref = (name: unknown, path: string) => {
      const m = typeof name === "string" ? this.metrics.get(name) : undefined;
      if (!m) issues.push({ path, message: `${String(name)} is not a registered metric` });
      else if (m.deprecated) issues.push({ path, message: `${m.apiName} is deprecated` });
      else if (m.apiName === def.apiName) issues.push({ path, message: "a metric cannot reference itself" });
      return m;
    };
    let base: ObjectType | undefined;
    switch (c?.kind) {
      case "aggregate": {
        base = this.objectTypes.get(c.objectType);
        if (!base) { issues.push({ path: "computation.objectType", message: `${c.objectType} is not a registered object type` }); break; }
        if (base.deprecated) issues.push({ path: "computation.objectType", message: `${base.apiName} is deprecated` });
        if (!(AGGREGATES as readonly string[]).includes(c.fn)) { issues.push({ path: "computation.fn", message: "unknown aggregate" }); break; }
        if (c.fn === "count") {
          if (c.property !== undefined) issues.push({ path: "computation.property", message: "count takes no property" });
        } else {
          const p = c.property !== undefined ? base.properties[c.property] : undefined;
          if (!p) issues.push({ path: "computation.property", message: `${c.fn} needs an existing property` });
          else if (c.fn !== "count_distinct" && !NUMERIC.includes(p.type) && !(c.fn !== "sum" && c.fn !== "avg" && p.type === "timestamp")) {
            issues.push({ path: "computation.property", message: `${c.fn} needs a numeric property` });
          }
        }
        if (c.filter !== undefined) this.validateFilter(base, c.filter, "computation.filter", 0, issues);
        break;
      }
      case "ratio": {
        const n = ref(c.numerator, "computation.numerator"), d = ref(c.denominator, "computation.denominator");
        const nb = this.metricBase(n), db = this.metricBase(d);
        base = nb && db && nb.apiName === db.apiName ? nb : undefined;
        break;
      }
      case "product": {
        if (!Array.isArray(c.factors) || c.factors.length < 2) { issues.push({ path: "computation.factors", message: "needs at least two metrics" }); break; }
        const bases = c.factors.map((f, i) => this.metricBase(ref(f, `computation.factors[${i}]`)));
        base = bases.every((b) => b && b.apiName === bases[0]!.apiName) ? bases[0] : undefined;
        break;
      }
      case "scale":
        if (typeof c.factor !== "number" || !Number.isFinite(c.factor) || c.factor === 0) {
          issues.push({ path: "computation.factor", message: "must be a finite non-zero number" });
        }
        base = this.metricBase(ref(c.metric, "computation.metric"));
        break;
      default:
        issues.push({ path: "computation.kind", message: "must be aggregate, ratio, product or scale" });
    }
    if (def?.groupableBy !== undefined) {
      if (!base) issues.push({ path: "groupableBy", message: "only metrics over a single object type can be grouped" });
      else for (const g of def.groupableBy) {
        const p = base.properties[g];
        if (!p) issues.push({ path: "groupableBy", message: `${base.apiName}.${g} does not exist` });
        else if (p.type === "json") issues.push({ path: "groupableBy", message: `${g} is json and cannot be grouped` });
        else if (p.pii) issues.push({ path: "groupableBy", message: `${g} is personal data and cannot be grouped` });
      }
    }
    return issues;
  }

  /** The single object type a metric ultimately aggregates over, if there is exactly one. */
  metricBase(m: Metric | undefined): ObjectType | undefined {
    if (!m) return undefined;
    const c = m.computation;
    if (c.kind === "aggregate") return this.objectTypes.get(c.objectType);
    if (c.kind === "scale") return this.metricBase(this.metrics.get(c.metric));
    const parts = (c.kind === "ratio" ? [c.numerator, c.denominator] : c.factors).map((n) => this.metricBase(this.metrics.get(n)));
    return parts.every((p) => p && p.apiName === parts[0]!.apiName) ? parts[0] : undefined;
  }

  registerMetric(def: MetricDef): Metric {
    const issues = this.validateMetricDef(def);
    if (issues.length) throw new OntologyValidationError(`invalid metric ${def?.apiName}`, issues);
    if (this.metrics.has(def.apiName)) {
      throw new OntologyValidationError(`metric ${def.apiName} already has a canonical definition (use updateMetric)`, []);
    }
    const at = this.stamp();
    const m: Metric = { ...clone(def), version: 1, registeredAt: at, updatedAt: at };
    this.metrics.set(def.apiName, m);
    this.record({ kind: "metric", apiName: def.apiName, version: 1, change: "registered" });
    return clone(m);
  }

  /** Replace a metric's one canonical computation; the old one is kept only in the changelog. */
  updateMetric(def: MetricDef): Metric {
    const prev = this.metrics.get(def?.apiName);
    if (!prev) throw new OntologyValidationError(`metric ${def?.apiName} is not registered`, []);
    const issues = this.validateMetricDef(def);
    if (this.dependsOn(def.computation, def.apiName)) issues.push({ path: "computation", message: "would create a cycle" });
    if (issues.length) throw new OntologyValidationError(`invalid metric ${def.apiName}`, issues);
    const m: Metric = {
      ...clone(def), version: prev.version + 1, registeredAt: prev.registeredAt, updatedAt: this.stamp(),
      ...(prev.deprecated ? { deprecated: prev.deprecated } : {}),
    };
    this.metrics.set(def.apiName, m);
    this.record({
      kind: "metric", apiName: def.apiName, version: m.version, change: "updated",
      detail: [`computation was ${JSON.stringify(prev.computation)}`],
    });
    return clone(m);
  }

  private dependsOn(c: MetricComputation, target: string, seen = new Set<string>()): boolean {
    const refs = c.kind === "aggregate" ? [] : c.kind === "ratio" ? [c.numerator, c.denominator] : c.kind === "product" ? c.factors : [c.metric];
    for (const r of refs) {
      if (r === target) return true;
      if (seen.has(r)) continue;
      seen.add(r);
      const m = this.metrics.get(r);
      if (m && this.dependsOn(m.computation, target, seen)) return true;
    }
    return false;
  }

  deprecateMetric(apiName: string, reason: string, replacedBy?: string): Metric {
    const m = this.metrics.get(apiName);
    if (!m) throw new OntologyValidationError(`metric ${apiName} is not registered`, []);
    if (replacedBy !== undefined && !this.metrics.has(replacedBy)) {
      throw new OntologyValidationError(`replacement ${replacedBy} is not registered`, []);
    }
    m.deprecated = this.deprecation(reason, replacedBy);
    m.updatedAt = m.deprecated.at;
    this.record({ kind: "metric", apiName, version: m.version, change: "deprecated", detail: [reason] });
    return clone(m);
  }

  getMetric(apiName: string): Metric | undefined {
    const m = this.metrics.get(apiName);
    return m && clone(m);
  }

  listMetrics(opts: { includeDeprecated?: boolean } = {}): Metric[] {
    return [...this.metrics.values()].filter((m) => opts.includeDeprecated || !m.deprecated).map(clone);
  }

  // ---------------------------------------------------------------- object writes

  /**
   * Validate an object against its type. Unknown properties are rejected,
   * required ones must be present on create, null is allowed only for
   * optional properties. partial=true validates a patch (update).
   */
  validateObject(typeName: string, obj: unknown, opts: { partial?: boolean } = {}): ValidationIssue[] {
    const type = this.objectTypes.get(typeName);
    if (!type) return [{ path: "", message: `${typeName} is not a registered object type` }];
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return [{ path: "", message: "must be an object" }];
    const issues: ValidationIssue[] = [];
    const rec = obj as Record<string, unknown>;
    for (const [k, v] of Object.entries(rec)) {
      const def = type.properties[k];
      if (!def) { issues.push({ path: k, message: `is not a property of ${typeName}` }); continue; }
      if (v === null || v === undefined) {
        if (def.required) issues.push({ path: k, message: "is required" });
        continue;
      }
      const err = checkValue(def, v);
      if (err) issues.push({ path: k, message: err });
    }
    if (opts.partial) {
      if (type.primaryKey in rec) issues.push({ path: type.primaryKey, message: "primary key cannot be changed" });
    } else {
      for (const [k, def] of Object.entries(type.properties)) {
        if (def.required && (rec[k] === undefined || rec[k] === null) && !issues.some((i) => i.path === k)) {
          issues.push({ path: k, message: "is required" });
        }
      }
    }
    return issues;
  }

  assertValidObject(typeName: string, obj: unknown, opts: { partial?: boolean } = {}): void {
    const issues = this.validateObject(typeName, obj, opts);
    if (issues.length) throw new OntologyValidationError(`invalid ${typeName}`, issues);
  }

  // ---------------------------------------------------------------- audit + persistence

  changelog(filter: { kind?: ChangeLogEntry["kind"]; apiName?: string } = {}): ChangeLogEntry[] {
    return this.log
      .filter((e) => (!filter.kind || e.kind === filter.kind) && (!filter.apiName || e.apiName === filter.apiName))
      .map((e) => ({ ...e, ...(e.detail ? { detail: [...e.detail] } : {}) }));
  }

  toJSON(): RegistrySnapshot {
    return {
      format: "infinitum.ontology.registry", formatVersion: 1,
      objectTypes: [...this.objectTypes.values()].map(clone),
      linkTypes: [...this.linkTypes.values()].map(clone),
      metrics: [...this.metrics.values()].map(clone),
      changelog: this.changelog(),
    };
  }

  /**
   * Rebuild a registry from a snapshot, re-validating every definition in
   * dependency order (object types, links, metrics) so a tampered or stale
   * snapshot cannot load an inconsistent ontology.
   */
  static fromJSON(snap: RegistrySnapshot, now?: () => Date): OntologyRegistry {
    if (snap?.format !== "infinitum.ontology.registry" || snap.formatVersion !== 1) {
      throw new OntologyValidationError("not an ontology registry snapshot (format v1)", []);
    }
    const reg = new OntologyRegistry(now);
    for (const t of snap.objectTypes) {
      const issues = reg.validateObjectTypeDef(t);
      if (issues.length) throw new OntologyValidationError(`invalid object type ${t.apiName} in snapshot`, issues);
      if (reg.objectTypes.has(t.apiName)) throw new OntologyValidationError(`duplicate object type ${t.apiName} in snapshot`, []);
      reg.objectTypes.set(t.apiName, { ...clone(t), properties: reg.normaliseProps(t) });
    }
    for (const l of snap.linkTypes) {
      const { version, registeredAt, updatedAt, deprecated, ...def } = l;
      // Links to since-deprecated types are valid history; validate against live definitions.
      const deps = [l.sourceType, l.targetType].map((n) => reg.objectTypes.get(n)).filter((t): t is ObjectType => !!t);
      const saved = deps.map((t) => t.deprecated);
      deps.forEach((t) => delete t.deprecated);
      try { reg.registerLinkType(def); } finally { deps.forEach((t, i) => { if (saved[i]) t.deprecated = saved[i]; }); }
      reg.linkTypes.set(l.apiName, clone(l));
    }
    const pending = [...snap.metrics];
    // Metrics may reference each other: load in dependency order.
    while (pending.length) {
      const before = pending.length;
      for (let i = pending.length - 1; i >= 0; i--) {
        const m = pending[i];
        const c = m.computation;
        const refs = c.kind === "aggregate" ? [] : c.kind === "ratio" ? [c.numerator, c.denominator] : c.kind === "product" ? c.factors : [c.metric];
        if (!refs.every((r) => reg.metrics.has(r))) continue;
        const { version, registeredAt, updatedAt, deprecated, ...def } = m;
        const deprecatedRefs = refs.map((r) => reg.metrics.get(r)!).filter((r) => r.deprecated);
        const saved = deprecatedRefs.map((r) => r.deprecated);
        deprecatedRefs.forEach((r) => delete r.deprecated);
        const base = c.kind === "aggregate" ? reg.objectTypes.get(c.objectType) : undefined;
        const baseDep = base?.deprecated;
        if (base) delete base.deprecated;
        try {
          const issues = reg.validateMetricDef(def);
          if (issues.length) throw new OntologyValidationError(`invalid metric ${m.apiName} in snapshot`, issues);
        } finally {
          deprecatedRefs.forEach((r, j) => { r.deprecated = saved[j]; });
          if (base && baseDep) base.deprecated = baseDep;
        }
        if (reg.metrics.has(m.apiName)) throw new OntologyValidationError(`duplicate metric ${m.apiName} in snapshot`, []);
        reg.metrics.set(m.apiName, clone(m));
        pending.splice(i, 1);
      }
      if (pending.length === before) {
        throw new OntologyValidationError("snapshot metrics reference unknown metrics or form a cycle",
          pending.map((m) => ({ path: `metrics.${m.apiName}`, message: "unresolved reference" })));
      }
    }
    // Keep the snapshot's order so a round trip is byte-for-byte stable.
    reg.metrics = new Map(snap.metrics.map((m) => [m.apiName, reg.metrics.get(m.apiName)!]));
    reg.log = snap.changelog.map((e) => Object.freeze(clone(e)) as ChangeLogEntry);
    return reg;
  }
}

/** Every property a filter mentions. */
export function filterProps(f: Filter | undefined): string[] {
  if (!f) return [];
  if ("and" in f) return f.and.flatMap(filterProps);
  if ("or" in f) return f.or.flatMap(filterProps);
  if ("not" in f) return filterProps(f.not);
  return [f.property];
}
