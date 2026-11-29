import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { migrate, pgliteDb, type Db } from "../src/db.js";
import { FakePayments } from "../src/payments.js";
import type { Ctx } from "../src/context.js";
import { MAX_LIVE_KEYS } from "../src/services/keys.js";

const ADMIN = "a".repeat(40);
const PARTNER = "p".repeat(40);
let db: Db, ctx: Ctx, app: ReturnType<typeof createApp>, evt = 0;

beforeEach(async () => {
  db = await pgliteDb();
  await migrate(db);
  ctx = { db, pay: new FakePayments(), config: { publicUrl: "https://infinitum.test", returnHosts: ["scalvs.app"], adminApiKey: ADMIN,
    cidPartnerKey: PARTNER, tokenPayoutsEnabled: false } };
  app = createApp(ctx);
});

async function call(method: string, path: string, key?: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await app.request(path, {
    method, headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any; try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, body: json, headers: res.headers };
}
const signup = async (name: string, kind = "business") =>
  (await call("POST", "/v1/signup", undefined, { name, kind })).body as { orgId: string; apiKey: string };
const webhook = (e: Record<string, unknown>) =>
  app.request("/v1/webhooks/payments", { method: "POST", headers: { "stripe-signature": "test" }, body: JSON.stringify({ eventId: `evt_${++evt}`, ...e }) });

describe("API keys", () => {
  it("creates, lists and revokes keys; revoked keys stop working; secrets are never listed", async () => {
    const { apiKey } = await signup("Ada");
    const created = await call("POST", "/v1/me/api-keys", apiKey, { role: "member" });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ role: "member" });
    expect(created.body.apiKey).toMatch(/^ik_/);
    expect((await call("GET", "/v1/me/entitlements", created.body.apiKey)).status).toBe(200);

    const list = await call("GET", "/v1/me/api-keys", apiKey);
    expect(list.body.keys).toHaveLength(2);
    expect(list.body.keys.filter((k: any) => k.current)).toHaveLength(1);
    expect(JSON.stringify(list.body)).not.toContain(created.body.apiKey);
    expect(JSON.stringify(list.body)).not.toContain("hash");

    const rev = await call("DELETE", `/v1/me/api-keys/${created.body.id}`, apiKey);
    expect(rev.body).toEqual({ id: created.body.id, revoked: true, alreadyRevoked: false });
    expect((await call("GET", "/v1/me/entitlements", created.body.apiKey)).status).toBe(401);
    expect((await call("DELETE", `/v1/me/api-keys/${created.body.id}`, apiKey)).body.alreadyRevoked).toBe(true);
    const audit = await db.query("select action from audit_log where action like 'api_key.%' order by created_at");
    expect(audit.map((r) => r.action)).toEqual(["api_key.created", "api_key.revoked"]);
  });

  it("defaults new keys to member, and member keys cannot manage keys", async () => {
    const { apiKey } = await signup("Ada");
    const member = (await call("POST", "/v1/me/api-keys", apiKey, {})).body;
    expect(member.role).toBe("member");
    expect((await call("GET", "/v1/me/api-keys", member.apiKey)).status).toBe(403);
    expect((await call("POST", "/v1/me/api-keys", member.apiKey, { role: "admin" })).body.error.code).toBe("admin_key_required");
    expect((await call("DELETE", `/v1/me/api-keys/${member.id}`, member.apiKey)).status).toBe(403);
  });

  it("refuses to revoke the last admin key, but allows rotation", async () => {
    const { apiKey } = await signup("Ada");
    const self = (await call("GET", "/v1/me/api-keys", apiKey)).body.keys[0];
    const last = await call("DELETE", `/v1/me/api-keys/${self.id}`, apiKey);
    expect(last.status).toBe(409);
    expect(last.body.error.code).toBe("last_admin_key");

    const next = (await call("POST", "/v1/me/api-keys", apiKey, { role: "admin" })).body;
    expect((await call("DELETE", `/v1/me/api-keys/${self.id}`, next.apiKey)).status).toBe(200);
    expect((await call("GET", "/v1/me/entitlements", apiKey)).status).toBe(401);
    expect((await call("GET", "/v1/me/entitlements", next.apiKey)).status).toBe(200);
  });

  it("lets a Cumulus ID org (via the billing hub) revoke every key, since it can still sign in", async () => {
    const hub = { "x-cumulus-id": "user-42" };
    const k = await call("POST", "/v1/me/api-keys", PARTNER, { role: "admin" }, hub);
    expect(k.status).toBe(201);
    expect((await call("DELETE", `/v1/me/api-keys/${k.body.id}`, PARTNER, undefined, hub)).status).toBe(200);
  });

  it("does not let one org touch another org's keys, and caps live keys", async () => {
    const a = await signup("A"), b = await signup("B");
    const bKey = (await call("GET", "/v1/me/api-keys", b.apiKey)).body.keys[0];
    expect((await call("DELETE", `/v1/me/api-keys/${bKey.id}`, a.apiKey)).status).toBe(404);
    for (let i = 1; i < MAX_LIVE_KEYS; i++) expect((await call("POST", "/v1/me/api-keys", a.apiKey, {})).status).toBe(201);
    expect((await call("POST", "/v1/me/api-keys", a.apiKey, {})).body.error.code).toBe("too_many_keys");
  });
});

