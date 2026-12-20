// Governed Action Types: the only way agents and people change ontology objects.
//
// An action type is bound to one object type and declares its typed parameters,
// its preconditions (registry-checked filters on the target), the properties it
// may write and the object types it may create. Running one:
//   1. validates the parameters,
//   2. loads the target and checks the caller's policy (RBAC/ABAC, row and column),
//   3. checks the preconditions,
//   4. asks the action to plan its edits, and checks the plan against what it declared,
//   5. dry_run: returns the plan and commits nothing; apply: writes the plan in one
//      transaction with optimistic versions.
// Every outcome (dry_run, applied, denied, rejected) is appended to ontology_audit,
// a hash-chained log the database refuses to update or delete.

import { createHash, randomBytes } from "node:crypto";
import type { Db } from "../db.js";
import type { PolicyEngine, Principal } from "./policy.js";
import { OntologyValidationError, type OntologyRegistry } from "./registry.js";
import { OntologyStore, OntologyStoreError, type ObjectRef, type StoredObject } from "./store.js";
import type { Filter, ObjectType, ValidationIssue } from "./types.js";

export type ActionErrorCode = "invalid" | "not_found" | "forbidden" | "precondition" | "conflict";

export class ActionError extends Error {
  constructor(readonly code: ActionErrorCode, message: string, readonly issues: ValidationIssue[] = [], readonly audit?: AuditRef) {
    super(message);
    this.name = "ActionError";
  }
}

export interface ActionParamDef {
  type: "string" | "integer" | "number" | "boolean" | "enum";
  required?: boolean;
  values?: string[];
  min?: number;
  max?: number;
  maxLength?: number;
  /** The value is the primary key of an object of this type, which must exist. */
  objectType?: string;
  description?: string;
}

export interface Precondition { description: string; filter: Filter }

export type PlannedEdit =
  | { op: "update"; type: string; pk: string; expectedVersion: number; set: Record<string, unknown>; before: Record<string, unknown> }
  | { op: "create"; type: string; pk: string; props: Record<string, unknown> };

export interface ActionPlan {
  summary: string;
  edits: PlannedEdit[];
  /** Plain-language consequences (metric deltas, what does NOT happen). */
  effects?: string[];
}

export interface PlanContext {
  target: StoredObject;
  params: Record<string, unknown>;
  /** Objects referenced by objectType parameters, keyed by parameter name. */
  refs: Record<string, StoredObject>;
  principal: Principal;
  store: OntologyStore;
  now: Date;
  newId(prefix: string): string;
}

export interface ActionTypeDef {
  /** snake_case, e.g. "change_plan". */
  apiName: string;
  displayName?: string;
  description: string;
  objectType: string;
  parameters: Record<string, ActionParamDef>;
  preconditions?: Precondition[];
  /** Properties of the target the action may write. */
  touches: string[];
  /** Object types the action may create. */
  creates?: string[];
  /** Other fields it reads ("Type.property"), for lineage. */
  reads?: string[];
  plan(ctx: PlanContext): Promise<ActionPlan>;
}

export type ActionDescriptor = Omit<ActionTypeDef, "plan">;

export interface AuditRef { seq: number; hash: string }

export type AuditOutcome = "dry_run" | "applied" | "denied" | "rejected";

export interface AuditEntry {
  seq: number;
  at: string;
  actor: string;
  roles: string[];
  action: string;
  target: ObjectRef;
  outcome: AuditOutcome;
  params: Record<string, unknown>;
  reason?: string;
  plan?: ActionPlan;
  prevHash: string;
  hash: string;
}

export interface ActionResult {
  mode: "dry_run" | "apply";
  action: string;
  target: ObjectRef;
  plan: ActionPlan;
  /** After apply: the objects as written. */
  written?: StoredObject[];
  audit: AuditRef;
}

export const GENESIS_HASH = "0".repeat(64);
const NAME_RE = /^[a-z][a-z0-9_]{1,63}$/;
const AUDIT_PAGE_MAX = 1000;

export class ActionEngine {
  private readonly actions = new Map<string, ActionTypeDef>();
  private readonly store: OntologyStore;
  private readonly now: () => Date;
  private readonly idGen: (prefix: string) => string;

