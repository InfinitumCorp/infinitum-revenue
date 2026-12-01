/**
 * Self-service account pages for an org: its API keys, and read-only history of credits, usage,
 * payouts and earnings. Plus the operator's credit grants and audit trail for one org.
 *
 * Keys: the full key is returned once, at creation, and only its sha256 is stored. Listings show
 * a short prefix so people can tell keys apart. An org always keeps at least one active admin key,
 * unless it signs in with Cumulus ID (then the person can always mint a new key).
 */
import { createHash, randomBytes } from "node:crypto";
import { newId, type Db } from "../db.js";
import { audit, fail } from "../context.js";
import { getMeter } from "../catalog.js";
import type { Org } from "./billing.js";

export const KEY_ROLES = ["admin", "member"] as const;
export type KeyRole = (typeof KEY_ROLES)[number];

/** Active keys one org may hold at a time. */
export const MAX_ACTIVE_KEYS = 25;

export const hashKey = (k: string) => createHash("sha256").update(k).digest("hex");

/** A new secret key and the prefix shown for it in listings (`ik_` and 6 characters). */
export function mintKey() {
  const apiKey = `ik_${randomBytes(24).toString("base64url")}`;
  return { apiKey, prefix: apiKey.slice(0, 9) };
}

/** How the current request authenticated: an org API key (with its id and role), a Cumulus ID token, or the partner key. */
export type Auth = { via: "key"; keyId: string; role: KeyRole } | { via: "cid" } | { via: "partner" };

export async function keyAuth(db: Db, key: string): Promise<{ org: Org; keyId: string; role: KeyRole } | null> {
  if (!key) return null;
  const [row] = await db.query(
    `select o.*, k.id as key_id, k.role as key_role from api_keys k join orgs o on o.id=k.org_id
     where k.key_hash=$1 and k.revoked_at is null`, [hashKey(key)]);
  if (!row) return null;
  const { key_id, key_role, ...org } = row;
  return { org: org as Org, keyId: key_id, role: key_role };
}

/** Admin keys and signed-in people manage the account; member keys only use the product. */
export const canManage = (a: Auth) => a.via !== "key" || a.role === "admin";

export const listKeys = (db: Db, orgId: string) =>
  db.query(`select id, name, prefix, role, created_at, revoked_at from api_keys where org_id=$1
    order by revoked_at is not null, created_at desc limit 200`, [orgId]);

export async function createKey(db: Db, org: Org, a: { name?: string; role?: KeyRole }, actor: string) {
  const role = a.role ?? "member";
  return db.tx(async (tx) => {
    // Serialise key changes per org so the cap and the last-admin rule hold under concurrent calls.
    await tx.query("select pg_advisory_xact_lock(hashtext($1))", [`keys:${org.id}`]);
    const [{ n }] = await tx.query("select count(*)::int as n from api_keys where org_id=$1 and revoked_at is null", [org.id]);
    if (n >= MAX_ACTIVE_KEYS) fail(409, "too_many_keys", `An organisation can hold at most ${MAX_ACTIVE_KEYS} active keys. Revoke one first.`);
    const { apiKey, prefix } = mintKey();
    const id = newId("key");
    const [k] = await tx.query(`insert into api_keys (id, org_id, key_hash, role, name, prefix) values ($1,$2,$3,$4,$5,$6)
      returning id, name, prefix, role, created_at`, [id, org.id, hashKey(apiKey), role, a.name ?? null, prefix]);
    await audit(tx, org.id, actor, "api_key.created", { keyId: id, role });
    return { ...k, apiKey };
  });
}

