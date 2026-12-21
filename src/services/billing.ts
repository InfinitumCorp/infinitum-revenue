/** Orgs, API keys, subscriptions, entitlements, metered usage and prepaid credits. */
import { ipBucket } from "../ip-bucket.js";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { newId, type Db } from "../db.js";
import { atrestOf, type Ctx, fail, audit } from "../context.js";
import { PURPOSE } from "../crypto/atrest.js";
import { noteReturnHost } from "../geo/hook.js";
import { PLANS, CREDIT_PACKS, canHold, freePlanFor, getMeter, getPlan, type OrgKind, type Plan, type ProductId, PRODUCTS } from "../catalog.js";

export interface Org {
  id: string; name: string; email: string | null; kind: OrgKind; provider_customer_id: string | null;
  approved_products: string[]; verified_defense: boolean;
}

const hashKey = (k: string) => createHash("sha256").update(k).digest("hex");

/** Stores only the hash: the returned key cannot be shown again. */
async function insertApiKey(db: Db, orgId: string) {
  const id = newId("key");
  const apiKey = `ik_${randomBytes(24).toString("base64url")}`;
  await db.query("insert into api_keys (id, org_id, key_hash, role) values ($1,$2,$3,'admin')", [id, orgId, hashKey(apiKey)]);
  return { id, apiKey };
}

/** Most orgs one client IP may create through public signup in 24 hours. */
export const MAX_SIGNUPS_PER_IP_PER_DAY = 10;

/** Keyed hash so the stored value cannot be reversed to an address by brute force without the key. */
const signupIpHash = (ctx: Ctx, ip: string) =>
  createHmac("sha256", ctx.config.adminApiKey || "infinitum-signup-dev").update(`signup:${ipBucket(ip)}`).digest("hex").slice(0, 32);

export async function createOrg(ctx: Ctx, a: { name: string; email?: string; kind: OrgKind; referralCode?: string; ip?: string }) {
  return ctx.db.tx(async (db) => {
    const ipHash = a.ip ? signupIpHash(ctx, a.ip) : null;
    if (ipHash) {
      // Without this, parallel signups all count the same rows and all pass the limit.
      await db.query("select pg_advisory_xact_lock(hashtext($1))", [`signup:${ipHash}`]);
      const [r] = await db.query<{ n: string }>(
        "select count(*)::text as n from signup_ips where ip_hash = $1 and created_at > now() - interval '24 hours'", [ipHash]);
      if (Number(r?.n ?? 0) >= MAX_SIGNUPS_PER_IP_PER_DAY)
        fail(429, "too_many_signups", "Too many accounts created from this connection today. Try again tomorrow.");
    }
    const id = newId("org");
    // Email is personal data: sealed with inf512-v1 at rest (bound to the org id).
    await db.query("insert into orgs (id, name, email, kind) values ($1,$2,$3,$4)",
      [id, a.name, await atrestOf(ctx).sealText(PURPOSE.orgEmail, id, a.email ?? null), a.kind]);
    if (a.referralCode) {
      // Codes are stored uppercase (createReferralCode), so match case-insensitively.
      const [code] = await db.query("select code, owner_org_id from referral_codes where code=$1", [a.referralCode.trim().toUpperCase()]);
      if (code) await db.query("insert into referral_attributions (org_id, code) values ($1,$2)", [id, code.code]);
    }
    const { apiKey } = await insertApiKey(db, id);
    if (ipHash) await db.query("insert into signup_ips (org_id, ip_hash) values ($1,$2)", [id, ipHash]);
    await audit(db, id, "system", "org.created", { kind: a.kind });
    return { orgId: id, apiKey };
  });
}

/**
 * Deletes signup-throttle rows older than the 24h window: they no longer count
 * toward any limit, so keeping them only retains (hashed) client-IP data longer
 * than needed. Run on the cron schedule. Returns how many rows were removed.
 */
export async function pruneSignupIps(db: Db): Promise<number> {
  const rows = await db.query<{ n: string }>(
    "with gone as (delete from signup_ips where created_at <= now() - interval '24 hours' returning 1) select count(*)::text as n from gone");
  return Number(rows[0]?.n ?? 0);
}