  constructor(
    private readonly db: Db,
    readonly registry: OntologyRegistry,
    readonly policies: PolicyEngine,
    opts: { now?: () => Date; newId?: (prefix: string) => string } = {},
  ) {
    this.store = new OntologyStore(db, registry);
    this.now = opts.now ?? (() => new Date());
    this.idGen = opts.newId ?? ((p) => `${p}_${randomBytes(12).toString("base64url")}`);
  }

  // ---------------------------------------------------------------- registration

  register(def: ActionTypeDef): ActionDescriptor {
    const issues = this.validateDef(def);
    if (issues.length) throw new OntologyValidationError(`invalid action type ${String(def.apiName)}`, issues);
    this.actions.set(def.apiName, def);
    return describe(def);
  }

  get(name: string): ActionDescriptor | undefined {
    const a = this.actions.get(name);
    return a && describe(a);
  }

  list(): ActionDescriptor[] {
    return [...this.actions.values()].map(describe).sort((a, b) => a.apiName.localeCompare(b.apiName));
  }

  /** MCP-style tool descriptors (JSON Schema input) for agents. dryRun defaults to true. */
  toolDescriptors(): { name: string; description: string; inputSchema: Record<string, unknown> }[] {
    return this.list().map((a) => {
      const t = this.registry.getObjectType(a.objectType)!;
      const props: Record<string, unknown> = {
        targetPk: { type: "string", description: `${a.objectType}.${t.primaryKey} of the object to act on` },
        dryRun: { type: "boolean", default: true, description: "Plan only; commit nothing. Set false to apply." },
      };
      for (const [k, p] of Object.entries(a.parameters)) props[k] = paramSchema(p);
      return {
        name: `ontology_action_${a.apiName}`,
        description: [a.description, ...(a.preconditions ?? []).map((p) => `Requires: ${p.description}.`)].join(" "),
        inputSchema: {
          type: "object", additionalProperties: false, properties: props,
          required: ["targetPk", ...Object.entries(a.parameters).filter(([, p]) => p.required).map(([k]) => k)],
        },
      };
    });
  }

  private validateDef(def: ActionTypeDef): ValidationIssue[] {
    const issues: ValidationIssue[] = [];
    if (typeof def.apiName !== "string" || !NAME_RE.test(def.apiName)) issues.push({ path: "apiName", message: "must be snake_case" });
    else if (this.actions.has(def.apiName)) issues.push({ path: "apiName", message: `${def.apiName} is already registered` });
    if (!def.description) issues.push({ path: "description", message: "is required" });
    if (typeof def.plan !== "function") issues.push({ path: "plan", message: "must be a function" });
    const t = this.registry.getObjectType(def.objectType);
    if (!t) { issues.push({ path: "objectType", message: `${def.objectType} is not a registered object type` }); return issues; }
    if (t.deprecated) issues.push({ path: "objectType", message: `${def.objectType} is deprecated` });
    for (const [k, p] of Object.entries(def.parameters ?? {})) {
      if (!/^[a-z][A-Za-z0-9]{0,63}$/.test(k) || k === "targetPk" || k === "dryRun") issues.push({ path: `parameters.${k}`, message: "must be camelCase and not targetPk/dryRun" });
      if (!["string", "integer", "number", "boolean", "enum"].includes(p.type)) issues.push({ path: `parameters.${k}.type`, message: `unknown type ${String(p.type)}` });
      if (p.type === "enum" && !p.values?.length) issues.push({ path: `parameters.${k}.values`, message: "enum needs values" });
      if (p.objectType && (p.type !== "string" || !this.registry.getObjectType(p.objectType))) issues.push({ path: `parameters.${k}.objectType`, message: `must be a string parameter naming a registered type` });
    }
    for (const c of def.touches ?? []) {
      if (!t.properties[c]) issues.push({ path: "touches", message: `${c} is not a property of ${t.apiName}` });
      else if (c === t.primaryKey) issues.push({ path: "touches", message: "the primary key cannot be written" });
    }
    for (const c of def.creates ?? []) if (!this.registry.getObjectType(c)) issues.push({ path: "creates", message: `${c} is not a registered object type` });
    for (const f of def.reads ?? []) {
      const [type, prop] = f.split(".");
      if (!this.registry.getObjectType(type)?.properties[prop]) issues.push({ path: "reads", message: `${f} is not a registered field` });
    }
    (def.preconditions ?? []).forEach((p, i) => {
      for (const iss of this.registry.validateFilterFor(def.objectType, p.filter)) issues.push({ path: `preconditions[${i}].${iss.path}`, message: iss.message });
    });
    return issues;
  }

