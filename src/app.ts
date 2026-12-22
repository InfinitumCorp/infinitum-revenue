import { Hono, type Context, type Next } from "hono";
import { cors } from "hono/cors";
import { bodyLimit } from "hono/body-limit";
import { timingSafeEqual } from "node:crypto";
import { z, ZodError } from "zod";
import { AppError, fail, type Ctx } from "./context.js";
import { paymentNotice } from "./aws.js";
import { clientIp, recaptchaToken, verifyRecaptcha } from "./recaptcha.js";
import { CREDIT_PACKS, HARDWARE, MARKETPLACES, METERS, PRODUCTS } from "./catalog.js";
import * as billing from "./services/billing.js";
import * as commerce from "./services/commerce.js";
import * as market from "./services/marketplace.js";
import * as contracts from "./services/contracts.js";
import { handlePaymentEvent } from "./services/webhooks.js";
import { revenueReport } from "./services/reports.js";
import { conjureRoutesFromEnv, type ConjureRouteHandler } from "./conjure/conjure.mjs";
import * as drop from "./services/drop.js";
import { geoMiddleware } from "./geo/hook.js";
import { looksLikeJwt } from "./cid.js";
import { buildOntologyState, ontologyErrorResponse, ontologyRoutes, orgScope, type OntologyState } from "./ontology/http.js";
import { syncRevenueOntology } from "./ontology/sync.js";

/** How the caller proved who they are: an org API key, the billing hub's partner key, or a Cumulus ID token. */
type Env = { Variables: { org: billing.Org; via: "api_key" | "partner" | "cid" } };

/** Largest request body any route accepts (JSON APIs and the payment webhook). Larger bodies get 413. */
export const MAX_BODY_BYTES = 1024 * 1024;

const kind = z.enum(["individual", "business", "government", "military"]);
const product = z.enum(PRODUCTS);
// Marketplace text is stored and served back to other accounts in lists of up to 200 rows, so every
// field is bounded: otherwise a few hundred 1 MB listings make a product's browse page unservable.
const use = z.string().min(1).max(100);

