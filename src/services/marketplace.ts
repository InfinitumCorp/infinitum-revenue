/**
 * Consent-based data marketplace ([HRVST] packets, Cumulus Data Exchange, FABRIC aggregated insights,
 * SCALVS.ai agent templates), buyer-funded Missions, contributor earnings and payouts.
 *
 * Rules enforced here:
 *  - nothing is listed without an active consent for (product, "data_licensing");
 *  - withdrawing consent delists every asset that relied on it;
 *  - buyers can only license an asset for a use the contributor permitted;
 *  - earnings are held for the product's refund window before they can be paid out.
 */
import { newId, type Db } from "../db.js";
import { type Ctx, fail, audit } from "../context.js";
import { getMarketplace, MAX_CHECKOUT_CENTS, PAYOUT_MINIMUM_CENTS } from "../catalog.js";
import { checkReturnUrl, checkoutUrls, ensureCustomerId, type Org } from "./billing.js";
import { paymentFor } from "./refunds.js";
import { AmbiguousPaymentError } from "../payments.js";
import { isSolanaAddress } from "./drop.js";

const PURPOSE = "data_licensing";

// ------------------------------------------------------------- consent

export async function grantConsent(db: Db, org: Org, product: string, purpose = PURPOSE) {
  const [existing] = await db.query(
    "select * from consents where org_id=$1 and product=$2 and purpose=$3 and withdrawn_at is null", [org.id, product, purpose]);
  if (existing) return existing;
  const [c] = await db.query("insert into consents (id, org_id, product, purpose) values ($1,$2,$3,$4) returning *",
    [newId("cns"), org.id, product, purpose]);
  await audit(db, org.id, org.id, "consent.granted", { product, purpose });
  return c;
}

export async function withdrawConsent(db: Db, org: Org, product: string, purpose = PURPOSE) {
  return db.tx(async (tx) => {
    const rows = await tx.query(`update consents set withdrawn_at=now()
      where org_id=$1 and product=$2 and purpose=$3 and withdrawn_at is null returning id`, [org.id, product, purpose]);
    const ids = rows.map((r) => r.id);
    const delisted = ids.length
      ? await tx.query("update data_assets set status='withdrawn' where consent_id = any($1) and status='listed' returning id", [ids])
      : [];
    await audit(tx, org.id, org.id, "consent.withdrawn", { product, purpose, delisted: delisted.length });
    return { withdrawn: ids.length, delisted: delisted.length };
  });
}

// ------------------------------------------------------------- listings & licences

export async function listAsset(db: Db, org: Org, a: {
  product: string; title: string; description?: string; permittedUses: string[]; priceCents: number;
  contentHash: string; expiresAt?: string;
}) {
  if (!getMarketplace(a.product)) fail(400, "no_marketplace", `${a.product} has no data marketplace`);
  if (!a.permittedUses?.length) fail(400, "no_uses", "At least one permitted use is required");
  if (!Number.isInteger(a.priceCents) || a.priceCents < 100 || a.priceCents > MAX_CHECKOUT_CENTS)
    fail(400, "bad_price", `priceCents must be an integer from 100 to ${MAX_CHECKOUT_CENTS}`);
  const [consent] = await db.query(
    "select id from consents where org_id=$1 and product=$2 and purpose=$3 and withdrawn_at is null", [org.id, a.product, PURPOSE]);
  if (!consent) fail(403, "consent_required", "Grant data-licensing consent for this product before listing");
  const [asset] = await db.query(
    `insert into data_assets (id, contributor_org_id, product, title, description, consent_id, permitted_uses, price_cents, content_hash, expires_at)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning *`,
    [newId("ast"), org.id, a.product, a.title, a.description ?? null, consent.id, a.permittedUses, a.priceCents, a.contentHash, a.expiresAt ?? null]);
  return asset;
}

