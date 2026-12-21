import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import type { Ctx } from "../../src/context.js";
import { migrate, pgliteDb, type Db } from "../../src/db.js";
import { buildOntologyState, orgScope } from "../../src/ontology/http.js";
import { FakePayments } from "../../src/payments.js";

// Integration: the ontology's HTTP/agent surface through the real app, real auth and a real (PGlite) database.

const ADMIN = "a".repeat(40);
const T0 = "2026-12-01T00:00:00.000Z";
let db: Db, app: ReturnType<typeof createApp>;
let a: { orgId: string; apiKey: string }, b: { orgId: string; apiKey: string };

async function call(method: string, path: string, key?: string, body?: unknown) {
  const res = await app.request(path, {
    method, headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any; try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, body: json };
}
const signup = async (name: string) =>
  (await call("POST", "/v1/signup", undefined, { name, kind: "business", email: `${name.toLowerCase()}@x.test` })).body as { orgId: string; apiKey: string };

beforeEach(async () => {
  db = await pgliteDb();
  await migrate(db);
  const ctx: Ctx = { db, pay: new FakePayments(), config: { publicUrl: "https://infinitum.test", adminApiKey: ADMIN, tokenPayoutsEnabled: false } };
  app = createApp(ctx);
  a = await signup("Acme");
  b = await signup("Bea");
  // The same ontology the app builds, writing to the same database.
  const { store } = buildOntologyState(db);
  await store.createObject("Customer", { id: a.orgId, name: "Acme", kind: "business", email: "ops@acme.test", createdAt: T0 });
  await store.createObject("Customer", { id: b.orgId, name: "Bea", kind: "business", email: "bea@bea.test", createdAt: T0 });
  await store.createObject("Plan", { id: "pro_m", product: "core", name: "Pro", channel: "self_serve", priceCents: 4900, interval: "month" });
  await store.createObject("Plan", { id: "team_m", product: "core", name: "Team", channel: "self_serve", priceCents: 1500, interval: "month", perSeat: true });
  await store.createObject("Subscription", { id: "sub_a", orgId: a.orgId, planId: "pro_m", product: "core", status: "active", quantity: 4, monthlyAmountCents: 4900 });
  await store.createObject("Subscription", { id: "sub_b", orgId: b.orgId, planId: "pro_m", product: "core", status: "active", quantity: 1, monthlyAmountCents: 4900 });
  await store.createObject("Invoice", { id: "in_a", orgId: a.orgId, status: "paid", currency: "usd", amountDueCents: 4900, amountPaidCents: 4900, createdAt: T0 });
  await store.createObject("Invoice", { id: "in_b", orgId: b.orgId, status: "paid", currency: "usd", amountDueCents: 4900, amountPaidCents: 4900, createdAt: T0 });
});

describe("ontology API: org callers (own rows only)", () => {
  it("needs a key and serves the schema and agent tools", async () => {
    expect((await call("GET", "/v1/ontology/schema")).status).toBe(401);
    const schema = (await call("GET", "/v1/ontology/schema", a.apiKey)).body;
    expect(schema.objectTypes.map((t: any) => t.apiName)).toEqual(expect.arrayContaining(["Customer", "Subscription", "Invoice", "Payment", "Plan", "UsageRecord"]));
    expect(schema.linkTypes.map((l: any) => l.apiName)).toEqual(expect.arrayContaining(["has_subscription", "on_plan", "billed_to", "settles", "for_subscription"]));
    // The formula is fully expanded, so ARR shows the governed sum times 12, not the name of MRR.
    expect(schema.metrics.find((m: any) => m.apiName === "arr").formula).toMatch(/monthlyAmountCents.*x 12/);
    expect(schema.metrics.find((m: any) => m.apiName === "mrr").formula).toMatch(/monthlyAmountCents/);
    expect(schema.actions.map((x: any) => x.apiName)).toEqual(["change_plan", "issue_credit"]);
    const tools = (await call("GET", "/v1/ontology/tools", a.apiKey)).body.tools;
    expect(tools.map((t: any) => t.name)).toEqual(["ontology_get_object", "ontology_search", "ontology_traverse", "ontology_action_change_plan", "ontology_action_issue_credit"]);
    expect(tools.find((t: any) => t.name === "ontology_action_change_plan").inputSchema.properties.dryRun.default).toBe(true);
  });

  it("reads its own rows and answers 404 for another org's", async () => {
    expect((await call("GET", `/v1/ontology/objects/Customer/${a.orgId}`, a.apiKey)).body.properties).toMatchObject({ name: "Acme", email: "ops@acme.test" });
    const other = await call("GET", `/v1/ontology/objects/Customer/${b.orgId}`, a.apiKey);
    expect(other.status).toBe(404);
    expect((await call("GET", "/v1/ontology/objects/Customer/nope", a.apiKey)).body).toEqual({ error: { code: "not_found", message: "Customer nope does not exist" } });
    expect(other.body.error.message).toBe(`Customer ${b.orgId} does not exist`);
    expect((await call("GET", "/v1/ontology/objects/Plan/pro_m", a.apiKey)).status).toBe(200); // public catalogue
    expect((await call("GET", "/v1/ontology/objects/Nope/x", a.apiKey)).status).toBe(404);
  });

  it("scopes search in SQL, so pages hold only its rows", async () => {
    const subs = (await call("POST", "/v1/ontology/objects/Subscription/search", a.apiKey, { limit: 1 })).body;
    expect(subs.objects.map((o: any) => o.pk)).toEqual(["sub_a"]);
    expect(subs.nextOffset).toBeUndefined();
    const filtered = await call("POST", "/v1/ontology/objects/Subscription/search", a.apiKey, { filter: { property: "status", op: "eq", value: "active" }, orderBy: [{ property: "quantity", direction: "desc" }] });
    expect(filtered.body.objects.map((o: any) => o.pk)).toEqual(["sub_a"]);
    expect((await call("POST", "/v1/ontology/objects/Plan/search", a.apiKey, {})).body.objects).toHaveLength(2);
    // bad input is a 400, never a 500
    expect((await call("POST", "/v1/ontology/objects/Subscription/search", a.apiKey, { filter: { property: "nope", op: "eq", value: 1 } })).status).toBe(400);
    expect((await call("POST", "/v1/ontology/objects/Subscription/search", a.apiKey, { filter: "x" })).status).toBe(400);
    expect((await call("POST", "/v1/ontology/objects/Subscription/search", a.apiKey, { limit: 100000 })).status).toBe(400);
    expect((await call("POST", "/v1/ontology/objects/Subscription/search", a.apiKey, { sneaky: 1 })).status).toBe(400);
  });

  it("traverses without stepping into other orgs' rows", async () => {
    const n = (await call("GET", `/v1/ontology/objects/Customer/${a.orgId}/neighbours`, a.apiKey)).body.neighbours;
    expect(n.map((x: any) => x.object.pk).sort()).toEqual(["in_a", "sub_a"]);
    // Customer -> Subscription -> Plan -> (other org's Subscription, hidden) -> (other Customer, hidden)
    const t = (await call("POST", `/v1/ontology/objects/Customer/${a.orgId}/traverse`, a.apiKey, { maxDepth: 4 })).body;
    expect(t.objects.map((x: any) => x.object.pk).sort()).toEqual(["in_a", "pro_m", "sub_a"]);
    expect(JSON.stringify(t)).not.toContain(b.orgId);
    expect((await call("POST", `/v1/ontology/objects/Customer/${b.orgId}/traverse`, a.apiKey, {})).status).toBe(404);
    expect((await call("POST", `/v1/ontology/objects/Customer/${a.orgId}/traverse`, a.apiKey, { maxDepth: 99 })).status).toBe(400);
  });

  it("may dry-run change_plan on its own subscription but never apply or credit", async () => {
    const dry = await call("POST", "/v1/ontology/actions/change_plan", a.apiKey, { targetPk: "sub_a", planId: "team_m" });
    expect(dry.status).toBe(200);
    expect(dry.body).toMatchObject({ mode: "dry_run", plan: { summary: "sub_a: pro_m -> team_m, 4900 -> 6000 cents/month" } });
    expect(dry.body.audit.seq).toBe(1);
    const applied = await call("POST", "/v1/ontology/actions/change_plan", a.apiKey, { targetPk: "sub_a", planId: "team_m", dryRun: false });
    expect(applied.status).toBe(403);
    expect(applied.body.error.audit.seq).toBe(2); // the denial is audited
    expect((await call("POST", "/v1/ontology/actions/issue_credit", a.apiKey, { targetPk: "in_a", amountCents: 100, reason: "goodwill" })).status).toBe(403);
    // another org's subscription looks missing, and nothing about it is audited
    expect((await call("POST", "/v1/ontology/actions/change_plan", a.apiKey, { targetPk: "sub_b", planId: "team_m" })).status).toBe(404);
    expect((await call("POST", "/v1/ontology/actions/nope", a.apiKey, { targetPk: "sub_a" })).status).toBe(404);
    expect((await call("POST", "/v1/ontology/actions/change_plan", a.apiKey, { targetPk: "sub_a", planId: "ghost" })).status).toBe(400);
    const sub = (await call("GET", "/v1/ontology/objects/Subscription/sub_a", a.apiKey)).body;
    expect(sub.properties.planId).toBe("pro_m");
    expect(sub.version).toBe(1);
  });

  it("has no company-wide routes", async () => {
    for (const [m, p] of [["POST", "/v1/ontology/metrics/mrr"], ["GET", "/v1/ontology/audit"], ["GET", "/v1/ontology/lineage/impact?node=metric:mrr"], ["POST", "/v1/ontology/paths"]]) {
      expect((await call(m, p, a.apiKey, m === "POST" ? {} : undefined)).status).toBe(404);
    }
    expect((await call("GET", "/v1/admin/ontology/schema", a.apiKey)).status).toBe(401);
  });

  it("orgScope keeps Plan public and scopes everything carrying orgId", () => {
    const { registry } = buildOntologyState(db);
    expect(orgScope(registry, "o1", "Plan")).toBeUndefined();
    expect(orgScope(registry, "o1", "Customer")).toEqual({ property: "id", op: "eq", value: "o1" });
    for (const t of ["Subscription", "Invoice", "Payment", "UsageRecord", "CreditNote"]) expect(orgScope(registry, "o1", t)).toEqual({ property: "orgId", op: "eq", value: "o1" });
  });
});

describe("ontology API: operator (finance)", () => {
  it("computes governed metrics and applies actions that move them", async () => {
    expect((await call("POST", "/v1/admin/ontology/metrics/mrr", "wrong", {})).status).toBe(401);
    const before = (await call("POST", "/v1/admin/ontology/metrics/mrr", ADMIN, {})).body;
    expect(before).toMatchObject({ metric: "mrr", unit: "cents", total: 9800 });
    const grouped = (await call("POST", "/v1/admin/ontology/metrics/mrr", ADMIN, { groupBy: ["planId"] })).body;
    expect(grouped.groups).toEqual([{ key: { planId: "pro_m" }, value: 9800 }]);
    expect((await call("POST", "/v1/admin/ontology/metrics/nope", ADMIN, {})).status).toBe(400);

    const applied = await call("POST", "/v1/admin/ontology/actions/change_plan", ADMIN, { targetPk: "sub_a", planId: "team_m", reason: "upgrade", dryRun: false });
    expect(applied.status).toBe(200);
    expect(applied.body.written[0]).toMatchObject({ pk: "sub_a", version: 2, properties: { planId: "team_m", monthlyAmountCents: 6000 } });
    expect((await call("POST", "/v1/admin/ontology/metrics/arr", ADMIN, {})).body.total).toBe((6000 + 4900) * 12);
    // replaying the same apply: already on that plan
    expect((await call("POST", "/v1/admin/ontology/actions/change_plan", ADMIN, { targetPk: "sub_a", planId: "team_m", dryRun: false })).status).toBe(422);

    const credit = await call("POST", "/v1/admin/ontology/actions/issue_credit", ADMIN, { targetPk: "in_b", amountCents: 900, reason: "outage", dryRun: false });
    expect(credit.body.written[0].properties).toMatchObject({ status: "pending", amountCents: 900, issuedBy: "admin:operator" });
    expect((await call("POST", "/v1/admin/ontology/actions/issue_credit", ADMIN, { targetPk: "in_b", amountCents: 4001, reason: "too much" })).status).toBe(422);
    // the org sees its own credit note, PII included; the other org does not
    const cn = credit.body.written[0].pk;
    expect((await call("GET", `/v1/ontology/objects/CreditNote/${cn}`, b.apiKey)).status).toBe(200);
    expect((await call("GET", `/v1/ontology/objects/CreditNote/${cn}`, a.apiKey)).status).toBe(404);
  });

  it("exposes an audit log that verifies, plus lineage and paths", async () => {
    await call("POST", "/v1/admin/ontology/actions/change_plan", ADMIN, { targetPk: "sub_a", planId: "team_m" });
    await call("POST", "/v1/ontology/actions/change_plan", a.apiKey, { targetPk: "sub_a", planId: "team_m", dryRun: false });
    const log = (await call("GET", "/v1/admin/ontology/audit?limit=10", ADMIN)).body.entries;
    expect(log.map((e: any) => [e.seq, e.actor, e.outcome])).toEqual([[1, "admin:operator", "dry_run"], [2, `org:${a.orgId}`, "denied"]]);
    expect(log[1].prevHash).toBe(log[0].hash);
    expect((await call("GET", "/v1/admin/ontology/audit?actor=admin:operator", ADMIN)).body.entries).toHaveLength(1);
    expect((await call("GET", "/v1/admin/ontology/audit/verify", ADMIN)).body).toEqual({ ok: true, checked: 2 });
    expect((await call("GET", "/v1/admin/ontology/audit?limit=abc", ADMIN)).status).toBe(400);

    const impact = (await call("GET", "/v1/admin/ontology/lineage/impact?node=field:Subscription.monthlyAmountCents", ADMIN)).body;
    expect(impact.byKind.metric).toEqual(expect.arrayContaining(["metric:mrr", "metric:arr", "metric:ltv"]));
    const prov = (await call("GET", "/v1/admin/ontology/lineage/provenance?node=metric:mrr", ADMIN)).body;
    expect(prov.byKind.source?.length).toBeGreaterThan(0);
    expect((await call("GET", "/v1/admin/ontology/lineage/impact", ADMIN)).status).toBe(400);
    expect((await call("GET", "/v1/admin/ontology/lineage/impact?node=nope", ADMIN)).status).toBe(400);
    const unsourced = (await call("GET", "/v1/admin/ontology/lineage/unsourced", ADMIN)).body.fields;
    expect(unsourced).not.toContain("field:Payment.invoiceId");
    expect(unsourced).toEqual(["field:Subscription.canceledAt", "field:UsageRecord.subscriptionId"]);

    const paths = (await call("POST", "/v1/admin/ontology/paths", ADMIN, { from: { type: "Invoice", pk: "in_a" }, to: { type: "Plan", pk: "pro_m" } })).body.paths;
    expect(paths).toHaveLength(1);
    expect(paths[0].steps.map((s: any) => s.linkType)).toEqual(["billed_to", "has_subscription", "on_plan"]);
    const tools = (await call("GET", "/v1/admin/ontology/tools", ADMIN)).body.tools.map((t: any) => t.name);
    expect(tools).toEqual(expect.arrayContaining(["ontology_metric", "ontology_impact"]));
    // finance sees PII of every org
    expect((await call("GET", `/v1/admin/ontology/objects/Customer/${b.orgId}`, ADMIN)).body.properties.email).toBe("bea@bea.test");
  });

  it("imports the real tables and plan catalog through the operator sync route", async () => {
    // The two signup orgs are rows in `orgs`; the ontology Customers were seeded by hand with other emails.
    expect((await call("POST", "/v1/admin/ontology/sync")).status).toBe(401);
    // Org callers have no sync route (it is company-wide maintenance).
    expect((await call("POST", "/v1/ontology/sync", a.apiKey, {})).status).toBe(404);

    const res = await call("POST", "/v1/admin/ontology/sync", ADMIN, {});
    expect(res.status).toBe(200);
    const reports = res.body.synced as any[];
    expect(reports.map((r) => r.type)).toEqual(["Plan", "Customer", "Subscription", "Payment", "UsageRecord"]);
    expect(reports.every((r) => r.failed === 0), JSON.stringify(reports.flatMap((r) => r.issues))).toBe(true);
    // The hand-seeded Customer rows are replaced by the system of record.
    expect(reports.find((r) => r.type === "Customer")).toMatchObject({ read: 2, written: 2 });
    expect((await call("GET", `/v1/admin/ontology/objects/Customer/${a.orgId}`, ADMIN)).body.properties).toMatchObject({ name: "Acme", email: "acme@x.test" });
    // Catalog plans arrive too; a second run changes nothing.
    const again = (await call("POST", "/v1/admin/ontology/sync", ADMIN, {})).body.synced as any[];
    expect(again.find((r) => r.type === "Plan")).toMatchObject({ written: 0, unchanged: expect.any(Number) });
    expect(again.find((r) => r.type === "Customer")).toMatchObject({ written: 0, unchanged: 2 });
  });
});