export async function orgForApiKey(db: Db, key: string): Promise<Org | null> {
  const [row] = await db.query<Org>(
    `select o.* from api_keys k join orgs o on o.id=k.org_id where k.key_hash=$1 and k.revoked_at is null`, [hashKey(key)]);
  return row ?? null;
}

// ------------------------------------------------------------- API key management

/** Most unrevoked API keys one org can hold. */
export const MAX_ACTIVE_API_KEYS = 10;

/** Serialises key changes per org, so parallel requests can't pass the cap or revoke every key. */
const lockApiKeys = (db: Db, orgId: string) => db.query("select pg_advisory_xact_lock(hashtext($1))", [`apikeys:${orgId}`]);

const activeApiKeys = async (db: Db, orgId: string) => {
  const [r] = await db.query<{ n: string }>("select count(*)::text as n from api_keys where org_id=$1 and revoked_at is null", [orgId]);
  return Number(r?.n ?? 0);
};

/** The org's keys, newest first, without hashes. `current` marks the key that made this request. */
export async function listApiKeys(db: Db, orgId: string, presented = "") {
  const rows = await db.query(`select id, created_at, revoked_at, key_hash from api_keys where org_id=$1
    order by (revoked_at is null) desc, created_at desc, id limit 100`, [orgId]);
  const current = hashKey(presented);
  return rows.map((r) => ({ id: r.id, createdAt: r.created_at, revokedAt: r.revoked_at, current: r.key_hash === current }));
}

export async function createApiKey(db: Db, orgId: string) {
  return db.tx(async (tx) => {
    await lockApiKeys(tx, orgId);
    if (await activeApiKeys(tx, orgId) >= MAX_ACTIVE_API_KEYS)
      fail(409, "too_many_api_keys", `An organisation can hold ${MAX_ACTIVE_API_KEYS} active API keys. Revoke one first.`);
    const key = await insertApiKey(tx, orgId);
    await audit(tx, orgId, "customer", "api_key.created", { keyId: key.id });
    return key;
  });
}

/**
 * Revokes a key at once. Repeating it is a no-op. The last active key is kept unless the org is
 * linked to a Cumulus ID, since nothing else could sign in to it afterwards.
 */
export async function revokeApiKey(db: Db, orgId: string, keyId: string) {
  return db.tx(async (tx) => {
    await lockApiKeys(tx, orgId);
    const [k] = await tx.query("select id, revoked_at from api_keys where id=$1 and org_id=$2", [keyId, orgId]);
    if (!k) fail(404, "api_key_not_found", "API key not found");
    if (!k.revoked_at) {
      const [linked] = await tx.query("select 1 as ok from cid_links where org_id=$1", [orgId]);
      if (!linked && await activeApiKeys(tx, orgId) <= 1)
        fail(409, "last_api_key", "Create a new API key before revoking the last one");
      await tx.query("update api_keys set revoked_at=now() where id=$1", [k.id]);
      await audit(tx, orgId, "customer", "api_key.revoked", { keyId: k.id });
    }
    return { id: k.id, revoked: true };
  });
}

/**
 * Operator incident response: revokes one key, or every active key when `keyId` is omitted.
 * An org with no Cumulus ID link can't sign in once its last key is gone, so that needs `lockOut`.
 * No replacement key is issued.
 */
export async function adminRevokeApiKeys(db: Db, orgId: string, a: { reason: string; keyId?: string; lockOut?: boolean }) {
  await getOrg(db, orgId);
  return db.tx(async (tx) => {
    await lockApiKeys(tx, orgId);
    const keys = await tx.query<{ id: string; revoked_at: unknown }>("select id, revoked_at from api_keys where org_id=$1", [orgId]);
    const target = a.keyId ? keys.filter((k) => k.id === a.keyId) : keys;
    if (a.keyId && !target.length) fail(404, "api_key_not_found", "API key not found");
    const revoking = target.filter((k) => !k.revoked_at).map((k) => k.id);
    const remaining = keys.filter((k) => !k.revoked_at).length - revoking.length;
    const [linked] = await tx.query("select 1 as ok from cid_links where org_id=$1", [orgId]);
    if (revoking.length && !remaining && !linked && !a.lockOut)
      fail(409, "would_lock_out", "This leaves the organisation no way to sign in. Send lockOut: true to do it anyway.");
    for (const id of revoking) {
      await tx.query("update api_keys set revoked_at=now() where id=$1", [id]);
      await audit(tx, orgId, "admin", "api_key.revoked", { keyId: id, reason: a.reason });
    }
    return { revoked: revoking, activeKeys: remaining, cumulusIdLinked: Boolean(linked) };
  });
}