/** The contributor takes one listing down. Licences already sold stay valid. Idempotent. */
export async function withdrawAsset(db: Db, org: Org, assetId: string) {
  const [a] = await db.query("select id, status from data_assets where id=$1 and contributor_org_id=$2", [assetId, org.id]);
  if (!a) fail(404, "asset_not_found", "Asset not found");
  if (a.status !== "withdrawn") {
    await db.query("update data_assets set status='withdrawn' where id=$1", [assetId]);
    await audit(db, org.id, org.id, "asset.withdrawn", { assetId });
  }
  return { id: assetId, status: "withdrawn" };
}

const LIVE_ASSET = `a.status='listed' and (a.expires_at is null or a.expires_at > now())
  and exists (select 1 from consents c where c.id=a.consent_id and c.withdrawn_at is null)`;

export const browseAssets = (db: Db, product: string) =>
  db.query(`select a.id, a.product, a.title, a.description, a.permitted_uses, a.price_cents, a.content_hash, a.expires_at
    from data_assets a where a.product=$1 and ${LIVE_ASSET} order by a.created_at desc limit 200`, [product]);

export function splitRevenue(product: string, grossCents: number) {
  const terms = getMarketplace(product)!;
  const contributor = Math.floor((grossCents * terms.contributorShareBps) / 10000);
  return { contributor, platform: grossCents - contributor };
}

export async function buyLicence(ctx: Ctx, buyer: Org, assetId: string, permittedUse: string, returnUrl?: string) {
  const urls = checkoutUrls(ctx, returnUrl);
  if (buyer.kind === "individual") fail(403, "buyer_not_eligible", "Only verified business or government accounts can license data");
  const [asset] = await ctx.db.query(`select a.* from data_assets a where a.id=$1 and ${LIVE_ASSET}`, [assetId]);
  if (!asset) fail(404, "asset_unavailable", "Asset is not available");
  if (asset.contributor_org_id === buyer.id) fail(400, "own_asset", "Cannot license your own asset");
  if (!asset.permitted_uses.includes(permittedUse)) fail(403, "use_not_permitted", `Contributor has not permitted use "${permittedUse}"`);
  const gross = Number(asset.price_cents);
  const split = splitRevenue(asset.product, gross);
  const id = newId("lic");
  const session = await ctx.pay.paymentCheckout({
    customerId: await ensureCustomerId(ctx, buyer), orgId: buyer.id, purpose: "licence", ref: id,
    items: [{ name: `Data licence (${permittedUse}): ${asset.title}`, amountCents: gross, quantity: 1 }],
    ...urls,
  });
  await ctx.db.query(`insert into asset_licences (id, asset_id, buyer_org_id, permitted_use, gross_cents, contributor_cents, platform_cents, status, provider_session_id)
    values ($1,$2,$3,$4,$5,$6,$7,'pending_payment',$8)`, [id, asset.id, buyer.id, permittedUse, gross, split.contributor, split.platform, session.id]);
  return { licenceId: id, checkoutUrl: session.url, grossCents: gross };
}

/**
 * Activates a paid licence and credits the contributor. If the contributor withdrew consent or
 * delisted the asset while the buyer was paying, the licence is not activated and nothing is
 * credited: returns "withdrawn" so the caller refunds the buyer.
 */
export async function activateLicence(db: Db, licenceId: string): Promise<"activated" | "withdrawn" | "none"> {
  const [p] = await db.query(`select l.id, exists (select 1 from data_assets a where a.id=l.asset_id and ${LIVE_ASSET}) as live
    from asset_licences l where l.id=$1 and l.status='pending_payment' for update of l`, [licenceId]);
  if (!p) return "none";
  if (!p.live) {
    // refund_pending until the money has actually gone back (see sendAutomaticRefunds).
    await db.query("update asset_licences set status='refund_pending' where id=$1", [licenceId]);
    await audit(db, null, "payments", "licence.asset_withdrawn", { licenceId });
    return "withdrawn";
  }
  const [l] = await db.query(`update asset_licences set status='active' where id=$1 and status='pending_payment'
    returning *, (select contributor_org_id from data_assets where id=asset_id) as contributor, (select product from data_assets where id=asset_id) as product`, [licenceId]);
  if (!l) return "none";
  const hold = getMarketplace(l.product)!.holdDays;
  await credit(db, l.contributor, Number(l.contributor_cents), "licence", l.id, hold);
  return "activated";
}

