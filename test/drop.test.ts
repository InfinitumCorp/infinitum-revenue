import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { migrate, pgliteDb, type Db } from "../src/db.js";
import { FakePayments } from "../src/payments.js";
import type { Ctx } from "../src/context.js";
import { base58Decode, dropProofMessage, isSolanaAddress, MAX_NEW_PER_IP_PER_DAY, PICKS_UPDATE_COOLDOWN_SECONDS, PROOF_MAX_AGE_SECONDS, register } from "../src/services/drop.js";

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function b58(bytes: Uint8Array) {
  let n = BigInt("0x" + (Buffer.from(bytes).toString("hex") || "0")), s = "";
  while (n > 0n) { s = B58[Number(n % 58n)] + s; n /= 58n; }
  for (const b of bytes) { if (b === 0) s = "1" + s; else break; }
  return s;
}
const wallet = () => b58(randomBytes(32));

let db: Db, ctx: Ctx, app: ReturnType<typeof createApp>;
beforeEach(async () => {
  db = await pgliteDb();
  await migrate(db);
  ctx = { db, pay: new FakePayments(), config: { publicUrl: "https://infinitum.test", returnHosts: ["infinitumcorporation.ai"], adminApiKey: "a".repeat(40), tokenPayoutsEnabled: false } };
  app = createApp(ctx);
});

