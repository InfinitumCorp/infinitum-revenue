// Where the revenue ontology's data really comes from: the Postgres tables in
// src/schema.ts, the plan catalog in src/catalog.ts and Stripe invoices.
// A test checks every declared Postgres column exists in the schema, so this map
// fails loudly when a column is renamed.
//
// Fields with no upstream yet (unsourcedFields()) are honest gaps, not omissions
// to paper over. Every field now has a source: derived ones (Subscription.canceledAt,
// Payment.invoiceId, UsageRecord.subscriptionId) go through a named transform.

import type { OntologyRegistry } from "./registry.js";
import { LineageGraph, nodeId } from "./lineage.js";

/** Postgres table -> ontology type, column -> property. */
export const REVENUE_TABLE_MAPPINGS: { table: string; type: string; columns: Record<string, string> }[] = [
  {
    table: "orgs", type: "Customer",
    columns: { id: "id", name: "name", email: "email", kind: "kind", provider_customer_id: "providerCustomerId", created_at: "createdAt" },
  },
  {
    table: "subscriptions", type: "Subscription",
    columns: {
      id: "id", org_id: "orgId", plan_id: "planId", product: "product", status: "status", quantity: "quantity",
      provider_subscription_id: "providerSubscriptionId", current_period_start: "currentPeriodStart",
      current_period_end: "currentPeriodEnd", cancel_at_period_end: "cancelAtPeriodEnd", updated_at: "updatedAt",
    },
  },
  {
    table: "payments", type: "Payment",
    columns: { payment_intent_id: "paymentIntentId", org_id: "orgId", purpose: "purpose", ref: "ref", amount_cents: "amountCents", refunded_cents: "refundedCents", created_at: "createdAt" },
  },
  {
    table: "usage_events", type: "UsageRecord",
    columns: { id: "id", org_id: "orgId", meter: "meter", quantity: "quantity", billed_as: "billedAs", cost_cents: "costCents", occurred_at: "occurredAt", reported_at: "reportedAt" },
  },
];

const CATALOG_PLAN_FIELDS = ["id", "product", "name", "channel", "priceCents", "interval", "perSeat"];
const STRIPE_INVOICE_FIELDS: Record<string, string> = {
  id: "id", subscription: "subscriptionId", status: "status", currency: "currency", amount_due: "amountDueCents",
  amount_paid: "amountPaidCents", period_start: "periodStart", period_end: "periodEnd", created: "createdAt",
};