// ------------------------------------------------------------- missions (buyer-funded bounties)

export async function createMission(ctx: Ctx, buyer: Org, a: {
  product: string; title: string; brief: string; permittedUse: string; rewardCents: number; slots: number; returnUrl?: string;
}) {
  const urls = checkoutUrls(ctx, a.returnUrl);
  if (buyer.kind === "individual") fail(403, "buyer_not_eligible", "Only verified business or government accounts can post missions");
  const terms = getMarketplace(a.product);
  if (!terms || terms.missionFeeBps === 0) fail(400, "no_missions", `${a.product} does not support missions`);
  if (!Number.isInteger(a.rewardCents) || a.rewardCents < 100 || !Number.isInteger(a.slots) || a.slots < 1)
    fail(400, "bad_budget", "rewardCents ≥ 100 and slots ≥ 1 are required");
  const budget = a.rewardCents * a.slots;
  const fee = Math.ceil((budget * terms!.missionFeeBps) / 10000);
  if (budget + fee > MAX_CHECKOUT_CENTS) fail(400, "bad_budget", "The mission budget plus fee is larger than a card payment allows");
  const id = newId("msn");
  const session = await ctx.pay.paymentCheckout({
    customerId: await ensureCustomerId(ctx, buyer), orgId: buyer.id, purpose: "mission", ref: id,
    items: [{ name: `Mission budget: ${a.title} (${a.slots} × $${(a.rewardCents / 100).toFixed(2)})`, amountCents: budget, quantity: 1 },
            { name: "Marketplace fee", amountCents: fee, quantity: 1 }],
    ...urls,
  });
  await ctx.db.query(`insert into missions (id, buyer_org_id, product, title, brief, permitted_use, reward_cents, slots, fee_cents, status, provider_session_id)
    values ($1,$2,$3,$4,$5,$6,$7,$8,$9,'pending_funding',$10)`,
    [id, buyer.id, a.product, a.title, a.brief, a.permittedUse, a.rewardCents, a.slots, fee, session.id]);
  return { missionId: id, budgetCents: budget, feeCents: fee, checkoutUrl: session.url };
}

/** Opens a funded mission. "cancelled" when the buyer cancelled it before paying: the caller refunds them. */
export async function fundMission(db: Db, missionId: string): Promise<"funded" | "cancelled" | "none"> {
  const [m] = await db.query(`update missions n set status = case when o.status='pending_funding' then 'open' else o.status end
    from missions o where n.id=o.id and n.id=$1 returning o.status as previous`, [missionId]);
  if (!m) return "none";
  if (m.previous === "pending_funding") return "funded";
  if (m.previous === "cancelled") {
    await audit(db, null, "payments", "mission.paid_after_cancel", { missionId });
    return "cancelled";
  }
  return "none";
}

export const openMissions = (db: Db, product: string) =>
  db.query(`select id, product, title, brief, permitted_use, reward_cents, slots, slots_filled from missions
    where product=$1 and status='open' order by created_at desc`, [product]);

