import type { AwsHooks } from "./aws.js";
import type { Db } from "./db.js";
import type { PaymentProvider } from "./payments.js";
import type { GeoIndex } from "./geo/dat.js";
import { currentGeo } from "./geo/hook.js";
import type { CidVerifier } from "./cid.js";
import { AtRest, PLAINTEXT_ATREST } from "./crypto/atrest.js";

export interface Config {
  publicUrl: string;            // where Checkout returns the customer, e.g. https://infinitumcorporation.ai
  /** Hosts (and their subdomains) that product apps may ask Checkout / the portal to return to. https only. */
  returnHosts?: string[];
  adminApiKey: string;          // platform operator key for admin routes
  /**
   * Server-to-server key for the Cumulus billing hub (mail.cumuluscloud.app): with it and an
   * `X-Cumulus-Id` header the hub acts for that Cumulus ID, through the same cid_links mapping
   * product apps use with a Cumulus ID token. Empty or unset: off.
   */
  cidPartnerKey?: string;
  licenceSigningKeyPem?: string; // Ed25519 PKCS8 PEM; generated per process when absent (dev only)
  /** Token (crypto) payouts stay off until counsel signs off on the token programme. */
  tokenPayoutsEnabled: boolean;
  /**
   * Geo routing (country and site category). Resolved from INFINITUM_GEO_ENABLED,
   * otherwise the persisted toggle. Default off, and absent means off.
   */
  geoEnabled?: boolean;
  /**
   * Standard reCAPTCHA secret (v2/v3 siteverify, not Enterprise). When unset,
   * public signup is not challenged.
   */
  recaptchaSecretKey?: string;
}

export interface Ctx {
  db: Db;
  pay: PaymentProvider;
  config: Config;
  /**
   * inf512-v1 at-rest sealing for sensitive DB fields (512-bit key material,
   * AES-256-GCM). Built from INF512_MASTER_KEY; when unset it degrades to
   * plaintext with one warning, so behaviour is unchanged.
   */
  atrest?: AtRest;
  /** Set only when Always Free AWS adapters are configured. */
  aws?: AwsHooks;
  /** Best-effort AWS calls for this request. The Worker drains them with waitUntil. */
  pending?: Promise<void>[];
  /** Verifies Cumulus ID access tokens so product apps can call the customer API as the signed-in user. */
  cid?: CidVerifier;
  /** Loaded v2fly datasets, only when geo routing is on. */
  geo?: GeoIndex;
}

export class AppError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}

export const fail = (status: number, code: string, message: string): never => { throw new AppError(status, code, message); };

export async function audit(db: Db, orgId: string | null, actor: string, action: string, detail: unknown = {}) {
  const { newId } = await import("./db.js");
  const geo = currentGeo();
  const payload = geo && detail && typeof detail === "object" && !Array.isArray(detail)
    ? { ...(detail as Record<string, unknown>), geo: { country: geo.country, host: geo.host, categories: geo.categories } }
    : detail;
  await db.query("insert into audit_log (id, org_id, actor, action, detail) values ($1,$2,$3,$4,$5)",
    [newId("aud"), orgId, actor, action, JSON.stringify(payload)]);
}

/** The Ctx at-rest sealer, defaulting to plaintext behaviour when absent. */
export const atrestOf = (ctx: Ctx): AtRest => ctx.atrest ?? PLAINTEXT_ATREST;
