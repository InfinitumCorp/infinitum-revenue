import { ipBucket } from "../ip-bucket.js";
import { createHmac } from "node:crypto";
import { fail, type Ctx } from "../context.js";
import type { Db } from "../db.js";

/**
 * Genesis Drop: every public Infinitum token goes live on Solana at 00:00 UTC on
 * 1 January 2027. Early viewers register a Solana address; their place in line
 * sets their tier. Pool sizes and multipliers are drafts until final terms.
 */
export const DROP = {
  network: "solana",
  dropAt: "2027-01-01T00:00:00Z",
  snapshotAt: "2026-12-31T23:00:00Z",
  claimClosesAt: "2027-03-31T23:59:59Z",
  tiers: [
    { id: "genesis", name: "Genesis", from: 1, to: 1000, multiplier: 3 },
    { id: "vanguard", name: "Vanguard", from: 1001, to: 10000, multiplier: 2 },
    { id: "wave", name: "Wave", from: 10001, to: null, multiplier: 1 },
  ],
  tokens: [
    { ticker: "FIRM", product: "$Firmament Network™" },
    { ticker: "VEIL", product: "VEIL</>™" },
    { ticker: "CMLS", product: "Cumulus://Cloud™" },
    { ticker: "SCLV", product: "SCALVS.ai™" },
    { ticker: "ARCT", product: ":\\ARCHITECT\\™" },
    { ticker: "HRVST", product: "[HRVST]™" },
    { ticker: "EIDT", product: "ei·det·ic™" },
    { ticker: "SPCTR", product: "+SPCTR™" },
    { ticker: "MTRN", product: "METATRON¹⁰⁰™" },
    { ticker: "FAB", product: "FabriC++™" },
  ],
} as const;

export const TICKERS = DROP.tokens.map((t) => t.ticker) as unknown as [string, ...string[]];

/** New registrations allowed per client IP in a rolling 24 hours. */
export const MAX_NEW_PER_IP_PER_DAY = 5;

/**
 * Minimum seconds between two picks changes for one wallet. The first change
 * after registering is always allowed; re-sending the same picks is a no-op and
 * never throttled. Stops the public endpoint being used to hammer writes on a
 * single row (the endpoint is unauthenticated).
 */
export const PICKS_UPDATE_COOLDOWN_SECONDS = 60;

const samePicks = (a: string[], b: string[]) => a.length === b.length && [...a].sort().join(",") === [...b].sort().join(",");

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** Decodes base58 (Bitcoin/Solana alphabet); null on any character outside it. */
export function base58Decode(s: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[1-9A-HJ-NP-Za-km-z]*$/.test(s)) return null;
  let n = 0n;
  for (const ch of s) n = n * 58n + BigInt(B58.indexOf(ch));
  const body: number[] = [];
  for (let x = n; x > 0n; x >>= 8n) body.unshift(Number(x & 0xffn));
  let zeros = 0;
  for (const ch of s) { if (ch === "1") zeros++; else break; }
  return Uint8Array.from([...new Array(zeros).fill(0), ...body]);
}

/** True when `s` is base58 that decodes to exactly 32 bytes (a Solana public key). */
export function isSolanaAddress(s: string): boolean {
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s)) return false;
  return base58Decode(s)?.length === 32;
}

/** How far `issuedAt` in a signed picks message may be from server time. */
export const PROOF_MAX_AGE_SECONDS = 600;

/**
 * The exact text a wallet signs (Solana `signMessage`, UTF-8) to prove it owns
 * the address. Picks are sorted so the order the user clicked them in does not matter.
 */
export function dropProofMessage(wallet: string, picks: string[], issuedAt: string): string {
  return ["Infinitum Genesis Drop", `Wallet: ${wallet}`, `Picks: ${[...new Set(picks)].sort().join(",")}`, `Issued: ${issuedAt}`].join("\n");
}

/**
 * Checks an ed25519 signature (base58, 64 bytes) by `wallet` over
 * dropProofMessage(). Fails with 401 when it is stale, malformed or wrong.
 */
export async function verifyDropProof(wallet: string, picks: string[], proof: { signature: string; issuedAt: string }, now: Date): Promise<void> {
  const issued = Date.parse(proof.issuedAt);
  if (!Number.isFinite(issued) || Math.abs(now.getTime() - issued) > PROOF_MAX_AGE_SECONDS * 1000)
    fail(401, "stale_signature", "The signed message is too old or its time is wrong. Sign again.");
  const sig = base58Decode(proof.signature);
  const key = base58Decode(wallet);
  let ok = false;
  if (sig?.length === 64 && key?.length === 32) {
    try {
      const pub = await crypto.subtle.importKey("raw", key, { name: "Ed25519" }, false, ["verify"]);
      ok = await crypto.subtle.verify({ name: "Ed25519" }, pub, sig, new TextEncoder().encode(dropProofMessage(wallet, picks, proof.issuedAt)));
    } catch { ok = false; }
  }
  if (!ok) fail(401, "bad_signature", "The signature doesn't match this wallet and picks.");
}

