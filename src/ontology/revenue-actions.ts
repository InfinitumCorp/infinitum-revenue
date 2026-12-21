// The revenue ontology's governed actions, policies and their lineage.
//
// change_plan  moves a Subscription to another plan of the same product and
//              recomputes its monthlyAmountCents (so MRR follows).
// issue_credit records a pending CreditNote against an Invoice.
//
// Neither moves money or calls Stripe: they change the ontology's records only.
// A pending credit note is an instruction for finance to issue the credit in
// Stripe; a changed plan is synced to Stripe by the billing flow, not here.

import { ActionEngine, ActionError, type ActionTypeDef } from "./actions.js";
import { LineageGraph, nodeId } from "./lineage.js";
import { PolicyEngine, type PolicyRule } from "./policy.js";
import type { OntologyRegistry } from "./registry.js";
import type { Db } from "../db.js";

/** Subscriptions in these states may change plan. */
export const PLAN_CHANGE_STATUSES = ["trialing", "active", "past_due"];
export const CREDIT_REASON_MAX = 500;

/** CreditNote: created only by issue_credit. Registered next to the actions so the base seed stays the six core types. */
export function registerCreditNoteType(reg: OntologyRegistry): OntologyRegistry {
  reg.registerObjectType({
    apiName: "CreditNote", displayName: "Credit note", description: "A credit against an invoice, recorded by the issue_credit action.",
    primaryKey: "id", tags: ["billing"], metadata: { source: "action:issue_credit" },
    properties: {
      id: { type: "string" },
      orgId: { type: "string", required: true },
      invoiceId: { type: "string", required: true },
      amountCents: { type: "integer", required: true },
      currency: { type: "string", required: true },
      reason: { type: "string", required: true },
      status: { type: "enum", values: ["pending", "issued", "void"], required: true, description: "pending until finance issues it in Stripe" },
      issuedBy: { type: "string", required: true, description: "Principal id that applied the action" },
      createdAt: { type: "timestamp", required: true },
    },
  });
  reg.registerLinkType({
    apiName: "credited_to", sourceType: "CreditNote", targetType: "Customer", cardinality: "many-to-one",
    direction: "bidirectional", foreignKey: { side: "source", property: "orgId" }, description: "CreditNote is credited to Customer",
  });
  reg.registerLinkType({
    apiName: "credits_invoice", sourceType: "CreditNote", targetType: "Invoice", cardinality: "many-to-one",
    direction: "bidirectional", foreignKey: { side: "source", property: "invoiceId" }, description: "CreditNote credits Invoice",
  });
  return reg;
}

/** Same rule as the monthlyAmountCents derivation: price x seats (if per seat), yearly / 12, rounded. */
export function monthlyAmountCents(plan: Record<string, unknown>, quantity: number): number {
  const seats = plan.perSeat ? quantity : 1;
  return Math.round((Number(plan.priceCents) * seats) / (plan.interval === "year" ? 12 : 1));
}

export const changePlan: ActionTypeDef = {
  apiName: "change_plan",
  displayName: "Change plan",
  description: "Move a subscription to another plan of the same product and recompute its monthly amount. Updates the ontology record only; Stripe is not called.",
  objectType: "Subscription",
  parameters: {
    planId: { type: "string", required: true, objectType: "Plan", description: "The new plan." },
    reason: { type: "string", maxLength: CREDIT_REASON_MAX },
  },
  preconditions: [{ description: "subscription is trialing, active or past_due", filter: { property: "status", op: "in", value: PLAN_CHANGE_STATUSES } }],
  touches: ["planId", "monthlyAmountCents", "updatedAt"],
  reads: ["Subscription.quantity", "Subscription.product", "Plan.product", "Plan.priceCents", "Plan.interval", "Plan.perSeat"],
  async plan({ target, refs, now }) {
    const sub = target.properties;
    const plan = refs.planId.properties;
    if (plan.id === sub.planId) throw new ActionError("precondition", `subscription is already on ${String(plan.id)}`);
    if (plan.product !== sub.product) throw new ActionError("precondition", `plan ${String(plan.id)} is for ${String(plan.product)}, not ${String(sub.product)}`);
    const before = Number(sub.monthlyAmountCents ?? 0);
    const after = monthlyAmountCents(plan, Number(sub.quantity));
    const counts = ["active", "past_due"].includes(String(sub.status));
    return {
      summary: `${target.pk}: ${String(sub.planId)} -> ${String(plan.id)}, ${before} -> ${after} cents/month`,
      edits: [{
        op: "update", type: "Subscription", pk: target.pk, expectedVersion: target.version,
        set: { planId: plan.id, monthlyAmountCents: after, updatedAt: now.toISOString() },
        before: { planId: sub.planId, monthlyAmountCents: sub.monthlyAmountCents ?? null, updatedAt: sub.updatedAt ?? null },
      }],
      effects: [
        counts ? `MRR changes by ${after - before} cents (ARR by ${(after - before) * 12})` : `no MRR change while ${String(sub.status)}`,
        "Stripe is not called; the billing flow syncs the plan",
      ],
    };
  },
};