export async function submitToMission(db: Db, contributor: Org, missionId: string, assetId: string) {
  const [m] = await db.query("select * from missions where id=$1 and status='open'", [missionId]);
  if (!m) fail(404, "mission_unavailable", "Mission is not open");
  // Paying yourself a reward out of a card payment you can later charge back is a cash-out, not a sale.
  if (m.buyer_org_id === contributor.id) fail(400, "own_mission", "Cannot submit to your own mission");
  const [a] = await db.query(`select a.* from data_assets a where a.id=$1 and a.contributor_org_id=$2 and ${LIVE_ASSET}`, [assetId, contributor.id]);
  if (!a) fail(404, "asset_unavailable", "Asset not found or not listed");
  if (a.product !== m.product || !a.permitted_uses.includes(m.permitted_use))
    fail(403, "use_not_permitted", "Asset does not permit this mission's use");
  const [s] = await db.query(`insert into mission_submissions (id, mission_id, contributor_org_id, asset_id) values ($1,$2,$3,$4)
    on conflict (mission_id, asset_id) do nothing returning *`, [newId("sbm"), missionId, contributor.id, assetId]);
  return s ?? fail(409, "duplicate_submission", "Asset already submitted to this mission");
}

export async function reviewSubmission(db: Db, buyer: Org, submissionId: string, accept: boolean) {
  return db.tx(async (tx) => {
    const [s] = await tx.query(`select s.*, m.buyer_org_id, m.reward_cents, m.slots, m.slots_filled, m.product, m.permitted_use,
        m.status as mission_status
      from mission_submissions s join missions m on m.id=s.mission_id where s.id=$1 for update of m`, [submissionId]);
    if (!s || s.buyer_org_id !== buyer.id) fail(404, "submission_not_found", "Submission not found");
    if (s.status !== "submitted") fail(409, "already_reviewed", "Submission already reviewed");
    // A cancelled mission's unspent budget has gone back to the buyer, so nothing is left to pay a reward from.
    if (accept && s.mission_status !== "open") fail(409, "mission_not_open", `Mission is ${s.mission_status}; no budget is left to pay a reward`);
    if (!accept) {
      await tx.query("update mission_submissions set status='rejected' where id=$1", [submissionId]);
      return { status: "rejected" };
    }
    if (s.slots_filled >= s.slots) fail(409, "mission_full", "All mission slots are filled");
    // Consent can be withdrawn (or the asset delisted) after submitting; then it can't be licensed.
    const [live] = await tx.query(`select 1 from data_assets a where a.id=$1 and ${LIVE_ASSET}`, [s.asset_id]);
    if (!live) fail(409, "asset_withdrawn", "The contributor has withdrawn this asset; reject the submission instead");
    await tx.query("update mission_submissions set status='accepted' where id=$1", [submissionId]);
    await tx.query(`update missions set slots_filled=slots_filled+1,
      status = case when slots_filled+1 >= slots then 'closed' else status end where id=$1`, [s.mission_id]);
    // The accepted asset is licensed to the buyer for the mission's use; the full reward goes to the contributor.
    await tx.query(`insert into asset_licences (id, asset_id, buyer_org_id, permitted_use, gross_cents, contributor_cents, platform_cents, status)
      values ($1,$2,$3,$4,$5,$5,0,'active')`, [newId("lic"), s.asset_id, buyer.id, s.permitted_use, s.reward_cents]);
    await credit(tx, s.contributor_org_id, Number(s.reward_cents), "mission", s.id, getMarketplace(s.product)!.holdDays);
    return { status: "accepted" };
  });
}

/**
 * Cancels a mission and refunds the unspent budget (unfilled slots) plus the matching share of the fee
 * to the buyer's original payment. Rewards already earned for accepted submissions are not refunded.
 */
