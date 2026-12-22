// Imports the revenue system of record (the Postgres tables and the plan
// catalog) into the ontology store, so governed objects, links and metrics are
// computed from the product's real data instead of hand-entered rows.
//
// It is a sync, not a migration: rows are read, mapped by the same column map
// the lineage graph declares (REVENUE_TABLE_MAPPINGS), validated by the
// registry and written with putObject. Nothing is deleted. An object whose
// properties did not change is left alone (no version bump, no updated_at
// churn); a changed row replaces the object. A row the ontology rejects is
// reported in the result, never coerced into something that passes.
//
// Invoices live only in Stripe (there is no invoices table), so they are not
// read here. An invoice payment (purpose "invoice", ref = invoice id) gets its
// invoiceId only when that Invoice is already in the ontology.

import { METERS, PLANS, type Plan } from "../catalog.js";
import type { Db } from "../db.js";
import { OntologyValidationError } from "./registry.js";
import { REVENUE_TABLE_MAPPINGS } from "./revenue-lineage.js";
import { monthlyAmountCents } from "./revenue-actions.js";
import { OntologyStoreError, type OntologyStore } from "./store.js";
import type { ObjectType } from "./types.js";

export interface SyncIssue { type: string; pk: string; message: string }
export interface SyncReport {
  type: string;
  /** Rows read from the source. */
  read: number;
  /** Objects created or replaced. */
  written: number;
  /** Objects already identical, so left untouched. */
  unchanged: number;
  /** Rows the ontology rejected; see issues. */
  failed: number;
  issues: SyncIssue[];
}

/** Order matters: a foreign key may only point at an object that exists already. */
const TABLE_ORDER = ["orgs", "subscriptions", "payments", "usage_events"];
const CATALOG_COLUMNS: (keyof Plan)[] = ["id", "product", "name", "channel", "priceCents", "interval", "perSeat"];

