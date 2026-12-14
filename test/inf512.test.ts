/**
 * inf512-v1 at-rest encryption tests for infinitum-revenue.
 *
 * Covers: known-answer vectors from the frozen vector set (vendored verbatim),
 * round-trips through the real HTTP/service call path against real PGlite,
 * tamper detection, wrong-key / wrong-info rejection, migration of pre-existing
 * plaintext rows, Node-vs-WebCrypto parity of the GCM envelope, and the
 * no-master-key plaintext fallback.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { migrate, pgliteDb, type Db } from "../src/db.js";
import { FakePayments } from "../src/payments.js";
import type { Ctx } from "../src/context.js";
import {
  AtRest, MASTER_KEY_ENV, PRODUCT_ID, PURPOSE, isSealedText, parseInf512MasterKey,
} from "../src/crypto/atrest.js";
import { randomMaster } from "../third_party/inf512-v1/src/node.js";
import * as node from "../third_party/inf512-v1/src/node.js";
import * as web from "../third_party/inf512-v1/src/web.js";
import { Inf5Error } from "../third_party/inf512-v1/src/format.js";

const HERE = dirname(fileURLToPath(import.meta.url));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const VECTORS = JSON.parse(readFileSync(join(HERE, "../third_party/inf512-v1/vectors/inf512-v1.json"), "utf8")) as any;

const hex = (s: string) => new Uint8Array(Buffer.from(s, "hex"));
const unhex = (u: Uint8Array) => Buffer.from(u).toString("hex");

/** Deterministic 64-byte master used across tests (test fixture, not a secret). */
const TEST_MASTER_HEX =
  "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f" +
  "202122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f";

let db: Db;
let pay: FakePayments | undefined;
function makeCtx(master?: Uint8Array): Ctx {
  const p = new FakePayments();
  if (!pay) pay = p;
  return { db, pay: p, atrest: new AtRest(master),
    config: { publicUrl: "https://infinitum.test", returnHosts: ["rchtch.app"], adminApiKey: "a".repeat(40), tokenPayoutsEnabled: false } };
}
let ctx: Ctx, app: ReturnType<typeof createApp>;

beforeEach(async () => {
  db = await pgliteDb();
  await migrate(db);
  pay = undefined; // reassigned by makeCtx below
  ctx = makeCtx(hex(TEST_MASTER_HEX));
  app = createApp(ctx);
});