async function call(method: string, path: string, body?: unknown, ip = "203.0.113.7") {
  const res = await app.request(path, { method, headers: { "content-type": "application/json", "cf-connecting-ip": ip },
    body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json() as any };
}

describe("Solana address check", () => {
  it("accepts 32-byte base58 keys and rejects everything else", () => {
    expect(isSolanaAddress("11111111111111111111111111111111")).toBe(true);
    expect(isSolanaAddress("So11111111111111111111111111111111111111112")).toBe(true);
    expect(isSolanaAddress(wallet())).toBe(true);
    expect(isSolanaAddress("0x7a3F9c0000000000000000000000000000c41E")).toBe(false);
    expect(isSolanaAddress("So1111111111111111111111111111111111111111")).toBe(false); // 31 bytes
    expect(isSolanaAddress("O0Il" + "1".repeat(30))).toBe(false);
  });
});

describe("Genesis Drop", () => {
  it("publishes the drop with tiers, Solana-only tokens and a live count", async () => {
    const s = await call("GET", "/v1/drop");
    expect(s.status).toBe(200);
    expect(s.body).toMatchObject({ network: "solana", dropAt: "2027-01-01T00:00:00Z", registered: 0 });
    expect(s.body.tokens).toHaveLength(10);
    expect(s.body.tiers.map((t: any) => t.taken)).toEqual([0, 0, 0]);
  });

  it("numbers wallets in order and keeps a wallet's place when it updates its picks", async () => {
    const a = wallet(), b = wallet();
    const r1 = await call("POST", "/v1/drop/registrations", { wallet: a, picks: ["FIRM", "HRVST"] });
    expect(r1.status).toBe(201);
    expect(r1.body).toMatchObject({ position: 1, tier: { id: "genesis", multiplier: 3 }, created: true });
    const r2 = await call("POST", "/v1/drop/registrations", { wallet: b, picks: ["VEIL"] }, "198.51.100.1");
    expect(r2.body.position).toBe(2);

    const again = await call("POST", "/v1/drop/registrations", { wallet: a, picks: ["FAB"] });
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ position: 1, picks: ["FAB"], created: false });

    expect((await call("GET", `/v1/drop/wallets/${b}`)).body.position).toBe(2);
    expect((await call("GET", "/v1/drop")).body.tiers[0].taken).toBe(2);
  });

  it("treats a wallet registered by a concurrent request as an update", async () => {
    const w = wallet();
    let raced = false;
    const wrapper: Db = {
      query: async (q, p = []) => {
        if (!raced && q.startsWith("insert into drop_registrations")) {
          raced = true;
          await db.query("insert into drop_registrations (wallet, picks) values ($1,$2)", [w, ["FIRM"]]);
        }
        return db.query(q, p);
      },
      tx: (fn) => db.tx(fn),
      exec: (q) => db.exec(q),
    };
    const r = await register({ ...ctx, db: wrapper }, { wallet: w, picks: ["VEIL"] });
    expect(r).toMatchObject({ created: false, picks: ["VEIL"] });
    expect((await db.query<{ n: number }>("select count(*)::int as n from drop_registrations where wallet=$1", [w]))[0].n).toBe(1);
  });

  it("rejects non-Solana addresses, unknown tokens and unregistered lookups", async () => {
    expect((await call("POST", "/v1/drop/registrations", { wallet: "0x7a3F9c0000000000000000000000000000c41E", picks: ["FIRM"] })).body.error.code)
      .toMatch(/invalid_(wallet|request)/);
    expect((await call("POST", "/v1/drop/registrations", { wallet: wallet(), picks: ["DOGE"] })).status).toBe(400);
    expect((await call("POST", "/v1/drop/registrations", { wallet: wallet(), picks: [] })).status).toBe(400);
    expect((await call("GET", `/v1/drop/wallets/${wallet()}`)).status).toBe(404);
  });

  it("caps new wallets per connection per day", async () => {
    for (let i = 0; i < MAX_NEW_PER_IP_PER_DAY; i++)
      expect((await call("POST", "/v1/drop/registrations", { wallet: wallet(), picks: ["FIRM"] })).status).toBe(201);
    const over = await call("POST", "/v1/drop/registrations", { wallet: wallet(), picks: ["FIRM"] });
    expect(over.status).toBe(429);
    expect((await call("POST", "/v1/drop/registrations", { wallet: wallet(), picks: ["FIRM"] }, "192.0.2.50")).status).toBe(201);
  });

  it("throttles picks changes per wallet but lets identical re-sends through", async () => {
    const w = wallet();
    expect((await call("POST", "/v1/drop/registrations", { wallet: w, picks: ["FIRM"] })).status).toBe(201);
    // First change after registering is free.
    const first = await call("POST", "/v1/drop/registrations", { wallet: w, picks: ["VEIL"] });
    expect(first.status).toBe(200);
    expect(first.body.picks).toEqual(["VEIL"]);
    // A second change inside the cooldown is refused and the picks stay put.
    const second = await call("POST", "/v1/drop/registrations", { wallet: w, picks: ["FAB"] });
    expect(second.status).toBe(429);
    expect(second.body.error.code).toBe("too_many_updates");
    expect((await call("GET", `/v1/drop/wallets/${w}`)).body.picks).toEqual(["VEIL"]);
    // Re-sending the current picks is a no-op, not a throttled write.
    const [{ updated_at: before }] = await db.query<{ updated_at: string }>("select updated_at::text from drop_registrations where wallet=$1", [w]);
    const same = await call("POST", "/v1/drop/registrations", { wallet: w, picks: ["VEIL"] });
    expect(same.status).toBe(200);
    expect(same.body).toMatchObject({ picks: ["VEIL"], created: false, position: 1 });
    const [{ updated_at: after }] = await db.query<{ updated_at: string }>("select updated_at::text from drop_registrations where wallet=$1", [w]);
    expect(after).toBe(before);
    // Once the cooldown has passed, the wallet can change again.
    await db.query(`update drop_registrations set updated_at = now() - make_interval(secs => $2::int) where wallet=$1`, [w, PICKS_UPDATE_COOLDOWN_SECONDS + 1]);
    const later = await call("POST", "/v1/drop/registrations", { wallet: w, picks: ["FAB", "CMLS"] });
    expect(later.status).toBe(200);
    expect(later.body.picks).toEqual(["FAB", "CMLS"]);
  });

  it("closes at the snapshot", async () => {
    await expect(register(ctx, { wallet: wallet(), picks: ["FIRM"], now: new Date("2026-12-31T23:00:00Z") }))
      .rejects.toMatchObject({ status: 409, code: "drop_closed" });
  });

  it("allows CORS from infinitumcorporation.ai", async () => {
    const res = await app.request("/v1/drop", { headers: { origin: "https://infinitumcorporation.ai" } });
    expect(res.headers.get("access-control-allow-origin")).toBe("https://infinitumcorporation.ai");
  });
});