/** Stable JSON so two property bags compare equal regardless of key order (jsonb reorders keys). */
function canonical(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(",")}}`;
}

/** Convert a source value to the property type the registry declares; a bad value is passed through so validation reports it. */
function coerce(t: ObjectType, prop: string, value: unknown): unknown {
  if (value === null || value === undefined) return undefined;
  const def = t.properties[prop];
  if (!def) return undefined;
  switch (def.type) {
    case "integer":
    case "number": {
      const n = typeof value === "number" ? value : Number(value);
      return Number.isFinite(n) ? n : value;
    }
    case "timestamp": {
      const d = value instanceof Date ? value : new Date(String(value));
      return Number.isNaN(d.getTime()) ? value : d.toISOString();
    }
    case "boolean":
      return typeof value === "boolean" ? value : value === "true" || value === "t" ? true : value === "false" || value === "f" ? false : value;
    case "string":
    case "enum":
      return String(value);
    case "json":
      return value;
  }
}

function propsFromRow(t: ObjectType, row: Record<string, unknown>, columns: Record<string, string>): Record<string, unknown> {
  const props: Record<string, unknown> = {};
  for (const [col, prop] of Object.entries(columns)) {
    const v = coerce(t, prop, row[col]);
    if (v !== undefined) props[prop] = v;
  }
  return props;
}

function describe(err: unknown): string {
  if (err instanceof OntologyValidationError) {
    return err.issues.map((i) => `${i.path}: ${i.message}`).join("; ") || err.message;
  }
  if (err instanceof OntologyStoreError) return `${err.code}: ${err.message}`;
  return err instanceof Error ? err.message : String(err);
}

async function writeAll(
  store: OntologyStore,
  type: string,
  rows: { pk: string; props: Record<string, unknown> }[],
): Promise<SyncReport> {
  const report: SyncReport = { type, read: rows.length, written: 0, unchanged: 0, failed: 0, issues: [] };
  for (const { pk, props } of rows) {
    try {
      const existing = await store.getObject(type, pk);
      if (existing && canonical(existing.properties) === canonical(props)) { report.unchanged++; continue; }
      await store.putObject(type, props);
      report.written++;
    } catch (err) {
      report.failed++;
      report.issues.push({ type, pk, message: describe(err) });
    }
  }
  return report;
}

export interface SyncOptions {
  /** Override the plan catalog (tests). */
  plans?: readonly Plan[];
}

/**
 * Sync the product's revenue tables and the plan catalog into the ontology.
 * Returns one report per object type, in sync order.
 */
export async function syncRevenueOntology(db: Db, store: OntologyStore, opts: SyncOptions = {}): Promise<SyncReport[]> {
  const reg = store.registry;
  const reports: SyncReport[] = [];
  const planType = reg.getObjectType("Plan")!;

  // Plans first: subscriptions point at them.
  const plans = opts.plans ?? PLANS;
  const planById = new Map(plans.map((p) => [String(p.id), p]));
  const planItems = plans.map((p) => ({
    pk: String(p.id),
    props: propsFromRow(planType, p as unknown as Record<string, unknown>, Object.fromEntries(CATALOG_COLUMNS.map((c) => [c, c]))),
  }));
  reports.push(await writeAll(store, "Plan", planItems));

  // Subscription an org holds per product, for deriving UsageRecord.subscriptionId.
  // Live statuses win over ended ones; ties go to the most recently updated row.
  const subByOrgProduct = new Map<string, { pk: string; rank: number; updated: string }>();
  const meterProduct = new Map<string, string>(METERS.map((m) => [m.id, String(m.product)]));

  const byTable = new Map(REVENUE_TABLE_MAPPINGS.map((m) => [m.table, m]));
  for (const table of TABLE_ORDER) {
    const m = byTable.get(table);
    if (!m) continue;
    const t = reg.getObjectType(m.type);
    if (!t) continue;
    const rows = await db.query(`select * from ${table}`);
    const items = rows.map((row) => {
      const props = propsFromRow(t, row, m.columns);
      return { pk: String(props[t.primaryKey]), props };
    });
    if (m.type === "Subscription") {
      // monthlyAmountCents is derived, not stored in the table: plan price x seats, yearly / 12, rounded.
      for (const it of items) {
        const plan = planById.get(String(it.props.planId));
        // canceledAt is derived: a canceled row's updated_at is when it was canceled.
        if (it.props.status === "canceled" && it.props.updatedAt != null) it.props.canceledAt = it.props.updatedAt;
        const key = `${it.props.orgId}|${it.props.product}`;
        const rank = it.props.status === "active" || it.props.status === "trialing" ? 1 : 0;
        const updated = String(it.props.updatedAt ?? "");
        const cur = subByOrgProduct.get(key);
        if (!cur || rank > cur.rank || (rank === cur.rank && updated > cur.updated)) subByOrgProduct.set(key, { pk: it.pk, rank, updated });
        if (plan) it.props.monthlyAmountCents = monthlyAmountCents(plan as unknown as Record<string, unknown>, Number(it.props.quantity ?? 1));
      }
    }
    if (m.type === "UsageRecord") {
      // usage_events has no subscription column: the meter names a product, and the
      // org's subscription to that product is the one the usage belongs to.
      for (const it of items) {
        const product = meterProduct.get(String(it.props.meter));
        const sub = product ? subByOrgProduct.get(`${it.props.orgId}|${product}`) : undefined;
        if (sub) it.props.subscriptionId = sub.pk;
      }
    }
    if (m.type === "Payment") {
      // purpose "invoice": ref is the invoice id. Link it only to an Invoice the ontology knows.
      for (const it of items) {
        if (it.props.purpose !== "invoice" || typeof it.props.ref !== "string") continue;
        const [inv] = await db.query(`select pk from ontology_objects where object_type = 'Invoice' and pk = $1`, [it.props.ref]);
        if (inv) it.props.invoiceId = it.props.ref;
      }
    }
    reports.push(await writeAll(store, m.type, items));
  }
  return reports;
}
