// Governed metric evaluation over the ontology store.
//
// Each metric has exactly one canonical computation in the registry; this
// engine is the only place that turns it into numbers. Aggregates compile to a
// single parameterised SQL query over ontology_objects; composite metrics
// (ratio, product, scale) are evaluated from their parts with the same grouping
// and scope, then combined group by group. Callers may only group by the
// metric's governed groupableBy properties and may narrow the population with a
// filter on the metric's base object type; they can never change the formula.

import type { Db } from "../db.js";
import { OntologyValidationError, type OntologyRegistry } from "./registry.js";
import { compileFilter } from "./store.js";
import type { Filter, Metric, MetricUnit, ObjectType, ValidationIssue } from "./types.js";

export const METRIC_MAX_GROUPS = 1000;
export const METRIC_MAX_GROUP_BY = 3;

export interface MetricQuery {
  /** Governed properties to group by (must be listed in the metric's groupableBy). */
  groupBy?: string[];
  /** Extra filter on the metric's base object type, ANDed with the metric's own filter. */
  where?: Filter;
}

export interface MetricGroup {
  /** Group-by property -> value (null when the property is absent). */
  key: Record<string, unknown>;
  /** null when undefined (division by zero, avg/min/max of nothing). */
  value: number | null;
}

export interface MetricResult {
  metric: string;
  version: number;
  unit: MetricUnit;
  groupBy: string[];
  /** The value over the whole (scoped) population. */
  total: number | null;
  /** One entry per group, ordered by key; empty when not grouped. */
  groups: MetricGroup[];
  /** Human-readable formula, expanded down to aggregates. */
  formula: string;
  warnings: string[];
}

type Values = Map<string, number | null>;
const TOTAL = "";

