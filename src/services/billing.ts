/** Orgs, API keys, subscriptions, entitlements, metered usage and prepaid credits. */
import { createHash, randomBytes } from "node:crypto";
import { newId, type Db } from "../db.js";
import { type Ctx, fail, audit } from "../context.js";
import { noteReturnHost } from "../geo/hook.js";
import { PLANS, CREDIT_PACKS, canHold, freePlanFor, getMeter, getPlan, type OrgKind, type Plan, type ProductId, PRODUCTS } from "../catalog.js";

export interface Org {
  id: string; name: string; email: string | null; kind: OrgKind; provider_customer_id: string | null;
  approved_products: string[]; verified_defense: boolean;
}

const hashKey = (k: string) => createHash("sha256").update(k).digest("hex");

export async function createOrg(ctx: Ctx, a: { name: string; email?: string; kind: OrgKind; referralCode?: string }) {
  return ctx.db.tx(async (db) => {
    const id = newId("org");
    await db.query("insert into orgs (id, name, email, kind) values ($1,$2,$3,$4)", [id, a.name, a.email ?? null, a.kind]);
    if (a.referralCode) {
      // Codes are stored upper-case; people type them however they like.
      const [code] = await db.query("select code, owner_org_id from referral_codes where code=$1", [a.referralCode.trim().toUpperCase()]);
      if (code) await db.query("insert into referral_attributions (org_id, code) values ($1,$2)", [id, code.code]);
    }
    const apiKey = `ik_${randomBytes(24).toString("base64url")}`;
    await db.query("insert into api_keys (id, org_id, key_hash, role) values ($1,$2,$3,'admin')", [newId("key"), id, hashKey(apiKey)]);
    await audit(db, id, "system", "org.created", { kind: a.kind });
    return { orgId: id, apiKey };
  });
}

export async function orgForApiKey(db: Db, key: string): Promise<Org | null> {
  return (await apiKeyAuth(db, key))?.org ?? null;
}

export type KeyRole = "admin" | "member";

/** The org and the key itself (id and role) for a live API key; null for anything else. */
export async function apiKeyAuth(db: Db, key: string): Promise<{ org: Org; keyId: string; role: KeyRole } | null> {
  if (!key.startsWith("ik_")) return null;
  // One round-trip: the lookup also stamps last_used_at, at most once an hour per key.
  const [row] = await db.query(
    `with k as (select id, org_id, role, last_used_at from api_keys where key_hash=$1 and revoked_at is null),
       touch as (update api_keys set last_used_at=now() where id=(select id from k)
         and (last_used_at is null or last_used_at < now() - interval '1 hour') returning id)
     select o.*, k.id as api_key_id, k.role as api_key_role, (select count(*) from touch) as touched
     from k join orgs o on o.id=k.org_id`, [hashKey(key)]);
  if (!row) return null;
  const { api_key_id, api_key_role, touched: _touched, ...org } = row;
  return { org: org as Org, keyId: api_key_id, role: api_key_role };
}

// ------------------------------------------------------------- API keys

/** Most live keys one org may hold; enough for one per product backend and environment. */
export const MAX_LIVE_KEYS = 20;

export const listApiKeys = (db: Db, orgId: string) =>
  db.query(`select id, role, created_at, last_used_at, revoked_at from api_keys where org_id=$1
    order by revoked_at is not null, created_at desc limit 100`, [orgId]);

/** A new key for the org. The secret is returned once and only its hash is stored. */
export async function createApiKey(db: Db, org: Org, role: KeyRole, actor: string) {
  return db.tx(async (tx) => {
    await tx.query("select pg_advisory_xact_lock(hashtext($1))", [`keys:${org.id}`]);
    const [n] = await tx.query("select count(*)::int as n from api_keys where org_id=$1 and revoked_at is null", [org.id]);
    if (n.n >= MAX_LIVE_KEYS) fail(409, "too_many_keys", `An organisation can hold at most ${MAX_LIVE_KEYS} live keys; revoke one first`);
    const apiKey = `ik_${randomBytes(24).toString("base64url")}`;
    const id = newId("key");
    const [row] = await tx.query("insert into api_keys (id, org_id, key_hash, role) values ($1,$2,$3,$4) returning id, role, created_at",
      [id, org.id, hashKey(apiKey), role]);
    await audit(tx, org.id, actor, "api_key.created", { keyId: id, role });
    return { ...row, apiKey };
  });
}