export async function revokeKey(db: Db, org: Org, keyId: string, actor: string) {
  return db.tx(async (tx) => {
    await tx.query("select pg_advisory_xact_lock(hashtext($1))", [`keys:${org.id}`]);
    const [k] = await tx.query("select id, role, revoked_at from api_keys where id=$1 and org_id=$2", [keyId, org.id]);
    if (!k) return fail(404, "key_not_found", "API key not found");
    if (k.revoked_at) return { id: k.id, revoked: true };
    if (k.role === "admin") {
      const [{ n }] = await tx.query(
        "select count(*)::int as n from api_keys where org_id=$1 and role='admin' and revoked_at is null and id<>$2", [org.id, keyId]);
      const [link] = await tx.query("select 1 from cid_links where org_id=$1", [org.id]);
      if (n === 0 && !link) fail(409, "last_admin_key", "This is the organisation's last admin key. Create another admin key before revoking it.");
    }
    await tx.query("update api_keys set revoked_at=now() where id=$1", [keyId]);
    await audit(tx, org.id, actor, "api_key.revoked", { keyId });
    return { id: keyId, revoked: true };
  });
}

// ------------------------------------------------------------- history

/**
 * Newest-first keyset paging. `cursor` is opaque to callers: the last row's exact timestamp
 * (Postgres text form, so microseconds survive) and id, so rows sharing a timestamp are never skipped.
 */
export type Page = { limit: number; at: string | null; id: string | null };

const TS = /^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d(\.\d{1,6})?([+-]\d\d(:?\d\d)?|Z)?$/;

export function pageArgs(q: { limit?: string; cursor?: string }): Page {
  const limit = Math.min(Math.max(Number.parseInt(q.limit ?? "", 10) || 50, 1), 200);
  if (!q.cursor) return { limit, at: null, id: null };
  let at = "", id = "";
  try { [at, id] = Buffer.from(q.cursor, "base64url").toString("utf8").split("|"); } catch { /* fall through */ }
  if (!TS.test(at ?? "") || !id || id.length > 100)
    fail(400, "bad_cursor", "cursor is not one this API returned");
  return { limit, at, id };
}

/** SQL for "older than the cursor" on (`col`, id), using parameters $n and $n+1. */
const before = (col: string, n: number) => `($${n}::timestamptz is null or (${col}, id) < ($${n}::timestamptz, $${n + 1}::text))`;

function page<T extends Record<string, any>>(rows: T[], limit: number) {
  const more = rows.length > limit;
  const data = rows.slice(0, limit).map(({ _at, ...r }) => r);
  const last = rows[limit - 1];
  return { data, nextCursor: more ? Buffer.from(`${last._at}|${last.id}`).toString("base64url") : null };
}

export async function creditHistory(db: Db, orgId: string, p: Page) {
  const rows = await db.query(`select id, delta_cents::bigint as delta_cents, reason, ref, created_at, created_at::text as _at
    from credit_ledger where org_id=$1 and ${before("created_at", 2)} order by created_at desc, id desc limit $4`,
    [orgId, p.at, p.id, p.limit + 1]);
  const [b] = await db.query("select coalesce(sum(delta_cents),0)::bigint as b from credit_ledger where org_id=$1", [orgId]);
  return { balanceCents: Number(b.b), ...page(rows.map((r) => ({ ...r, delta_cents: Number(r.delta_cents) })), p.limit) };
}

export async function usageHistory(db: Db, orgId: string, a: { meter?: string; from?: string; to?: string } & Page) {
  if (a.meter && !getMeter(a.meter)) fail(404, "meter_not_found", `Unknown meter ${a.meter}`);
  const range = (s: string | undefined, name: string) => {
    if (!s) return null;
    const d = new Date(s);
    return Number.isNaN(d.getTime()) ? fail(400, "bad_range", `${name} must be an ISO timestamp`) : d.toISOString();
  };
  const from = range(a.from, "from"), to = range(a.to, "to");
  const where = `org_id=$1 and ($2::text is null or meter=$2) and ($3::timestamptz is null or occurred_at >= $3)
    and ($4::timestamptz is null or occurred_at < $4)`;
  const params = [orgId, a.meter ?? null, from, to];
  const totals = await db.query(`select meter, billed_as, count(*)::int as events, sum(quantity)::float8 as quantity,
      sum(cost_cents)::float8 as cost_cents from usage_events where ${where} group by meter, billed_as order by meter, billed_as`, params);
  const rows = await db.query(`select id, meter, quantity::float8 as quantity, billed_as, cost_cents::float8 as cost_cents,
      idempotency_key, occurred_at, occurred_at::text as _at from usage_events where ${where} and ${before("occurred_at", 5)}
      order by occurred_at desc, id desc limit $7`, [...params, a.at, a.id, a.limit + 1]);
  return { from, to, totals, ...page(rows, a.limit) };
}

