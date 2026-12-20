import { randomBytes } from "node:crypto";
import { CID_SCHEMA_SQL, DROP_SCHEMA_SQL, ORDER_BALANCE_SCHEMA_SQL, SCHEMA_SQL, SIGNUP_SCHEMA_SQL, DROP_OWNER_SCHEMA_SQL, DROP_PROOF_REPLAY_SCHEMA_SQL, PAYOUT_DESTINATION_SCHEMA_SQL, JSONB_REPAIR_SCHEMA_SQL, ONTOLOGY_SCHEMA_SQL, ONTOLOGY_LINEAGE_SCHEMA_SQL, ONTOLOGY_AUDIT_SCHEMA_SQL } from "./schema.js";

/** Minimal database surface shared by Postgres (production) and PGlite (tests / local dev). */
export interface Db {
  query<T = Record<string, any>>(sql: string, params?: unknown[]): Promise<T[]>;
  tx<T>(fn: (db: Db) => Promise<T>): Promise<T>;
  exec(sql: string): Promise<void>;
  /** Close the underlying connection(s). The Worker calls this after each request. */
  close?(): Promise<void>;
}

/** This product's schema in the shared "Infinitum Corp" Supabase project. */
export const DB_SCHEMA = "infinitum_revenue";

/**
 * Apply the schema in place (local PGlite and the Node server). On Supabase the
 * same SQL ships as supabase/migrations/*.sql and is applied
 * with `supabase db push`; the Worker never migrates at request time.
 */
export async function migrate(db: Db) {
  await db.exec(SCHEMA_SQL);
  await db.exec(DROP_SCHEMA_SQL);
  await db.exec(CID_SCHEMA_SQL);
  await db.exec(ORDER_BALANCE_SCHEMA_SQL);
  await db.exec(SIGNUP_SCHEMA_SQL);
  await db.exec(DROP_OWNER_SCHEMA_SQL);
  await db.exec(DROP_PROOF_REPLAY_SCHEMA_SQL);
  await db.exec(PAYOUT_DESTINATION_SCHEMA_SQL);
  await db.exec(JSONB_REPAIR_SCHEMA_SQL);
  await db.exec(ONTOLOGY_SCHEMA_SQL);
  await db.exec(ONTOLOGY_LINEAGE_SCHEMA_SQL);
  await db.exec(ONTOLOGY_AUDIT_SCHEMA_SQL);
}

/**
 * Make postgres.js read and write like PGlite, which the app and its tests are written against.
 * json/jsonb: the app binds already-stringified JSON, which the default serializer would stringify a
 * second time and store as a JSON string. int8: the default returns bigint columns (all `*_cents`)
 * as strings; PGlite returns numbers.
 */
const PG_TYPES = {
  json: { to: 114, from: [114, 3802], serialize: (x: unknown) => (typeof x === "string" ? x : JSON.stringify(x)), parse: (x: string) => JSON.parse(x) },
  int8: { to: 20, from: [20], serialize: (x: unknown) => String(x), parse: (x: string) => Number(x) },
};

/**
 * Production: any Postgres via postgres.js, scoped to the `infinitum_revenue`
 * schema (search_path is set on the session before the first query).
 *
 * `perRequest` (Cloudflare Workers): one connection that lives for a single
 * request, because a Worker can't reuse a socket across requests. Point
 * DATABASE_URL at Supabase's *session* pooler (port 5432) or a direct
 * connection so the session-level search_path holds for the whole request.
 */
export async function postgresDb(url: string, opts: { perRequest?: boolean } = {}): Promise<Db> {
  const { default: postgres } = await import("postgres");
  const sql = postgres(url, {
    max: opts.perRequest ? 1 : 5,
    prepare: false,
    fetch_types: false,
    types: PG_TYPES,
    // Startup parameter: covers every connection in the Node pool.
    connection: { search_path: `${DB_SCHEMA}, public` },
  });
  // Poolers may drop startup parameters, so with a single connection also SET
  // it explicitly before the first query.
  const ready = opts.perRequest
    ? sql.unsafe(`set search_path to ${DB_SCHEMA}, public`).then(() => undefined)
    : Promise.resolve();
  const wrap = (s: any): Db => ({
    query: async (q, p = []) => { await ready; return s.unsafe(q, p as any[]) as any; },
    tx: async (fn) => { await ready; return s.begin ? s.begin(async (t: any) => { await t.unsafe(`set local search_path to ${DB_SCHEMA}, public`); return fn(wrap(t)); }) : fn(wrap(s)); },
    exec: async (q) => { await ready; await s.unsafe(q); },
    close: async () => { await sql.end({ timeout: 5 }); },
  });
  return wrap(sql);
}

/** Local / tests: embedded Postgres in WASM, no install required. Pass a directory to persist. */
const openPglites = new Set<{ close(): Promise<void> }>();

/** Close every embedded database still open. Tests call this after each test: each PGlite is a WASM
 *  Postgres of ~100 MB that is never freed until closed, so a file that boots one per test otherwise
 *  grows until the OS kills the worker (SIGKILL). */
export async function closeAllPglite(): Promise<void> {
  const open = [...openPglites];
  openPglites.clear();
  await Promise.allSettled(open.map((pg) => pg.close()));
}

export async function pgliteDb(dataDir?: string): Promise<Db> {
  const { PGlite } = await import("@electric-sql/pglite");
  const pg = new PGlite(dataDir);
  openPglites.add(pg);
  const wrap = (s: any, inTx: boolean): Db => ({
    query: async (q, p = []) => (await s.query(q, p)).rows,
    tx: (fn) => (inTx ? fn(wrap(s, true)) : pg.transaction((t: any) => fn(wrap(t, true)))),
    exec: async (q) => { await s.exec(q); },
  });
  return { ...wrap(pg, false), close: async () => { openPglites.delete(pg); await pg.close(); } };
}

export function newId(prefix: string) {
  return `${prefix}_${randomBytes(12).toString("base64url")}`;
}
