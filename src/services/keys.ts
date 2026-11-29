/**
 * Customer-managed API keys: list, create (admin or member) and revoke.
 *
 * Who may manage keys: an admin-role API key, or the person themself (a Cumulus ID token, or the
 * billing hub acting for that Cumulus ID). Member keys can call the API but never manage keys.
 * An org keeps at least one live admin key unless it can still sign in with a Cumulus ID, so a
 * customer can't lock themselves out.
 */
import { newId, type Db } from "../db.js";
import { audit, fail } from "../context.js";
import { newApiKey, type KeyRole, type Org } from "./billing.js";

/** How the current request authenticated. */
export type Auth =
  | { via: "api_key"; keyId: string; role: KeyRole }
  | { via: "cumulus_id" }
  | { via: "partner" };

export const MAX_LIVE_KEYS = 25;

const canManage = (auth: Auth) => auth.via !== "api_key" || auth.role === "admin";

export function assertCanManageKeys(auth: Auth) {
  if (!canManage(auth)) fail(403, "admin_key_required", "Only an admin API key or the account owner can manage API keys");
}

const actor = (org: Org, auth: Auth) => (auth.via === "api_key" ? auth.keyId : `${org.id}:${auth.via}`);

export async function listKeys(db: Db, org: Org, auth: Auth) {
  assertCanManageKeys(auth);
  const rows = await db.query<{ id: string; role: KeyRole; created_at: Date; revoked_at: Date | null }>(
    "select id, role, created_at, revoked_at from api_keys where org_id=$1 order by created_at desc, id", [org.id]);
  return {
    keys: rows.map((r) => ({
      id: r.id, role: r.role, createdAt: r.created_at, revokedAt: r.revoked_at,
      current: auth.via === "api_key" && auth.keyId === r.id,
    })),
  };
}

export async function createKey(db: Db, org: Org, auth: Auth, role: KeyRole) {
  assertCanManageKeys(auth);
  return db.tx(async (tx) => {
    await tx.query("select pg_advisory_xact_lock(hashtext($1))", [`keys:${org.id}`]);
    const [{ n }] = await tx.query<{ n: number }>("select count(*)::int as n from api_keys where org_id=$1 and revoked_at is null", [org.id]);
    if (n >= MAX_LIVE_KEYS) fail(409, "too_many_keys", `An organisation can hold at most ${MAX_LIVE_KEYS} live API keys. Revoke one first.`);
    const id = newId("key");
    const { apiKey, keyHash } = newApiKey();
    await tx.query("insert into api_keys (id, org_id, key_hash, role) values ($1,$2,$3,$4)", [id, org.id, keyHash, role]);
    await audit(tx, org.id, actor(org, auth), "api_key.created", { keyId: id, role });
    return { id, role, apiKey };
  });
}

export async function revokeKey(db: Db, org: Org, auth: Auth, keyId: string) {
  assertCanManageKeys(auth);
  return db.tx(async (tx) => {
    await tx.query("select pg_advisory_xact_lock(hashtext($1))", [`keys:${org.id}`]);
    const [key] = await tx.query<{ id: string; role: KeyRole; revoked_at: Date | null }>(
      "select id, role, revoked_at from api_keys where id=$1 and org_id=$2", [keyId, org.id]);
    if (!key) return fail(404, "key_not_found", "API key not found");
    if (key.revoked_at) return { id: key.id, revoked: true, alreadyRevoked: true };
    if (key.role === "admin") {
      const [{ n }] = await tx.query<{ n: number }>(
        "select count(*)::int as n from api_keys where org_id=$1 and role='admin' and revoked_at is null and id<>$2", [org.id, key.id]);
      const [cid] = await tx.query("select 1 from cid_links where org_id=$1", [org.id]);
      if (n === 0 && !cid) fail(409, "last_admin_key", "This is the organisation's last admin key. Create another admin key before revoking it.");
    }
    await tx.query("update api_keys set revoked_at=now() where id=$1", [key.id]);
    await audit(tx, org.id, actor(org, auth), "api_key.revoked", { keyId: key.id });
    return { id: key.id, revoked: true, alreadyRevoked: false };
  });
}
