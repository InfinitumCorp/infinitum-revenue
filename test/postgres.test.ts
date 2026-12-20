// The rest of the suite runs on PGlite. These run the production adapter (postgres.js) against a real,
// throwaway Postgres server, where driver behaviour and row/advisory locks differ. Skipped when the
// server binaries are not installed (or as root, which initdb refuses).
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { DB_SCHEMA, migrate, postgresDb, type Db } from "../src/db.js";
import { FakePayments } from "../src/payments.js";
import { JSONB_REPAIR_SCHEMA_SQL } from "../src/schema.js";
import { OntologyRegistry } from "../src/ontology/registry.js";
import { loadRegistry, OntologyStore } from "../src/ontology/store.js";
import { MAX_SIGNUPS_PER_IP_PER_DAY } from "../src/services/billing.js";
import { MAX_NEW_PER_IP_PER_DAY } from "../src/services/drop.js";

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
/** A random well-formed Solana address: 43 base58 characters starting low enough to decode to 32 bytes. */
const wallet = () => "4" + Array.from(randomBytes(43), (b) => B58[b % 58]).join("");

const versions = existsSync("/usr/lib/postgresql") ? readdirSync("/usr/lib/postgresql").sort((a, b) => Number(b) - Number(a)) : [];
const BIN = versions.map((v) => `/usr/lib/postgresql/${v}/bin`).find((d) => existsSync(join(d, "initdb")));

