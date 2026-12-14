import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { migrate, pgliteDb, type Db } from "../src/db.js";
import { FakePayments } from "../src/payments.js";
import type { Ctx } from "../src/context.js";
import { MAX_ACTIVE_API_KEYS } from "../src/services/billing.js";

const PARTNER = "p".repeat(40);
let db: Db, app: ReturnType<typeof createApp>;

beforeEach(async () => {
  db = await pgliteDb();
  await migrate(db);
  const ctx: Ctx = {
    db, pay: new FakePayments(),
    config: { publicUrl: "https://infinitum.test", adminApiKey: "a".repeat(40), tokenPayoutsEnabled: false, cidPartnerKey: PARTNER },
    cid: async (token) => (token === "h.cidtoken.s" ? { sub: "cid-42" } : null),
  };
  app = createApp(ctx);
});

async function call(method: string, path: string, key?: string, headers: Record<string, string> = {}, body?: unknown) {
  const res = await app.request(path, {
    method, headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
}
const signup = async (name: string) =>
  (await call("POST", "/v1/signup", undefined, {}, { name, kind: "business" })).body as { orgId: string; apiKey: string };
const works = async (key: string) => (await call("GET", "/v1/me/entitlements", key)).status === 200;

describe("API keys", () => {
  it("rotates: a new key works and the old one stops at once", async () => {
    const { apiKey: old } = await signup("Acme");
    const created = await call("POST", "/v1/api-keys", old);
    expect(created.status).toBe(201);
    const fresh = created.body.apiKey as string;
    expect(await works(fresh)).toBe(true);

    const list = (await call("GET", "/v1/api-keys", fresh)).body as any[];
    expect(list).toHaveLength(2);
    expect(JSON.stringify(list)).not.toContain(fresh);
    expect(Object.keys(list[0]).sort()).toEqual(["createdAt", "current", "id", "revokedAt"]);
    expect(list.find((k) => k.current).id).toBe(created.body.id);
    const oldId = list.find((k) => !k.current).id;

    expect((await call("DELETE", `/v1/api-keys/${oldId}`, fresh)).body).toEqual({ id: oldId, revoked: true });
    expect(await works(old)).toBe(false);
    expect(await works(fresh)).toBe(true);
    expect((await call("DELETE", `/v1/api-keys/${oldId}`, fresh)).status).toBe(200); // repeat is a no-op
  });

  it("keeps the last key, and never touches another org's", async () => {
    const a = await signup("Acme"), b = await signup("Other");
    const [mine] = (await call("GET", "/v1/api-keys", a.apiKey)).body;
    const last = await call("DELETE", `/v1/api-keys/${mine.id}`, a.apiKey);
    expect(last.status).toBe(409);
    expect(last.body.error.code).toBe("last_api_key");
    expect((await call("DELETE", `/v1/api-keys/${mine.id}`, b.apiKey)).status).toBe(404);
    expect(await works(a.apiKey)).toBe(true);
  });

  it("caps active keys; revoking one frees a place", async () => {
    const { apiKey } = await signup("Acme");
    let id = "";
    for (let i = 1; i < MAX_ACTIVE_API_KEYS; i++) id = (await call("POST", "/v1/api-keys", apiKey)).body.id;
    const over = await call("POST", "/v1/api-keys", apiKey);
    expect(over.status).toBe(409);
    expect(over.body.error.code).toBe("too_many_api_keys");
    await call("DELETE", `/v1/api-keys/${id}`, apiKey);
    expect((await call("POST", "/v1/api-keys", apiKey)).status).toBe(201);
  });

  it("a Cumulus ID token can't mint a key but can revoke every one of its org's", async () => {
    const hub = { "x-cumulus-id": "cid-42" };
    const denied = await call("POST", "/v1/api-keys", "h.cidtoken.s");
    expect(denied.status).toBe(403);
    expect(denied.body.error.code).toBe("api_key_required");

    const created = await call("POST", "/v1/api-keys", PARTNER, hub);
    expect(created.status).toBe(201);
    expect(await works(created.body.apiKey)).toBe(true);
    expect((await call("DELETE", `/v1/api-keys/${created.body.id}`, "h.cidtoken.s")).status).toBe(200);
    expect(await works(created.body.apiKey)).toBe(false);
  });
});
