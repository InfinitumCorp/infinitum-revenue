// The infinitum-revenue ontology: this product's billing domain, defined once.
// Property names follow the Postgres columns in src/schema.ts (camelCased);
// Customer is an org. Money is integer cents, like the rest of the backend.

import { OntologyRegistry } from "./registry.js";

export const SUBSCRIPTION_STATUSES = ["trialing", "active", "past_due", "canceled", "incomplete", "incomplete_expired", "unpaid", "paused"];
/** Statuses that count as recurring revenue (Stripe keeps billing past_due). */
export const REVENUE_STATUSES = ["active", "past_due"];
/** Statuses of a subscription that reached paying and then stopped or is still paying. */
export const PAYING_EVER_STATUSES = ["active", "past_due", "unpaid", "canceled"];

export function registerRevenueOntology(reg: OntologyRegistry): OntologyRegistry {
  reg.registerObjectType({
    apiName: "Customer", displayName: "Customer", description: "A billed organisation (orgs table).",
    primaryKey: "id", tags: ["billing"], metadata: { table: "orgs" },
    properties: {
      id: { type: "string" },
      name: { type: "string", required: true },
      email: { type: "string", pii: true },
      kind: { type: "enum", values: ["individual", "business", "government", "military"], required: true },
      providerCustomerId: { type: "string", description: "Stripe customer id" },
      createdAt: { type: "timestamp", required: true },
    },
  });
  reg.registerObjectType({
    apiName: "Plan", displayName: "Plan", description: "A catalog plan (src/catalog.ts).",
    primaryKey: "id", tags: ["billing", "catalog"], metadata: { source: "src/catalog.ts" },
    properties: {
      id: { type: "string" },
      product: { type: "string", required: true },
      name: { type: "string", required: true },
      channel: { type: "enum", values: ["self_serve", "sales_assisted", "contract"], required: true },
      priceCents: { type: "integer", required: true, description: "Recurring price per interval (per seat when perSeat)" },
      interval: { type: "enum", values: ["month", "year"], required: true },
      perSeat: { type: "boolean" },
    },
  });
  reg.registerObjectType({
    apiName: "Subscription", displayName: "Subscription", description: "A customer's subscription to one plan.",
    primaryKey: "id", tags: ["billing"], metadata: { table: "subscriptions" },
    properties: {
      id: { type: "string" },
      orgId: { type: "string", required: true },
      planId: { type: "string", required: true },
      product: { type: "string", required: true },
      status: { type: "enum", values: SUBSCRIPTION_STATUSES, required: true },
      quantity: { type: "integer", required: true },
      monthlyAmountCents: {
        type: "integer",
        description: "Derived: plan price x quantity (if per seat), normalised to one month (yearly / 12, rounded).",
      },
      providerSubscriptionId: { type: "string" },
      currentPeriodStart: { type: "timestamp" },
      currentPeriodEnd: { type: "timestamp" },
      cancelAtPeriodEnd: { type: "boolean" },
      canceledAt: { type: "timestamp" },
      updatedAt: { type: "timestamp" },
    },
  });
  reg.registerObjectType({
    apiName: "Invoice", displayName: "Invoice", description: "A Stripe invoice billed to a customer.",
    primaryKey: "id", tags: ["billing"], metadata: { source: "stripe.invoices" },
    properties: {
      id: { type: "string" },
      orgId: { type: "string", required: true },
      subscriptionId: { type: "string" },
      status: { type: "enum", values: ["draft", "open", "paid", "void", "uncollectible"], required: true },
      currency: { type: "string", required: true },
      amountDueCents: { type: "integer", required: true },
      amountPaidCents: { type: "integer", required: true },
      periodStart: { type: "timestamp" },
      periodEnd: { type: "timestamp" },
      createdAt: { type: "timestamp", required: true },
    },
  });
  reg.registerObjectType({
    apiName: "Payment", displayName: "Payment", description: "A received payment (payments table).",
    primaryKey: "paymentIntentId", tags: ["billing"], metadata: { table: "payments" },
    properties: {
      paymentIntentId: { type: "string" },
      orgId: { type: "string", required: true },
      invoiceId: { type: "string" },
      purpose: { type: "enum", values: ["credits", "order", "licence", "mission", "subscription", "invoice"], required: true },
      ref: { type: "string", required: true },
      amountCents: { type: "integer", required: true },
      refundedCents: { type: "integer", required: true },
      createdAt: { type: "timestamp", required: true },
    },
  });
  reg.registerObjectType({
    apiName: "UsageRecord", displayName: "Usage record", description: "A metered usage event (usage_events table).",
    primaryKey: "id", tags: ["billing", "usage"], metadata: { table: "usage_events" },
    properties: {
      id: { type: "string" },
      orgId: { type: "string", required: true },
      subscriptionId: { type: "string" },
      meter: { type: "string", required: true },
      quantity: { type: "number", required: true },
      billedAs: { type: "enum", values: ["included", "overage", "credits"], required: true },
      costCents: { type: "number", required: true },
      occurredAt: { type: "timestamp", required: true },
      reportedAt: { type: "timestamp" },
    },
  });

  reg.registerLinkType({
    apiName: "has_subscription", sourceType: "Customer", targetType: "Subscription",
    cardinality: "one-to-many", direction: "bidirectional", foreignKey: { side: "target", property: "orgId" },
    description: "Customer has Subscription",
  });
  reg.registerLinkType({
    apiName: "on_plan", sourceType: "Subscription", targetType: "Plan",
    cardinality: "many-to-one", direction: "bidirectional", foreignKey: { side: "source", property: "planId" },
    description: "Subscription is on Plan",
  });
  reg.registerLinkType({
    apiName: "billed_to", sourceType: "Invoice", targetType: "Customer",
    cardinality: "many-to-one", direction: "bidirectional", foreignKey: { side: "source", property: "orgId" },
    description: "Invoice is billed to Customer",
  });
  reg.registerLinkType({
    apiName: "settles", sourceType: "Payment", targetType: "Invoice",
    cardinality: "many-to-one", direction: "bidirectional", foreignKey: { side: "source", property: "invoiceId" },
    description: "Payment settles Invoice (partial payments allowed)",
  });
  reg.registerLinkType({
    apiName: "for_subscription", sourceType: "UsageRecord", targetType: "Subscription",
    cardinality: "many-to-one", direction: "bidirectional", foreignKey: { side: "source", property: "subscriptionId" },
    description: "UsageRecord is metered for Subscription",
  });

  const revenueFilter = { property: "status", op: "in" as const, value: REVENUE_STATUSES };
  reg.registerMetric({
    apiName: "mrr", displayName: "MRR", unit: "cents", owner: "finance", tags: ["kpi"],
    description: "Monthly recurring revenue: sum of monthlyAmountCents over active and past_due subscriptions.",
    computation: { kind: "aggregate", objectType: "Subscription", fn: "sum", property: "monthlyAmountCents", filter: revenueFilter },
    groupableBy: ["product", "planId", "status"],
  });
  reg.registerMetric({
    apiName: "arr", displayName: "ARR", unit: "cents", owner: "finance", tags: ["kpi"],
    description: "Annual recurring revenue: MRR x 12.",
    computation: { kind: "scale", metric: "mrr", factor: 12 },
    groupableBy: ["product", "planId", "status"],
  });
  reg.registerMetric({
    apiName: "paying_customers", displayName: "Paying customers", unit: "count", owner: "finance",
    description: "Distinct customers with at least one active or past_due subscription.",
    computation: { kind: "aggregate", objectType: "Subscription", fn: "count_distinct", property: "orgId", filter: revenueFilter },
    groupableBy: ["product", "planId"],
  });
  reg.registerMetric({
    apiName: "churned_subscriptions", displayName: "Churned subscriptions", unit: "count", owner: "finance",
    description: "Subscriptions that reached paying and were then canceled.",
    computation: { kind: "aggregate", objectType: "Subscription", fn: "count", filter: { property: "status", op: "eq", value: "canceled" } },
    groupableBy: ["product", "planId"],
  });
  reg.registerMetric({
    apiName: "paid_subscriptions", displayName: "Paid subscriptions", unit: "count", owner: "finance",
    description: "Subscriptions that ever reached paying (active, past_due, unpaid or canceled).",
    computation: { kind: "aggregate", objectType: "Subscription", fn: "count", filter: { property: "status", op: "in", value: PAYING_EVER_STATUSES } },
    groupableBy: ["product", "planId"],
  });
  reg.registerMetric({
    apiName: "churn_rate", displayName: "Churn rate", unit: "ratio", owner: "finance", tags: ["kpi"],
    description: "Churned subscriptions / paid subscriptions.",
    computation: { kind: "ratio", numerator: "churned_subscriptions", denominator: "paid_subscriptions" },
    groupableBy: ["product", "planId"],
  });
  reg.registerMetric({
    apiName: "arpa", displayName: "ARPA", unit: "cents", owner: "finance",
    description: "Average monthly revenue per paying customer: MRR / paying customers.",
    computation: { kind: "ratio", numerator: "mrr", denominator: "paying_customers" },
    groupableBy: ["product", "planId"],
  });
  reg.registerMetric({
    apiName: "ltv", displayName: "Customer lifetime value", unit: "cents", owner: "finance", tags: ["kpi"],
    description: "ARPA / churn rate.",
    computation: { kind: "ratio", numerator: "arpa", denominator: "churn_rate" },
    groupableBy: ["product", "planId"],
  });
  return reg;
}

export function buildRevenueOntology(now?: () => Date): OntologyRegistry {
  return registerRevenueOntology(new OntologyRegistry(now));
}