/**
 * The billing org for a Cumulus ID user, created on first use as an individual org.
 * The user can later switch it to a business org (`POST /v1/me/org`).
 */
export async function orgForCid(ctx: Ctx, claims: { sub: string; email?: string; name?: string }): Promise<Org> {
  const find = async (db: Db) => (await db.query<Org>(
    "select o.* from cid_links l join orgs o on o.id=l.org_id where l.subject=$1", [claims.sub]))[0];
  const existing = await find(ctx.db);
  if (existing) return existing;
  try {
    return await ctx.db.tx(async (db) => {
      const again = await find(db);
      if (again) return again;
      const id = newId("org");
      await db.query("insert into orgs (id, name, email, kind) values ($1,$2,$3,'individual')",
        [id, (claims.name || claims.email || "Cumulus ID user").slice(0, 200),
          await atrestOf(ctx).sealText(PURPOSE.orgEmail, id, claims.email ?? null)]);
      await db.query("insert into cid_links (subject, org_id) values ($1,$2)", [claims.sub, id]);
      await audit(db, id, "system", "org.created", { kind: "individual", via: "cumulus_id" });
      return (await find(db))!;
    });
  } catch (err) {
    // A parallel first request can insert the same subject between our lookup
    // and this transaction (unique cid_links.subject). Use its org.
    const winner = await find(ctx.db);
    if (winner) return winner;
    throw err;
  }
}

/**
 * Link an existing org to a Cumulus ID subject (adopting an org the billing hub created earlier).
 * Idempotent; refuses when the subject or the org is already linked elsewhere.
 */
export async function linkOrgToCid(db: Db, org: Org, subject: string) {
  if (org.kind === "government" || org.kind === "military") fail(403, "forbidden", "This organisation is managed by Infinitum");
  const current = async () => ({
    subject: (await db.query<{ org_id: string }>("select org_id from cid_links where subject=$1", [subject]))[0] ?? null,
    org: (await db.query<{ subject: string }>("select subject from cid_links where org_id=$1", [org.id]))[0] ?? null,
  });
  try {
    return await db.tx(async (tx) => {
      const [bySubject] = await tx.query<{ org_id: string }>("select org_id from cid_links where subject=$1", [subject]);
      if (bySubject) {
        if (bySubject.org_id === org.id) return { linked: true, orgId: org.id };
        return fail(409, "cid_already_linked", "This Cumulus ID already has a billing organisation");
      }
      const [byOrg] = await tx.query<{ subject: string }>("select subject from cid_links where org_id=$1", [org.id]);
      if (byOrg) return fail(409, "org_already_linked", "This organisation belongs to another Cumulus ID");
      await tx.query("insert into cid_links (subject, org_id) values ($1,$2)", [subject, org.id]);
      await audit(tx, org.id, "system", "org.cid_linked", { via: "billing_hub" });
      return { linked: true, orgId: org.id };
    });
  } catch (err) {
    // A parallel link can win the unique index between our checks and the insert.
    const now = await current();
    if (now.subject) {
      if (now.subject.org_id === org.id) return { linked: true, orgId: org.id };
      return fail(409, "cid_already_linked", "This Cumulus ID already has a billing organisation");
    }
    if (now.org) return fail(409, "org_already_linked", "This organisation belongs to another Cumulus ID");
    throw err;
  }
}