export async function cancelMission(ctx: Ctx, buyer: Org, missionId: string) {
  const [m] = await ctx.db.query(`update missions n set status='cancelled' from missions o
    where n.id=o.id and n.id=$1 and n.buyer_org_id=$2 and o.status in ('open','pending_funding')
    returning n.*, o.status as previous_status`, [missionId, buyer.id]);
  if (!m) fail(404, "mission_not_found", "Mission not found or not cancellable");
  // Close its Checkout so the buyer can't pay for a mission they just cancelled (if they do anyway,
  // the payment webhook refunds it). Best effort.
  if (m.previous_status === "pending_funding" && m.provider_session_id)
    await ctx.pay.expireCheckout(m.provider_session_id).catch((err) => console.error("checkout expire failed", m.id, err));
  const unfilled = m.slots - m.slots_filled;
  // Only funded missions collected money.
  const refundDue = m.previous_status === "open" ? unfilled * Number(m.reward_cents) + Math.floor(Number(m.fee_cents) * unfilled / m.slots) : 0;
  let refundId: string | null = null;
  let refundError: string | undefined;
  if (refundDue > 0) {
    const payment = await paymentFor(ctx.db, "mission", m.id);
    if (payment) {
      try {
        refundId = (await ctx.pay.refund({ paymentIntentId: payment.payment_intent_id, amountCents: refundDue, idempotencyKey: `mission_cancel_${m.id}` })).id;
      } catch (err) {
        // The mission is already cancelled; record what is owed rather than failing the request.
        // A resend with the same idempotency key can't refund twice.
        refundError = err instanceof Error ? err.message : String(err);
        console.error("mission refund failed", m.id, err);
      }
    }
  }
  await audit(ctx.db, buyer.id, buyer.id, "mission.cancelled", { missionId, refundDueCents: refundDue, refundId, ...(refundError ? { refundError } : {}) });
  // refundId is null when the original payment cannot be matched or the refund call failed; it then has to be issued manually.
  return { missionId, refundDueCents: refundDue, refundId, refundIssued: refundId !== null || refundDue === 0 };
}

// ------------------------------------------------------------- the org's own marketplace records

/** Assets the org has listed, including withdrawn and expired ones, with how many licences each sold. */
export const myAssets = (db: Db, orgId: string) =>
  db.query(`select a.id, a.product, a.title, a.description, a.permitted_uses, a.price_cents, a.content_hash, a.expires_at, a.created_at,
      case when a.status='withdrawn' or exists (select 1 from consents c where c.id=a.consent_id and c.withdrawn_at is not null) then 'withdrawn'
           when a.expires_at is not null and a.expires_at <= now() then 'expired' else 'listed' end as status,
      (select count(*)::int from asset_licences l where l.asset_id=a.id and l.status='active') as licences_sold
    from data_assets a where a.contributor_org_id=$1 order by a.created_at desc limit 500`, [orgId]);

/** Licences the org bought (by checkout or through a mission), newest first. */
export const myLicences = (db: Db, orgId: string) =>
  db.query(`select l.id, l.asset_id, a.product, a.title, a.content_hash, l.permitted_use, l.gross_cents, l.status, l.created_at
    from asset_licences l join data_assets a on a.id=l.asset_id
    where l.buyer_org_id=$1 order by l.created_at desc limit 500`, [orgId]);

/** Missions the org posted, with submission counts by status. */
export const myMissions = (db: Db, orgId: string) =>
  db.query(`select m.id, m.product, m.title, m.brief, m.permitted_use, m.reward_cents, m.slots, m.slots_filled, m.fee_cents, m.status, m.created_at,
      (select count(*)::int from mission_submissions s where s.mission_id=m.id and s.status='submitted') as awaiting_review,
      (select count(*)::int from mission_submissions s where s.mission_id=m.id) as submissions
    from missions m where m.buyer_org_id=$1 order by m.created_at desc limit 500`, [orgId]);

/**
 * Submissions to one of the buyer's missions, for review. The asset is described so the buyer can
 * judge it; the contributor's identity is not shared.
 */
export async function missionSubmissions(db: Db, buyer: Org, missionId: string, status?: string) {
  const [m] = await db.query("select id from missions where id=$1 and buyer_org_id=$2", [missionId, buyer.id]);
  if (!m) fail(404, "mission_not_found", "Mission not found");
  return db.query(`select s.id, s.status, s.created_at, a.id as asset_id, a.title, a.description, a.content_hash
    from mission_submissions s join data_assets a on a.id=s.asset_id
    where s.mission_id=$1 and ($2::text is null or s.status=$2) order by s.created_at limit 1000`, [missionId, status ?? null]);
}