  // ---------------------------------------------------------------- running

  dryRun(p: Principal, name: string, targetPk: string, params: Record<string, unknown> = {}): Promise<ActionResult> {
    return this.run(p, name, targetPk, params, "dry_run");
  }

  apply(p: Principal, name: string, targetPk: string, params: Record<string, unknown> = {}): Promise<ActionResult> {
    return this.run(p, name, targetPk, params, "apply");
  }

  private async run(p: Principal, name: string, targetPk: string, rawParams: Record<string, unknown>, mode: "dry_run" | "apply"): Promise<ActionResult> {
    checkPrincipal(p);
    const def = this.actions.get(name);
    if (!def) throw new ActionError("not_found", `${name} is not a registered action`);
    const params = validateParams(def, rawParams);
    const target = await this.store.getObject(def.objectType, String(targetPk));
    if (!target) throw new ActionError("not_found", `${def.objectType} ${targetPk} does not exist`);
    const ref = { type: target.type, pk: target.pk };
    const base = { actor: p.id, roles: [...p.roles].sort(), action: name, target: ref, params };

    const decision = this.policies.decide(p, mode, { objectType: def.objectType, object: target.properties, action: name, params, touches: def.touches });
    if (!decision.allowed) {
      const audit = await this.appendAudit({ ...base, outcome: "denied", reason: decision.reason });
      throw new ActionError("forbidden", decision.reason, [], audit);
    }

    const reject = async (code: ActionErrorCode, message: string, issues: ValidationIssue[] = []): Promise<never> => {
      const audit = await this.appendAudit({ ...base, outcome: "rejected", reason: message });
      throw new ActionError(code, message, issues, audit);
    };

    const refs: Record<string, StoredObject> = {};
    for (const [k, pd] of Object.entries(def.parameters)) {
      if (!pd.objectType || params[k] === undefined) continue;
      const o = await this.store.getObject(pd.objectType, String(params[k]));
      if (!o) await reject("invalid", `${k}: ${pd.objectType} ${String(params[k])} does not exist`, [{ path: k, message: "does not exist" }]);
      refs[k] = o!;
    }
    const failed = (def.preconditions ?? []).filter((c) => !evalFilter(this.registry.getObjectType(def.objectType)!, target.properties, c.filter));
    if (failed.length) await reject("precondition", `precondition failed: ${failed.map((c) => c.description).join("; ")}`);

    let plan: ActionPlan;
    try {
      plan = await def.plan({ target, params, refs, principal: p, store: this.store, now: this.now(), newId: this.idGen });
    } catch (e) {
      if (e instanceof ActionError && !e.audit) return reject(e.code, e.message, e.issues);
      throw e;
    }
    const planIssues = this.checkPlan(def, target, plan);
    if (planIssues.length) throw new OntologyValidationError(`${name} produced an invalid plan`, planIssues);

    if (mode === "dry_run") {
      const audit = await this.appendAudit({ ...base, outcome: "dry_run", plan });
      return { mode, action: name, target: ref, plan, audit };
    }

    try {
      return await this.db.tx(async (db) => {
        const store = new OntologyStore(db, this.registry);
        const written: StoredObject[] = [];
        for (const e of plan.edits) {
          if (e.op === "update") written.push(await store.updateObject(e.type, e.pk, e.set, { expectedVersion: e.expectedVersion }));
          else written.push(await store.createObject(e.type, e.props));
        }
        const audit = await this.appendAudit({ ...base, outcome: "applied", plan }, db);
        return { mode, action: name, target: ref, plan, written, audit };
      });
    } catch (e) {
      if (e instanceof OntologyStoreError && e.code === "conflict") {
        return reject("conflict", `${e.message}; nothing was written, dry-run again`);
      }
      throw e;
    }
  }