export function registerRevenueLineage(g: LineageGraph, actor = "system"): LineageGraph {
  // One mapping transform per table, so object-level lineage stays precise.
  for (const m of REVENUE_TABLE_MAPPINGS) {
    const source = `postgres.${m.table}`;
    const transform = `pg_row_mapping.${m.table}`;
    g.addSource({ name: source, flavor: "table", columns: Object.keys(m.columns), description: `${m.table} table (src/schema.ts)`, owner: "billing" }, actor);
    g.addNode({ kind: "transform", name: transform, description: `${m.table} row -> ${m.type} (snake_case column -> camelCase property).`, owner: "billing" }, actor);
    g.addEdge({ from: nodeId.source(source), to: nodeId.transform(transform), kind: "feeds" }, actor);
    g.addEdge({ from: nodeId.transform(transform), to: nodeId.object(m.type), kind: "feeds" }, actor);
    for (const [col, prop] of Object.entries(m.columns)) g.mapColumn(source, col, m.type, prop, transform, actor);
  }

  // Plans come from the code catalog.
  g.addSource({ name: "catalog.PLANS", flavor: "file", columns: CATALOG_PLAN_FIELDS, description: "PLANS in src/catalog.ts", owner: "finance" }, actor);
  g.addNode({ kind: "transform", name: "catalog_load", description: "Catalog plan -> Plan object.", owner: "finance" }, actor);
  g.addEdge({ from: nodeId.source("catalog.PLANS"), to: nodeId.transform("catalog_load"), kind: "feeds" }, actor);
  g.addEdge({ from: nodeId.transform("catalog_load"), to: nodeId.object("Plan"), kind: "feeds" }, actor);
  for (const f of CATALOG_PLAN_FIELDS) g.mapColumn("catalog.PLANS", f, "Plan", f, "catalog_load", actor);

  // Invoices come from Stripe; the customer id is resolved to our org id.
  g.addSource({ name: "stripe.invoices", flavor: "api", columns: [...Object.keys(STRIPE_INVOICE_FIELDS), "customer"], description: "Stripe Invoice objects (webhooks)", owner: "billing" }, actor);
  g.addNode({ kind: "transform", name: "stripe_invoice_sync", description: "Stripe invoice -> Invoice object.", owner: "billing" }, actor);
  g.addEdge({ from: nodeId.source("stripe.invoices"), to: nodeId.transform("stripe_invoice_sync"), kind: "feeds" }, actor);
  g.addEdge({ from: nodeId.transform("stripe_invoice_sync"), to: nodeId.object("Invoice"), kind: "feeds" }, actor);
  for (const [col, prop] of Object.entries(STRIPE_INVOICE_FIELDS)) g.mapColumn("stripe.invoices", col, "Invoice", prop, "stripe_invoice_sync", actor);
  g.addNode({ kind: "transform", name: "resolve_org_by_customer", description: "Stripe customer id -> org id via orgs.provider_customer_id.", owner: "billing" }, actor);
  g.addEdge({ from: nodeId.column("stripe.invoices", "customer"), to: nodeId.transform("resolve_org_by_customer"), kind: "derives" }, actor);
  g.addEdge({ from: nodeId.column("postgres.orgs", "provider_customer_id"), to: nodeId.transform("resolve_org_by_customer"), kind: "derives" }, actor);
  g.addEdge({ from: nodeId.transform("resolve_org_by_customer"), to: nodeId.field("Invoice", "orgId"), kind: "derives" }, actor);

  // payments has no invoice_id column: an invoice payment stores the invoice id in
  // ref (recordInvoicePayment in src/services/refunds.ts), so Payment.invoiceId
  // derives from ref together with purpose.
  g.addNode({ kind: "transform", name: "invoice_ref_to_invoice_id", description: "When payments.purpose = 'invoice', payments.ref holds the invoice id.", owner: "billing" }, actor);
  g.addEdge({ from: nodeId.column("postgres.payments", "ref"), to: nodeId.transform("invoice_ref_to_invoice_id"), kind: "derives" }, actor);
  g.addEdge({ from: nodeId.column("postgres.payments", "purpose"), to: nodeId.transform("invoice_ref_to_invoice_id"), kind: "derives" }, actor);
  g.addEdge({ from: nodeId.transform("invoice_ref_to_invoice_id"), to: nodeId.field("Payment", "invoiceId"), kind: "derives" }, actor);

  // subscriptions has no canceled_at column: a canceled row's updated_at is the moment it was canceled.
  g.addNode({ kind: "transform", name: "canceled_at_from_status", description: "When subscriptions.status = 'canceled', canceledAt = subscriptions.updated_at.", owner: "billing" }, actor);
  g.addEdge({ from: nodeId.column("postgres.subscriptions", "status"), to: nodeId.transform("canceled_at_from_status"), kind: "derives" }, actor);
  g.addEdge({ from: nodeId.column("postgres.subscriptions", "updated_at"), to: nodeId.transform("canceled_at_from_status"), kind: "derives" }, actor);
  g.addEdge({ from: nodeId.transform("canceled_at_from_status"), to: nodeId.field("Subscription", "canceledAt"), kind: "derives" }, actor);

  // usage_events has no subscription column: the meter names a product, and the org's
  // subscription to that product is the one the usage belongs to.
  g.addNode({ kind: "transform", name: "usage_to_subscription", description: "usage_events.meter -> catalog meter product; subscriptionId = the org's live subscription to that product (latest updated if none live).", owner: "billing" }, actor);
  for (const [tbl, col] of [["usage_events", "org_id"], ["usage_events", "meter"], ["subscriptions", "org_id"], ["subscriptions", "product"], ["subscriptions", "status"], ["subscriptions", "updated_at"]]) {
    g.addEdge({ from: nodeId.column(`postgres.${tbl}`, col), to: nodeId.transform("usage_to_subscription"), kind: "derives" }, actor);
  }
  g.addEdge({ from: nodeId.transform("usage_to_subscription"), to: nodeId.field("UsageRecord", "subscriptionId"), kind: "derives" }, actor);

  // monthlyAmountCents is computed, not stored: plan price x seats, normalised to a month.
  g.addNode({ kind: "transform", name: "normalise_monthly_amount", description: "priceCents x quantity (per seat) / 12 for yearly plans, rounded.", owner: "finance" }, actor);
  for (const [t, p] of [["Plan", "priceCents"], ["Plan", "interval"], ["Plan", "perSeat"], ["Subscription", "quantity"], ["Subscription", "planId"]]) {
    g.addEdge({ from: nodeId.field(t, p), to: nodeId.transform("normalise_monthly_amount"), kind: "derives" }, actor);
  }
  g.addEdge({ from: nodeId.transform("normalise_monthly_amount"), to: nodeId.field("Subscription", "monthlyAmountCents"), kind: "derives" }, actor);
  return g;
}

export function buildRevenueLineage(reg: OntologyRegistry, now?: () => Date): LineageGraph {
  return registerRevenueLineage(new LineageGraph(reg, now));
}
