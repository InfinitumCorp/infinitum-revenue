import { attachAws } from "./aws.js";
import { DB_SCHEMA, migrate, pgliteDb, postgresDb } from "./db.js";
import { FakePayments, StripePayments } from "./payments.js";
import type { Ctx } from "./context.js";
import { createApp } from "./app.js";
import { emptyGeoIndex, loadGeoDatasets, type GeoIndex } from "./geo/dat.js";
import { geoDataDir, readPersistedGeoRouting, resolveGeoEnabled } from "./geo/settings.js";
import { createCidVerifier, DEFAULT_CID_ISSUER } from "./cid.js";
import { atRestFromEnv } from "./crypto/atrest.js";

/**
 * Builds the app from environment variables. Without DATABASE_URL / STRIPE_SECRET_KEY it runs fully local.
 *
 * `worker: true` (Cloudflare Workers): DATABASE_URL is required, the connection
 * lives for one request, and the schema is assumed migrated (supabase db push).
 */
export async function bootFromEnv(opts: { worker?: boolean } = {}) {
  if (opts.worker && !process.env.DATABASE_URL) throw new Error("DATABASE_URL is required on Workers (Supabase session pooler for the Infinitum Corp project)");
  const db = process.env.DATABASE_URL
    ? await postgresDb(process.env.DATABASE_URL, { perRequest: opts.worker })
    : await pgliteDb(process.env.PGLITE_DIR ?? "./.data");
  if (!opts.worker) {
    if (process.env.DATABASE_URL) await db.exec(`create schema if not exists ${DB_SCHEMA}`);
    await migrate(db);
  }
  const pay = process.env.STRIPE_SECRET_KEY ? StripePayments.fromEnv() : new FakePayments();
  if (process.env.NODE_ENV === "production" && pay instanceof FakePayments) throw new Error("STRIPE_SECRET_KEY is required in production");
  const adminApiKey = process.env.ADMIN_API_KEY ?? "";
  if (adminApiKey.length < 32) console.warn("ADMIN_API_KEY missing or shorter than 32 chars: admin routes are effectively disabled.");
  const envGeo = process.env.INFINITUM_GEO_ENABLED?.trim() ?? "";
  const persistedGeo = envGeo === "" ? await readPersistedGeoRouting() : false;
  const geoEnabled = resolveGeoEnabled(process.env, persistedGeo);
  let geo: GeoIndex | undefined;
  if (geoEnabled) {
    try {
      geo = await loadGeoDatasets(geoDataDir());
      if (geo.skippedRegex > 0) console.warn(`geo: skipped ${geo.skippedRegex} site patterns that are not valid JavaScript regular expressions`);
    } catch (err) {
      console.error(`geo datasets unavailable: ${err instanceof Error ? err.message : err}`);
      geo = emptyGeoIndex();
    }
  }
  const ctx: Ctx = {
    db, pay, geo,
    // inf512-v1 at-rest sealing. Unset INF512_MASTER_KEY keeps plaintext behaviour.
    atrest: atRestFromEnv(),
    config: {
      publicUrl: process.env.PUBLIC_URL ?? "http://localhost:3000",
      returnHosts: (process.env.RETURN_HOSTS ?? "rchtch.app,cndctr.app,scalvs.app,cumuluscloud.app,mttrn.app,infinitumcorporation.ai,infinitumfabric.app,infinitumveil.app,infinitumveilvpn.app,firmwallet.app,firmnetwork.app,infinitumcorp.workers.dev")
        // Accept "https://host/path" too: isAllowedOrigin compares hostnames only.
        .split(",").map((h) => h.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "")).filter(Boolean),
      adminApiKey: adminApiKey.trim().length >= 32 ? adminApiKey.trim() : "",
      // Trim: a secret pasted with a trailing newline must still match the header.
      cidPartnerKey: (process.env.CID_PARTNER_KEY ?? "").trim(),

      licenceSigningKeyPem: process.env.LICENCE_SIGNING_KEY?.replace(/\\n/g, "\n"),
      tokenPayoutsEnabled: process.env.TOKEN_PAYOUTS_ENABLED === "true",
      geoEnabled,
      recaptchaSecretKey: process.env.RECAPTCHA_SECRET_KEY?.trim() || undefined,
    },
    // Cumulus ID sign-in for product apps. CUMULUS_ID_ISSUER=off disables it.
    cid: process.env.CUMULUS_ID_ISSUER === "off" ? undefined : createCidVerifier({
      issuer: process.env.CUMULUS_ID_ISSUER || DEFAULT_CID_ISSUER,
      audiences: (process.env.CUMULUS_ID_AUDIENCES ?? "").split(",").map((s) => s.trim()).filter(Boolean),
    }),
  };
  attachAws(ctx);
  return { ctx, app: createApp(ctx) };
}