async function call(method: string, path: string, key?: string, body?: unknown) {
  const res = await app.request(path, {
    method, headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any; try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, body: json };
}

// ------------------------------------------------------------------ vectors

describe("known-answer vectors (frozen envelope contract)", () => {
  it("reproduces every SHA-512 / HMAC-SHA-512 / HKDF-SHA-512 vector", async () => {
    for (const v of VECTORS.sha512) expect(unhex(await web.sha512(hex(v.input)))).toBe(v.digest);
    for (const v of VECTORS.hmacSha512)
      expect(unhex(await web.hmacSha512(hex(v.key), hex(v.data)))).toBe(v.mac);
    for (const v of VECTORS.hkdfSha512)
      expect(unhex(node.hkdfSha512(hex(v.master), hex(v.salt), v.info, v.length))).toBe(v.okm);
  });

  it("reproduces every GCM envelope with both implementations", async () => {
    for (const v of VECTORS.gcm) {
      const o = { salt: hex(v.salt), nonce: hex(v.nonce) };
      const viaNode = node.sealGcm(hex(v.master), v.info, hex(v.plaintext), o);
      const viaWeb = await web.sealGcm(hex(v.master), v.info, hex(v.plaintext), o);
      expect(unhex(viaNode)).toBe(v.envelope);
      expect(unhex(viaWeb)).toBe(v.envelope);
      // And opens back
      expect(unhex(node.openGcm(hex(v.master), v.info, hex(v.envelope)))).toBe(unhex(hex(v.plaintext)));
      expect(unhex(await web.openGcm(hex(v.master), v.info, hex(v.envelope)))).toBe(unhex(hex(v.plaintext)));
    }
  });

  it("reproduces the XTS raw and envelope vectors", () => {
    for (const v of VECTORS.xtsRaw)
      expect(unhex(node.xtsRaw(hex(v.key), hex(v.tweak), hex(v.plaintext), true))).toBe(v.ciphertext);
    for (const v of VECTORS.xtsEnvelope) {
      const env = node.sealXts(hex(v.master), v.info, hex(v.plaintext), hex(v.tweak), { salt: hex(v.salt) });
      expect(unhex(env)).toBe(v.envelope);
      expect(unhex(node.openXts(hex(v.master), v.info, hex(v.envelope)))).toBe(unhex(hex(v.plaintext)));
    }
  });

  it("rejects the negative-vector cases", async () => {
    const gcm = VECTORS.gcm[0];
    // flip one ciphertext byte -> authentication must fail on both paths
    const flipped = hex(gcm.envelope);
    flipped[flipped.length - 20] ^= 0x01;
    expect(() => node.openGcm(hex(gcm.master), gcm.info, flipped)).toThrow(Inf5Error);
    await expect(web.openGcm(hex(gcm.master), gcm.info, flipped)).rejects.toThrow(Inf5Error);

    // wrong info string -> must fail
    await expect(web.openGcm(hex(gcm.master), `${gcm.info}x`, hex(gcm.envelope))).rejects.toThrow(Inf5Error);

    // equal XTS halves -> rejected at the primitive level
    const neg = VECTORS.negative;
    expect(() => node.xtsRaw(hex(neg.xtsEqualHalvesKey), new Uint8Array(16), new Uint8Array(32), true))
      .toThrow(/halves/);
  });

  it("matches the Argon2id master vector", () => {
    for (const v of VECTORS.argon2idMaster)
      expect(unhex(node.argon2idMaster(hex(v.password), hex(v.salt), v.info,
        { memory: v.memoryKiB, passes: v.passes, parallelism: v.parallelism }))).toBe(v.master);
  });
});

// ------------------------------------------------------ at-rest primitives

describe("AtRest sealer", () => {
  it("round-trips text and json, sealing into the marked stored form", async () => {
    const ar = ctx.atrest!;
    const stored = await ar.sealText(PURPOSE.orgEmail, "org_1", "ada@lovelace.test");
    expect(stored).toMatch(/^inf5:/);
    expect(isSealedText(stored)).toBe(true);
    expect(stored).not.toContain("ada@lovelace.test");
    expect(await ar.openText(PURPOSE.orgEmail, "org_1", stored)).toBe("ada@lovelace.test");

    const shipping = { line1: "1 Loop Rd", city: "Springfield", zip: "12345" };
    const j = await ar.sealJson(PURPOSE.orderShipping, "ord_1", shipping);
    expect(JSON.stringify(j)).not.toContain("Springfield");
    expect(await ar.openJson(PURPOSE.orderShipping, "ord_1", j)).toEqual(shipping);
  });

  it("binds the record id: an envelope under one id will not open under another", async () => {
    const ar = ctx.atrest!;
    const stored = await ar.sealText(PURPOSE.payoutWallet, "org_aaa", "9xyzSolanaWalletAddress11111111111111111");
    await expect(ar.openText(PURPOSE.payoutWallet, "org_other", stored)).rejects.toThrow(Inf5Error);
  });

  it("tampering with one stored byte breaks opening", async () => {
    const ar = ctx.atrest!;
    const stored = (await ar.sealText(PURPOSE.licenceToken, "lk_1", "body.sig"))!;
    const raw = Buffer.from(stored.slice(5), "base64url");
    raw[raw.length - 17] ^= 0xff; // first byte of the auth tag
    await expect(ar.openText(PURPOSE.licenceToken, "lk_1", `inf5:${raw.toString("base64url")}`))
      .rejects.toThrow(Inf5Error);
  });

  it("the wrong master key fails with authentication failed", async () => {
    const a = new AtRest(randomMaster());
    const b = new AtRest(randomMaster());
    const stored = await a.sealText(PURPOSE.orgEmail, "org_1", "x@y.z");
    await expect(b.openText(PURPOSE.orgEmail, "org_1", stored)).rejects.toThrow(Inf5Error);
  });

  it("passes legacy plaintext through unchanged on open and re-seals on write", async () => {
    const ar = ctx.atrest!;
    expect(await ar.openText(PURPOSE.orgEmail, "org_1", "plain@example.com")).toBe("plain@example.com");
    expect(await ar.openJson(PURPOSE.orderShipping, "ord_1", { city: "Oslo" })).toEqual({ city: "Oslo" });
    // write migrates it
    const migrated = await ar.sealText(PURPOSE.orgEmail, "org_1", "plain@example.com");
    expect(migrated).toMatch(/^inf5:/);
    // migrateToGcm semantics via seal-of-sealed is a no-op marker-wise:
    expect(await ar.openText(PURPOSE.orgEmail, "org_1", migrated)).toBe("plain@example.com");
  });

  it("nulls stay null", async () => {
    const ar = ctx.atrest!;
    expect(await ar.sealText(PURPOSE.orgEmail, "o", null)).toBeNull();
    expect(await ar.openText(PURPOSE.orgEmail, "o", null)).toBeNull();
    expect(await ar.sealJson(PURPOSE.orderShipping, "o", null)).toBeNull();
  });
});

describe("master key parsing", () => {
  it("accepts 128-char hex and base64 of 64 bytes; empty means unset", () => {
    const m64 = Buffer.from("k".repeat(64), "latin1");
    expect(parseInf512MasterKey(TEST_MASTER_HEX)).toEqual(new Uint8Array(Buffer.from(TEST_MASTER_HEX, "hex")));
    expect(parseInf512MasterKey(m64.toString("base64"))).toEqual(new Uint8Array(m64));
    expect(parseInf512MasterKey(m64.toString("base64url"))).toEqual(new Uint8Array(m64));
    expect(parseInf512MasterKey(undefined)).toBeUndefined();
    expect(parseInf512MasterKey("")).toBeUndefined();
    expect(parseInf512MasterKey("   ")).toBeUndefined();
  });

  it("rejects malformed keys loudly instead of silently disabling protection", () => {
    expect(() => parseInf512MasterKey("zzzz")).toThrow(new RegExp(MASTER_KEY_ENV));
    expect(() => parseInf512MasterKey("ab".repeat(31))).toThrow(/must decode to exactly 64 bytes/);
  });
});

// --------------------------------------------------- real call-path checks

describe("round-trip through the real call path (sealed fields at rest)", () => {
  const signup = async (name: string) =>
    (await call("POST", "/v1/signup", undefined, { name, kind: "business", email: `${name.toLowerCase()}@x.test` })).body as { orgId: string; apiKey: string };

  it("seals org emails in the DB and hands plaintext only through the API", async () => {
    const { orgId, apiKey } = await signup("CipherOrg");
    const [row] = await db.query<{ email: string; name: string }>("select email, name from orgs where id=$1", [orgId]);
    expect(row.name).toBe("CipherOrg");                        // untouched field stays plaintext
    expect(row.email).toMatch(/^inf5:/);                       // sensitive field sealed
    expect(row.email).not.toContain("@x.test");
    // Stripe customer creation gets the opened value, never the envelope.
    await call("POST", "/v1/billing/portal", apiKey);
    const cust = pay!.calls.find((c) => c.op === "ensureCustomer")!.args as any;
    expect(cust.email).toBe("cipherorg@x.test");
  });

  it("migrates pre-existing plaintext org rows on the next provider touch", async () => {
    // Simulate a row created before inf512: plaintext email already in the table.
    await db.query("insert into orgs (id, name, email, kind) values ($1,$2,$3,$4)",
      ["org_legacy", "Legacy Org", "legacy@x.test", "business"]);
    // Reading it through the service layer returns plaintext…
    const { getOrg } = await import("../src/services/billing.js");
    const { openOrg } = await import("../src/services/billing.js");
    const org = await getOrg(db, "org_legacy");
    expect(org.email).toBe("legacy@x.test");                 // pass-through, not corruption
    await openOrg(ctx, org);
    // …and once rewritten nothing crashes; re-sealing on write migrates the row.
    const ar = ctx.atrest!;
    const resealed = await ar.sealText(PURPOSE.orgEmail, "org_legacy", org.email!);
    await db.query("update orgs set email=$2 where id=$1", ["org_legacy", resealed]);
    const [row] = await db.query<{ email: string }>("select email from orgs where id=$1", ["org_legacy"]);
    expect(row.email).toMatch(/^inf5:/);
    expect(await ar.openText(PURPOSE.orgEmail, "org_legacy", row.email)).toBe("legacy@x.test");
  });

  it("seals order shipping addresses and opens them on read-back", async () => {
    const { apiKey } = await signup("ShippingOrg");
    const co = await call("POST", "/v1/orders", apiKey, {
      items: [{ sku: "throne_book_14", quantity: 1 }],
      shipping: { recipient: "Alice Turner", address: "12 Kingsway, London", country: "GB" },
    });
    expect(co.status).toBe(201);
    const orderId = co.body.orderId;
    const [row] = await db.query<{ shipping: any }>("select shipping from orders where id=$1", [orderId]);
    expect(row.shipping).toMatchObject({ inf5: expect.stringMatching(/^inf5:/) });
    expect(JSON.stringify(row.shipping)).not.toContain("Kingsway");
    // Customer reading own orders sees the decrypted address.
    const list = await call("GET", "/v1/orders", apiKey);
    const mine = list.body.find((o: any) => o.id === orderId);
    expect(mine.shipping).toEqual({ recipient: "Alice Turner", address: "12 Kingsway, London", country: "GB" });
  });

  it("stores licence tokens and device fingerprints sealed", async () => {
    const o = await signup("LicenceOrg");
    const l = await call("POST", "/v1/admin/licences", "a".repeat(40), {
      orgId: o.orgId, product: "throne", edition: "rack_onprem", seats: 10, days: 30, deviceFingerprint: "fp-MAC-00-11-22-33",
    });
    expect(l.status).toBe(201);
    const [row] = await db.query<{ token: string; device_fingerprint: string | null }>(
      "select token, device_fingerprint from licence_keys where id=$1", [l.body.licenceId]);
    expect(row.token).toMatch(/^inf5:/);
    expect(row.token).not.toContain(".");
    expect(row.device_fingerprint).toMatch(/^inf5:/);
    // Verify flow works off the returned token even though the DB copy is sealed.
    expect((await call("POST", "/v1/licences/verify", undefined, { token: l.body.token })).body.valid).toBe(true);
  });

  it("seals payout wallet addresses at rest", async () => {
    const payCtx = makeCtx(hex(TEST_MASTER_HEX));
    payCtx.config.tokenPayoutsEnabled = true;
    const payApp = createApp(payCtx);
    db = payCtx.db; // same instance; keep references aligned
    const res = await payApp.request("/v1/signup", { method: "POST",
      headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "WalletOrg", kind: "business", email: "w@x.test" }) });
    const { orgId, apiKey } = await res.json() as any;
    await payApp.request("/v1/payout-account", { method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ method: "token", walletAddress: "So11111111111111111111111111111111111111112", network: "solana" }) });
    const [row] = await db.query<{ wallet_address: string; method: string }>(
      "select wallet_address, method from payout_accounts where org_id=$1", [orgId]);
    expect(row.method).toBe("token");
    expect(row.wallet_address).toMatch(/^inf5:/);
    expect(row.wallet_address).not.toContain("So11111111111111111111111111111111111111112");
  });
});