  /** A plan may only write what its action declared, and every write must be valid. */
  private checkPlan(def: ActionTypeDef, target: StoredObject, plan: ActionPlan): ValidationIssue[] {
    const issues: ValidationIssue[] = [];
    if (!plan || !Array.isArray(plan.edits) || typeof plan.summary !== "string") return [{ path: "plan", message: "needs summary and edits" }];
    plan.edits.forEach((e, i) => {
      const at = `edits[${i}]`;
      if (e.op === "update") {
        if (e.type !== target.type || e.pk !== target.pk) issues.push({ path: at, message: "updates only the target" });
        for (const k of Object.keys(e.set)) if (!def.touches.includes(k)) issues.push({ path: `${at}.set.${k}`, message: `${def.apiName} does not declare it touches ${k}` });
        for (const iss of this.registry.validateObject(e.type, e.set, { partial: true })) issues.push({ path: `${at}.set.${iss.path}`, message: iss.message });
      } else if (e.op === "create") {
        if (!(def.creates ?? []).includes(e.type)) issues.push({ path: at, message: `${def.apiName} does not declare it creates ${e.type}` });
        for (const iss of this.registry.validateObject(e.type, e.props)) issues.push({ path: `${at}.props.${iss.path}`, message: iss.message });
      } else issues.push({ path: at, message: "op must be update or create" });
    });
    return issues;
  }

  // ---------------------------------------------------------------- audit

  private async appendAudit(e: Omit<AuditEntry, "seq" | "at" | "prevHash" | "hash">, db?: Db): Promise<AuditRef> {
    const write = async (tx: Db) => {
      await tx.query(`select pg_advisory_xact_lock(hashtext('ontology_audit'))`);
      const [last] = await tx.query(`select seq, hash from ontology_audit order by seq desc limit 1`);
      const body = { ...e, seq: last ? Number(last.seq) + 1 : 1, at: this.now().toISOString(), prevHash: last ? String(last.hash) : GENESIS_HASH };
      const hash = auditHash(body);
      await tx.query(
        `insert into ontology_audit (seq, at, actor, action, outcome, entry, prev_hash, hash) values ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)`,
        [body.seq, body.at, body.actor, body.action, body.outcome, JSON.stringify(body), body.prevHash, hash],
      );
      return { seq: body.seq, hash };
    };
    return db ? write(db) : this.db.tx(write);
  }

  async auditLog(opts: { afterSeq?: number; limit?: number; action?: string; actor?: string } = {}): Promise<AuditEntry[]> {
    const limit = Math.min(Math.max(1, Math.trunc(opts.limit ?? 100)), AUDIT_PAGE_MAX);
    const rows = await this.db.query(
      `select entry, hash from ontology_audit where seq > $1 and ($2::text is null or action = $2) and ($3::text is null or actor = $3) order by seq limit $4`,
      [opts.afterSeq ?? 0, opts.action ?? null, opts.actor ?? null, limit],
    );
    return rows.map((r) => ({ ...(r.entry as Omit<AuditEntry, "hash">), hash: String(r.hash) }));
  }

  /** Recompute the whole chain. Any edited, reordered or removed entry breaks it. */
  async verifyAudit(): Promise<{ ok: boolean; checked: number; brokenAt?: number; problem?: string }> {
    let prev = GENESIS_HASH;
    let expectSeq = 1;
    let checked = 0;
    for (;;) {
      const rows = await this.db.query(`select seq, entry, prev_hash, hash from ontology_audit where seq >= $1 order by seq limit $2`, [expectSeq, AUDIT_PAGE_MAX]);
      if (!rows.length) return { ok: true, checked };
      for (const r of rows) {
        const seq = Number(r.seq);
        const entry = r.entry as Record<string, unknown>;
        if (seq !== expectSeq) return { ok: false, checked, brokenAt: expectSeq, problem: `entry ${expectSeq} is missing` };
        if (r.prev_hash !== prev || entry.prevHash !== prev) return { ok: false, checked, brokenAt: seq, problem: "prevHash does not match the previous entry" };
        if (Number(entry.seq) !== seq || auditHash(entry) !== r.hash) return { ok: false, checked, brokenAt: seq, problem: "entry content does not match its hash" };
        prev = String(r.hash);
        expectSeq++;
        checked++;
      }
    }
  }
}

// ---------------------------------------------------------------- helpers

function describe(def: ActionTypeDef): ActionDescriptor {
  const { plan: _plan, ...rest } = def;
  return structuredClone(rest);
}