/** A customer renaming their org or switching it between individual and business (never government or military). */
export async function updateOwnOrg(db: Db, org: Org, a: { name?: string; kind?: "individual" | "business" }) {
  if (org.kind === "government" || org.kind === "military") fail(403, "forbidden", "This organisation is managed by Infinitum");
  await db.query("update orgs set name=coalesce($2,name), kind=coalesce($3,kind) where id=$1", [org.id, a.name ?? null, a.kind ?? null]);
  await audit(db, org.id, "customer", "org.updated", a);
  return getOrg(db, org.id);
}

export async function getOrg(db: Db, id: string): Promise<Org> {
  const [o] = await db.query<Org>("select * from orgs where id=$1", [id]);
  return o ?? fail(404, "org_not_found", "Organisation not found");
}

/**
 * The org row with its inf512-sealed fields opened (email). Use wherever the
 * email value itself is consumed (Stripe customer, payout onboarding); plain
 * `getOrg` rows may still carry the sealed form when no master key round-trips.
 */
export async function openOrg(ctx: Ctx, row: Org): Promise<Org> {
  if (typeof row.email === "string" && row.email.startsWith("inf5:"))
    row.email = await atrestOf(ctx).openText(PURPOSE.orgEmail, row.id, row.email);
  return row;
}

/** `db` must be the transaction handle when the caller already holds one. */
async function customerId(ctx: Ctx, org: Org, db: Db = ctx.db) {
  if (org.provider_customer_id) return org.provider_customer_id;
  // The sealed form must never reach the payment provider: open it first.
  const email = await atrestOf(ctx).openText(PURPOSE.orgEmail, org.id, org.email);
  const cid = await ctx.pay.ensureCustomer({ id: org.id, name: org.name, email });
  await db.query("update orgs set provider_customer_id=$2 where id=$1", [org.id, cid]);
  org.provider_customer_id = cid;
  return cid;
}
export { customerId as ensureCustomerId };

// ------------------------------------------------------------- subscriptions

const LIVE = ["active", "trialing"];
/** No entitlements, but not ended: Stripe still holds the subscription and may yet collect on it. */
const OWING = ["past_due", "unpaid", "paused"];

export async function activeSubscription(db: Db, orgId: string, product: string) {
  const [s] = await db.query(
    `select * from subscriptions where org_id=$1 and product=$2 and status = any($3) order by updated_at desc limit 1`,
    [orgId, product, LIVE]);
  return s ?? null;
}

/** The plan an org is on for a product: its live subscription, else the product's free tier, else none. */
export async function effectivePlan(db: Db, orgId: string, product: ProductId) {
  const sub = await activeSubscription(db, orgId, product);
  if (sub) return { plan: getPlan(sub.plan_id) ?? null, sub, grantedBy: null as string | null };
  const granted = await bundledPlanFor(db, orgId, product);
  if (granted) return { plan: granted.plan, sub: null, grantedBy: granted.by };
  return { plan: freePlanFor(product) ?? null, sub: null, grantedBy: null as string | null };
}

/** Whether the org holds `plan`: a live subscription to it, or it is the free tier of a product the org hasn't subscribed to. */
async function holdsPlan(db: Db, orgId: string, plan: Plan) {
  const sub = await activeSubscription(db, orgId, plan.product);
  return sub ? sub.plan_id === plan.id : freePlanFor(plan.product)?.id === plan.id;
}

/** The best plan for `product` that comes bundled with a plan the org holds (e.g. Cumulus Drive with the $FIRM Suite). */
async function bundledPlanFor(db: Db, orgId: string, product: ProductId) {
  let best: { plan: Plan; by: string } | null = null;
  for (const holder of PLANS) {
    if (!holder.bundle?.length || holder.product === product) continue;
    const plan = holder.bundle.map(getPlan).find((p) => p?.product === product);
    if (!plan || (best && best.plan.priceCents >= plan.priceCents)) continue;
    if (await holdsPlan(db, orgId, holder)) best = { plan, by: holder.id };
  }
  return best;
}