export function createApp(ctx: Ctx, opts: { conjure?: ConjureRouteHandler } = {}) {
  // @conjure: live Conjure forecasts for an org (CONJURE_URL + CONJURE_PRODUCT_KEY).
  const conjure = opts.conjure ?? conjureRoutesFromEnv(globalThis.process?.env ?? {}, { prefix: "/v1/conjure", source: "revenue" });
  const app = new Hono<Env>();
  const { db } = ctx;

  app.onError((err, c) => {
    if (err instanceof AppError) return c.json({ error: { code: err.code, message: err.message } }, err.status as any);
    if (err instanceof ZodError) return c.json({ error: { code: "invalid_request", message: "Invalid request", issues: err.issues } }, 400);
    const onto = ontologyErrorResponse(err);
    if (onto) return c.json(onto.body, onto.status as any);
    console.error(err);
    return c.json({ error: { code: "internal", message: "Internal error" } }, 500);
  });

  // Baseline response headers, errors included. API answers can carry API keys, checkout links and
  // wallet addresses, so nothing under /v1 may be cached except the public catalogue.
  app.use("*", async (c, next) => {
    await next();
    c.header("x-content-type-options", "nosniff");
    c.header("x-frame-options", "DENY");
    c.header("referrer-policy", "no-referrer");
    c.header("strict-transport-security", "max-age=31536000");
    if (c.req.path.startsWith("/v1/") && c.req.path !== "/v1/catalog") c.header("cache-control", "no-store");
  });

  // DoS hardening: refuse oversized bodies before any handler buffers or parses them.
  app.use("*", bodyLimit({
    maxSize: MAX_BODY_BYTES,
    onError: (c) => c.json({ error: { code: "payload_too_large", message: `Request body exceeds ${MAX_BODY_BYTES} bytes` } }, 413),
  }));

  const body = async <T extends z.ZodTypeAny>(c: Context, schema: T): Promise<z.infer<T>> =>
    schema.parse(await c.req.json().catch(() => ({})));

  const bearer = (c: Context) => c.req.header("authorization")?.replace(/^Bearer\s+/i, "") ?? "";

  const sameSecret = (k: string, secret: string | undefined) => {
    const a = Buffer.from(k), b = Buffer.from(secret ?? "");
    return a.length === b.length && b.length >= 32 && timingSafeEqual(a, b);
  };
  const CID_SUBJECT = /^[A-Za-z0-9_.:@-]{1,200}$/;
  /** The Cumulus ID the billing hub acts for, when it presents the partner key; null otherwise. */
  const partnerCid = (c: Context, key: string) => {
    if (!sameSecret(key, ctx.config.cidPartnerKey)) return null;
    const sub = c.req.header("x-cumulus-id") ?? "";
    if (!CID_SUBJECT.test(sub)) fail(400, "bad_cumulus_id", "X-Cumulus-Id header required");
    return sub;
  };

  const requireOrg = async (c: Context<Env>, next: Next) => {
    const token = bearer(c);
    let org = await billing.orgForApiKey(db, token);
    let via: Env["Variables"]["via"] = "api_key";
    // The billing hub, acting for one Cumulus ID (server to server, partner key).
    const sub = org ? null : partnerCid(c, token);
    if (sub) { org = await billing.orgForCid(ctx, { sub }); via = "partner"; }
    // Product apps may send the signed-in user's Cumulus ID access token instead of an org API key.
    if (!org && ctx.cid && looksLikeJwt(token)) {
      const claims = await ctx.cid(token).catch((e) => { console.error(e); return null; });
      if (claims) { org = await billing.orgForCid(ctx, claims); via = "cid"; }
    }
    if (!org) fail(401, "unauthorized", "Valid API key or Cumulus ID token required");
    c.set("org", org!);
    c.set("via", via);
    await next();
  };

  /** Constant-time comparison; an unset or empty expected secret never matches. */
  const secretMatches = (k: string, secret: string | undefined) => {
    const a = Buffer.from(k), b = Buffer.from(secret ?? "");
    return a.length === b.length && b.length > 0 && timingSafeEqual(a, b);
  };
  const isAdminKey = (k: string) => secretMatches(k, ctx.config.adminApiKey);
  const requireAdmin = async (c: Context, next: Next) => {
    if (!isAdminKey(bearer(c))) fail(401, "unauthorized", "Admin key required");
    await next();
  };

  // Product web apps (rchtch.app, scalvs.app, mttrn.app, …) call the customer API from the browser.
  // Only allow-listed https origins get CORS; admin and webhook routes never do.
  const productCors = cors({
    origin: (origin) => (billing.isAllowedOrigin(ctx, origin) ? origin : null),
    allowHeaders: ["authorization", "content-type", "x-recaptcha-token"], allowMethods: ["GET", "POST", "DELETE", "OPTIONS"], maxAge: 600,
  });
  app.use("/v1/*", async (c, next) => {
    const p = c.req.path;
    if (p.startsWith("/v1/admin") || p.startsWith("/v1/webhooks")) return next();
    return productCors(c, next);
  });

  // Opt-in only. When geo routing is off this middleware is not registered.
  if (ctx.config.geoEnabled === true) app.use("/v1/*", geoMiddleware(ctx.geo));

  // ------------------------------------------------------------ public
  app.get("/health", (c) => c.json({ ok: true }));

  // Fallback landing pages when Checkout / the portal was opened without an app returnUrl.
  const page = (title: string, text: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#fff;color:#000;font:16px/1.5 system-ui,sans-serif}
main{max-width:28rem;padding:2rem;border:1px solid #000}h1{font-size:1.25rem;margin:0 0 .5rem}p{margin:0}</style></head>
<body><main><h1>${title}</h1><p>${text}</p></main></body></html>`;
  app.get("/billing/success", (c) => c.html(page("Payment complete", "Thank you. Your plan is active. You can close this tab and return to the app.")));
  app.get("/billing/cancelled", (c) => c.html(page("Checkout cancelled", "No charge was made. You can close this tab and return to the app.")));
  app.get("/billing", (c) => c.html(page("Billing updated", "Your billing settings are saved. You can close this tab and return to the app.")));

  app.get("/v1/catalog", (c) => c.json({
    plans: billing.publicPlans(), meters: METERS, hardware: HARDWARE, marketplaces: MARKETPLACES, creditPacks: CREDIT_PACKS,
  }));

  // Public account creation. Checkout itself stays behind the org API key.
  // Challenged only when RECAPTCHA_SECRET_KEY is set (standard siteverify, not Enterprise).
  app.post("/v1/signup", async (c) => {
    const raw = await c.req.json().catch(() => ({}));
    const b = z.object({ name: z.string().min(1).max(200), email: z.email().optional(), kind: kind.default("business"),
      referralCode: z.string().max(32).optional() }).parse(raw);
    const ip = clientIp(c.req.header("cf-connecting-ip"), c.req.header("x-forwarded-for"));
    const verdict = await verifyRecaptcha({
      secret: ctx.config.recaptchaSecretKey,
      token: recaptchaToken(c.req.header("x-recaptcha-token"), raw),
      remoteIp: ip,
    });
    if (!verdict.ok) fail(verdict.status, verdict.code, verdict.message);
    // Per-IP throttle (MAX_SIGNUPS_PER_IP_PER_DAY); 429 too_many_signups when exceeded.
    return c.json(await billing.createOrg(ctx, { ...b, ip }), 201);
  });

  app.post("/v1/webhooks/payments", async (c) => {
    let event;
    try { event = await ctx.pay.parseWebhook(await c.req.text(), c.req.header("stripe-signature")); }
    catch { return c.json({ error: { code: "bad_signature", message: "Webhook signature verification failed" } }, 400); }
    try {
      const result = await handlePaymentEvent(ctx, event);
      ctx.aws?.paymentProcessed(paymentNotice(event, result));
      return c.json({ received: true, ...result });
    } catch (err) {
      ctx.aws?.webhookFailed();
      throw err;
    }
  });

  app.get("/v1/licences/public-key", (c) => c.text(contracts.licencePublicKeyPem(ctx)));
  app.post("/v1/licences/verify", async (c) => {
    const b = await body(c, z.object({ token: z.string().min(10).max(8192) }));
    return c.json(await contracts.verifyLicence(ctx, b.token));
  });

  // Genesis Drop (public, no API key): infinitumcorporation.ai/drop reads the roster and registers Solana wallets.
  app.get("/v1/drop", async (c) => c.json(await drop.dropStatus(db)));
  app.get("/v1/drop/wallets/:wallet", async (c) => c.json(await drop.lookup(db, c.req.param("wallet"))));
  app.post("/v1/drop/registrations", async (c) => {
    const b = await body(c, z.object({ wallet: z.string().min(32).max(44), picks: z.array(z.enum(drop.TICKERS)).min(1).max(drop.TICKERS.length),
      signature: z.string().min(64).max(100).optional(), issuedAt: z.string().max(40).optional() }));
    const ip = c.req.header("cf-connecting-ip") ?? c.req.header("x-forwarded-for")?.split(",")[0]?.trim();
    const r = await drop.register(ctx, { ...b, ip });
    return c.json(r, r.created ? 201 : 200);
  });

  // ------------------------------------------------------------ operator (admin key) — registered before /v1 so org auth does not intercept it
  const admin = new Hono();
  admin.use("*", requireAdmin);

  admin.post("/orgs/:id/approve", async (c) => {
    const b = await body(c, z.object({ products: z.array(product).min(1) }));
    const [o] = await db.query(`update orgs set approved_products = (select array(select distinct unnest(approved_products || $2::text[])))
      where id=$1 returning id, approved_products`, [c.req.param("id"), b.products]);
    return o ? c.json(o) : fail(404, "org_not_found", "Organisation not found");
  });
  admin.post("/orgs/:id/verify-defense", async (c) => {
    const [o] = await db.query("update orgs set verified_defense=true where id=$1 and kind='military' returning id, verified_defense", [c.req.param("id")]);
    return o ? c.json(o) : fail(400, "not_military", "Only military organisations can be defense-verified");
  });
  // Product backends report usage on behalf of an org with the platform key.
  admin.post("/orgs/:id/usage", async (c) => {
    const org = await billing.getOrg(db, c.req.param("id"));
    return c.json(await billing.recordUsage(ctx, org, await body(c, usageBody)));
  });

  // A leaked or stolen key the org can't (or won't) revoke itself.
  admin.get("/orgs/:id/api-keys", async (c) => {
    const org = await billing.getOrg(db, c.req.param("id"));
    return c.json(await billing.listApiKeys(db, org.id));
  });
  admin.post("/orgs/:id/api-keys/revoke", async (c) => {
    const b = await body(c, z.object({ reason: z.string().trim().min(1).max(500), keyId: z.string().min(1).max(100).optional(),
      lockOut: z.boolean().optional() }));
    return c.json(await billing.adminRevokeApiKeys(db, c.req.param("id"), b));
  });

  admin.post("/engagements", async (c) => {
    const b = await body(c, z.object({ orgId: z.string(), practice: z.string(), title: z.string().min(1), confidential: z.boolean().optional(),
      milestones: z.array(z.object({ title: z.string().min(1), amountCents: z.number().int(), dueDays: z.number().int().min(0).max(120).optional() })).min(1) }));
    return c.json(await contracts.createEngagement(ctx, b), 201);
  });
  admin.post("/milestones/:id/invoice", async (c) => c.json(await contracts.invoiceMilestone(ctx, c.req.param("id"))));
  admin.post("/orders/:id/invoice-balance", async (c) => c.json(await commerce.invoiceOrderBalance(ctx, c.req.param("id"))));
  admin.post("/orders/:id/fulfil", async (c) => c.json(await commerce.markOrderFulfilled(ctx, c.req.param("id"))));

  admin.post("/licences", async (c) => {
    const b = await body(c, z.object({ orgId: z.string(), product, edition: z.string(), seats: z.number().int().min(1),
      days: z.number().int().min(1).max(3650), deviceFingerprint: z.string().optional() }));
    return c.json(await contracts.issueLicence(ctx, b), 201);
  });
  admin.delete("/licences/:id", async (c) => c.json({ revoked: (await contracts.revokeLicence(db, c.req.param("id"))).length === 1 }));

  admin.get("/payouts/pending", async (c) => {
    c.header("cache-control", "no-store"); // carries wallet addresses
    return c.json(await market.listPendingPayouts(ctx));
  });
  admin.post("/payouts/:id/sent", async (c) => {
    const b = await body(c, z.object({ txRef: z.string().trim().min(1).max(200) }));
    return c.json(await market.markPayoutSent(db, c.req.param("id"), b.txRef));
  });
  admin.post("/payouts/:id/failed", async (c) => {
    const b = await body(c, z.object({ reason: z.string().trim().min(1).max(500) }));
    return c.json(await market.markPayoutFailed(db, c.req.param("id"), b.reason));
  });

  // Ontology (docs/ONTOLOGY.md), built on first use. The operator acts as finance and also gets
  // metrics, lineage, paths and the audit log; org callers get their own rows (see v1 below).
  let ontology: OntologyState | undefined;
  const ontologyState = () => (ontology ??= buildOntologyState(db));
  admin.route("/ontology", ontologyRoutes(ontologyState, {
    operator: true,
    principal: () => ({ id: "admin:operator", roles: ["finance"] }),
    sync: () => syncRevenueOntology(db, ontologyState().store),
  }));

  admin.post("/usage/flush", async (c) => c.json(await billing.flushUnreportedUsage(ctx)));
  admin.get("/reports/revenue", async (c) => c.json(await revenueReport(db)));

  app.route("/v1/admin", admin);

  // ------------------------------------------------------------ customer (org API key)
  const v1 = new Hono<Env>();
  v1.use("*", requireOrg);

  // @conjure: POST /v1/conjure { text, context?, source? }, then GET /v1/conjure/<ticket> to follow it.
  // Military organisations are excluded until a person approves Conjure for MIL editions.
  v1.all("/conjure/*", async (c) => conjureFor(c));
  v1.post("/conjure", async (c) => conjureFor(c));
  const conjureFor = async (c: Context<Env>) => {
    const org = c.get("org");
    if (org.kind === "military") fail(403, "not_available", "Conjure isn't available for military organisations yet");
    return (await conjure(c.req.raw, { user: org.id })) ?? fail(404, "not_found", "Not found");
  };

  v1.get("/me/entitlements", async (c) => c.json(await billing.entitlements(db, c.get("org"))));

  // The billing hub hands over an org it created for a Cumulus ID before cid_links existed, so the
  // person keeps one billing org everywhere. Needs the org's own API key AND the partner key.
  v1.post("/me/cid-link", async (c) => {
    const sub = partnerCid(c, c.req.header("x-cid-partner-key") ?? "");
    if (!sub) fail(403, "forbidden", "Partner key required");
    return c.json(await billing.linkOrgToCid(db, c.get("org"), sub!));
  });

  v1.post("/me/org", async (c) => {
    const b = await body(c, z.object({ name: z.string().min(1).max(200).optional(), kind: z.enum(["individual", "business"]).optional() }));
    const o = await billing.updateOwnOrg(db, c.get("org"), b);
    return c.json({ id: o.id, name: o.name, kind: o.kind });
  });

  v1.get("/api-keys", async (c) => c.json(await billing.listApiKeys(db, c.get("org").id, bearer(c))));
  v1.post("/api-keys", async (c) => {
    // A short-lived app sign-in token must not be turned into a key that never expires.
    if (c.get("via") === "cid") fail(403, "api_key_required", "Create API keys with an existing API key or through the billing hub");
    return c.json(await billing.createApiKey(db, c.get("org").id), 201);
  });
  v1.delete("/api-keys/:id", async (c) => c.json(await billing.revokeApiKey(db, c.get("org").id, c.req.param("id"))));

  v1.post("/subscriptions/checkout", async (c) => {
    const b = await body(c, z.object({ planId: z.string(), quantity: z.number().int().min(1).max(10000).default(1),
      returnUrl: z.string().max(2000).optional() }));
    return c.json(await billing.startSubscriptionCheckout(ctx, c.get("org"), b.planId, b.quantity, b.returnUrl));
  });

  v1.post("/billing/portal", async (c) => {
    const b = await body(c, z.object({ returnUrl: z.string().max(2000).optional() }));
    const returnUrl = billing.portalReturnUrl(ctx, b.returnUrl);
    const org = c.get("org");
    const cid = await billing.ensureCustomerId(ctx, org);
    return c.json({ url: await ctx.pay.billingPortal(cid, returnUrl) });
  });

  const usageBody = z.object({ meter: z.string(), quantity: z.number().positive(), idempotencyKey: z.string().min(1).max(200) });
  v1.post("/usage", async (c) => c.json(await billing.recordUsage(ctx, c.get("org"), await body(c, usageBody))));

  v1.post("/credits/checkout", async (c) => {
    const b = await body(c, z.object({ packId: z.string(), returnUrl: z.string().max(2000).optional() }));
    return c.json(await billing.startCreditTopup(ctx, c.get("org"), b.packId, b.returnUrl));
  });

  v1.post("/orders", async (c) => {
    const b = await body(c, z.object({ items: z.array(z.object({ sku: z.string(), quantity: z.number().int().min(1).max(1000) })).min(1).max(100),
      shipping: z.record(z.string(), z.unknown()).optional() }));
    return c.json(await commerce.createOrder(ctx, c.get("org"), b), 201);
  });
  v1.get("/orders", async (c) => {
    const rows = await commerce.listOrders(db, c.get("org").id);
    for (const row of rows) await commerce.openOrderShipping(ctx, row);
    return c.json(rows);
  });

  v1.post("/consents", async (c) => {
    const b = await body(c, z.object({ product, purpose: z.string().min(1).max(100).default("data_licensing") }));
    return c.json(await market.grantConsent(db, c.get("org"), b.product, b.purpose), 201);
  });
  v1.delete("/consents/:product", async (c) =>
    c.json(await market.withdrawConsent(db, c.get("org"), c.req.param("product"), c.req.query("purpose") ?? "data_licensing")));

  v1.post("/marketplace/assets", async (c) => {
    const b = await body(c, z.object({ product, title: z.string().min(1).max(200), description: z.string().max(5000).optional(),
      permittedUses: z.array(use).min(1).max(20), priceCents: z.number().int(), contentHash: z.string().min(16).max(256),
      expiresAt: z.iso.datetime().optional() }));
    return c.json(await market.listAsset(db, c.get("org"), b), 201);
  });
  v1.get("/marketplace/:product/assets", async (c) => c.json(await market.browseAssets(db, c.req.param("product"))));
  v1.post("/marketplace/assets/:id/licence", async (c) => {
    const b = await body(c, z.object({ use }));
    return c.json(await market.buyLicence(ctx, c.get("org"), c.req.param("id"), b.use));
  });

  v1.post("/missions", async (c) => {
    const b = await body(c, z.object({ product, title: z.string().min(1).max(200), brief: z.string().min(1).max(5000), permittedUse: use,
      rewardCents: z.number().int(), slots: z.number().int() }));
    return c.json(await market.createMission(ctx, c.get("org"), b), 201);
  });
  v1.get("/marketplace/:product/missions", async (c) => c.json(await market.openMissions(db, c.req.param("product"))));
  v1.post("/missions/:id/submissions", async (c) => {
    const b = await body(c, z.object({ assetId: z.string() }));
    return c.json(await market.submitToMission(db, c.get("org"), c.req.param("id"), b.assetId), 201);
  });
  v1.post("/submissions/:id/review", async (c) => {
    const b = await body(c, z.object({ accept: z.boolean() }));
    return c.json(await market.reviewSubmission(db, c.get("org"), c.req.param("id"), b.accept));
  });
  v1.post("/missions/:id/cancel", async (c) => c.json(await market.cancelMission(ctx, c.get("org"), c.req.param("id"))));

  v1.get("/earnings", async (c) => c.json(await market.earningsBalance(db, c.get("org").id)));
  v1.post("/payout-account", async (c) => {
    const b = await body(c, z.object({ method: z.enum(["bank", "token"]), walletAddress: z.string().optional(), network: z.string().optional() }));
    return c.json(await market.setupPayoutAccount(ctx, c.get("org"), b));
  });
  v1.post("/payouts", async (c) => c.json(await market.requestPayout(ctx, c.get("org"))));

  v1.post("/referral-codes", async (c) => {
    const b = await body(c, z.object({ code: z.string() }));
    return c.json(await contracts.createReferralCode(db, c.get("org"), b.code), 201);
  });

  v1.get("/engagements", async (c) => c.json(await contracts.listEngagements(db, c.get("org").id)));

  // Ontology for an org (and agents acting with its key): its own rows, dry-run of change_plan only.
  v1.route("/ontology", ontologyRoutes(ontologyState, {
    principal: (c) => { const id = c.get("org").id; return { id: `org:${id}`, roles: ["customer"], attributes: { orgIds: [id] } }; },
    scope: (c, type) => orgScope(ontologyState().registry, c.get("org").id, type),
  }));

  app.route("/v1", v1);


  // Manual / external trigger with `Authorization: Bearer $CRON_SECRET`. On
  // Cloudflare the Worker's cron trigger calls the same flush directly.
  app.get("/cron/flush-usage", async (c) => {
    if (!secretMatches(bearer(c), process.env.CRON_SECRET)) fail(401, "unauthorized", "Cron secret required");
    const flushed = await billing.flushUnreportedUsage(ctx);
    return c.json({ ...flushed, prunedSignupIps: await billing.pruneSignupIps(db) });
  });

  return app;
}