/** The contributor's own submissions and how they were reviewed. */
export const mySubmissions = (db: Db, orgId: string) =>
  db.query(`select s.id, s.mission_id, m.title as mission_title, m.reward_cents, s.asset_id, s.status, s.created_at
    from mission_submissions s join missions m on m.id=s.mission_id
    where s.contributor_org_id=$1 order by s.created_at desc limit 500`, [orgId]);

/** Earnings history: every credit, payout and reversal, newest first. */
export const earningsHistory = (db: Db, orgId: string) =>
  db.query(`select id, delta_cents, source, ref, available_at, created_at from earnings_ledger
    where org_id=$1 order by created_at desc, id limit 500`, [orgId]);

// ------------------------------------------------------------- earnings & payouts

async function credit(db: Db, orgId: string, cents: number, source: string, ref: string, holdDays: number) {
  if (cents <= 0) return;
  await db.query(`insert into earnings_ledger (id, org_id, delta_cents, source, ref, available_at)
    values ($1,$2,$3,$4,$5, now() + ($6 || ' days')::interval) on conflict (source, ref) do nothing`,
    [newId("ern"), orgId, cents, source, ref, String(holdDays)]);
}
export { credit as creditEarnings };

export async function earningsBalance(db: Db, orgId: string) {
  const [r] = await db.query(`select
      coalesce(sum(delta_cents) filter (where available_at <= now() or delta_cents < 0),0)::bigint as available,
      coalesce(sum(delta_cents) filter (where available_at > now() and delta_cents > 0),0)::bigint as pending
    from earnings_ledger where org_id=$1`, [orgId]);
  return { availableCents: Number(r.available), pendingCents: Number(r.pending) };
}

export async function setupPayoutAccount(ctx: Ctx, org: Org, a: { method: "bank" | "token"; walletAddress?: string; network?: string; returnUrl?: string }) {
  // Stripe sends the contributor back here after onboarding, and to the same URL if the link expires.
  const returnUrl = checkReturnUrl(ctx, a.returnUrl)?.toString() ?? `${ctx.config.publicUrl}/billing/payouts`;
  if (a.method === "token") {
    if (!ctx.config.tokenPayoutsEnabled) fail(403, "token_payouts_disabled", "Token payouts are not enabled");
    if (!a.walletAddress || !["ethereum", "base", "solana"].includes(a.network ?? "")) fail(400, "bad_wallet", "walletAddress and network (ethereum|base|solana) are required");
    // A typo here sends real money somewhere nobody can reach, so check the address fits the network.
    const wallet = a.walletAddress!.trim();
    const fits = a.network === "solana" ? isSolanaAddress(wallet) : /^0x[0-9a-fA-F]{40}$/.test(wallet);
    if (!fits) fail(400, "bad_wallet", `That isn't a valid ${a.network} address`);
    a = { ...a, walletAddress: wallet };
    await ctx.db.query(`insert into payout_accounts (org_id, method, wallet_address, network) values ($1,'token',$2,$3)
      on conflict (org_id) do update set method='token', wallet_address=$2, network=$3, updated_at=now()`, [org.id, a.walletAddress, a.network]);
    // Where money goes is worth a trail: a stolen key could redirect payouts.
    await audit(ctx.db, org.id, org.id, "payout_account.updated", { method: "token", network: a.network, walletAddress: a.walletAddress });
    return { method: "token" };
  }
  const [existing] = await ctx.db.query("select method, provider_account_id from payout_accounts where org_id=$1", [org.id]);
  const link = await ctx.pay.connectOnboarding({ existingAccountId: existing?.provider_account_id, email: org.email,
    returnUrl });
  await ctx.db.query(`insert into payout_accounts (org_id, method, provider_account_id) values ($1,'bank',$2)
    on conflict (org_id) do update set method='bank', provider_account_id=$2, updated_at=now()`, [org.id, link.accountId]);
  if (existing?.provider_account_id !== link.accountId || existing?.method !== "bank")
    await audit(ctx.db, org.id, org.id, "payout_account.updated", { method: "bank", accountId: link.accountId });
  return { method: "bank", onboardingUrl: link.url };
}