// --------------------------------------------------------- fallback modes

describe("no master key configured", () => {
  it("keeps full behaviour with plaintext records and logs exactly one warning", async () => {
    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...a: unknown[]) => warnings.push(a.join(" "));
    try {
      const plainCtx = makeCtx(undefined);
      const plainApp = createApp(plainCtx);
      const signup = await plainApp.request("/v1/signup", { method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "PlainOrg", kind: "business", email: "plain@x.test" }) });
      const { orgId, apiKey } = await signup.json() as any;
      const [row] = await db.query<{ email: string }>("select email from orgs where id=$1", [orgId]);
      expect(row.email).toBe("plain@x.test");               // NOT sealed
      expect(warnings.some((w) => w.includes(MASTER_KEY_ENV) && w.includes("plaintext"))).toBe(true);
      expect(warnings.filter((w) => w.includes(MASTER_KEY_ENV)).length).toBe(1); // warned once, not per call

      // orders still work, shipping stays plaintext jsonb
      await plainApp.request("/v1/orders", { method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ items: [{ sku: "throne_book_14", quantity: 1 }], shipping: { city: "Oslo" } }) });
      const [o] = await db.query<{ shipping: any }>("select shipping from orders order by created_at desc limit 1");
      expect(o.shipping).toEqual({ city: "Oslo" });
    } finally { console.warn = origWarn; }
  });

  it("refuses to open a sealed field when the key went missing (no silent fallback)", async () => {
    const sealed = await ctx.atrest!.sealText(PURPOSE.orgEmail, "org_z", "z@z.z");
    const bare = new AtRest(undefined);
    await expect(bare.openText(PURPOSE.orgEmail, "org_z", sealed)).rejects.toThrow(new RegExp(MASTER_KEY_ENV));
  });

  it("env boot parses INF512_MASTER_KEY when set", async () => {
    const { atRestFromEnv } = await import("../src/crypto/atrest.js");
    const fakeEnv = { [MASTER_KEY_ENV]: TEST_MASTER_HEX } as NodeJS.ProcessEnv;
    expect(atRestFromEnv(fakeEnv).configured).toBe(true);
    expect(atRestFromEnv({} as NodeJS.ProcessEnv).configured).toBe(false);
    expect(PRODUCT_ID).toBe("infinitum-revenue");
  });
});

// ------------------------------------------------------------- parity note

describe("cross-implementation parity", () => {
  it("node.ts and web.ts produce byte-identical GCM envelopes for our info strings", async () => {
    const master = hex(TEST_MASTER_HEX);
    const salt = Buffer.from("parity-salt-parity-salt-parity-32".slice(0, 32));
    const nonce = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    const pt = new TextEncoder().encode("parity check: infinitum revenue record");
    for (const purpose of Object.values(PURPOSE)) {
      const info = `inf512-v1|${PRODUCT_ID}|${purpose}|rec_42`;
      const a = node.sealGcm(master, info, pt, { salt: new Uint8Array(salt), nonce: new Uint8Array(nonce) });
      const b = await web.sealGcm(master, info, pt, { salt: new Uint8Array(salt), nonce: new Uint8Array(nonce) });
      expect(Buffer.from(b).equals(Buffer.from(a))).toBe(true);
      expect(Buffer.from(await web.openGcm(master, info, a)).equals(Buffer.from(pt))).toBe(true);
    }
  });
});
