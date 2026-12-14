// The rest of the suite runs on PGlite. These run the production adapter (postgres.js) against a real,
// throwaway Postgres server, where driver behaviour and row/advisory locks differ. Skipped when the
// server binaries are not installed (or as root, which initdb refuses).
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { DB_SCHEMA, migrate, postgresDb, type Db } from "../src/db.js";
import { FakePayments } from "../src/payments.js";
import { JSONB_REPAIR_SCHEMA_SQL } from "../src/schema.js";

const versions = existsSync("/usr/lib/postgresql") ? readdirSync("/usr/lib/postgresql").sort((a, b) => Number(b) - Number(a)) : [];
const BIN = versions.map((v) => `/usr/lib/postgresql/${v}/bin`).find((d) => existsSync(join(d, "initdb")));

describe.skipIf(!BIN || process.getuid?.() === 0)("on a real Postgres server", () => {
  let dir: string, db: Db, app: ReturnType<typeof createApp>;
  const env = { PGHOST: process.env.PGHOST, PGUSER: process.env.PGUSER };
  const run = (cmd: string, args: string[]) => execFileSync(join(BIN!, cmd), args, { stdio: "ignore" });

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "pg-"));
    run("initdb", ["-D", join(dir, "data"), "-U", "test", "-A", "trust", "--no-sync"]);
    // Unix socket in the private temp dir only: nothing listens on the network.
    run("pg_ctl", ["-D", join(dir, "data"), "-w", "-l", join(dir, "log"), "-o", `-k ${dir} -c listen_addresses='' -c fsync=off`, "start"]);
    Object.assign(process.env, { PGHOST: dir, PGUSER: "test" });
    db = await postgresDb("postgres:///postgres");
    await db.exec(`create schema ${DB_SCHEMA}`);
    await migrate(db);
    app = createApp({ db, pay: new FakePayments(),
      config: { publicUrl: "https://infinitum.test", returnHosts: [], adminApiKey: "a".repeat(40), tokenPayoutsEnabled: false } });
  });

  afterAll(async () => {
    await db?.close?.();
    for (const [k, v] of Object.entries(env)) v === undefined ? delete process.env[k] : (process.env[k] = v);
    if (!dir) return;
    try { run("pg_ctl", ["-D", join(dir, "data"), "-m", "immediate", "-w", "stop"]); } catch { /* never started */ }
    rmSync(dir, { recursive: true, force: true });
  });

  async function call(method: string, path: string, key?: string, body?: unknown) {
    const res = await app.request(path, {
      method, headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as any };
  }
  const signup = async (name: string) =>
    (await call("POST", "/v1/signup", undefined, { name, kind: "individual", email: `${name}@x.test` })).body as { orgId: string; apiKey: string };

  it("stores jsonb as JSON and returns order items, shipping and cents like PGlite", async () => {
    const { apiKey } = await signup("ada");
    const shipping = { city: "Oslo" };
    const made = await call("POST", "/v1/orders", apiKey, { items: [{ sku: "throne_book_14", quantity: 1 }], shipping });
    expect(made.status).toBe(201);
    const [order] = (await call("GET", "/v1/orders", apiKey)).body;
    expect(Array.isArray(order.items)).toBe(true);
    expect(order.shipping).toEqual(shipping);
    expect(typeof order.total_cents).toBe("number");
    const kinds = await db.query("select jsonb_typeof(items) i, jsonb_typeof(shipping) s from orders");
    expect(kinds).toEqual([{ i: "array", s: "object" }]);
    expect(await db.query("select distinct jsonb_typeof(detail) t from audit_log where detail is not null")).toEqual([{ t: "object" }]);
  });

  it("repairs rows that were stored double-encoded, and can run twice", async () => {
    await db.query("insert into audit_log (id, actor, action, detail) values ('aud_old','t','t', to_jsonb($1::text))", ['{"n":1}']);
    await db.exec(JSONB_REPAIR_SCHEMA_SQL);
    await db.exec(JSONB_REPAIR_SCHEMA_SQL);
    expect(await db.query("select detail from audit_log where id='aud_old'")).toEqual([{ detail: { n: 1 } }]);
  });

  it("holds the active API key limit when requests arrive at once", async () => {
    const { apiKey } = await signup("bob");
    const results = await Promise.all(Array.from({ length: 16 }, (_, i) => call("POST", "/v1/api-keys", apiKey, { label: `k${i}` })));
    expect(results.filter((r) => r.status < 300)).toHaveLength(9); // signup made the first of 10
    const listed = (await call("GET", "/v1/api-keys", apiKey)).body as { revokedAt: unknown }[];
    expect(listed.filter((k) => !k.revokedAt)).toHaveLength(10);
  });
});