/**
 * Revokes one of the org's keys. The last live admin key can't be revoked unless the org can
 * still sign in another way (a linked Cumulus ID), so nobody locks themselves out.
 */
export async function revokeApiKey(db: Db, org: Org, keyId: string, actor: string) {
  return db.tx(async (tx) => {
    await tx.query("select pg_advisory_xact_lock(hashtext($1))", [`keys:${org.id}`]);
    const [k] = await tx.query("select * from api_keys where id=$1 and org_id=$2", [keyId, org.id]);
    if (!k) fail(404, "key_not_found", "API key not found");
    if (k.revoked_at) return { id: k.id, revoked: true, revokedAt: k.revoked_at };
    if (k.role === "admin") {
      const [others] = await tx.query("select count(*)::int as n from api_keys where org_id=$1 and role='admin' and revoked_at is null and id<>$2",
        [org.id, keyId]);
      const [cid] = await tx.query("select 1 from cid_links where org_id=$1", [org.id]);
      if (others.n === 0 && !cid) fail(409, "last_admin_key", "Create another admin key before revoking the last one");
    }
    const [row] = await tx.query("update api_keys set revoked_at=now() where id=$1 returning revoked_at", [keyId]);
    await audit(tx, org.id, actor, "api_key.revoked", { keyId });
    return { id: keyId, revoked: true, revokedAt: row.revoked_at };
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
  return ctx.db.tx(async (db) => {
    // A product app often fires several calls at once on a new user's first page load; let
    // one create the org and the rest wait for it, instead of failing on the cid_links key.
    await db.query("select pg_advisory_xact_lock(hashtext($1))", [`cid:${claims.sub}`]);
    const again = await find(db);
    if (again) return again;
    const id = newId("org");
    await db.query("insert into orgs (id, name, email, kind) values ($1,$2,$3,'individual')",
      [id, (claims.name || claims.email || "Cumulus ID user").slice(0, 200), claims.email ?? null]);
    await db.query("insert into cid_links (subject, org_id) values ($1,$2)", [claims.sub, id]);
    await audit(db, id, "system", "org.created", { kind: "individual", via: "cumulus_id" });
    return (await find(db))!;
  });
}

/**
 * Link an existing org to a Cumulus ID subject (adopting an org the billing hub created earlier).
 * Idempotent; refuses when the subject or the org is already linked elsewhere.
 */
export async function linkOrgToCid(db: Db, org: Org, subject: string) {
  if (org.kind === "government" || org.kind === "military") fail(403, "forbidden", "This organisation is managed by Infinitum");
  return db.tx(async (tx) => {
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
}

/** A customer renaming their org or switching it between individual and business (never government or military). */
export async function updateOwnOrg(db: Db, org: Org, a: { name?: string; kind?: "individual" | "business" }) {
  if (org.kind === "government" || org.kind === "military") fail(403, "forbidden", "This organisation is managed by Infinitum");
  if (a.kind && a.kind !== org.kind) {
    // A plan the new kind can't hold (e.g. a business-only Team plan) has to be cancelled first.
    const blocking = [...(await liveSubscriptions(db, org.id)).values()].map((s) => getPlan(s.plan_id)).filter((p) => p && !canHold(p, a.kind!));
    if (blocking.length) fail(409, "plan_not_available", `Cancel ${blocking.map((p) => p!.name).join(", ")} before switching to ${a.kind}`);
  }
  await db.query("update orgs set name=coalesce($2,name), kind=coalesce($3,kind) where id=$1", [org.id, a.name ?? null, a.kind ?? null]);
  await audit(db, org.id, "customer", "org.updated", a);
  return getOrg(db, org.id);
}

/**
 * Operator search: an exact org id, Stripe customer id or Cumulus ID subject, or part of the
 * name or email (case-insensitive). Newest first, at most 50.
 */
export async function searchOrgs(db: Db, a: { q?: string; kind?: OrgKind }) {
  const q = a.q?.trim() || null;
  const like = q ? `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null;
  return db.query(`select o.id, o.name, o.email, o.kind, o.provider_customer_id, o.approved_products, o.verified_defense, o.created_at,
      l.subject as cumulus_id
    from orgs o left join cid_links l on l.org_id=o.id
    where ($1::text is null or o.id=$1 or o.provider_customer_id=$1 or l.subject=$1 or o.name ilike $2 or o.email ilike $2)
      and ($3::text is null or o.kind=$3)
    order by o.created_at desc, o.id limit 50`, [q, like, a.kind ?? null]);
}

/** An org's audit trail, newest first. */
export const auditTrail = (db: Db, orgId: string, limit = 100) =>
  db.query("select id, actor, action, detail, created_at from audit_log where org_id=$1 order by created_at desc, id limit $2", [orgId, limit]);

export async function getOrg(db: Db, id: string): Promise<Org> {
  const [o] = await db.query<Org>("select * from orgs where id=$1", [id]);
  return o ?? fail(404, "org_not_found", "Organisation not found");
}

async function customerId(ctx: Ctx, org: Org) {
  if (org.provider_customer_id) return org.provider_customer_id;
  const cid = await ctx.pay.ensureCustomer({ id: org.id, name: org.name, email: org.email });
  await ctx.db.query("update orgs set provider_customer_id=$2 where id=$1", [org.id, cid]);
  org.provider_customer_id = cid;
  return cid;
}
export { customerId as ensureCustomerId };

// ------------------------------------------------------------- subscriptions

const LIVE = ["active", "trialing"];

export async function activeSubscription(db: Db, orgId: string, product: string) {
  const [s] = await db.query(
    `select * from subscriptions where org_id=$1 and product=$2 and status = any($3) order by updated_at desc limit 1`,
    [orgId, product, LIVE]);
  return s ?? null;
}

/** The org's live subscription per product (the most recently updated one), in one query. */
async function liveSubscriptions(db: Db, orgId: string): Promise<Map<string, any>> {
  const rows = await db.query(
    "select * from subscriptions where org_id=$1 and status = any($2) order by updated_at desc", [orgId, LIVE]);
  const byProduct = new Map<string, any>();
  for (const r of rows) if (!byProduct.has(r.product)) byProduct.set(r.product, r);
  return byProduct;
}

/** The plan an org is on for a product: its live subscription, else a bundled plan, else the product's free tier, else none. */
function planFromSubscriptions(subs: Map<string, any>, product: ProductId) {
  const sub = subs.get(product);
  if (sub) return { plan: getPlan(sub.plan_id) ?? null, sub, grantedBy: null as string | null };
  const granted = bundledPlanFor(subs, product);
  if (granted) return { plan: granted.plan, sub: null, grantedBy: granted.by as string | null };
  return { plan: freePlanFor(product) ?? null, sub: null, grantedBy: null as string | null };
}

export async function effectivePlan(db: Db, orgId: string, product: ProductId) {
  return planFromSubscriptions(await liveSubscriptions(db, orgId), product);
}

/** Whether the org holds `plan`: a live subscription to it, or it is the free tier of a product the org hasn't subscribed to. */
function holdsPlan(subs: Map<string, any>, plan: Plan) {
  const sub = subs.get(plan.product);
  return sub ? sub.plan_id === plan.id : freePlanFor(plan.product)?.id === plan.id;
}

/** The best plan for `product` that comes bundled with a plan the org holds (e.g. Cumulus Drive with the $FIRM Suite). */
function bundledPlanFor(subs: Map<string, any>, product: ProductId) {
  let best: { plan: Plan; by: string } | null = null;
  for (const holder of PLANS) {
    if (!holder.bundle?.length || holder.product === product) continue;
    const plan = holder.bundle.map(getPlan).find((p) => p?.product === product);
    if (!plan || (best && best.plan.priceCents >= plan.priceCents)) continue;
    if (holdsPlan(subs, holder)) best = { plan, by: holder.id };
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
  // A subscription behind on payment still exists in Stripe; a second one would bill twice.
  const [owing] = await ctx.db.query("select 1 from subscriptions where org_id=$1 and product=$2 and status in ('past_due','unpaid')",
    [org.id, plan.product]);
  if (owing) fail(409, "payment_overdue", "This product's subscription has an unpaid invoice. Update the payment method in the billing portal.");
  const cid = await customerId(ctx, org);
  const session = await ctx.pay.subscriptionCheckout({
    customerId: cid, orgId: org.id, planId: plan.id, quantity, trialDays: plan.trialDays, ...urls,
  });
  await audit(ctx.db, org.id, org.id, "subscription.checkout_started", { planId, quantity });
  return session;
}

/** Lifecycle stage of a Stripe subscription status, for ordering events created in the same second. */
const STAGE = (col: string) =>
  `(case ${col} when 'incomplete' then 0 when 'trialing' then 1 when 'canceled' then 3 when 'incomplete_expired' then 3 else 2 end)`;

/**
 * Applies a subscription event. Stripe can deliver events out of order, so:
 *   - an event created before the one last applied is skipped;
 *   - a canceled subscription stays canceled (Stripe never revives one; a new purchase is a new subscription).
 * Returns false when the event was skipped.
 */
export async function upsertSubscription(db: Db, e: {
  providerSubscriptionId: string; orgId: string; planId: string; status: string; quantity: number;
  periodStart: Date | null; periodEnd: Date | null; cancelAtPeriodEnd: boolean; occurredAt?: Date | string | null;
}) {
  const plan = getPlan(e.planId);
  if (!plan || !e.orgId) return false; // not one of ours
  const at = e.occurredAt ? new Date(e.occurredAt) : null;
  const rows = await db.query(
    `insert into subscriptions as s (id, org_id, plan_id, product, status, quantity, provider_subscription_id,
       current_period_start, current_period_end, cancel_at_period_end, provider_event_at, updated_at)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11, now())
     on conflict (provider_subscription_id) do update set plan_id=excluded.plan_id, product=excluded.product,
       status=excluded.status, quantity=excluded.quantity, current_period_start=excluded.current_period_start,
       current_period_end=excluded.current_period_end, cancel_at_period_end=excluded.cancel_at_period_end,
       provider_event_at=coalesce(excluded.provider_event_at, s.provider_event_at), updated_at=now()
     where not (s.status = 'canceled' and excluded.status <> 'canceled')
       and (excluded.provider_event_at is null or s.provider_event_at is null or excluded.provider_event_at > s.provider_event_at
         -- Stripe timestamps are whole seconds, and created (incomplete) and updated (active) often share one:
         -- on a tie, never step back to an earlier stage of the lifecycle.
         or (excluded.provider_event_at = s.provider_event_at and ${STAGE("excluded.status")} >= ${STAGE("s.status")}))
     returning id`,
    [newId("sub"), e.orgId, plan.id, plan.product, e.status, e.quantity, e.providerSubscriptionId,
     e.periodStart, e.periodEnd, e.cancelAtPeriodEnd, at]);
  return rows.length > 0;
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

/** Largest quantity one usage event may carry. */
export const MAX_USAGE_PER_EVENT = 1_000_000_000;

/**
 * Records usage and decides how it is paid for:
 *   included  → inside the plan's allowance
 *   overage   → billed on the next invoice (paid plans with overage)
 *   credits   → drawn from prepaid credits
 * Otherwise rejects with 402 so the product can prompt an upgrade.
 * Idempotent on (org, idempotencyKey).
 */
export async function recordUsage(ctx: Ctx, org: Org, a: { meter: string; quantity: number; idempotencyKey: string }) {
  const meter = getMeter(a.meter) ?? fail(404, "meter_not_found", `Unknown meter ${a.meter}`);
  if (!(a.quantity > 0)) fail(400, "bad_quantity", "quantity must be positive");
  // Anything larger is a bug in the caller, and Stripe would refuse to meter it.
  if (!(a.quantity <= MAX_USAGE_PER_EVENT)) fail(400, "bad_quantity", `quantity must be at most ${MAX_USAGE_PER_EVENT} per event`);

  const result = await ctx.db.tx(async (db) => {
    const findDupe = async () =>
      (await db.query("select * from usage_events where org_id=$1 and idempotency_key=$2", [org.id, a.idempotencyKey]))[0];
    const dupe = await findDupe();
    if (dupe) return { event: dupe, replay: true, overageQty: 0 };
    // Key first, then meter (always in this order): a retry sent while the first attempt was still
    // running waits here, whichever meter it names, and is answered as a replay.
    await db.query("select pg_advisory_xact_lock(hashtext($1))", [`usage-key:${org.id}:${a.idempotencyKey}`]);
    await db.query("select pg_advisory_xact_lock(hashtext($1))", [`${org.id}:${meter.id}`]);
    const raced = await findDupe();
    if (raced) return { event: raced, replay: true, overageQty: 0 };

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
        const balance = await creditBalance(db, org.id);
        if (balance < charge)
          fail(402, "quota_exceeded", `${meter.unit} allowance used (${included}). Upgrade the plan or add credits.`);
        billedAs = "credits";
        cost = charge;
        await db.query("insert into credit_ledger (id, org_id, delta_cents, reason, ref) values ($1,$2,$3,'usage',$4)",
          [newId("cred"), org.id, -charge, id]);
      }
    }
    const [event] = await db.query(
      `insert into usage_events (id, org_id, meter, quantity, billed_as, cost_cents, idempotency_key)
       values ($1,$2,$3,$4,$5,$6,$7) returning *`, [id, org.id, meter.id, a.quantity, billedAs, cost, a.idempotencyKey]);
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

/** Stripe refuses meter events timestamped more than 35 days ago. */
export const METER_EVENT_MAX_AGE_DAYS = 35;

/**
 * Retries overage events that failed to reach the payment provider. Run on a schedule.
 * Events older than Stripe accepts can never be sent; they are skipped (so they don't block
 * newer ones) and counted as `expired`, to be billed by hand.
 */
export async function flushUnreportedUsage(ctx: Ctx) {
  const window = `${METER_EVENT_MAX_AGE_DAYS} days`;
  const rows = await ctx.db.query(`select u.*, o.provider_customer_id from usage_events u join orgs o on o.id=u.org_id
    where u.billed_as='overage' and u.reported_at is null and u.occurred_at > now() - $1::interval
    order by occurred_at limit 500`, [window]);
  let sent = 0;
  for (const r of rows) {
    const unit = getMeter(r.meter)!.unitPriceCents;
    const qty = unit ? Number(r.cost_cents) / unit : Number(r.quantity); // overage part only
    try {
      await ctx.pay.reportUsage({ customerId: r.provider_customer_id, meter: r.meter, quantity: qty, identifier: r.id, timestamp: new Date(r.occurred_at) });
      await ctx.db.query("update usage_events set reported_at=now() where id=$1", [r.id]);
      sent++;
    } catch (err) { console.error("flush failed", r.id, err); }
  }
  const [stale] = await ctx.db.query(`select count(*)::int as n, coalesce(sum(cost_cents),0)::float8 as cents from usage_events
    where billed_as='overage' and reported_at is null and overage_invoice_id is null and occurred_at <= now() - $1::interval`, [window]);
  if (stale.n > 0) console.warn(`usage flush: ${stale.n} overage events (${stale.cents} cents) are too old for Stripe; bill them with POST /v1/admin/usage/invoice-expired`);
  return { pending: rows.length, sent, expired: Number(stale.n), expiredCents: Number(stale.cents) };
}

/**
 * Plan, features and allowance used for every product. Product apps call this on each feature
 * gate, and the database is an ocean away from the Worker, so it is a fixed three queries.
 */
export async function entitlements(db: Db, org: Org) {
  const subs = await liveSubscriptions(db, org.id);
  const rows = PRODUCTS.map((product) => ({ product, ...planFromSubscriptions(subs, product) }))
    .filter((r) => r.plan)
    .map((r) => ({ ...r, period: periodFor(r.sub) }));

  const wanted = rows.flatMap((r) => Object.keys(r.plan!.included ?? {}).map((meter) => ({ meter, ...r.period })));
  const used = new Map<string, number>();
  if (wanted.length) {
    const sums = await db.query(`select m.i, coalesce(sum(u.quantity),0)::float8 as used
      from unnest($2::text[], $3::text[], $4::text[]) with ordinality as m(meter, s, e, i)
      left join usage_events u on u.org_id=$1 and u.meter=m.meter and u.occurred_at >= m.s::timestamptz and u.occurred_at < m.e::timestamptz
      group by m.i`,
      [org.id, wanted.map((w) => w.meter), wanted.map((w) => w.start.toISOString()), wanted.map((w) => w.end.toISOString())]);
    for (const r of sums) {
      const w = wanted[Number(r.i) - 1];
      used.set(`${w.meter}\0${w.start.toISOString()}`, Number(r.used));
    }
  }

  const products = rows.map(({ product, plan, sub, grantedBy, period }) => {
    const meters: Record<string, { included: number; used: number }> = {};
    for (const [m, included] of Object.entries(plan!.included ?? {}))
      meters[m] = { included, used: used.get(`${m}\0${period.start.toISOString()}`) ?? 0 };
    return { product, plan: plan!.id, status: sub?.status ?? (grantedBy ? "bundled" : "free"), grantedBy, seats: sub?.quantity ?? 1,
      features: plan!.features ?? [], overage: !!plan!.overage && !!sub, period, meters };
  });
  return { orgId: org.id, credits_cents: await creditBalance(db, org.id), products };
}

/**
 * Daily usage totals for the org's dashboard, per meter and how it was paid for, over the last
 * `days` days (UTC days).
 */
export async function usageHistory(db: Db, orgId: string, a: { meter?: string; days: number }) {
  if (a.meter && !getMeter(a.meter)) fail(404, "meter_not_found", `Unknown meter ${a.meter}`);
  const rows = await db.query(`select to_char(date_trunc('day', occurred_at at time zone 'UTC'), 'YYYY-MM-DD') as day, meter, billed_as,
      sum(quantity)::float8 as quantity, sum(cost_cents)::float8 as cost_cents, count(*)::int as events
    from usage_events where org_id=$1 and ($2::text is null or meter=$2)
      and occurred_at >= date_trunc('day', now() at time zone 'UTC') at time zone 'UTC' - ($3 || ' days')::interval + interval '1 day'
    group by 1, 2, 3 order by 1 desc, 2, 3`, [orgId, a.meter ?? null, String(a.days)]);
  return { orgId, days: a.days, rows };
}

/** The prepaid credit ledger (top-ups, usage, refunds), newest first, with the balance. */
export async function creditHistory(db: Db, orgId: string) {
  const entries = await db.query(`select id, delta_cents, reason, ref, created_at from credit_ledger where org_id=$1
    order by created_at desc, id limit 500`, [orgId]);
  return { balanceCents: await creditBalance(db, orgId), entries: entries.map((e) => ({ ...e, delta_cents: Number(e.delta_cents) })) };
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

// ------------------------------------------------------------- late overage invoices

/** Stripe won't charge less than this; smaller late overage waits until more builds up. */
export const OVERAGE_INVOICE_MINIMUM_CENTS = 50;
/** Stripe keeps idempotency keys for 24 hours; an invoice still unsent after that needs a person. */
const OVERAGE_RESEND_WINDOW = "23 hours";

/**
 * Bills overage that is too old for Stripe's meters on one invoice per org. Two steps, so a
 * crash or timeout part-way never bills twice:
 *   1. claim: each org's unbilled late events are tied to a new pending overage invoice;
 *   2. send: every pending invoice (new, or left by an earlier failed run) is sent to Stripe
 *      keyed by its own id, so a resend finishes the same Stripe invoice.
 * With dryRun nothing is claimed or sent; the result lists what would be billed.
 */
export async function invoiceExpiredOverage(ctx: Ctx, opts: { dryRun?: boolean } = {}) {
  // One day past what the meter flush still sends, so an event the flush is sending right now
  // (just inside Stripe's window) can't also be claimed for an invoice.
  const window = `${METER_EVENT_MAX_AGE_DAYS + 1} days`;
  const due = await ctx.db.query(`select org_id, count(*)::int as events, round(sum(cost_cents))::bigint as cents
    from usage_events where billed_as='overage' and reported_at is null and overage_invoice_id is null
      and occurred_at <= now() - $1::interval
    group by org_id order by org_id`, [window]);
  const billable = due.filter((d) => Number(d.cents) >= OVERAGE_INVOICE_MINIMUM_CENTS);
  const belowMinimum = due.length - billable.length;
  if (opts.dryRun)
    return { dryRun: true, orgs: billable.map((d) => ({ orgId: d.org_id, events: d.events, amountCents: Number(d.cents) })), belowMinimum };

  let claimed = 0;
  for (const d of billable) {
    await ctx.db.tx(async (db) => {
      await db.query("select pg_advisory_xact_lock(hashtext($1))", [`overage_invoice:${d.org_id}`]);
      // Count again under the lock: another run may have claimed some of these events meanwhile.
      const [now] = await db.query(`select count(*)::int as events, round(sum(cost_cents))::bigint as cents from usage_events
        where org_id=$1 and billed_as='overage' and reported_at is null and overage_invoice_id is null
          and occurred_at <= now() - $2::interval`, [d.org_id, window]);
      if (!(Number(now.cents) >= OVERAGE_INVOICE_MINIMUM_CENTS)) return;
      const id = newId("ovi");
      await db.query("insert into overage_invoices (id, org_id, amount_cents, events) values ($1,$2,$3,$4)", [id, d.org_id, Number(now.cents), now.events]);
      await db.query(`update usage_events set overage_invoice_id=$2 where org_id=$1 and billed_as='overage' and reported_at is null
        and overage_invoice_id is null and occurred_at <= now() - $3::interval`, [d.org_id, id, window]);
      await audit(db, d.org_id, "admin", "usage.overage_invoice_created", { overageInvoiceId: id, events: now.events, amountCents: Number(now.cents) });
      claimed++;
    });
  }

  const pending = await ctx.db.query(`select * from overage_invoices where status='pending' and created_at > now() - $1::interval
    order by created_at limit 100`, [OVERAGE_RESEND_WINDOW]);
  const out = { dryRun: false, created: claimed, sent: 0, failed: 0, needsReview: 0, belowMinimum, invoices: [] as { id: string; orgId: string; amountCents: number; providerInvoiceId: string }[] };
  for (const inv of pending) {
    try {
      const org = await getOrg(ctx.db, inv.org_id);
      const sent = await ctx.pay.sendInvoice({
        customerId: await customerId(ctx, org), dueDays: 14, amountCents: Number(inv.amount_cents), idempotencyKey: `overage_${inv.id}`,
        description: `Usage overage from more than ${METER_EVENT_MAX_AGE_DAYS} days ago (${inv.events} events)`,
        metadata: { overage_invoice_id: inv.id, org_id: inv.org_id },
      });
      await ctx.db.tx(async (db) => {
        // invoice.paid may already have landed (a customer balance pays it on finalize): keep the
        // Stripe id regardless, so refunds can still be matched, and only move a pending one to sent.
        await db.query(`update overage_invoices set provider_invoice_id=$2, invoice_url=$3, sent_at=coalesce(sent_at, now()),
          status = case when status='pending' then 'sent' else status end where id=$1`, [inv.id, sent.id, sent.url]);
        await db.query("update usage_events set reported_at=now() where overage_invoice_id=$1 and reported_at is null", [inv.id]);
      });
      out.sent++;
      out.invoices.push({ id: inv.id, orgId: inv.org_id, amountCents: Number(inv.amount_cents), providerInvoiceId: sent.id });
    } catch (err) {
      // Stays pending; the next run resends with the same key and finishes the same Stripe invoice.
      console.error("overage invoice failed; will retry", inv.id, err);
      out.failed++;
    }
  }
  const [stale] = await ctx.db.query(`select count(*)::int as n from overage_invoices where status='pending' and created_at <= now() - $1::interval`,
    [OVERAGE_RESEND_WINDOW]);
  out.needsReview = Number(stale.n);
  if (out.needsReview) console.warn(`usage: ${out.needsReview} overage invoices are still unsent after a day; check them in Stripe`);
  return out;
}

export const markOverageInvoicePaid = (db: Db, id: string) =>
  db.query("update overage_invoices set status='paid', paid_at=now() where id=$1 and status in ('pending','sent')", [id]);