describe("usage and credit history", () => {
  it("pages usage newest first and filters by meter, scoped to the org", async () => {
    const { apiKey } = await signup("Ada", "individual");
    const other = await signup("Other", "individual");
    for (let i = 1; i <= 5; i++) await call("POST", "/v1/usage", apiKey, { meter: "scalvs_agent_task", quantity: i, idempotencyKey: `u${i}` });
    await call("POST", "/v1/usage", other.apiKey, { meter: "scalvs_agent_task", quantity: 1, idempotencyKey: "x" });

    const p1 = (await call("GET", "/v1/usage?limit=2", apiKey)).body;
    expect(p1.events.map((e: any) => e.idempotency_key)).toEqual(["u5", "u4"]);
    expect(p1.events[0]).toMatchObject({ meter: "scalvs_agent_task", quantity: 5, billed_as: "included", cost_cents: 0 });
    const p2 = (await call("GET", `/v1/usage?limit=2&before=${p1.nextBefore}`, apiKey)).body;
    expect(p2.events.map((e: any) => e.idempotency_key)).toEqual(["u3", "u2"]);
    const p3 = (await call("GET", `/v1/usage?limit=2&before=${p2.nextBefore}`, apiKey)).body;
    expect(p3.events.map((e: any) => e.idempotency_key)).toEqual(["u1"]);
    expect(p3.nextBefore).toBeNull();

    expect((await call("GET", "/v1/usage?meter=cndctr_execution_credit", apiKey)).body.events).toEqual([]);
    expect((await call("GET", "/v1/usage?limit=0", apiKey)).status).toBe(400);
    // A cursor from another org, a typo or an empty one is an error, not an empty last page.
    for (const [key, before] of [[other.apiKey, p1.nextBefore], [apiKey, "use_typo"], [apiKey, ""]])
      expect((await call("GET", `/v1/usage?before=${before}`, key)).body.error.code).toBe("bad_cursor");
    expect((await call("GET", "/v1/credits?before=cred_nope", apiKey)).status).toBe(400);
  });

  it("shows the credit balance with top-ups and usage draws", async () => {
    const { apiKey, orgId } = await signup("Ada", "individual");
    expect((await call("GET", "/v1/credits", apiKey)).body).toEqual({ balanceCents: 0, entries: [], nextBefore: null });
    const co = await call("POST", "/v1/credits/checkout", apiKey, { packId: "credits_25" });
    await webhook({ kind: "checkout.completed", sessionId: co.body.id, purpose: "credits", ref: "credits_25", orgId, amountCents: 2500 });
    await call("POST", "/v1/usage", apiKey, { meter: "scalvs_agent_task", quantity: 100, idempotencyKey: "free" });
    expect((await call("POST", "/v1/usage", apiKey, { meter: "scalvs_agent_task", quantity: 10, idempotencyKey: "paid" })).body.billed_as).toBe("credits");

    const h = (await call("GET", "/v1/credits", apiKey)).body;
    expect(h.entries.map((e: any) => e.reason)).toEqual(["usage", "topup"]);
    expect(h.entries[0].delta_cents).toBeLessThan(0);
    expect(h.balanceCents).toBe(h.entries.reduce((s: number, e: any) => s + e.delta_cents, 0));
  });
});

