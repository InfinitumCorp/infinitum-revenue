// Ontology access policies: role-based (RBAC) rules refined by attributes of the
// caller and of the row (ABAC), with column-level control.
//
// A request is allowed when at least one allow rule matches it (role, operation,
// object type, action), all of that rule's row conditions hold for the object and
// its parameter limits are respected, and no deny rule matches. Deny always wins.
// Anything not explicitly allowed is denied (fail closed).
//
// Columns: PII properties are hidden unless the allow rule grants pii, and any
// column a matching rule lists in columns.deny is hidden from reads and cannot be
// written by an action.

import type { OntologyRegistry } from "./registry.js";
import { OntologyValidationError } from "./registry.js";
import type { ValidationIssue } from "./types.js";

export type Operation = "read" | "dry_run" | "apply";
export const OPERATIONS: Operation[] = ["read", "dry_run", "apply"];

export interface Principal {
  /** Stable id of the person, service or agent; recorded in the audit log. */
  id: string;
  roles: string[];
  /** ABAC attributes, e.g. { orgIds: ["org_a"], maxCreditCents: 5000 }. */
  attributes?: Record<string, string | number | string[]>;
}

/** Row condition: object[property] must be one of principal.attributes[attribute]. */
export interface RowCondition { property: string; attribute: string }

export interface PolicyRule {
  id: string;
  effect: "allow" | "deny";
  /** Roles the rule applies to; "*" means every caller. */
  roles: string[];
  operations: Operation[];
  /** Object types the rule covers (default: all). */
  objectTypes?: string[];
  /** For dry_run/apply: action names the rule covers (default: all). */
  actions?: string[];
  /** ABAC row-level conditions; all must hold. An object that is missing the property never matches. */
  row?: RowCondition[];
  /**
   * Column-level control. pii: allow rules only, grants PII columns. deny: columns hidden
   * from reads and not writable. A deny rule that has columns denies only those columns.
   */
  columns?: { pii?: boolean; deny?: string[] };
  /** Allow rules: numeric parameter -> principal attribute holding its maximum. */
  maxParam?: Record<string, string>;
  description?: string;
}

export interface PolicyRequest {
  objectType: string;
  /** The row being read or acted on. */
  object?: Record<string, unknown>;
  action?: string;
  params?: Record<string, unknown>;
  /** Properties of the object an action would write. */
  touches?: string[];
}

export interface Decision {
  allowed: boolean;
  reason: string;
  /** The allow rule that granted access, or the rule that denied it. */
  ruleId?: string;
  /** Columns the caller may not see or write. */
  hiddenColumns: string[];
}

const ID_RE = /^[a-z][a-z0-9_.-]{0,63}$/;

export class PolicyEngine {
  private readonly rules: PolicyRule[];

  constructor(readonly registry: OntologyRegistry, rules: PolicyRule[]) {
    const issues = validateRules(registry, rules);
    if (issues.length) throw new OntologyValidationError("invalid policy rules", issues);
    this.rules = rules.map((r) => structuredClone(r));
  }

  list(): PolicyRule[] {
    return this.rules.map((r) => structuredClone(r));
  }

  decide(p: Principal, op: Operation, req: PolicyRequest): Decision {
    const type = this.registry.getObjectType(req.objectType);
    if (!type) return { allowed: false, reason: `${req.objectType} is not a registered object type`, hiddenColumns: [] };
    const applies = this.rules.filter((r) => appliesTo(r, p, op, req));

    // Column-only deny rules narrow what is visible; full deny rules end the request.
    const columnDenies = new Set<string>();
    for (const r of applies.filter((r) => r.effect === "deny")) {
      if (!rowHolds(r, p, req.object)) continue;
      if (r.columns?.deny?.length) { for (const c of r.columns.deny) columnDenies.add(c); continue; }
      return { allowed: false, reason: `denied by rule ${r.id}`, ruleId: r.id, hiddenColumns: [] };
    }

    let why = `no rule allows ${op} on ${req.objectType}${req.action ? ` via ${req.action}` : ""} for roles [${p.roles.join(", ")}]`;
    for (const r of applies.filter((r) => r.effect === "allow")) {
      if (!rowHolds(r, p, req.object)) { why = `row policy ${r.id}: ${describeRow(r, p, req.object)}`; continue; }
      const over = overLimit(r, p, req.params);
      if (over) { why = `rule ${r.id}: ${over}`; continue; }
      const hidden = new Set(columnDenies);
      for (const c of r.columns?.deny ?? []) hidden.add(c);
      if (!r.columns?.pii) for (const [k, d] of Object.entries(type.properties)) if (d.pii) hidden.add(k);
      hidden.delete(type.primaryKey);
      const blocked = (req.touches ?? []).filter((c) => hidden.has(c));
      if (blocked.length) { why = `rule ${r.id}: column${blocked.length > 1 ? "s" : ""} ${blocked.join(", ")} not writable`; continue; }
      return { allowed: true, reason: `allowed by rule ${r.id}`, ruleId: r.id, hiddenColumns: [...hidden].sort() };
    }
    return { allowed: false, reason: why, hiddenColumns: [] };
  }