export const payoutHistory = (db: Db, orgId: string) =>
  db.query(`select id, amount_cents::bigint as amount_cents, method, status, provider_ref, created_at from payouts
    where org_id=$1 order by created_at desc limit 100`, [orgId])
    .then((rows) => rows.map((r) => ({ ...r, amount_cents: Number(r.amount_cents) })));

export async function earningsHistory(db: Db, orgId: string, p: Page) {
  const rows = await db.query(`select id, delta_cents::bigint as delta_cents, source, ref, available_at, created_at, created_at::text as _at
    from earnings_ledger where org_id=$1 and ${before("created_at", 2)} order by created_at desc, id desc limit $4`,
    [orgId, p.at, p.id, p.limit + 1]);
  return page(rows.map((r) => ({ ...r, delta_cents: Number(r.delta_cents) })), p.limit);
}

// ------------------------------------------------------------- operator

export const CREDIT_GRANT_REASONS = ["promo", "adjustment"] as const;

/**
 * Operator credit grant or correction. `ref` makes it safe to retry: the same ref is applied once.
 * A negative adjustment can't take the balance below zero.
 */
export async function grantCredits(db: Db, orgId: string, a: { amountCents: number; reason: (typeof CREDIT_GRANT_REASONS)[number]; ref: string; note?: string }) {
  if (!Number.isInteger(a.amountCents) || a.amountCents === 0) fail(400, "bad_amount", "amountCents must be a non-zero integer");
  if (a.reason === "promo" && a.amountCents < 0) fail(400, "bad_amount", "A promo grant must be positive; use an adjustment to take credits back");
  return db.tx(async (tx) => {
    const [o] = await tx.query("select id from orgs where id=$1", [orgId]);
    if (!o) fail(404, "org_not_found", "Organisation not found");
    await tx.query("select pg_advisory_xact_lock(hashtext($1))", [`credits:${orgId}`]);
    const [dupe] = await tx.query("select * from credit_ledger where reason=$1 and ref=$2", [a.reason, a.ref]);
    if (dupe) {
      if (dupe.org_id !== orgId || Number(dupe.delta_cents) !== a.amountCents)
        fail(409, "ref_conflict", "This ref was already used for a different grant");
      const [b] = await tx.query("select coalesce(sum(delta_cents),0)::bigint as b from credit_ledger where org_id=$1", [orgId]);
      return { id: dupe.id, replay: true, balanceCents: Number(b.b) };
    }
    const [b] = await tx.query("select coalesce(sum(delta_cents),0)::bigint as b from credit_ledger where org_id=$1", [orgId]);
    const balance = Number(b.b);
    if (balance + a.amountCents < 0) fail(409, "insufficient_credits", `Balance is ${balance} cents; cannot take back ${-a.amountCents}`);
    const id = newId("cred");
    await tx.query("insert into credit_ledger (id, org_id, delta_cents, reason, ref) values ($1,$2,$3,$4,$5)",
      [id, orgId, a.amountCents, a.reason, a.ref]);
    await audit(tx, orgId, "admin", `credits.${a.reason}`, { amountCents: a.amountCents, ref: a.ref, note: a.note ?? null });
    return { id, replay: false, balanceCents: balance + a.amountCents };
  });
}

export async function auditTrail(db: Db, orgId: string, p: Page) {
  const rows = await db.query(`select id, actor, action, detail, created_at, created_at::text as _at from audit_log
    where org_id=$1 and ${before("created_at", 2)} order by created_at desc, id desc limit $4`,
    [orgId, p.at, p.id, p.limit + 1]);
  return page(rows.map((r) => ({ ...r, detail: typeof r.detail === "string" ? JSON.parse(r.detail) : r.detail })), p.limit);
}