export const issueCredit: ActionTypeDef = {
  apiName: "issue_credit",
  displayName: "Issue credit",
  description: "Record a pending credit note against an open or paid invoice, up to what is left to credit. No money moves: finance issues the credit in Stripe.",
  objectType: "Invoice",
  parameters: {
    amountCents: { type: "integer", required: true, min: 1, max: 100_000_000 },
    reason: { type: "string", required: true, maxLength: CREDIT_REASON_MAX },
  },
  preconditions: [{ description: "invoice is open or paid", filter: { property: "status", op: "in", value: ["open", "paid"] } }],
  touches: [],
  creates: ["CreditNote"],
  reads: ["Invoice.amountPaidCents", "Invoice.amountDueCents", "Invoice.currency", "Invoice.orgId", "CreditNote.amountCents", "CreditNote.status"],
  async plan({ target, params, principal, store, now, newId }) {
    const inv = target.properties;
    const creditable = Number(inv.status === "paid" ? inv.amountPaidCents : inv.amountDueCents);
    let credited = 0;
    let offset: number | undefined = 0;
    while (offset !== undefined) {
      const page = await store.search("CreditNote", {
        filter: { and: [{ property: "invoiceId", op: "eq", value: target.pk }, { property: "status", op: "neq", value: "void" }] },
        limit: 500, offset,
      });
      for (const o of page.objects) credited += Number(o.properties.amountCents);
      offset = page.nextOffset;
    }
    const remaining = creditable - credited;
    const amount = params.amountCents as number;
    if (amount > remaining) throw new ActionError("precondition", `only ${Math.max(0, remaining)} cents of ${target.pk} are left to credit (${credited} already credited)`);
    const id = newId("cn");
    return {
      summary: `credit ${amount} ${String(inv.currency)} cents on ${target.pk} for ${String(inv.orgId)}`,
      edits: [{
        op: "create", type: "CreditNote", pk: id,
        props: {
          id, orgId: inv.orgId, invoiceId: target.pk, amountCents: amount, currency: inv.currency,
          reason: params.reason, status: "pending", issuedBy: principal.id, createdAt: now.toISOString(),
        },
      }],
      effects: [`${remaining - amount} cents left to credit on ${target.pk}`, "no money moves; the credit note stays pending until finance issues it in Stripe"],
    };
  },
};

export const REVENUE_ACTIONS = [changePlan, issueCredit];

/**
 * Default policies. finance: everything, PII included. billing_agent (AI agents):
 * read without PII, dry-run anything, apply only for its own orgs and credits up to
 * its maxCreditCents. viewer: read without PII. suspended: nothing.
 * customer (an org calling the API with its own key, attributes.orgIds = [its id]):
 * reads its own Customer row and the rows that carry its orgId, PII included since
 * it is its own data; reads the public Plan catalogue; may dry-run change_plan on
 * its own subscriptions; may apply nothing (plan changes go through Checkout).
 */