function paramSchema(p: ActionParamDef): Record<string, unknown> {
  const s: Record<string, unknown> = { type: p.type === "enum" ? "string" : p.type };
  if (p.values) s.enum = p.values;
  if (p.min !== undefined) s.minimum = p.min;
  if (p.max !== undefined) s.maximum = p.max;
  if (p.maxLength !== undefined) s.maxLength = p.maxLength;
  const desc = [p.description, p.objectType && `Primary key of a ${p.objectType}.`].filter(Boolean).join(" ");
  if (desc) s.description = desc;
  return s;
}

function checkPrincipal(p: Principal) {
  if (!p || typeof p.id !== "string" || !p.id || p.id.length > 200 || !Array.isArray(p.roles) || p.roles.some((r) => typeof r !== "string")) {
    throw new ActionError("forbidden", "a principal with an id and roles is required");
  }
}

export function validateParams(def: ActionTypeDef, raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new ActionError("invalid", "parameters must be an object", [{ path: "", message: "must be an object" }]);
  const issues: ValidationIssue[] = [];
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(raw)) if (!def.parameters[k]) issues.push({ path: k, message: `is not a parameter of ${def.apiName}` });
  for (const [k, p] of Object.entries(def.parameters)) {
    const v = (raw as Record<string, unknown>)[k];
    if (v === undefined || v === null) { if (p.required) issues.push({ path: k, message: "is required" }); continue; }
    const err = checkParam(p, v);
    if (err) issues.push({ path: k, message: err });
    else out[k] = v;
  }
  if (issues.length) throw new ActionError("invalid", `invalid parameters for ${def.apiName}`, issues);
  return out;
}

function checkParam(p: ActionParamDef, v: unknown): string | undefined {
  switch (p.type) {
    case "string": case "enum":
      if (typeof v !== "string") return "must be a string";
      if (!v.trim()) return "must not be empty";
      if (p.type === "enum" && !p.values!.includes(v)) return `must be one of ${p.values!.join(", ")}`;
      if (p.maxLength !== undefined && v.length > p.maxLength) return `must be at most ${p.maxLength} characters`;
      return undefined;
    case "boolean":
      return typeof v === "boolean" ? undefined : "must be a boolean";
    case "integer": case "number":
      if (typeof v !== "number" || !Number.isFinite(v)) return "must be a finite number";
      if (p.type === "integer" && !Number.isSafeInteger(v)) return "must be an integer";
      if (p.min !== undefined && v < p.min) return `must be at least ${p.min}`;
      if (p.max !== undefined && v > p.max) return `must be at most ${p.max}`;
      return undefined;
  }
}

/** Evaluate a registry filter against one object in memory (same semantics as store search). */
export function evalFilter(t: ObjectType, obj: Record<string, unknown>, f: Filter): boolean {
  if ("and" in f) return f.and.every((x) => evalFilter(t, obj, x));
  if ("or" in f) return f.or.some((x) => evalFilter(t, obj, x));
  if ("not" in f) return !evalFilter(t, obj, f.not);
  const v = obj[f.property];
  const missing = v === undefined || v === null;
  if (f.op === "is_null") return missing;
  if (f.op === "not_null") return !missing;
  if (missing) return false;
  const kind = t.properties[f.property]?.type;
  const norm = (x: unknown) => (kind === "timestamp" ? Date.parse(String(x)) : x);
  const a = norm(v) as any;
  if (f.op === "in") return (f.value as unknown[]).some((x) => norm(x) === a);
  const b = norm(f.value) as any;
  switch (f.op) {
    case "eq": return a === b;
    case "neq": return a !== b;
    case "gt": return a > b;
    case "gte": return a >= b;
    case "lt": return a < b;
    case "lte": return a <= b;
  }
  return false;
}

/** sha256 over canonical JSON (sorted keys) of the entry without its own hash. */
export function auditHash(entry: Record<string, unknown>): string {
  const { hash: _h, ...body } = entry;
  return createHash("sha256").update(canonicalJson(body)).digest("hex");
}

export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (Array.isArray(v)) return `[${v.map((x) => (x === undefined ? "null" : canonicalJson(x))).join(",")}]`;
  const keys = Object.keys(v as object).filter((k) => (v as any)[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson((v as any)[k])}`).join(",")}}`;
}