/** A real ed25519 Solana-style keypair: base58 address plus a signer for drop proofs. */
function keypair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  const address = b58(raw);
  const prove = (picks: string[], issuedAt = new Date().toISOString()) =>
    ({ issuedAt, signature: b58(sign(null, Buffer.from(dropProofMessage(address, picks, issuedAt)), privateKey)) });
  return { address, prove };
}

describe("wallet-owner signatures", () => {
  it("round-trips base58 including leading zero bytes", () => {
    const bytes = Uint8Array.from([0, 0, 7, 255, 1]);
    expect([...base58Decode(b58(bytes))!]).toEqual([...bytes]);
    expect(base58Decode("0OIl")).toBeNull();
  });

  it("signs the picks independent of order", () => {
    expect(dropProofMessage("W", ["VEIL", "FIRM", "VEIL"], "t")).toBe("Infinitum Genesis Drop\nWallet: W\nPicks: FIRM,VEIL\nIssued: t");
  });

  it("locks a wallet registered with a valid signature against unsigned changes", async () => {
    const k = keypair();
    const r = await call("POST", "/v1/drop/registrations", { wallet: k.address, picks: ["FIRM", "VEIL"], ...k.prove(["VEIL", "FIRM"]) });
    expect(r.status).toBe(201);
    expect(r.body.ownerVerified).toBe(true);

    const hijack = await call("POST", "/v1/drop/registrations", { wallet: k.address, picks: ["FAB"] }, "198.51.100.9");
    expect(hijack.status).toBe(403);
    expect(hijack.body.error.code).toBe("signature_required");
    expect((await call("GET", `/v1/drop/wallets/${k.address}`)).body.picks.sort()).toEqual(["FIRM", "VEIL"]);

    const own = await call("POST", "/v1/drop/registrations", { wallet: k.address, picks: ["FAB"], ...k.prove(["FAB"]) });
    expect(own.status).toBe(200);
    expect(own.body.picks).toEqual(["FAB"]);
  });

  it("rejects a wrong, stale or partial signature without writing", async () => {
    const k = keypair(), other = keypair();
    // Signed by a different key.
    let r = await call("POST", "/v1/drop/registrations", { wallet: k.address, picks: ["FIRM"], ...other.prove(["FIRM"]) });
    expect(r.status).toBe(401);
    expect(r.body.error.code).toBe("bad_signature");
    // Signature over different picks than the ones sent.
    r = await call("POST", "/v1/drop/registrations", { wallet: k.address, picks: ["FIRM"], ...k.prove(["VEIL"]) });
    expect(r.status).toBe(401);
    // Too old.
    const old = new Date(Date.now() - (PROOF_MAX_AGE_SECONDS + 60) * 1000).toISOString();
    r = await call("POST", "/v1/drop/registrations", { wallet: k.address, picks: ["FIRM"], ...k.prove(["FIRM"], old) });
    expect(r.status).toBe(401);
    expect(r.body.error.code).toBe("stale_signature");
    // Garbage signature of the right length class.
    r = await call("POST", "/v1/drop/registrations", { wallet: k.address, picks: ["FIRM"], issuedAt: new Date().toISOString(), signature: "1".repeat(88) });
    expect(r.status).toBe(401);
    // Only one half of the proof.
    r = await call("POST", "/v1/drop/registrations", { wallet: k.address, picks: ["FIRM"], issuedAt: new Date().toISOString() });
    expect(r.status).toBe(400);
    expect((await call("GET", `/v1/drop/wallets/${k.address}`)).status).toBe(404);
  });

  it("lets the owner take back a wallet someone else registered, even inside the cooldown, keeping its place", async () => {
    const k = keypair();
    const first = await call("POST", "/v1/drop/registrations", { wallet: k.address, picks: ["FAB"] }, "198.51.100.9");
    expect(first.body.ownerVerified).toBe(false);
    expect((await call("POST", "/v1/drop/registrations", { wallet: k.address, picks: ["SCLV"] }, "198.51.100.9")).status).toBe(200);
    // Unsigned changes are now in the cooldown; a signed claim is not.
    expect((await call("POST", "/v1/drop/registrations", { wallet: k.address, picks: ["HRVST"] }, "198.51.100.9")).status).toBe(429);
    const claim = await call("POST", "/v1/drop/registrations", { wallet: k.address, picks: ["FIRM"], ...k.prove(["FIRM"]) });
    expect(claim.status).toBe(200);
    expect(claim.body).toMatchObject({ picks: ["FIRM"], ownerVerified: true, position: first.body.position });
    // Further signed changes (with a fresh, later proof) are throttled like any other.
    const later = new Date(Date.now() + 1000).toISOString();
    expect((await call("POST", "/v1/drop/registrations", { wallet: k.address, picks: ["VEIL"], ...k.prove(["VEIL"], later) })).status).toBe(429);
  });

  it("claims a wallet whose picks already match by signing them", async () => {
    const k = keypair();
    await call("POST", "/v1/drop/registrations", { wallet: k.address, picks: ["FIRM"] });
    const r = await call("POST", "/v1/drop/registrations", { wallet: k.address, picks: ["FIRM"], ...k.prove(["FIRM"]) });
    expect(r.body.ownerVerified).toBe(true);
    expect((await call("POST", "/v1/drop/registrations", { wallet: k.address, picks: ["VEIL"] })).status).toBe(403);
  });

  it("refuses to replay a signed request, so old picks can't be restored", async () => {
    const k = keypair();
    const t0 = Date.now();
    const at = (s: number) => new Date(t0 + s * 1000).toISOString();
    const oldProof = { wallet: k.address, picks: ["FIRM"], ...k.prove(["FIRM"], at(0)) };
    expect((await call("POST", "/v1/drop/registrations", oldProof)).status).toBe(201);
    // Exactly the same request again: rejected, even though nothing would change.
    let r = await call("POST", "/v1/drop/registrations", oldProof, "198.51.100.9");
    expect(r.status).toBe(401);
    expect(r.body.error.code).toBe("replayed_signature");

    // Owner moves to VEIL (first change after registering is free).
    expect((await call("POST", "/v1/drop/registrations", { wallet: k.address, picks: ["VEIL"], ...k.prove(["VEIL"], at(1)) })).status).toBe(200);
    // Someone resends the captured FIRM proof to roll the picks back.
    r = await call("POST", "/v1/drop/registrations", oldProof, "198.51.100.9");
    expect(r.status).toBe(401);
    expect(r.body.error.code).toBe("replayed_signature");
    // A different valid proof signed earlier than the newest accepted one is also refused.
    r = await call("POST", "/v1/drop/registrations", { wallet: k.address, picks: ["FAB"], ...k.prove(["FAB"], at(0.5)) });
    expect(r.body.error.code).toBe("replayed_signature");
    expect((await call("GET", `/v1/drop/wallets/${k.address}`)).body.picks).toEqual(["VEIL"]);
  });

  it("consumes a proof used to claim a wallet with matching picks", async () => {
    const k = keypair();
    await call("POST", "/v1/drop/registrations", { wallet: k.address, picks: ["FIRM"] });
    const claim = { wallet: k.address, picks: ["FIRM"], ...k.prove(["FIRM"]) };
    expect((await call("POST", "/v1/drop/registrations", claim)).body.ownerVerified).toBe(true);
    const again = await call("POST", "/v1/drop/registrations", claim);
    expect(again.status).toBe(401);
    expect(again.body.error.code).toBe("replayed_signature");
  });
});