function num(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v.getTime();
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export class MetricEngine {
  constructor(private readonly db: Db, readonly registry: OntologyRegistry) {}

  private metric(name: string): Metric {
    const m = this.registry.getMetric(name);
    if (!m) throw new OntologyValidationError("unknown metric", [{ path: "metric", message: `${String(name)} is not a registered metric` }]);
    return m;
  }

  /** Human-readable canonical formula, e.g. "(sum(Subscription.monthlyAmountCents | status in [...])) x 12". */
  formula(name: string, depth = 0): string {
    const m = this.metric(name);
    const c = m.computation;
    if (depth > 16) return name;
    switch (c.kind) {
      case "aggregate": {
        const arg = c.fn === "count" ? c.objectType : `${c.objectType}.${c.property}`;
        return `${c.fn}(${arg}${c.filter ? ` | ${describeFilter(c.filter)}` : ""})`;
      }
      case "ratio": return `(${this.formula(c.numerator, depth + 1)}) / (${this.formula(c.denominator, depth + 1)})`;
      case "product": return c.factors.map((f) => `(${this.formula(f, depth + 1)})`).join(" x ");
      case "scale": return `(${this.formula(c.metric, depth + 1)}) x ${c.factor}`;
    }
  }

  /** Evaluate a metric, optionally grouped and scoped. */
  async evaluate(name: string, q: MetricQuery = {}): Promise<MetricResult> {
    const m = this.metric(name);
    const groupBy = q.groupBy ?? [];
    const issues: ValidationIssue[] = [];
    if (!Array.isArray(groupBy)) issues.push({ path: "groupBy", message: "must be a list" });
    else {
      if (groupBy.length > METRIC_MAX_GROUP_BY) issues.push({ path: "groupBy", message: `at most ${METRIC_MAX_GROUP_BY} properties` });
      if (new Set(groupBy).size !== groupBy.length) issues.push({ path: "groupBy", message: "duplicate property" });
      for (const g of groupBy) {
        if (!(m.groupableBy ?? []).includes(g)) issues.push({ path: "groupBy", message: `${m.apiName} cannot be grouped by ${String(g)}` });
      }
    }
    const base = this.registry.metricBase(m);
    if (q.where !== undefined) {
      if (!base) issues.push({ path: "where", message: `${m.apiName} spans several object types and cannot be scoped` });
      else issues.push(...this.registry.validateFilterFor(base.apiName, q.where).map((i) => ({ ...i, path: `where.${i.path}` })));
    }
    if (issues.length) throw new OntologyValidationError(`invalid query for metric ${m.apiName}`, issues);

    const keys = new Map<string, Record<string, unknown>>();
    const grouped = groupBy.length ? await this.values(m, groupBy, q.where, keys, 0) : new Map();
    const total = (await this.values(m, [], q.where, new Map(), 0)).get(TOTAL) ?? null;

    const groups = [...keys.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, key]) => ({ key, value: grouped.has(k) ? grouped.get(k)! : this.emptyValue(m) }));
    if (groups.length > METRIC_MAX_GROUPS) {
      throw new OntologyValidationError(`too many groups for metric ${m.apiName}`, [{ path: "groupBy", message: `more than ${METRIC_MAX_GROUPS} groups; scope it with where` }]);
    }
    const warnings: string[] = [];
    if (m.deprecated) warnings.push(`${m.apiName} is deprecated: ${m.deprecated.reason}${m.deprecated.replacedBy ? ` (use ${m.deprecated.replacedBy})` : ""}`);
    return { metric: m.apiName, version: m.version, unit: m.unit, groupBy, total, groups, formula: this.formula(m.apiName), warnings };
  }

  /** Evaluate several metrics with the same grouping and scope. */
  async evaluateMany(names: string[], q: MetricQuery = {}): Promise<MetricResult[]> {
    if (!Array.isArray(names) || names.length === 0 || names.length > 20) {
      throw new OntologyValidationError("invalid metrics", [{ path: "metrics", message: "give 1 to 20 metric names" }]);
    }
    const out: MetricResult[] = [];
    for (const n of names) out.push(await this.evaluate(n, q));
    return out;
  }

  /** Value of a metric with no matching rows: 0 for sum/count, otherwise undefined. */
  private emptyValue(m: Metric, depth = 0): number | null {
    const c = m.computation;
    if (depth > 16) return null;
    switch (c.kind) {
      case "aggregate": return c.fn === "sum" || c.fn === "count" || c.fn === "count_distinct" ? 0 : null;
      case "scale": { const v = this.emptyValue(this.metric(c.metric), depth + 1); return v === null ? null : v * c.factor; }
      case "product": {
        let acc: number | null = 1;
        for (const f of c.factors) { const v = this.emptyValue(this.metric(f), depth + 1); acc = acc === null || v === null ? null : acc * v; }
        return acc;
      }
      case "ratio": return divide(this.emptyValue(this.metric(c.numerator), depth + 1), this.emptyValue(this.metric(c.denominator), depth + 1));
    }
  }

  private async values(m: Metric, groupBy: string[], where: Filter | undefined, keys: Map<string, Record<string, unknown>>, depth: number): Promise<Values> {
    if (depth > 16) throw new OntologyValidationError("metric too deep", [{ path: "metric", message: `${m.apiName} nests more than 16 levels` }]);
    const c = m.computation;
    switch (c.kind) {
      case "aggregate": {
        const t = this.registry.getObjectType(c.objectType)!;
        return this.aggregate(t, c.fn, c.property, c.filter, groupBy, where, keys);
      }
      case "scale": {
        const inner = await this.values(this.metric(c.metric), groupBy, where, keys, depth + 1);
        return mapValues(inner, (v) => (v === null ? null : v * c.factor));
      }
      case "ratio": {
        const nm = this.metric(c.numerator), dm = this.metric(c.denominator);
        const n = await this.values(nm, groupBy, where, keys, depth + 1);
        const d = await this.values(dm, groupBy, where, keys, depth + 1);
        return combine([n, d], [this.emptyValue(nm), this.emptyValue(dm)], ([a, b]) => divide(a, b));
      }
      case "product": {
        const ms = c.factors.map((f) => this.metric(f));
        const parts: Values[] = [];
        for (const f of ms) parts.push(await this.values(f, groupBy, where, keys, depth + 1));
        return combine(parts, ms.map((f) => this.emptyValue(f)), (vs) => vs.reduce<number | null>((acc, v) => (acc === null || v === null ? null : acc * v), 1));
      }
    }
  }

  private async aggregate(
    t: ObjectType, fn: string, property: string | undefined, filter: Filter | undefined,
    groupBy: string[], where: Filter | undefined, keys: Map<string, Record<string, unknown>>,
  ): Promise<Values> {
    const params: unknown[] = [t.apiName];
    const conds = ["object_type = $1"];
    if (filter) conds.push(compileFilter(t, filter, params));
    if (where) conds.push(compileFilter(t, where, params));
    let agg: string;
    if (fn === "count") agg = "count(*)";
    else {
      const p = t.properties[property!]!;
      const k = `$${params.push(property)}`;
      const raw = `(props->>${k})`;
      if (fn === "count_distinct") agg = `count(distinct ${raw})`;
      else if (p.type === "timestamp") agg = `extract(epoch from ${fn}(${raw}::timestamptz)) * 1000`;
      else agg = `${fn}(${raw}::numeric)`;
    }
    const sel = groupBy.map((g) => `props->$${params.push(g)} as g${groupBy.indexOf(g)}`);
    const sql = `select ${[...sel, `${agg} as v`].join(", ")} from ontology_objects where ${conds.join(" and ")}` +
      (groupBy.length ? ` group by ${groupBy.map((_, i) => i + 1).join(", ")} limit ${METRIC_MAX_GROUPS + 1}` : "");
    const rows = await this.db.query(sql, params);
    const out: Values = new Map();
    if (!groupBy.length) {
      out.set(TOTAL, rows.length ? num(rows[0]!.v) ?? (fn === "sum" || fn.startsWith("count") ? 0 : null) : null);
      return out;
    }
    if (rows.length > METRIC_MAX_GROUPS) {
      throw new OntologyValidationError("too many groups", [{ path: "groupBy", message: `more than ${METRIC_MAX_GROUPS} groups; scope it with where` }]);
    }
    for (const r of rows) {
      const key = Object.fromEntries(groupBy.map((g, i) => [g, r[`g${i}`] ?? null]));
      const k = JSON.stringify(groupBy.map((g) => key[g]));
      keys.set(k, key);
      out.set(k, num(r.v) ?? (fn === "sum" ? 0 : null));
    }
    return out;
  }
}

function divide(a: number | null, b: number | null): number | null {
  return a === null || b === null || b === 0 ? null : a / b;
}

function mapValues(v: Values, f: (x: number | null) => number | null): Values {
  return new Map([...v.entries()].map(([k, x]) => [k, f(x)]));
}

/** Combine per-group values; a group missing from one part takes that part's empty value. */
function combine(parts: Values[], empties: (number | null)[], f: (vs: (number | null)[]) => number | null): Values {
  const ks = new Set(parts.flatMap((p) => [...p.keys()]));
  return new Map([...ks].map((k) => [k, f(parts.map((p, i) => (p.has(k) ? p.get(k)! : empties[i]!)))]));
}

export function describeFilter(f: Filter): string {
  if ("and" in f) return f.and.map(describeFilter).join(" and ");
  if ("or" in f) return `(${f.or.map(describeFilter).join(" or ")})`;
  if ("not" in f) return `not (${describeFilter(f.not)})`;
  if (f.op === "is_null" || f.op === "not_null") return `${f.property} ${f.op}`;
  return `${f.property} ${f.op} ${JSON.stringify(f.value)}`;
}
