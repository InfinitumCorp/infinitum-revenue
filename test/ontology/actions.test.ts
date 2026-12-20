import { beforeEach, describe, expect, it } from "vitest";
import { migrate, pgliteDb, type Db } from "../../src/db.js";
import { ActionEngine, ActionError, auditHash, canonicalJson, evalFilter, GENESIS_HASH } from "../../src/ontology/actions.js";
import { LineageGraph, nodeId } from "../../src/ontology/lineage.js";
import { MetricEngine } from "../../src/ontology/metrics.js";
import { PolicyEngine, type Principal } from "../../src/ontology/policy.js";
import { OntologyValidationError, type OntologyRegistry } from "../../src/ontology/registry.js";
import { buildRevenueOntology } from "../../src/ontology/revenue.js";
import { bindActionLineage, buildRevenueActions, changePlan, monthlyAmountCents, REVENUE_POLICIES, registerCreditNoteType } from "../../src/ontology/revenue-actions.js";
import { buildRevenueLineage } from "../../src/ontology/revenue-lineage.js";
import { OntologyStore } from "../../src/ontology/store.js";

const T0 = "2026-12-01T00:00:00.000Z";
const finance: Principal = { id: "user:fin", roles: ["finance"] };
const agent: Principal = { id: "agent:billing", roles: ["billing_agent"], attributes: { orgIds: ["org_a"], maxCreditCents: 2000 } };
const viewer: Principal = { id: "user:view", roles: ["viewer"] };

const clock = () => {
  let t = Date.parse("2026-12-20T15:00:00.000Z");
  return () => new Date((t += 1000));
};
const ids = () => {
  let n = 0;
  return (p: string) => `${p}_${++n}`;
};

async function seed(store: OntologyStore) {
  await store.createObject("Customer", { id: "org_a", name: "Acme", kind: "business", email: "ops@acme.test", createdAt: T0 });
  await store.createObject("Customer", { id: "org_b", name: "Bea", kind: "individual", createdAt: T0 });
  await store.createObject("Plan", { id: "pro_m", product: "core", name: "Pro", channel: "self_serve", priceCents: 4900, interval: "month" });
  await store.createObject("Plan", { id: "team_y", product: "core", name: "Team", channel: "self_serve", priceCents: 60000, interval: "year", perSeat: true });
  await store.createObject("Plan", { id: "other_m", product: "vault", name: "Vault", channel: "self_serve", priceCents: 900, interval: "month" });
  await store.createObject("Subscription", { id: "sub_1", orgId: "org_a", planId: "pro_m", product: "core", status: "active", quantity: 3, monthlyAmountCents: 4900 });
  await store.createObject("Subscription", { id: "sub_2", orgId: "org_b", planId: "pro_m", product: "core", status: "active", quantity: 1, monthlyAmountCents: 4900 });
  await store.createObject("Subscription", { id: "sub_3", orgId: "org_a", planId: "pro_m", product: "core", status: "canceled", quantity: 1, monthlyAmountCents: 4900 });
  await store.createObject("Invoice", { id: "in_1", orgId: "org_a", status: "paid", currency: "usd", amountDueCents: 4900, amountPaidCents: 4900, createdAt: T0 });
  await store.createObject("Invoice", { id: "in_2", orgId: "org_b", status: "open", currency: "usd", amountDueCents: 4900, amountPaidCents: 0, createdAt: T0 });
  await store.createObject("Invoice", { id: "in_3", orgId: "org_a", status: "void", currency: "usd", amountDueCents: 100, amountPaidCents: 0, createdAt: T0 });
}

async function fails(p: Promise<unknown>, code: string, message?: RegExp): Promise<ActionError> {
  const e = await p.then(() => undefined, (err) => err);
  expect(e).toBeInstanceOf(ActionError);
  expect((e as ActionError).code).toBe(code);
  if (message) expect((e as ActionError).message + JSON.stringify((e as ActionError).issues)).toMatch(message);
  return e as ActionError;
}

let db: Db, reg: OntologyRegistry, store: OntologyStore, actions: ActionEngine;
beforeEach(async () => {
  db = await pgliteDb();
  await migrate(db);
  reg = registerCreditNoteType(buildRevenueOntology());
  store = new OntologyStore(db, reg);
  actions = buildRevenueActions(db, reg, { now: clock(), newId: ids() });
  await seed(store);
});