  /** Row- and column-filtered view of an object for reading; undefined when the row is not visible. */
  redact(p: Principal, objectType: string, props: Record<string, unknown>): Record<string, unknown> | undefined {
    const d = this.decide(p, "read", { objectType, object: props });
    if (!d.allowed) return undefined;
    const hidden = new Set(d.hiddenColumns);
    return Object.fromEntries(Object.entries(props).filter(([k]) => !hidden.has(k)));
  }
}

function appliesTo(r: PolicyRule, p: Principal, op: Operation, req: PolicyRequest): boolean {
  if (!r.operations.includes(op)) return false;
  if (!r.roles.includes("*") && !r.roles.some((x) => p.roles.includes(x))) return false;
  if (r.objectTypes && !r.objectTypes.includes(req.objectType)) return false;
  if (r.actions && op !== "read" && (!req.action || !r.actions.includes(req.action))) return false;
  return true;
}

function attrValues(p: Principal, name: string): string[] {
  const v = p.attributes?.[name];
  if (v === undefined || v === null) return [];
  return Array.isArray(v) ? v.map(String) : [String(v)];
}

function rowHolds(r: PolicyRule, p: Principal, obj: Record<string, unknown> | undefined): boolean {
  if (!r.row?.length) return true;
  if (!obj) return false;
  return r.row.every((c) => obj[c.property] !== undefined && obj[c.property] !== null && attrValues(p, c.attribute).includes(String(obj[c.property])));
}

function describeRow(r: PolicyRule, p: Principal, obj: Record<string, unknown> | undefined): string {
  if (!obj) return "no row to check";
  const c = r.row!.find((c) => !attrValues(p, c.attribute).includes(String(obj[c.property])))!;
  return `${c.property}=${String(obj[c.property])} is not in the caller's ${c.attribute}`;
}

function overLimit(r: PolicyRule, p: Principal, params: Record<string, unknown> | undefined): string | undefined {
  for (const [param, attr] of Object.entries(r.maxParam ?? {})) {
    const max = Number(p.attributes?.[attr]);
    const v = params?.[param];
    if (v === undefined) continue;
    if (!Number.isFinite(max)) return `caller has no ${attr} limit for ${param}`;
    if (typeof v !== "number" || v > max) return `${param} ${String(v)} is over the caller's ${attr} of ${max}`;
  }
  return undefined;
}

export function validateRules(registry: OntologyRegistry, rules: PolicyRule[]): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const ids = new Set<string>();
  rules.forEach((r, i) => {
    const at = (s: string) => `rules[${i}]${s}`;
    if (typeof r.id !== "string" || !ID_RE.test(r.id)) issues.push({ path: at(".id"), message: "must be lower-case letters, digits, _ . -" });
    else if (ids.has(r.id)) issues.push({ path: at(".id"), message: `duplicate rule id ${r.id}` });
    ids.add(r.id);
    if (r.effect !== "allow" && r.effect !== "deny") issues.push({ path: at(".effect"), message: "must be allow or deny" });
    if (!Array.isArray(r.roles) || !r.roles.length) issues.push({ path: at(".roles"), message: "needs at least one role (or *)" });
    if (!Array.isArray(r.operations) || !r.operations.length || r.operations.some((o) => !OPERATIONS.includes(o))) {
      issues.push({ path: at(".operations"), message: `must be a non-empty list of ${OPERATIONS.join(", ")}` });
    }
    const types = r.objectTypes ?? registry.listObjectTypes({ includeDeprecated: true }).map((t) => t.apiName);
    for (const t of r.objectTypes ?? []) if (!registry.getObjectType(t)) issues.push({ path: at(".objectTypes"), message: `${t} is not a registered object type` });
    const known = (prop: string) => types.some((t) => registry.getObjectType(t)?.properties[prop]);
    for (const c of r.row ?? []) if (!known(c.property)) issues.push({ path: at(".row"), message: `${c.property} is not a property of ${types.join("/")}` });
    for (const c of r.columns?.deny ?? []) if (!known(c)) issues.push({ path: at(".columns.deny"), message: `${c} is not a property of ${types.join("/")}` });
    if (r.effect === "deny" && (r.columns?.pii || r.maxParam)) issues.push({ path: at(""), message: "columns.pii and maxParam belong on allow rules" });
  });
  return issues;
}