export function assertPurchasable(org: Org, plan: Plan) {
  if (!canHold(plan, org.kind)) fail(403, "plan_not_available", `${plan.name} is not available to ${org.kind} accounts`);
  if (plan.channel === "contract") fail(409, "contact_sales", `${plan.name} is sold by contract. Open an engagement or contact sales.`);
  if (plan.channel === "sales_assisted" && !org.approved_products.includes(plan.product))
    fail(403, "approval_required", `${plan.name} requires account approval (KYB / purpose review) before purchase.`);
}

// ------------------------------------------------------------- return URLs

/** True when `origin` (scheme://host[:port]) is an https origin on an allow-listed host. */
export function isAllowedOrigin(ctx: Ctx, origin: string | undefined): boolean {
  if (!origin) return false;
  try {
    const u = new URL(origin);
    const host = u.hostname.toLowerCase();
    return u.protocol === "https:" && (ctx.config.returnHosts ?? []).some((h) => host === h || host.endsWith(`.${h}`));
  } catch { return false; }
}

/** Validates an app-supplied return URL; null when absent. Rejects anything off the allow-list (open-redirect guard). */
export function checkReturnUrl(ctx: Ctx, raw: string | undefined): URL | null {
  if (!raw) return null;
  let u: URL;
  try { u = new URL(raw); } catch { return fail(400, "bad_return_url", "returnUrl must be an absolute https URL"); }
  if (u.username || u.password || !isAllowedOrigin(ctx, u.origin))
    fail(400, "return_url_not_allowed", "returnUrl must be an https URL on an Infinitum product domain");
  u.hash = "";
  if (ctx.config.geoEnabled === true) noteReturnHost(ctx, u.hostname);
  return u;
}

const withParam = (u: URL, key: string, value: string) => { const x = new URL(u); x.searchParams.set(key, value); return x.toString(); };

/** Success / cancel URLs for Checkout. Stripe substitutes {CHECKOUT_SESSION_ID}, so it is appended unencoded. */
export function checkoutUrls(ctx: Ctx, returnUrl?: string) {
  const app = checkReturnUrl(ctx, returnUrl);
  if (!app) return {
    successUrl: `${ctx.config.publicUrl}/billing/success?session_id={CHECKOUT_SESSION_ID}`,
    cancelUrl: `${ctx.config.publicUrl}/billing/cancelled`,
  };
  return {
    successUrl: `${withParam(app, "billing", "success")}&session_id={CHECKOUT_SESSION_ID}`,
    cancelUrl: withParam(app, "billing", "cancelled"),
  };
}

export const portalReturnUrl = (ctx: Ctx, returnUrl?: string) =>
  checkReturnUrl(ctx, returnUrl)?.toString() ?? `${ctx.config.publicUrl}/billing`;

export async function startSubscriptionCheckout(ctx: Ctx, org: Org, planId: string, quantity = 1, returnUrl?: string) {
  const plan = getPlan(planId) ?? fail(404, "plan_not_found", `Unknown plan ${planId}`);
  const urls = checkoutUrls(ctx, returnUrl);
  assertPurchasable(org, plan);
  if (plan.priceCents === 0 && !plan.overage) fail(400, "free_plan", "Free plans are active by default; no checkout needed.");
  if (!plan.perSeat && quantity !== 1) fail(400, "bad_quantity", "This plan is not sold per seat");
  if (await activeSubscription(ctx.db, org.id, plan.product))
    fail(409, "already_subscribed", "Already subscribed to this product. Use the billing portal to change plans.");
  const [owing] = await ctx.db.query("select 1 as ok from subscriptions where org_id=$1 and product=$2 and status = any($3) limit 1",
    [org.id, plan.product, OWING]);
  if (owing) fail(409, "payment_overdue",
    "Your subscription to this product has an unpaid or missing payment. Update the payment method or cancel it in the billing portal.");
  const cid = await customerId(ctx, org);
  return ctx.db.tx(async (db) => {
    // Two Checkouts left open could both be paid. The lock stops parallel requests from each
    // finding nothing to close. Only `db` may be used here: a Worker has a single connection.
    await db.query("select pg_advisory_xact_lock(hashtext($1))", [`checkout:${org.id}:${plan.product}`]);
    const { paid } = await ctx.pay.expireSubscriptionCheckouts(cid, plan.product);
    // A session paid earlier is no longer open and its webhook may not have arrived, so ask Stripe.
    // This must follow the expiry: anything that could not be paid by then is now closed.
    if (paid || await ctx.pay.hasLiveSubscription(cid, plan.product)) fail(409, "payment_processing",
      "There is already a payment for this product that is still being confirmed. Try again shortly or check the billing portal.");
    const session = await ctx.pay.subscriptionCheckout({
      customerId: cid, orgId: org.id, planId: plan.id, quantity, trialDays: plan.trialDays, ...urls,
    });
    await audit(db, org.id, org.id, "subscription.checkout_started", { planId, quantity });
    return session;
  });
}