describe("cron route", () => {
  const prev = process.env.CRON_SECRET;
  afterEach(() => { if (prev === undefined) delete process.env.CRON_SECRET; else process.env.CRON_SECRET = prev; });

  it("needs the exact cron secret, and is closed when none is set", async () => {
    delete process.env.CRON_SECRET;
    expect((await call("GET", "/cron/flush-usage")).status).toBe(401);
    expect((await call("GET", "/cron/flush-usage", "")).status).toBe(401);
    process.env.CRON_SECRET = "short-secret";
    expect((await call("GET", "/cron/flush-usage", "short-secreT")).status).toBe(401);
    expect((await call("GET", "/cron/flush-usage", "short")).status).toBe(401);
    const ok = await call("GET", "/cron/flush-usage", "short-secret");
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ pending: 0, sent: 0 });
  });
});

describe("operator credit adjustments and org summary", () => {
  it("grants promo credit once per ref, corrects with adjustments, never below zero, and audits", async () => {
    const { apiKey, orgId } = await signup("Ada", "individual");
    const grant = (b: Record<string, unknown>) => call("POST", `/v1/admin/orgs/${orgId}/credits`, ADMIN, b);

    expect((await grant({ deltaCents: 1000, reason: "promo", ref: "launch" })).status).toBe(200);
    expect((await call("POST", `/v1/admin/orgs/${orgId}/credits`, apiKey, { deltaCents: 1000, reason: "promo", ref: "x" })).status).toBe(401);
    const again = await grant({ deltaCents: 1000, reason: "promo", ref: "launch" });
    expect(again.body).toMatchObject({ applied: false, balanceCents: 1000 });
    expect((await grant({ deltaCents: 500, reason: "promo", ref: "launch" })).body.error.code).toBe("ref_reused");
    expect((await grant({ deltaCents: -5, reason: "promo", ref: "neg" })).status).toBe(400);
    expect((await grant({ deltaCents: 0, reason: "adjustment", ref: "zero" })).status).toBe(400);
    expect((await grant({ deltaCents: -2000, reason: "adjustment", ref: "too-much" })).body.error.code).toBe("insufficient_credit");
    expect((await grant({ deltaCents: -400, reason: "adjustment", ref: "fix-1", note: "duplicate promo" })).body).toMatchObject({ applied: true, balanceCents: 600 });
    expect((await call("POST", "/v1/admin/orgs/org_missing/credits", ADMIN, { deltaCents: 1, reason: "promo", ref: "m" })).status).toBe(404);

    // The customer sees it in their history and can spend it.
    expect((await call("GET", "/v1/credits", apiKey)).body.entries.map((e: any) => e.reason)).toEqual(["adjustment", "promo"]);
    await call("POST", "/v1/usage", apiKey, { meter: "scalvs_agent_task", quantity: 100, idempotencyKey: "free" });
    expect((await call("POST", "/v1/usage", apiKey, { meter: "scalvs_agent_task", quantity: 1, idempotencyKey: "paid" })).body.billed_as).toBe("credits");

    const s = (await call("GET", `/v1/admin/orgs/${orgId}`, ADMIN)).body;
    expect(s.org).toMatchObject({ id: orgId, name: "Ada", kind: "individual", cumulusIdLinked: false });
    expect(s.apiKeys).toEqual({ live: 1, revoked: 0 });
    expect(s.creditsCents).toBeLessThan(600);
    expect(s.recentAudit.map((a: any) => a.action)).toContain("credits.adjusted");
    expect(JSON.stringify(s)).not.toContain(apiKey);
    expect((await call("GET", "/v1/admin/orgs/org_missing", ADMIN)).status).toBe(404);
  });
});