export const PAYOUT_STATUSES = ["pending", "sent", "failed"] as const;

/** Operator view of payouts, newest first, with the wallet a token payout goes to. */
export const listPayouts = (db: Db, status?: string) =>
  db.query(`select p.*, a.wallet_address, a.network from payouts p left join payout_accounts a on a.org_id=p.org_id
    where ($1::text is null or p.status=$1) order by p.created_at desc limit 200`, [status ?? null]);

/**
 * Operator: record how a token payout settled, until the on-chain settlement worker exists.
 * `sent` stores the transaction reference; `failed` returns the amount to the contributor's
 * available earnings. Bank payouts settle through Stripe and can't be changed here.
 */
export async function settleTokenPayout(db: Db, payoutId: string, outcome: { sent: true; ref: string } | { sent: false; reason: string }) {
  return db.tx(async (tx) => {
    const [p] = await tx.query("select * from payouts where id=$1 for update", [payoutId]);
    if (!p) fail(404, "payout_not_found", "Payout not found");
    if (p.method !== "token") fail(409, "not_token_payout", "Bank payouts settle through Stripe");
    if (p.status !== "pending") fail(409, "bad_state", `Payout is already ${p.status}`);
    if (outcome.sent) {
      await tx.query("update payouts set status='sent', provider_ref=$2 where id=$1", [p.id, outcome.ref]);
    } else {
      await tx.query("update payouts set status='failed' where id=$1", [p.id]);
      await tx.query(`insert into earnings_ledger (id, org_id, delta_cents, source, ref) values ($1,$2,$3,'reversal',$4)
        on conflict (source, ref) do nothing`, [newId("ern"), p.org_id, Number(p.amount_cents), p.id]);
    }
    await audit(tx, p.org_id, "admin", outcome.sent ? "payout.settled" : "payout.failed", { payoutId: p.id, ...outcome });
    const [out] = await tx.query("select * from payouts where id=$1", [p.id]);
    return out;
  });
}

export async function requestPayout(ctx: Ctx, org: Org) {
  const [acct] = await ctx.db.query("select * from payout_accounts where org_id=$1", [org.id]);
  if (!acct) fail(400, "no_payout_account", "Set up a payout account first");
  if (acct.method === "token" && !ctx.config.tokenPayoutsEnabled) fail(403, "token_payouts_disabled", "Token payouts are not enabled");

  const payout = await ctx.db.tx(async (db) => {
    await db.query("select pg_advisory_xact_lock(hashtext($1))", [`payout:${org.id}`]);
    const { availableCents } = await earningsBalance(db, org.id);
    if (availableCents < PAYOUT_MINIMUM_CENTS) fail(400, "below_minimum", `Minimum payout is $${PAYOUT_MINIMUM_CENTS / 100}`);
    const id = newId("pay");
    await db.query("insert into payouts (id, org_id, amount_cents, method, status) values ($1,$2,$3,$4,'pending')", [id, org.id, availableCents, acct.method]);
    await db.query("insert into earnings_ledger (id, org_id, delta_cents, source, ref) values ($1,$2,$3,'payout',$4)", [newId("ern"), org.id, -availableCents, id]);
    return { id, amountCents: availableCents };
  });

  if (acct.method === "token") {
    // Settled by the on-chain settlement worker (USDC/product token via FIRM Wallet); stays 'pending' until it confirms.
    return { ...payout, status: "pending" };
  }
  try {
    const status = await sendBankTransfer(ctx, { id: payout.id, orgId: org.id, amountCents: payout.amountCents }, acct.provider_account_id);
    return { ...payout, status };
  } catch (err) {
    // Stripe refused the transfer outright (most often: payout onboarding isn't finished). The payout
    // is failed and the earnings are available again, so tell the contributor rather than answer 500.
    const [p] = await ctx.db.query("select status from payouts where id=$1", [payout.id]);
    if (p?.status !== "failed") throw err;
    console.error("payout refused", payout.id, err);
    return fail(409, "payout_failed", "The bank transfer was refused. Finish setting up your payout account and try again; your earnings are still available.");
  }
}