/**
 * Mirrors a Stripe subscription. Events can arrive in any order, so two moves Stripe never makes are
 * refused: leaving a terminal status (canceled, incomplete_expired), which would hand a cancelled plan
 * back, and falling back to the initial `incomplete`, which would cut off a paying customer.
 */
export async function upsertSubscription(db: Db, e: {
  providerSubscriptionId: string; orgId: string; planId: string; status: string; quantity: number;
  periodStart: Date | null; periodEnd: Date | null; cancelAtPeriodEnd: boolean;
}) {
  const plan = getPlan(e.planId);
  if (!plan || !e.orgId) return; // not one of ours
  await db.query(
    `insert into subscriptions (id, org_id, plan_id, product, status, quantity, provider_subscription_id,
       current_period_start, current_period_end, cancel_at_period_end, updated_at)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, now())
     on conflict (provider_subscription_id) do update set plan_id=excluded.plan_id, product=excluded.product,
       status=excluded.status, quantity=excluded.quantity, current_period_start=excluded.current_period_start,
       current_period_end=excluded.current_period_end, cancel_at_period_end=excluded.cancel_at_period_end, updated_at=now()
     where subscriptions.status not in ('canceled','incomplete_expired')
       and (excluded.status <> 'incomplete' or subscriptions.status = 'incomplete')`,
    [newId("sub"), e.orgId, plan.id, plan.product, e.status, e.quantity, e.providerSubscriptionId,
     e.periodStart, e.periodEnd, e.cancelAtPeriodEnd]);
}

// ------------------------------------------------------------- usage metering

function periodFor(sub: any | null, now = new Date()) {
  if (sub?.current_period_start && sub?.current_period_end) return { start: new Date(sub.current_period_start), end: new Date(sub.current_period_end) };
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  return { start, end };
}

async function usedInPeriod(db: Db, orgId: string, meter: string, start: Date, end: Date) {
  const [r] = await db.query(`select coalesce(sum(quantity),0)::float8 as used from usage_events
    where org_id=$1 and meter=$2 and occurred_at >= $3 and occurred_at < $4`, [orgId, meter, start, end]);
  return Number(r.used);
}

export async function creditBalance(db: Db, orgId: string) {
  const [r] = await db.query("select coalesce(sum(delta_cents),0)::bigint as b from credit_ledger where org_id=$1", [orgId]);
  return Number(r.b);
}

/**
 * Records usage and decides how it is paid for:
 *   included  → inside the plan's allowance
 *   overage   → billed on the next invoice (paid plans with overage)
 *   credits   → drawn from prepaid credits
 * Otherwise rejects with 402 so the product can prompt an upgrade.
 * Idempotent on (org, idempotencyKey): a retry with the same meter and quantity
 * replays the first event; the same key with anything else is refused with 409.
 */