describe("free trials", () => {
  it("are offered once per org and product", async () => {
    const pay = ctx.pay as FakePayments;
    const { apiKey, orgId } = await signup("Ada", "individual");
    const checkout = async () => {
      expect((await call("POST", "/v1/subscriptions/checkout", apiKey, { planId: "scalvs_pro" })).status).toBe(200);
      return [...pay.calls].reverse().find((c) => c.op === "subscriptionCheckout")!.args;
    };
    expect((await checkout()).trialDays).toBe(14);
    await webhook({ kind: "subscription.updated", orgId, planId: "scalvs_pro", status: "canceled", quantity: 1, providerSubscriptionId: "sub_t",
      periodStart: null, periodEnd: null, cancelAtPeriodEnd: false });
    expect((await checkout()).trialDays).toBeUndefined();
    // Another product still gets its own trial.
    expect((await call("POST", "/v1/subscriptions/checkout", apiKey, { planId: "cndctr_pro" })).status).toBe(200);
    expect([...pay.calls].reverse().find((c) => c.op === "subscriptionCheckout")!.args.trialDays).toBe(14);
  });
});

describe("usage flush", () => {
  it("retries recent unreported overage, and reports events too old for Stripe instead of retrying them", async () => {
    const { orgId } = await signup("Ada");
    await db.query("update orgs set provider_customer_id='cus_ada' where id=$1", [orgId]);
    const ins = (id: string, age: string) => db.query(`insert into usage_events (id, org_id, meter, quantity, billed_as, cost_cents, idempotency_key, occurred_at)
      values ($1,$2,'scalvs_agent_task',10,'overage',50,$1, now() - $3::interval)`, [id, orgId, age]);
    await ins("use_recent", "1 day");
    await ins("use_old", "40 days");
    const r = await call("POST", "/v1/admin/usage/flush", ADMIN);
    expect(r.body).toEqual({ pending: 1, sent: 1, stale: 1, staleCents: 50 });
    const reported = (ctx.pay as FakePayments).calls.filter((c) => c.op === "reportUsage").map((c) => c.args.identifier);
    expect(reported).toEqual(["use_recent"]);
    expect((await call("POST", "/v1/admin/usage/flush", ADMIN)).body).toEqual({ pending: 0, sent: 0, stale: 1, staleCents: 50 });
  });
});

describe("repeated subscription checkout", () => {
  it("returns the open session for the same request, and a new one when anything differs or a subscription appeared", async () => {
    const pay = ctx.pay as FakePayments;
    const { apiKey, orgId } = await signup("Team Co");
    const co = (b: Record<string, unknown>) => call("POST", "/v1/subscriptions/checkout", apiKey, b);
    const sessions = () => pay.calls.filter((c) => c.op === "subscriptionCheckout").length;

    const a = (await co({ planId: "scalvs_team", quantity: 3 })).body;
    const b = (await co({ planId: "scalvs_team", quantity: 3 })).body;
    expect(b).toEqual(a);
    expect(sessions()).toBe(1);
    expect((await co({ planId: "scalvs_team", quantity: 4 })).body.id).not.toBe(a.id);
    expect((await co({ planId: "scalvs_team", quantity: 3, returnUrl: "https://scalvs.app/billing" })).body.id).not.toBe(a.id);
    expect(sessions()).toBe(3);

    // Once a subscription for the product exists (then ends), an old session is not handed out again.
    await webhook({ kind: "subscription.updated", orgId, planId: "scalvs_team", status: "canceled", quantity: 3, providerSubscriptionId: "sub_r",
      periodStart: null, periodEnd: null, cancelAtPeriodEnd: false });
    expect((await co({ planId: "scalvs_team", quantity: 3 })).body.id).not.toBe(a.id);
  });
});

describe("webhook when the provider can't be reached", () => {
  it("answers 503 so the event is redelivered, and doesn't mark it processed", async () => {
    const { ProviderUnavailableError } = await import("../src/payments.js");
    const pay = ctx.pay as FakePayments;
    const orig = pay.parseWebhook.bind(pay);
    pay.parseWebhook = async () => { throw new ProviderUnavailableError("down"); };
    const res = await app.request("/v1/webhooks/payments", { method: "POST", headers: { "stripe-signature": "test" }, body: "{}" });
    expect(res.status).toBe(503);
    pay.parseWebhook = orig;
    expect((await db.query("select count(*)::int as n from webhook_events"))[0].n).toBe(0);
  });
});
