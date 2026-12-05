/**
 * inf512-v1 encryption at rest for persisted record fields (512-bit key material:
 * AES-256-GCM under a 512-bit master key, HKDF-SHA-512 subkeys — see
 * third_party/inf512-v1/SECURITY-ENCRYPTION.md).
 *
 * Uses the WebCrypto GCM path of the vendored reference (`web.ts`): byte-identical
 * envelopes to the Node path, available on both Node >= 18 and Cloudflare Workers.
 * This product persists records in Postgres — no files/volumes/local DBs — so
 * XTS never applies here (and is not faked).
 *
 * Scope: sensitive DB fields that are not equality-searchable (org email, order
 * shipping addresses, licence tokens / device fingerprints, payout wallet addresses).
 * Fields used as lookup keys (api_keys.key_hash, drop_registrations.ip_hash,
 * cid_links.subject, provider_* ids) stay hashed or plaintext by design.
 *
 * Stored form for text columns: `inf5:<base64url(envelope)>`. Anything without the
 * marker is legacy/plaintext and is passed through on read (migration on read) and
 * replaced with an envelope on the next write (migration on write).
 *
 * Without a configured master key every seal/open degrades to a no-op so behaviour
 * is unchanged (one warning), matching the inf512 work definition.
 */
import { openGcm, sealGcm } from "../../third_party/inf512-v1/src/web.js";
import { infoString } from "../../third_party/inf512-v1/src/format.js";
import { Inf5Error } from "../../third_party/inf512-v1/src/format.js";

export const PRODUCT_ID = "infinitum-revenue";
export const MASTER_KEY_ENV = "INF512_MASTER_KEY";

const MARKER = "inf5:";
const JSONB_KEY = "inf5";
const enc = new TextEncoder();
const dec = new TextDecoder();

const b64url = (b: Uint8Array) => Buffer.from(b).toString("base64url");
const unb64url = (s: string) => new Uint8Array(Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64"));

let warnedPlaintext = false;
function warnPlaintextOnce() {
  if (warnedPlaintext) return;
  warnedPlaintext = true;
  console.warn(`${MASTER_KEY_ENV} is not set: records are stored as plaintext (inf512-v1 disabled).`);
}

/**
 * Parse INF512_MASTER_KEY: exactly 64 bytes, hex (128 hex chars) or base64/base64url.
 * Returns undefined when unset/empty. A malformed configured key throws so a bad
 * deployment fails fast instead of silently dropping protection.
 */
export function parseInf512MasterKey(raw: string | undefined | null): Uint8Array | undefined {
  const s = raw?.trim();
  if (!s) return undefined;
  let key: Uint8Array;
  if (/^[0-9a-fA-F]{128}$/.test(s)) {
    key = new Uint8Array(Buffer.from(s, "hex"));
  } else {
    key = new Uint8Array(Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64"));
  }
  if (key.length !== 64)
    throw new Error(`${MASTER_KEY_ENV} must decode to exactly 64 bytes (got ${key.length}); generate one with randomMaster().`);
  return key;
}

export interface SealedOverrides { salt?: Uint8Array; nonce?: Uint8Array }

/** Field-level inf512-v1 sealing for this product's DB rows. */
export class AtRest {
  constructor(public readonly master: Uint8Array | undefined) {}

  get configured(): boolean { return !!this.master; }

  private info(purpose: string, id: string): string { return infoString(PRODUCT_ID, purpose, id); }

  /**
   * Seal a UTF-8 text field -> `inf5:<b64url>`; `null` stays `null`. With no master
   * key the plaintext is returned unchanged (behaviour unchanged, one warning).
   */
  async sealText(purpose: string, id: string, pt: string | null | undefined, o: SealedOverrides = {}): Promise<string | null> {
    if (pt === null || pt === undefined) return null;
    if (!this.master) { warnPlaintextOnce(); return pt; }
    const env = await sealGcm(this.master, this.info(purpose, id), enc.encode(pt), o);
    return MARKER + b64url(env);
  }

  /**
   * Open a field written by {@link sealText}. Legacy/plaintext values (no marker)
   * are returned unchanged so pre-existing rows keep working; they are re-sealed
   * the next time the row is written.
   */
  async openText(purpose: string, id: string, stored: string | null | undefined): Promise<string | null> {
    if (stored === null || stored === undefined) return null;
    if (!stored.startsWith(MARKER)) return stored; // legacy plaintext
    if (!this.master) throw new Inf5Error(`inf512 envelope found for ${purpose}/${id} but ${MASTER_KEY_ENV} is not set`);
    const pt = await openGcm(this.master, this.info(purpose, id), unb64url(stored.slice(MARKER.length)));
    return dec.decode(pt);
  }

  /** Seal a JSON-serialisable structure (stored as `{"inf5":"inf5:…"}` in a jsonb column). */
  async sealJson(purpose: string, id: string, value: unknown, o: SealedOverrides = {}): Promise<unknown> {
    if (value === null || value === undefined) return value;
    if (!this.master) { warnPlaintextOnce(); return value; }
    const sealed = await this.sealText(purpose, id, JSON.stringify(value), o);
    return { [JSONB_KEY]: sealed };
  }

  /** Open what {@link sealJson} wrote; plain values pass through (legacy rows). */
  async openJson(purpose: string, id: string, stored: unknown): Promise<unknown> {
    if (stored !== null && typeof stored === "object" && !Array.isArray(stored)
      && typeof (stored as Record<string, unknown>)[JSONB_KEY] === "string") {
      return JSON.parse((await this.openText(purpose, id, (stored as Record<string, string>)[JSONB_KEY]))!);
    }
    return stored;
  }
}

/** Fallback used when a call site has no configured instance: plaintext behaviour. */
export const PLAINTEXT_ATREST = new AtRest(undefined);

/** Build the instance from the standard environment variable. */
export function atRestFromEnv(env: NodeJS.ProcessEnv = process.env): AtRest {
  return new AtRest(parseInf512MasterKey(env[MASTER_KEY_ENV]));
}

/** True when `stored` carries an inf512 envelope (tests / migrations / docs). */
export const isSealedText = (stored: string | null | undefined): boolean =>
  !!stored && stored.startsWith(MARKER);

/** Standard purposes bound into the HKDF info string. */
export const PURPOSE = {
  orgEmail: "org_email",
  orderShipping: "order_shipping",
  licenceToken: "licence_token",
  licenceDevice: "licence_device",
  payoutWallet: "payout_wallet",
} as const;