export const REVENUE_POLICIES: PolicyRule[] = [
  { id: "suspended", effect: "deny", roles: ["suspended"], operations: ["read", "dry_run", "apply"], description: "Suspended principals can do nothing." },
  { id: "finance.all", effect: "allow", roles: ["finance"], operations: ["read", "dry_run", "apply"], columns: { pii: true } },
  { id: "viewer.read", effect: "allow", roles: ["viewer", "billing_agent"], operations: ["read"] },
  { id: "agent.dry_run", effect: "allow", roles: ["billing_agent"], operations: ["dry_run"] },
  {
    id: "agent.change_plan", effect: "allow", roles: ["billing_agent"], operations: ["apply"], actions: ["change_plan"],
    objectTypes: ["Subscription"], row: [{ property: "orgId", attribute: "orgIds" }],
  },
  {
    id: "agent.issue_credit", effect: "allow", roles: ["billing_agent"], operations: ["apply"], actions: ["issue_credit"],
    objectTypes: ["Invoice"], row: [{ property: "orgId", attribute: "orgIds" }], maxParam: { amountCents: "maxCreditCents" },
  },
  {
    id: "customer.read.self", effect: "allow", roles: ["customer"], operations: ["read"], objectTypes: ["Customer"],
    row: [{ property: "id", attribute: "orgIds" }], columns: { pii: true },
  },
  {
    id: "customer.read.owned", effect: "allow", roles: ["customer"], operations: ["read"],
    objectTypes: ["Subscription", "Invoice", "Payment", "UsageRecord", "CreditNote"], row: [{ property: "orgId", attribute: "orgIds" }], columns: { pii: true },
  },
  { id: "customer.read.plans", effect: "allow", roles: ["customer"], operations: ["read"], objectTypes: ["Plan"] },
  {
    id: "customer.dry_run.change_plan", effect: "allow", roles: ["customer"], operations: ["dry_run"], actions: ["change_plan"],
    objectTypes: ["Subscription"], row: [{ property: "orgId", attribute: "orgIds" }],
  },
];

/** Engine with the revenue actions and default policies. The registry must already hold the revenue ontology and CreditNote. */
export function buildRevenueActions(db: Db, reg: OntologyRegistry, opts: { rules?: PolicyRule[]; now?: () => Date; newId?: (p: string) => string } = {}): ActionEngine {
  const engine = new ActionEngine(db, reg, new PolicyEngine(reg, opts.rules ?? REVENUE_POLICIES), opts);
  for (const a of REVENUE_ACTIONS) engine.register(a);
  return engine;
}

/**
 * Declare each action in the lineage graph: a consumer that reads its fields, and
 * for actions that create objects a transform that derives every field of them.
 */
export function bindActionLineage(g: LineageGraph, engine: ActionEngine, actor = "system"): void {
  for (const a of engine.list()) {
    const consumer = nodeId.consumer(`action.${a.apiName}`);
    if (!g.node(consumer)) g.addNode({ kind: "consumer", name: `action.${a.apiName}`, flavor: "action", description: a.description }, actor);
    const fields = new Set<string>([
      ...a.touches.map((p) => `${a.objectType}.${p}`),
      ...(a.preconditions ?? []).flatMap((c) => filterProps(c.filter).map((p) => `${a.objectType}.${p}`)),
      ...(a.reads ?? []),
    ]);
    for (const f of fields) {
      const [type, prop] = f.split(".");
      if (g.node(nodeId.field(type, prop))) g.addEdge({ from: nodeId.field(type, prop), to: consumer, kind: "reads" }, actor);
    }
    for (const created of a.creates ?? []) {
      const tr = nodeId.transform(`action.${a.apiName}`);
      if (!g.node(tr)) g.addNode({ kind: "transform", name: `action.${a.apiName}`, description: `${a.apiName} writes ${created}` }, actor);
      g.addEdge({ from: tr, to: nodeId.object(created), kind: "feeds" }, actor);
      for (const p of Object.keys(engine.registry.getObjectType(created)!.properties)) g.addEdge({ from: tr, to: nodeId.field(created, p), kind: "derives" }, actor);
    }
  }
}

function filterProps(f: import("./types.js").Filter): string[] {
  if ("and" in f) return f.and.flatMap(filterProps);
  if ("or" in f) return f.or.flatMap(filterProps);
  if ("not" in f) return filterProps(f.not);
  return [f.property];
}