export function tierFor(position: number) {
  return DROP.tiers.find((t) => position >= t.from && (t.to === null || position <= t.to)) ?? DROP.tiers[DROP.tiers.length - 1];
}

async function count(db: Db): Promise<number> {
  const [r] = await db.query<{ n: string }>("select count(*)::text as n from drop_registrations");
  return Number(r?.n ?? 0);
}

/** Public summary: dates, tiers with how many spots are taken, tokens, total registered. */
export async function dropStatus(db: Db, now = new Date()) {
  const registered = await count(db);
  return {
    ...DROP,
    open: now < new Date(DROP.snapshotAt),
    registered,
    tiers: DROP.tiers.map((t) => ({
      ...t,
      taken: t.to === null ? Math.max(0, registered - t.from + 1) : Math.max(0, Math.min(t.to, registered) - t.from + 1),
    })),
  };
}

async function entry(db: Db, wallet: string) {
  const [row] = await db.query<{ wallet: string; picks: string[]; created_at: string; position: string; owner_verified_at: string | null }>(
    `select r.wallet, r.picks, r.created_at, r.owner_verified_at,
       (select count(*) from drop_registrations x where x.seq <= r.seq)::text as position
     from drop_registrations r where r.wallet = $1`, [wallet]);
  if (!row) return null;
  const position = Number(row.position);
  const tier = tierFor(position);
  return { wallet: row.wallet, picks: row.picks, position, tier: { id: tier.id, name: tier.name, multiplier: tier.multiplier }, registeredAt: row.created_at, ownerVerified: row.owner_verified_at !== null };
}

export async function lookup(db: Db, wallet: string) {
  if (!isSolanaAddress(wallet)) fail(400, "invalid_wallet", "That isn't a Solana address.");
  return (await entry(db, wallet)) ?? fail(404, "not_registered", "This wallet isn't registered for the drop yet.");
}

/** The `issuedAt` (ms) of the newest signed request accepted for this wallet, if any. */
async function lastProofAt(db: Db, wallet: string): Promise<number | null> {
  const [r] = await db.query<{ t: string | Date | null }>("select owner_proof_at as t from drop_registrations where wallet = $1", [wallet]);
  return r?.t == null ? null : new Date(r.t).getTime();
}

const replayed = (): never =>
  fail(401, "replayed_signature", "This signed message was already used. Sign the change again with the wallet.");

const ipHash = (ctx: Ctx, ip: string) => createHmac("sha256", ctx.config.adminApiKey || "infinitum-drop-dev").update(ipBucket(ip)).digest("hex").slice(0, 32);

/**
 * Register a wallet, or update its picks. Re-registering keeps the original
 * place in line. Closed after the snapshot.
 *
 * Optional owner proof: a request may carry `signature` + `issuedAt`, an
 * ed25519 signature by the wallet over dropProofMessage(). A valid proof marks
 * the wallet owner-verified; from then on unsigned changes are refused (403
 * signature_required), so nobody else who knows the address can change its
 * picks. The first signed request on an unverified wallet also skips the
 * cooldown, so an owner can always take back a wallet someone else registered.
 *
 * Replay guard: each signed request must carry an `issuedAt` strictly later
 * than the newest one already accepted for the wallet (owner_proof_at), so a
 * captured signature can't be sent again to roll the picks back (401
 * replayed_signature). The check is part of each conditional write, so it
 * also holds under concurrent requests.
 */