export async function recordUsage(ctx: Ctx, org: Org, a: { meter: string; quantity: number; idempotencyKey: string }) {
  const meter = getMeter(a.meter) ?? fail(404, "meter_not_found", `Unknown meter ${a.meter}`);
  if (!(a.quantity > 0)) fail(400, "bad_quantity", "quantity must be positive");

  // A replay must describe the same usage. Answering 200 to a different meter or
  // quantity would tell the caller it was recorded when nothing was.
  const replayOf = (event: any) => {
    if (event.meter !== meter.id || Number(event.quantity) !== a.quantity)
      fail(409, "idempotency_key_reused", "idempotencyKey was already used for a different meter or quantity");
    return { event, replay: true, overageQty: 0 };
  };

  const result = await ctx.db.tx(async (db) => {
    const [dupe] = await db.query("select * from usage_events where org_id=$1 and idempotency_key=$2", [org.id, a.idempotencyKey]);
    if (dupe) return replayOf(dupe);
    await db.query("select pg_advisory_xact_lock(hashtext($1))", [`${org.id}:${meter.id}`]);
    // The first check ran before the lock: another request with the same key may
    // have committed while we waited. Re-read so it becomes a replay, not a
    // unique violation from the insert below (two pooled Postgres connections).
    const [raced] = await db.query("select * from usage_events where org_id=$1 and idempotency_key=$2", [org.id, a.idempotencyKey]);
    if (raced) return replayOf(raced);

    const { plan, sub } = await effectivePlan(db, org.id, meter.product);
    const { start, end } = periodFor(sub);
    const used = await usedInPeriod(db, org.id, meter.id, start, end);
    const included = plan?.included?.[meter.id] ?? 0;
    const fromIncluded = Math.min(a.quantity, Math.max(0, included - used));
    const extra = a.quantity - fromIncluded;

    let billedAs: "included" | "overage" | "credits" = "included";
    let cost = 0;
    const id = newId("use");
    if (extra > 0) {
      cost = extra * meter.unitPriceCents;
      if (plan?.overage && sub) {
        billedAs = "overage";
      } else {
        const charge = Math.ceil(cost);
        // Credits are shared by every meter, but the lock above is per meter: without an
        // org-wide one, concurrent calls on two meters both read the same balance and
        // spend it twice. Always taken after the meter lock, so the two can't deadlock.
        await db.query("select pg_advisory_xact_lock(hashtext($1))", [`credits:${org.id}`]);
        const balance = await creditBalance(db, org.id);
        if (balance < charge)
          fail(402, "quota_exceeded", `${meter.unit} allowance used (${included}). Upgrade the plan or add credits.`);
        billedAs = "credits";
        cost = charge;
      }
    }
    // Insert before charging credits: `do nothing` keeps a lost race from
    // charging twice, since the conflict path returns without the ledger row.
    const [event] = await db.query(
      `insert into usage_events (id, org_id, meter, quantity, billed_as, cost_cents, idempotency_key)
       values ($1,$2,$3,$4,$5,$6,$7) on conflict (org_id, idempotency_key) do nothing returning *`,
      [id, org.id, meter.id, a.quantity, billedAs, cost, a.idempotencyKey]);
    if (!event) {
      const [existing] = await db.query("select * from usage_events where org_id=$1 and idempotency_key=$2", [org.id, a.idempotencyKey]);
      return replayOf(existing);
    }
    if (billedAs === "credits")
      await db.query("insert into credit_ledger (id, org_id, delta_cents, reason, ref) values ($1,$2,$3,'usage',$4)",
        [newId("cred"), org.id, -cost, id]);
    return { event, replay: false, overageQty: billedAs === "overage" ? extra : 0 };
  });

  if (result.overageQty > 0) await reportOverage(ctx, org, result.event, result.overageQty);
  return { ...result.event, replay: result.replay };
}

async function reportOverage(ctx: Ctx, org: Org, event: any, qty: number) {
  try {
    await ctx.pay.reportUsage({ customerId: await customerId(ctx, org), meter: event.meter, quantity: qty,
      identifier: event.id, timestamp: new Date(event.occurred_at) });
    await ctx.db.query("update usage_events set reported_at=now() where id=$1", [event.id]);
  } catch (err) {
    console.error("usage report failed; will retry on flush", event.id, err);
  }
}

/** The provider rejects usage timestamped further back than this (Stripe meter events). */
const METER_EVENT_MAX_AGE_DAYS = 35;

/**
 * Retries overage events that failed to reach the payment provider. Run on a schedule.
 * Events that can never be accepted must not fill the batch: those past the provider's age limit are
 * left out (and counted as `expired`, to be invoiced by hand), and the batch is dealt out per org
 * in turns, so one org's failing events cannot hold back everyone else's.
 */
