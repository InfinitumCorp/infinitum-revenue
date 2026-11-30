/** Operator revenue report across every stream. */
import type { Db } from "../db.js";
import { getPlan } from "../catalog.js";

export async function revenueReport(db: Db) {
  const subs = await db.query("select plan_id, product, quantity from subscriptions where status in ('active','trialing','past_due')");
  const mrrByProduct: Record<string, number> = {};
  for (const s of subs) {
    const p = getPlan(s.plan_id);
    if (!p) continue;
    const monthly = (p.priceCents * s.quantity) / (p.interval === "year" ? 12 : 1);
    mrrByProduct[s.product] = (mrrByProduct[s.product] ?? 0) + monthly;
  }
  const [ret] = await db.query(`select coalesce(sum(case when interval='year' then amount_cents / 12.0 else amount_cents end),0)::float8 as mrr,
      count(*)::int as n from retainers where status in ('active','past_due')`);
  const [usage] = await db.query(`select
      coalesce(sum(cost_cents) filter (where billed_as='overage'),0)::float8 as overage,
      coalesce(sum(cost_cents) filter (where billed_as='credits'),0)::float8 as credits
    from usage_events where occurred_at >= date_trunc('month', now())`);
  const [market] = await db.query(`select coalesce(sum(platform_cents),0)::bigint as licence_take,
      coalesce(sum(gross_cents),0)::bigint as gmv from asset_licences where status='active'`);
  const [missions] = await db.query("select coalesce(sum(fee_cents),0)::bigint as fees from missions where status in ('open','closed')");
  const [hardware] = await db.query(`select coalesce(sum(total_cents),0)::bigint as booked,
      coalesce(sum(total_cents - balance_cents) filter (where status <> 'pending_payment'),0)::bigint as collected
    from orders where status not in ('cancelled','refunded','pending_payment')`);
  const [services] = await db.query(`select coalesce(sum(amount_cents) filter (where status='paid'),0)::bigint as paid,
      coalesce(sum(amount_cents) filter (where status='invoiced'),0)::bigint as outstanding from milestones`);
  const [liab] = await db.query("select coalesce(sum(delta_cents),0)::bigint as owed from earnings_ledger");
  const [prepaid] = await db.query("select coalesce(sum(delta_cents),0)::bigint as unspent from credit_ledger");
  const [late] = await db.query(`select coalesce(sum(amount_cents) filter (where status in ('sent','paid')),0)::bigint as invoiced,
      coalesce(sum(amount_cents) filter (where status='paid'),0)::bigint as paid,
      coalesce(sum(amount_cents) filter (where status='pending'),0)::bigint as unsent from overage_invoices`);
  const [refunds] = await db.query(`select
      (select coalesce(sum(refunded_cents),0) from payments)::bigint as checkout,
      ((select coalesce(sum(refunded_cents),0) from milestones) + (select coalesce(sum(refunded_cents),0) from overage_invoices))::bigint as invoices`);
  // Paying = a live paid subscription or retainer. Free tiers and bundles don't count.
  const [funnel] = await db.query(`with paying as (
      select org_id from subscriptions where status in ('active','past_due') union
      select org_id from retainers where status in ('active','past_due'))
    select (select count(*) from orgs)::int as orgs,
      (select count(*) from paying)::int as paying,
      (select count(*) from orgs where created_at >= date_trunc('month', now()))::int as new_this_month,
      (select count(*) from referral_attributions)::int as referred,
      (select count(*) from referral_attributions a join paying p on p.org_id=a.org_id)::int as referred_paying`);
  const retainerMrr = Number(ret.mrr);
  const mrr = Object.values(mrrByProduct).reduce((a, b) => a + b, 0) + retainerMrr;
  return {
    currency: "usd", unit: "cents",
    customers: { orgs: funnel.orgs, paying: funnel.paying, newThisMonth: funnel.new_this_month,
      referred: funnel.referred, referredPaying: funnel.referred_paying },
    recurring: { mrr: Math.round(mrr), arr: Math.round(mrr * 12), byProduct: mrrByProduct,
      retainers: { mrr: Math.round(retainerMrr), count: Number(ret.n) } },
    usageThisMonth: { overage: usage.overage, prepaidCreditsConsumed: usage.credits },
    lateOverage: { invoiced: Number(late.invoiced), paid: Number(late.paid), unsent: Number(late.unsent) },
    /** All-time money returned: one-off Checkout payments, and our own invoices (milestones, late overage). */
    refunds: { checkout: Number(refunds.checkout), invoices: Number(refunds.invoices) },
    marketplace: { gmv: Number(market.gmv), licenceTake: Number(market.licence_take), missionFees: Number(missions.fees) },
    hardware: { booked: Number(hardware.booked), collected: Number(hardware.collected) },
    services: { paid: Number(services.paid), outstanding: Number(services.outstanding) },
    liabilities: { contributorEarningsOwed: Number(liab.owed), unspentPrepaidCredits: Number(prepaid.unspent) },
  };
}