describe.skipIf(!BIN || process.getuid?.() === 0)("on a real Postgres server", () => {
  const pay = new FakePayments();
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
    app = createApp({ db, pay,
      config: { publicUrl: "https://infinitum.test", returnHosts: [], adminApiKey: "a".repeat(40), tokenPayoutsEnabled: false } });
  });

  afterAll(async () => {
    await db?.close?.();
    for (const [k, v] of Object.entries(env)) v === undefined ? delete process.env[k] : (process.env[k] = v);
    if (!dir) return;
    try { run("pg_ctl", ["-D", join(dir, "data"), "-m", "immediate", "-w", "stop"]); } catch { /* never started */ }
    rmSync(dir, { recursive: true, force: true });
  });

  async function call(method: string, path: string, key?: string, body?: unknown, headers: Record<string, string> = {}) {
    const res = await app.request(path, {
      method, headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}), ...headers },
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

  it("leaves one subscription checkout payable when requests arrive at once", async () => {
    const { apiKey } = await signup("dora");
    // Stripe takes a network round trip here; an instant fake would never let the requests overlap.
    const expire = pay.expireSubscriptionCheckouts.bind(pay);
    pay.expireSubscriptionCheckouts = async (customerId, product) => {
      const result = await expire(customerId, product);
      await new Promise((r) => setTimeout(r, 50));
      return result;
    };
    const results = await Promise.all(Array.from({ length: 8 }, () =>
      call("POST", "/v1/subscriptions/checkout", apiKey, { planId: "cumulus_drive_200" })));
    expect(results.map((r) => r.status)).toEqual(Array(8).fill(200));
    expect([...pay.sessions.values()].filter((s) => s.status === "open")).toHaveLength(1);
  });

  const times = <T>(n: number, fn: (i: number) => Promise<T>) => Promise.all(Array.from({ length: n }, (_, i) => fn(i)));
  const ok = (results: { status: number }[]) => results.filter((r) => r.status < 300).length;

  it("holds the per-connection signup limit when requests arrive at once", async () => {
    const results = await times(MAX_SIGNUPS_PER_IP_PER_DAY + 8, (i) =>
      call("POST", "/v1/signup", undefined, { name: `s${i}`, kind: "individual" }, { "cf-connecting-ip": "198.51.100.7" }));
    expect(ok(results)).toBe(MAX_SIGNUPS_PER_IP_PER_DAY);
    expect(results.filter((r) => r.status === 429)).toHaveLength(8);
  });

  it("holds the per-connection Genesis Drop limit when registrations arrive at once", async () => {
    const results = await times(MAX_NEW_PER_IP_PER_DAY + 10, () =>
      call("POST", "/v1/drop/registrations", undefined, { wallet: wallet(), picks: ["FIRM"] }, { "cf-connecting-ip": "198.51.100.8" }));
    expect(ok(results)).toBe(MAX_NEW_PER_IP_PER_DAY);
    expect(results.filter((r) => r.status === 429)).toHaveLength(10);
  });

  it("never spends the same credits twice across meters", async () => {
    const { orgId, apiKey } = await signup("cleo");
    await db.query("insert into credit_ledger (id, org_id, delta_cents, reason, ref) values ('cred_race',$1,2500,'seed','seed')", [orgId]);
    const results = await times(10, (i) => call("POST", "/v1/usage", apiKey,
      { meter: i % 2 ? "spectre_deal_rehearsal" : "cumulus_gpu_hour", quantity: i % 2 ? 1 : 5, idempotencyKey: `r${i}` }));
    const spent = await db.query("select coalesce(sum(cost_cents),0)::float8 as c from usage_events where org_id=$1", [orgId]);
    const [left] = await db.query("select sum(delta_cents)::bigint as b from credit_ledger where org_id=$1", [orgId]);
    expect(left!.b).toBeGreaterThanOrEqual(0);
    expect(left!.b).toBe(2500 - spent[0]!.c);
    expect(results.every((r) => r.status === 200 || r.status === 402)).toBe(true);
  });

  it("pays earnings out once when payout requests arrive at once", async () => {
    const { orgId, apiKey } = await signup("dee");
    await db.query("insert into earnings_ledger (id, org_id, delta_cents, source, ref) values ('ern_race',$1,5000,'mission','race')", [orgId]);
    await call("POST", "/v1/payout-account", apiKey, { method: "bank" });
    const results = await times(8, () => call("POST", "/v1/payouts", apiKey));
    expect(ok(results)).toBe(1);
    expect(await db.query("select amount_cents from payouts where org_id=$1", [orgId])).toEqual([{ amount_cents: 5000 }]);
  });

  it("fills a single mission slot once when two submissions are accepted at once", async () => {
    const buyer = (await call("POST", "/v1/signup", undefined, { name: "City", kind: "government" })).body;
    const mission = (await call("POST", "/v1/missions", buyer.apiKey, { product: "hrvst", title: "Ramps", brief: "Photograph ramps",
      permittedUse: "accessibility_mapping", rewardCents: 1500, slots: 1 })).body.missionId;
    await db.query("update missions set status='open' where id=$1", [mission]);
    const submissions: string[] = [];
    for (const [i, name] of ["eve", "finn"].entries()) {
      const seller = await signup(name);
      await call("POST", "/v1/consents", seller.apiKey, { product: "hrvst" });
      const asset = await call("POST", "/v1/marketplace/assets", seller.apiKey, { product: "hrvst", title: "Ramp",
        permittedUses: ["accessibility_mapping"], priceCents: 500, contentHash: "sha256:" + String(i).repeat(64) });
      submissions.push((await call("POST", `/v1/missions/${mission}/submissions`, seller.apiKey, { assetId: asset.body.id })).body.id);
    }
    const results = await Promise.all(submissions.map((id) => call("POST", `/v1/submissions/${id}/review`, buyer.apiKey, { accept: true })));
    expect(ok(results)).toBe(1);
    const earned = await db.query("select delta_cents from earnings_ledger where source='mission' and delta_cents=1500");
    expect(earned).toHaveLength(1);
  });

  it("ontology store: concurrent links keep one-to-one cardinality, and search/traversal work on the real driver", async () => {
    const reg = new OntologyRegistry();
    reg.registerObjectType({ apiName: "Person", primaryKey: "id", properties: { id: { type: "string" }, age: { type: "integer" } } });
    reg.registerObjectType({ apiName: "Team", primaryKey: "id", properties: { id: { type: "string" } } });
    reg.registerLinkType({ apiName: "leads", sourceType: "Person", targetType: "Team", cardinality: "one-to-one", direction: "bidirectional" });
    const s = new OntologyStore(db, reg);
    await s.createObject("Person", { id: "ann", age: 41 });
    await s.createObject("Person", { id: "bob", age: 29 });
    const teams = Array.from({ length: 30 }, (_, i) => `t${i}`);
    for (const id of teams) await s.createObject("Team", { id });
    const results = await Promise.allSettled(teams.map((t) => s.link("leads", "ann", t)));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await s.listLinks("leads")).toHaveLength(1);
    const found = await s.search("Person", { filter: { property: "age", op: "in", value: [41, 7] } });
    expect(found.objects.map((o) => o.pk)).toEqual(["ann"]);
    const n = await s.neighbours({ type: "Person", pk: "ann" });
    expect(n).toHaveLength(1);
    expect(n[0].object.type).toBe("Team");
    await s.saveRegistry("pg-test");
    expect((await loadRegistry(db, "pg-test"))!.toJSON()).toEqual(reg.toJSON());
  });
});