export async function register(ctx: Ctx, input: { wallet: string; picks: string[]; ip?: string; now?: Date; signature?: string; issuedAt?: string }) {
  const { db } = ctx;
  const now = input.now ?? new Date();
  if (now >= new Date(DROP.snapshotAt)) fail(409, "drop_closed", "Registration closed at the snapshot on 31 Dec 2026, 23:00 UTC.");
  const wallet = input.wallet.trim();
  if (!isSolanaAddress(wallet)) fail(400, "invalid_wallet", "That isn't a Solana address. It should be 32 to 44 base58 characters.");
  const picks = [...new Set(input.picks)].filter((p) => (TICKERS as string[]).includes(p));
  if (!picks.length) fail(400, "no_tokens", "Pick at least one token.");
  if (!!input.signature !== !!input.issuedAt) fail(400, "incomplete_signature", "Send both signature and issuedAt, or neither.");
  const signed = !!input.signature;
  if (signed) await verifyDropProof(wallet, picks, { signature: input.signature!, issuedAt: input.issuedAt! }, now);
  // Normalised so it compares exactly against the stored timestamptz.
  const issued = signed ? new Date(Date.parse(input.issuedAt!)).toISOString() : null;

  const existing = await entry(db, wallet);
  if (existing) {
    if (existing.ownerVerified && !signed)
      fail(403, "signature_required", "This wallet's owner has locked its picks. Sign the change with the wallet.");
    if (signed) {
      const last = await lastProofAt(db, wallet);
      if (last !== null && last >= Date.parse(issued!)) replayed();
    }
    const claiming = signed && !existing.ownerVerified;
    if (samePicks(existing.picks, picks)) {
      if (!signed) return { ...existing, created: false };
      // Nothing to change, but consume the proof so it can't be replayed later.
      const [ok] = await db.query(
        `update drop_registrations set owner_verified_at = coalesce(owner_verified_at, now()), owner_proof_at = $2::timestamptz
          where wallet = $1 and (owner_proof_at is null or owner_proof_at < $2::timestamptz) returning wallet`, [wallet, issued]);
      if (!ok) replayed();
      return { ...(claiming ? (await entry(db, wallet))! : existing), created: false };
    }
    // Atomic cooldown check: only one of several concurrent changes can win.
    // A first signed request (owner taking the wallet back) is not throttled.
    const [updated] = await db.query(
      `update drop_registrations set picks = $2, updated_at = now(),
          owner_verified_at = case when $4::boolean then coalesce(owner_verified_at, now()) else owner_verified_at end,
          owner_proof_at = case when $4::boolean then $6::timestamptz else owner_proof_at end
        where wallet = $1 and ($4::boolean or owner_verified_at is null)
          and (not $4::boolean or owner_proof_at is null or owner_proof_at < $6::timestamptz)
          and ($5::boolean or updated_at <= created_at or updated_at <= now() - make_interval(secs => $3::int))
        returning wallet`, [wallet, picks, PICKS_UPDATE_COOLDOWN_SECONDS, signed, claiming, issued]);
    if (!updated && signed) {
      // A concurrent request may have used a newer (or this same) proof first.
      const last = await lastProofAt(db, wallet);
      if (last !== null && last >= Date.parse(issued!)) replayed();
    }
    if (!updated) fail(429, "too_many_updates", "This wallet's picks were changed a moment ago. Try again in a minute.");
    return { ...(await entry(db, wallet))!, created: false };
  }

  const hash = input.ip ? ipHash(ctx, input.ip) : null;
  const insert = (q: Db) => q.query(
    "insert into drop_registrations (wallet, picks, ip_hash, owner_verified_at, owner_proof_at) values ($1, $2, $3, case when $4::boolean then now() end, $5::timestamptz) on conflict (wallet) do nothing returning wallet",
    [wallet, picks, hash, signed, issued]);
  // The lock makes count-then-insert one step per connection: without it, parallel
  // registrations all count the same rows and all pass the limit.
  const [inserted] = !hash ? await insert(db) : await db.tx(async (tx) => {
    await tx.query("select pg_advisory_xact_lock(hashtext($1))", [`drop:${hash}`]);
    // This wallet is left out so a double submit of the last allowed one is not refused.
    const [r] = await tx.query<{ n: string }>(
      "select count(*)::text as n from drop_registrations where ip_hash = $1 and wallet <> $2 and created_at > now() - interval '24 hours'", [hash, wallet]);
    if (Number(r?.n ?? 0) >= MAX_NEW_PER_IP_PER_DAY) fail(429, "too_many_wallets", "Too many wallets registered from this connection today. Try again tomorrow.");
    return insert(tx);
  });
  // Another request may have registered the same wallet between the lookup and
  // the insert; keep the original place in line but apply this request's picks
  // (unless that wallet is owner-locked and this request is unsigned).
  if (!inserted) {
    const [u] = await db.query(
      `update drop_registrations set picks = $2, updated_at = now(),
          owner_verified_at = case when $3::boolean then coalesce(owner_verified_at, now()) else owner_verified_at end,
          owner_proof_at = case when $3::boolean then $4::timestamptz else owner_proof_at end
        where wallet = $1 and ($3::boolean or owner_verified_at is null)
          and (not $3::boolean or owner_proof_at is null or owner_proof_at < $4::timestamptz) returning wallet`, [wallet, picks, signed, issued]);
    if (!u && signed) replayed();
    if (!u) fail(403, "signature_required", "This wallet's owner has locked its picks. Sign the change with the wallet.");
  }
  return { ...(await entry(db, wallet))!, created: !!inserted };
}