describe("ontology policies (RBAC/ABAC, row and column level)", () => {
  it("denies by default, lets deny win and checks rows, limits and columns", () => {
    const pe = new PolicyEngine(reg, REVENUE_POLICIES);
    const sub = { id: "sub_2", orgId: "org_b", status: "active" };
    expect(pe.decide({ id: "x", roles: ["stranger"] }, "read", { objectType: "Customer" }).allowed).toBe(false);
    expect(pe.decide({ id: "x", roles: ["finance", "suspended"] }, "apply", { objectType: "Subscription", object: sub, action: "change_plan" })).toMatchObject({ allowed: false, ruleId: "suspended" });
    // row level: the agent may only apply to its own orgs
    expect(pe.decide(agent, "apply", { objectType: "Subscription", object: sub, action: "change_plan" }).reason).toMatch(/orgId=org_b is not in the caller's orgIds/);
    expect(pe.decide(agent, "apply", { objectType: "Subscription", object: { ...sub, orgId: "org_a" }, action: "change_plan" }).allowed).toBe(true);
    // attribute limit on a parameter
    const inv = { id: "in_1", orgId: "org_a" };
    expect(pe.decide(agent, "apply", { objectType: "Invoice", object: inv, action: "issue_credit", params: { amountCents: 2000 } }).allowed).toBe(true);
    expect(pe.decide(agent, "apply", { objectType: "Invoice", object: inv, action: "issue_credit", params: { amountCents: 2001 } }).reason).toMatch(/over the caller's maxCreditCents of 2000/);
    // column level: PII hidden unless granted
    const cust = { id: "org_a", name: "Acme", email: "ops@acme.test", kind: "business" };
    expect(pe.redact(viewer, "Customer", cust)).toEqual({ id: "org_a", name: "Acme", kind: "business" });
    expect(pe.redact(finance, "Customer", cust)).toEqual(cust);
    expect(pe.redact({ id: "x", roles: ["nobody"] }, "Customer", cust)).toBeUndefined();
    // a column deny blocks writing it
    const locked = new PolicyEngine(reg, [...REVENUE_POLICIES, { id: "lock.amount", effect: "deny", roles: ["finance"], operations: ["apply", "read"], objectTypes: ["Subscription"], columns: { deny: ["monthlyAmountCents"] } }]);
    expect(locked.decide(finance, "apply", { objectType: "Subscription", object: sub, action: "change_plan", touches: ["planId", "monthlyAmountCents"] }).reason).toMatch(/monthlyAmountCents not writable/);
    expect(locked.redact(finance, "Subscription", { ...sub, monthlyAmountCents: 1 })).toEqual(sub);
  });

  it("validates rules on construction", () => {
    let e: unknown;
    try {
      new PolicyEngine(reg, [
        { id: "a", effect: "allow", roles: [], operations: ["read"] },
        { id: "a", effect: "allow", roles: ["x"], operations: ["write" as any], objectTypes: ["Nope"] },
        { id: "b", effect: "deny", roles: ["x"], operations: ["read"], objectTypes: ["Customer"], row: [{ property: "planId", attribute: "p" }], columns: { pii: true } },
      ]);
    } catch (err) { e = err; }
    expect(e).toBeInstanceOf(OntologyValidationError);
    const msg = JSON.stringify((e as OntologyValidationError).issues);
    for (const m of [/at least one role/, /duplicate rule id a/, /operations/, /Nope is not a registered/, /planId is not a property of Customer/, /belong on allow rules/]) expect(msg).toMatch(m);
  });
});

describe("ontology action types", () => {
  it("validates definitions on registration", () => {
    const bad = () => actions.register({
      ...changePlan, apiName: "change_plan", touches: ["id", "nope"], creates: ["Ghost"], reads: ["Plan.zzz"],
      parameters: { targetPk: { type: "string" }, p: { type: "string", objectType: "Ghost" } },
      preconditions: [{ description: "x", filter: { property: "status", op: "eq", value: "bogus" } }],
    });
    let e: unknown;
    try { bad(); } catch (err) { e = err; }
    expect(e).toBeInstanceOf(OntologyValidationError);
    const msg = JSON.stringify((e as OntologyValidationError).issues);
    for (const m of [/already registered/, /primary key cannot be written/, /nope is not a property/, /Ghost is not a registered/, /Plan.zzz/, /targetPk/, /preconditions\[0\]/]) expect(msg).toMatch(m);
  });

  it("validates parameters with types, bounds and unknown keys", async () => {
    await fails(actions.dryRun(finance, "issue_credit", "in_1", { amountCents: 1.5, reason: "x" }), "invalid", /must be an integer/);
    await fails(actions.dryRun(finance, "issue_credit", "in_1", { amountCents: 0, reason: "x" }), "invalid", /at least 1/);
    await fails(actions.dryRun(finance, "issue_credit", "in_1", { amountCents: 10 }), "invalid", /reason.*is required/);
    await fails(actions.dryRun(finance, "issue_credit", "in_1", { amountCents: 10, reason: "x", sneaky: 1 }), "invalid", /sneaky/);
    await fails(actions.dryRun(finance, "change_plan", "sub_1", { planId: "nope_m" }), "invalid", /Plan nope_m does not exist/);
    await fails(actions.dryRun(finance, "change_plan", "sub_404", { planId: "team_y" }), "not_found");
    await fails(actions.dryRun(finance, "drop_tables", "sub_1"), "not_found");
    await fails(actions.dryRun({ id: "", roles: [] }, "change_plan", "sub_1", { planId: "team_y" }), "forbidden");
  });

  it("dry-runs change_plan without committing and applies the same plan", async () => {
    const mrr = new MetricEngine(db, reg);
    const dry = await actions.dryRun(agent, "change_plan", "sub_1", { planId: "team_y" });
    const expected = monthlyAmountCents({ priceCents: 60000, interval: "year", perSeat: true }, 3);
    expect(expected).toBe(15000);
    expect(dry.plan.edits).toEqual([expect.objectContaining({ op: "update", pk: "sub_1", expectedVersion: 1, set: expect.objectContaining({ planId: "team_y", monthlyAmountCents: 15000 }), before: expect.objectContaining({ planId: "pro_m", monthlyAmountCents: 4900 }) })]);
    expect(dry.plan.effects?.[0]).toBe("MRR changes by 10100 cents (ARR by 121200)");
    expect((await store.getObject("Subscription", "sub_1"))!.properties.planId).toBe("pro_m");
    expect((await mrr.evaluate("mrr")).total).toBe(9800);

    const applied = await actions.apply(agent, "change_plan", "sub_1", { planId: "team_y", reason: "upgrade" });
    expect(applied.written![0]).toMatchObject({ pk: "sub_1", version: 2, properties: { planId: "team_y", monthlyAmountCents: 15000 } });
    expect((await mrr.evaluate("mrr")).total).toBe(9800 + 10100);
    // the link derived from planId followed the write
    expect((await store.neighbours({ type: "Subscription", pk: "sub_1" }, { linkTypes: ["on_plan"] }))[0].object.pk).toBe("team_y");
  });

  it("checks preconditions, including ones the plan discovers", async () => {
    await fails(actions.dryRun(finance, "change_plan", "sub_3", { planId: "team_y" }), "precondition", /trialing, active or past_due/);
    await fails(actions.dryRun(finance, "change_plan", "sub_1", { planId: "pro_m" }), "precondition", /already on pro_m/);
    await fails(actions.dryRun(finance, "change_plan", "sub_1", { planId: "other_m" }), "precondition", /for vault, not core/);
    await fails(actions.dryRun(finance, "issue_credit", "in_3", { amountCents: 1, reason: "x" }), "precondition", /open or paid/);
    const log = await actions.auditLog();
    expect(log.map((e) => e.outcome)).toEqual(["rejected", "rejected", "rejected", "rejected"]);
  });

  it("denies by policy, audits the denial and writes nothing", async () => {
    const e = await fails(actions.apply(agent, "change_plan", "sub_2", { planId: "team_y" }), "forbidden", /org_b/);
    expect(e.audit?.seq).toBe(1);
    await fails(actions.apply(viewer, "change_plan", "sub_1", { planId: "team_y" }), "forbidden", /no rule allows apply/);
    await fails(actions.dryRun(viewer, "change_plan", "sub_1", { planId: "team_y" }), "forbidden");
    await fails(actions.apply(agent, "issue_credit", "in_1", { amountCents: 2500, reason: "goodwill" }), "forbidden", /maxCreditCents/);
    // the agent may still dry-run what it cannot apply
    expect((await actions.dryRun(agent, "change_plan", "sub_2", { planId: "team_y" })).mode).toBe("dry_run");
    expect((await store.getObject("Subscription", "sub_2"))!.version).toBe(1);
    const log = await actions.auditLog({ actor: agent.id });
    expect(log.map((x) => x.outcome)).toEqual(["denied", "denied", "dry_run"]);
    expect(log[0]).toMatchObject({ action: "change_plan", target: { type: "Subscription", pk: "sub_2" }, roles: ["billing_agent"] });
  });

  it("issue_credit records pending credit notes up to what is left, and never more", async () => {
    const dry = await actions.dryRun(finance, "issue_credit", "in_1", { amountCents: 3000, reason: "outage" });
    expect(dry.plan.effects).toContain("no money moves; the credit note stays pending until finance issues it in Stripe");
    expect((await store.search("CreditNote")).objects).toEqual([]);
    const a = await actions.apply(finance, "issue_credit", "in_1", { amountCents: 3000, reason: "outage" });
    expect(a.written![0]).toMatchObject({ type: "CreditNote", properties: { orgId: "org_a", invoiceId: "in_1", amountCents: 3000, status: "pending", issuedBy: "user:fin", currency: "usd" } });
    await fails(actions.apply(finance, "issue_credit", "in_1", { amountCents: 2000, reason: "again" }), "precondition", /only 1900 cents of in_1 are left/);
    await actions.apply(agent, "issue_credit", "in_1", { amountCents: 1900, reason: "rest" });
    await fails(actions.dryRun(finance, "issue_credit", "in_1", { amountCents: 1, reason: "more" }), "precondition", /only 0 cents/);
    // voiding a note frees its amount again; the credit is linked to customer and invoice
    const [note] = (await store.search("CreditNote", { filter: { property: "amountCents", op: "eq", value: 3000 } })).objects;
    await store.updateObject("CreditNote", note.pk, { status: "void" });
    expect((await actions.dryRun(finance, "issue_credit", "in_1", { amountCents: 3000, reason: "re-issue" })).plan.edits).toHaveLength(1);
    const links = (await store.neighbours({ type: "CreditNote", pk: note.pk })).map((n) => `${n.via.linkType}:${n.object.pk}`).sort();
    expect(links).toEqual(["credited_to:org_a", "credits_invoice:in_1"]);
  });

  it("refuses to apply a stale plan (optimistic version) and audits it", async () => {
    const real = buildRevenueActions(db, reg, { now: clock(), newId: ids() });
    // A racing writer changes the subscription between planning and committing.
    const racy = new ActionEngine(db, reg, new PolicyEngine(reg, REVENUE_POLICIES), { now: clock() });
    racy.register({ ...changePlan, async plan(ctx) { const p = await changePlan.plan(ctx); await store.updateObject("Subscription", "sub_1", { quantity: 5 }); return p; } });
    await fails(racy.apply(finance, "change_plan", "sub_1", { planId: "team_y" }), "conflict", /version 2, not 1/);
    expect((await store.getObject("Subscription", "sub_1"))!.properties).toMatchObject({ planId: "pro_m", quantity: 5 });
    const applied = await real.apply(finance, "change_plan", "sub_1", { planId: "team_y" });
    expect(applied.written![0].properties.monthlyAmountCents).toBe(25000);
    expect((await real.auditLog()).map((e) => e.outcome)).toEqual(["rejected", "applied"]);
  });

  it("rejects plans that write what the action did not declare", async () => {
    const sneaky = new ActionEngine(db, reg, new PolicyEngine(reg, REVENUE_POLICIES));
    sneaky.register({ ...changePlan, async plan(ctx) { const p = await changePlan.plan(ctx); (p.edits[0] as any).set.status = "canceled"; return p; } });
    const e = await sneaky.apply(finance, "change_plan", "sub_1", { planId: "team_y" }).catch((x) => x);
    expect(e).toBeInstanceOf(OntologyValidationError);
    expect(JSON.stringify(e.issues)).toMatch(/does not declare it touches status/);
    expect((await store.getObject("Subscription", "sub_1"))!.properties.status).toBe("active");
  });
});

describe("ontology action audit log", () => {
  it("chains every entry by hash and verifies the chain", async () => {
    await actions.dryRun(agent, "change_plan", "sub_1", { planId: "team_y" });
    await actions.apply(agent, "change_plan", "sub_1", { planId: "team_y" });
    await actions.apply(agent, "change_plan", "sub_2", { planId: "team_y" }).catch(() => undefined);
    const log = await actions.auditLog();
    expect(log.map((e) => [e.seq, e.outcome])).toEqual([[1, "dry_run"], [2, "applied"], [3, "denied"]]);
    expect(log[0].prevHash).toBe(GENESIS_HASH);
    expect(log[1].prevHash).toBe(log[0].hash);
    expect(log[2].prevHash).toBe(log[1].hash);
    for (const e of log) expect(auditHash(e as any)).toBe(e.hash);
    expect(log[0].at).toBe("2026-12-20T15:00:02.000Z");
    expect(await actions.verifyAudit()).toEqual({ ok: true, checked: 3 });
    expect((await actions.auditLog({ afterSeq: 1, limit: 1 })).map((e) => e.seq)).toEqual([2]);
    expect(canonicalJson({ b: 1, a: [{ d: 2, c: undefined }] })).toBe('{"a":[{"d":2}],"b":1}');
  });

  it("is append-only in the database and detects tampering", async () => {
    await actions.apply(finance, "issue_credit", "in_1", { amountCents: 100, reason: "a" });
    await actions.apply(finance, "issue_credit", "in_1", { amountCents: 100, reason: "b" });
    for (const sql of [
      `update ontology_audit set actor = 'someone_else' where seq = 1`,
      `delete from ontology_audit where seq = 2`,
      `truncate ontology_audit`,
    ]) await expect(db.query(sql)).rejects.toThrow(/append-only/);
    expect(await actions.verifyAudit()).toMatchObject({ ok: true, checked: 2 });

    // Someone with owner rights disables the guard and rewrites history: the chain shows it.
    await db.exec(`alter table ontology_audit disable trigger ontology_audit_no_change`);
    await db.query(`update ontology_audit set entry = jsonb_set(entry, '{params,amountCents}', '99') where seq = 1`);
    expect(await actions.verifyAudit()).toMatchObject({ ok: false, brokenAt: 1, problem: "entry content does not match its hash" });
    await db.query(`delete from ontology_audit where seq = 1`);
    expect(await actions.verifyAudit()).toMatchObject({ ok: false, brokenAt: 1, problem: "entry 1 is missing" });
  });

  it("serialises concurrent appends into one unbroken chain", async () => {
    await Promise.all([1, 2, 3, 4, 5].map((n) => actions.dryRun(finance, "issue_credit", "in_1", { amountCents: n, reason: `r${n}` })));
    expect(await actions.verifyAudit()).toEqual({ ok: true, checked: 5 });
  });
});

describe("ontology actions: agent surface and lineage", () => {
  it("describes actions as MCP-style tools with JSON Schema input", () => {
    const tools = actions.toolDescriptors();
    expect(tools.map((t) => t.name)).toEqual(["ontology_action_change_plan", "ontology_action_issue_credit"]);
    const credit = tools[1];
    expect(credit.description).toMatch(/No money moves.*Requires: invoice is open or paid\./);
    expect(credit.inputSchema).toMatchObject({
      type: "object", additionalProperties: false, required: ["targetPk", "amountCents", "reason"],
      properties: { dryRun: { type: "boolean", default: true }, amountCents: { type: "integer", minimum: 1 }, reason: { type: "string", maxLength: 500 } },
    });
    expect(actions.get("change_plan")).not.toHaveProperty("plan");
  });

  it("binds actions into the lineage graph so impact analysis reaches them", () => {
    const g = buildRevenueLineage(reg);
    bindActionLineage(g, actions, "test");
    // a change to a plan's price reaches change_plan; invoice amounts reach issue_credit
    expect(g.impact(nodeId.field("Plan", "priceCents")).byKind.consumer).toContain("consumer:action.change_plan");
    expect(g.impact(nodeId.column("stripe.invoices", "amount_paid")).byKind.consumer).toContain("consumer:action.issue_credit");
    // CreditNote fields are sourced by the action, so they are not provenance gaps
    expect(g.unsourcedFields().filter((f) => f.startsWith("field:CreditNote"))).toEqual([]);
    expect(g.provenance(nodeId.field("CreditNote", "amountCents")).nodes.map((n) => n.id)).toContain("transform:action.issue_credit");
    // binding twice is idempotent
    bindActionLineage(g, actions, "test");
    expect(LineageGraph.fromJSON(g.toJSON(), reg).listNodes("consumer").map((n) => n.id)).toEqual(expect.arrayContaining(["consumer:action.change_plan", "consumer:action.issue_credit"]));
  });

  it("evaluates precondition filters in memory like store search does", () => {
    const t = reg.getObjectType("Subscription")!;
    const o = { status: "active", quantity: 3, currentPeriodEnd: "2026-12-31T00:00:00Z" };
    expect(evalFilter(t, o, { and: [{ property: "status", op: "in", value: ["active"] }, { property: "quantity", op: "gte", value: 3 }] })).toBe(true);
    expect(evalFilter(t, o, { property: "currentPeriodEnd", op: "gt", value: "2026-12-30T23:00:00.000+00:00" })).toBe(true);
    expect(evalFilter(t, o, { not: { property: "canceledAt", op: "is_null" } })).toBe(false);
    expect(evalFilter(t, o, { or: [{ property: "canceledAt", op: "eq", value: "x" }, { property: "status", op: "neq", value: "active" }] })).toBe(false);
  });
});
