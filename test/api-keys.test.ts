import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { migrate, pgliteDb, type Db } from "../src/db.js";
import { FakePayments } from "../src/payments.js";
import type { Ctx } from "../src/context.js";
import { MAX_LIVE_KEYS } from "../src/services/billing.js";

const ADMIN = "a".repeat(40);
const PARTNER = "p".repeat(40);
let db: Db, app: ReturnType<typeof createApp>;

beforeEach(async () => {
  db = await pgliteDb();
  await migrate(db);
  const ctx: Ctx = { db, pay: new FakePayments(), config: { publicUrl: "https://infinitum.test", returnHosts: ["scalvs.app"],
    adminApiKey: ADMIN, cidPartnerKey: PARTNER, tokenPayoutsEnabled: false } };
  app = createApp(ctx);
});

async function call(method: string, path: string, key?: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await app.request(path, { method,
    headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: (await res.json().catch(() => null)) as any, headers: res.headers };
}
const signup = async () => (await call("POST", "/v1/signup", undefined, { name: "Keys Co" })).body as { orgId: string; apiKey: string };

describe("API keys", () => {
  it("rotates a key: create a new one, switch over, revoke the old one", async () => {
    const { apiKey } = await signup();
    const list = await call("GET", "/v1/me/api-keys", apiKey);
    expect(list.body).toHaveLength(1);
    expect(list.body[0]).toMatchObject({ role: "admin", current: true, revoked_at: null });
    expect(JSON.stringify(list.body)).not.toContain("key_hash");
    const oldId = list.body[0].id;

    const created = await call("POST", "/v1/me/api-keys", apiKey, {});
    expect(created.status).toBe(201);
    expect(created.body.apiKey).toMatch(/^ik_/);
    expect(created.body.role).toBe("admin");
    const fresh = created.body.apiKey;

    const revoked = await call("DELETE", `/v1/me/api-keys/${oldId}`, fresh);
    expect(revoked.body).toMatchObject({ id: oldId, revoked: true });
    expect((await call("GET", "/v1/me/entitlements", apiKey)).status).toBe(401);
    expect((await call("GET", "/v1/me/entitlements", fresh)).status).toBe(200);
    // Revoking again is a no-op, not an error.
    expect((await call("DELETE", `/v1/me/api-keys/${oldId}`, fresh)).status).toBe(200);

    const after = (await call("GET", "/v1/me/api-keys", fresh)).body;
    expect(after.map((k: any) => k.current)).toEqual([true, false]); // live keys first
  });

  it("won't revoke the last admin key, but will once the org can sign in with a Cumulus ID", async () => {
    const { apiKey, orgId } = await signup();
    const [only] = (await call("GET", "/v1/me/api-keys", apiKey)).body;
    const r = await call("DELETE", `/v1/me/api-keys/${only.id}`, apiKey);
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe("last_admin_key");

    await db.query("insert into cid_links (subject, org_id) values ('cid-owner', $1)", [orgId]);
    expect((await call("DELETE", `/v1/me/api-keys/${only.id}`, apiKey)).status).toBe(200);
    // The owner still gets in through the billing hub for their Cumulus ID, and can mint a new key.
    const hub = await call("POST", "/v1/me/api-keys", PARTNER, {}, { "x-cumulus-id": "cid-owner" });
    expect(hub.status).toBe(201);
    expect((await call("GET", "/v1/me/entitlements", hub.body.apiKey)).body.orgId).toBe(orgId);
  });

  it("member keys work for the API but can't manage keys", async () => {
    const { apiKey } = await signup();
    const member = (await call("POST", "/v1/me/api-keys", apiKey, { role: "member" })).body;
    expect(member.role).toBe("member");
    expect((await call("GET", "/v1/me/entitlements", member.apiKey)).status).toBe(200);
    for (const [m, p] of [["GET", "/v1/me/api-keys"], ["POST", "/v1/me/api-keys"], ["DELETE", `/v1/me/api-keys/${member.id}`]] as const) {
      const r = await call(m, p, member.apiKey, m === "POST" ? {} : undefined);
      expect(r.status).toBe(403);
      expect(r.body.error.code).toBe("admin_key_required");
    }
    // Member keys can be revoked by an admin even when they are the only member.
    expect((await call("DELETE", `/v1/me/api-keys/${member.id}`, apiKey)).status).toBe(200);
    expect((await call("GET", "/v1/me/entitlements", member.apiKey)).status).toBe(401);
  });

  it("keeps orgs to their own keys and caps how many are live", async () => {
    const a = await signup();
    const b = await signup();
    const [bKey] = (await call("GET", "/v1/me/api-keys", b.apiKey)).body;
    expect((await call("DELETE", `/v1/me/api-keys/${bKey.id}`, a.apiKey)).status).toBe(404);
    expect((await call("POST", "/v1/me/api-keys", a.apiKey, { role: "owner" })).status).toBe(400);

    for (let i = 1; i < MAX_LIVE_KEYS; i++) expect((await call("POST", "/v1/me/api-keys", a.apiKey, {})).status).toBe(201);
    const over = await call("POST", "/v1/me/api-keys", a.apiKey, {});
    expect(over.status).toBe(409);
    expect(over.body.error.code).toBe("too_many_keys");
  });

  it("records when each key was last used, at most hourly", async () => {
    const { apiKey } = await signup();
    const spare = (await call("POST", "/v1/me/api-keys", apiKey, {})).body;
    const used = async () => Object.fromEntries((await call("GET", "/v1/me/api-keys", apiKey)).body.map((k: any) => [k.id, k.last_used_at]));
    const first = await used();
    const mineId = Object.keys(first).find((id) => id !== spare.id)!;
    expect(first[mineId]).not.toBeNull();
    expect(first[spare.id]).toBeNull(); // never used

    await db.query("update api_keys set last_used_at = now() - interval '30 minutes' where id=$1", [mineId]);
    const recent = (await db.query("select last_used_at from api_keys where id=$1", [mineId]))[0].last_used_at;
    await call("GET", "/v1/me/entitlements", apiKey);
    expect((await db.query("select last_used_at from api_keys where id=$1", [mineId]))[0].last_used_at).toEqual(recent);

    await db.query("update api_keys set last_used_at = now() - interval '2 hours' where id=$1", [mineId]);
    await call("GET", "/v1/me/entitlements", apiKey);
    const [after] = await db.query("select last_used_at > now() - interval '1 minute' as fresh from api_keys where id=$1", [mineId]);
    expect(after.fresh).toBe(true);
  });

  it("lets browser apps on product domains send DELETE", async () => {
    const res = await app.request("/v1/consents/hrvst", { method: "OPTIONS",
      headers: { origin: "https://scalvs.app", "access-control-request-method": "DELETE" } });
    expect(res.headers.get("access-control-allow-methods")).toContain("DELETE");
  });
});