/**
 * Sends a pending bank payout. The payout id is the idempotency key, so sending again (after a
 * timeout, or from the retry job) can never pay twice.
 *   sent    → Stripe made the transfer
 *   pending → we can't tell whether it did; it stays pending for retryPendingBankPayouts
 *   throws  → Stripe refused it; the payout is failed and the earnings are back
 */
async function sendBankTransfer(ctx: Ctx, p: { id: string; orgId: string; amountCents: number }, destination: string): Promise<"sent" | "pending"> {
  let transferId: string;
  try {
    transferId = (await ctx.pay.transfer({ destination, amountCents: p.amountCents, idempotencyKey: p.id })).id;
  } catch (err) {
    if (err instanceof AmbiguousPaymentError) {
      console.error("payout transfer unconfirmed; will retry", p.id, err.message);
      await audit(ctx.db, p.orgId, "payments", "payout.unconfirmed", { payoutId: p.id }).catch(() => {});
      return "pending";
    }
    await ctx.db.tx(async (tx) => {
      const [failed] = await tx.query("update payouts set status='failed' where id=$1 and status='pending' returning id", [p.id]);
      if (failed) await tx.query(`insert into earnings_ledger (id, org_id, delta_cents, source, ref) values ($1,$2,$3,'reversal',$4)
        on conflict (source, ref) do nothing`, [newId("ern"), p.orgId, p.amountCents, p.id]);
    });
    throw err;
  }
  const markSent = () => ctx.db.query("update payouts set status='sent', provider_ref=$2 where id=$1", [p.id, transferId]);
  try {
    await markSent();
  } catch (err) {
    // The bank already accepted the transfer: never put the earnings back. If this also fails the
    // payout stays pending, and the retry job finds the same transfer through the idempotency key.
    await markSent().catch(() => {});
    throw err;
  }
  return "sent";
}

/** Stripe keeps idempotency keys for 24 hours; past that a resend could pay twice, so a person checks. */
const RETRY_WINDOW = "23 hours";

/**
 * Resends bank payouts left pending by an unconfirmed transfer. Run on a schedule. Payouts too
 * new (possibly still in flight) are left alone; ones older than the idempotency window are
 * counted in `needsReview` for a person to check in the Stripe dashboard.
 */
export async function retryPendingBankPayouts(ctx: Ctx) {
  const rows = await ctx.db.query(`select p.id, p.org_id, p.amount_cents, a.provider_account_id from payouts p
    join payout_accounts a on a.org_id=p.org_id
    where p.method='bank' and p.status='pending' and a.provider_account_id is not null
      and p.created_at < now() - interval '5 minutes' and p.created_at > now() - $1::interval
    order by p.created_at limit 50`, [RETRY_WINDOW]);
  const out = { retried: rows.length, sent: 0, failed: 0, pending: 0, needsReview: 0 };
  for (const r of rows) {
    try {
      const status = await sendBankTransfer(ctx, { id: r.id, orgId: r.org_id, amountCents: Number(r.amount_cents) }, r.provider_account_id);
      out[status]++;
    } catch (err) {
      console.error("payout retry failed", r.id, err);
      const [p] = await ctx.db.query("select status from payouts where id=$1", [r.id]);
      if (p?.status === "failed") out.failed++; else out.pending++;
    }
  }
  const [stale] = await ctx.db.query(`select count(*)::int as n from payouts
    where method='bank' and status='pending' and created_at <= now() - $1::interval`, [RETRY_WINDOW]);
  out.needsReview = Number(stale.n);
  if (out.needsReview) console.warn(`payouts: ${out.needsReview} bank payouts are still pending after a day; check them in Stripe`);
  return out;
}