export async function flushUnreportedUsage(ctx: Ctx) {
  const cutoff = new Date(Date.now() - METER_EVENT_MAX_AGE_DAYS * 86400_000);
  const rows = await ctx.db.query(`select u.*, o.provider_customer_id from usage_events u join orgs o on o.id=u.org_id
    where u.billed_as='overage' and u.reported_at is null and u.occurred_at > $1
    order by row_number() over (partition by u.org_id order by u.occurred_at, u.id), u.occurred_at limit 500`, [cutoff]);
  let sent = 0;
  for (const r of rows) {
    // A meter can be retired from the catalog after events were recorded; fall
    // back to the recorded quantity instead of aborting the whole flush.
    const unit = getMeter(r.meter)?.unitPriceCents ?? 0;
    const qty = unit ? Number(r.cost_cents) / unit : Number(r.quantity); // overage part only
    try {
      await ctx.pay.reportUsage({ customerId: r.provider_customer_id, meter: r.meter, quantity: qty, identifier: r.id, timestamp: new Date(r.occurred_at) });
      await ctx.db.query("update usage_events set reported_at=now() where id=$1", [r.id]);
      sent++;
    } catch (err) { console.error("flush failed", r.id, err); }
  }
  const [old] = await ctx.db.query(`select count(*)::int as n, coalesce(sum(cost_cents),0)::float8 as cents
    from usage_events where billed_as='overage' and reported_at is null and occurred_at <= $1`, [cutoff]);
  if (!old.n) return { pending: rows.length, sent };
  console.error("usage too old to report; invoice it by hand", { events: old.n, cents: old.cents });
  return { pending: rows.length, sent, expired: Number(old.n), expiredCents: Number(old.cents) };
}

export async function entitlements(db: Db, org: Org) {
  const out: any[] = [];
  for (const product of PRODUCTS) {
    const { plan, sub, grantedBy } = await effectivePlan(db, org.id, product);
    if (!plan) continue;
    const { start, end } = periodFor(sub);
    const meters: Record<string, { included: number; used: number }> = {};
    for (const [m, included] of Object.entries(plan.included ?? {})) {
      meters[m] = { included, used: await usedInPeriod(db, org.id, m, start, end) };
    }
    out.push({ product, plan: plan.id, status: sub?.status ?? (grantedBy ? "bundled" : "free"), grantedBy, seats: sub?.quantity ?? 1,
      features: plan.features ?? [], overage: !!plan.overage && !!sub, period: { start, end }, meters });
  }
  return { orgId: org.id, credits_cents: await creditBalance(db, org.id), products: out };
}

// ------------------------------------------------------------- prepaid credits

export async function startCreditTopup(ctx: Ctx, org: Org, packId: string, returnUrl?: string) {
  const pack = CREDIT_PACKS.find((p) => p.id === packId) ?? fail(404, "pack_not_found", "Unknown credit pack");
  const urls = checkoutUrls(ctx, returnUrl);
  return ctx.pay.paymentCheckout({
    customerId: await customerId(ctx, org), orgId: org.id, purpose: "credits", ref: pack.id,
    items: [{ name: `Infinitum credits ($${(pack.creditCents / 100).toFixed(2)})`, amountCents: pack.priceCents, quantity: 1 }],
    ...urls,
  });
}

export async function applyCreditTopup(db: Db, orgId: string, packId: string, sessionId: string) {
  const pack = CREDIT_PACKS.find((p) => p.id === packId);
  if (!pack) return;
  await db.query(`insert into credit_ledger (id, org_id, delta_cents, reason, ref) values ($1,$2,$3,'topup',$4)
    on conflict (reason, ref) do nothing`, [newId("cred"), orgId, pack.creditCents, sessionId]);
}

export const publicPlans = () => PLANS.map(({ id, product, name, channel, priceCents, interval, perSeat, included, overage, features, bundle, trialDays, allowedKinds }) =>
  ({ id, product, name, channel, priceCents, interval, perSeat: !!perSeat, included: included ?? {}, overage: !!overage, features: features ?? [], bundle: bundle ?? [], trialDays, allowedKinds }));
