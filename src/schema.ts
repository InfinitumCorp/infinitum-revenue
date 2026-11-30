export const SCHEMA_SQL = String.raw`
-- Infinitum revenue backend schema. Idempotent: safe to run on every boot.
-- Money is stored as integer cents (bigint). Usage quantities as numeric.

create table if not exists orgs (
  id text primary key,
  name text not null,
  email text,
  kind text not null default 'business' check (kind in ('individual','business','government','military')),
  provider_customer_id text unique,
  approved_products text[] not null default '{}',      -- sales-assisted products cleared after KYB / purpose review
  verified_defense boolean not null default false,      -- set only by platform admins
  created_at timestamptz not null default now()
);

create table if not exists api_keys (
  id text primary key,
  org_id text not null references orgs(id),
  key_hash text not null unique,
  role text not null default 'admin' check (role in ('member','admin')),
  created_at timestamptz not null default now(),
  revoked_at timestamptz
);

create table if not exists subscriptions (
  id text primary key,
  org_id text not null references orgs(id),
  plan_id text not null,
  product text not null,
  status text not null,                  -- trialing | active | past_due | canceled | incomplete | unpaid
  quantity integer not null default 1,
  provider_subscription_id text unique,
  current_period_start timestamptz,
  current_period_end timestamptz,
  cancel_at_period_end boolean not null default false,
  updated_at timestamptz not null default now()
);
create index if not exists subscriptions_org_idx on subscriptions(org_id, product);

create table if not exists usage_events (
  id text primary key,
  org_id text not null references orgs(id),
  meter text not null,
  quantity numeric not null check (quantity > 0),
  billed_as text not null check (billed_as in ('included','overage','credits')),
  cost_cents numeric not null default 0,
  idempotency_key text not null,
  occurred_at timestamptz not null default now(),
  reported_at timestamptz,
  unique (org_id, idempotency_key)
);
create index if not exists usage_events_period_idx on usage_events(org_id, meter, occurred_at);

-- Prepaid credits (USD cents). Balance = sum(delta_cents).
create table if not exists credit_ledger (
  id text primary key,
  org_id text not null references orgs(id),
  delta_cents bigint not null,
  reason text not null,                  -- topup | usage | refund | promo | adjustment
  ref text,
  created_at timestamptz not null default now(),
  unique (reason, ref)
);

create table if not exists orders (
  id text primary key,
  org_id text not null references orgs(id),
  status text not null check (status in ('pending_payment','deposit_paid','paid','fulfilled','cancelled','refunded')),
  items jsonb not null,
  total_cents bigint not null,
  due_now_cents bigint not null,
  balance_cents bigint not null,
  provider_session_id text,
  shipping jsonb,
  created_at timestamptz not null default now()
);

-- Consent is granted per product and purpose and can be withdrawn at any time.
create table if not exists consents (
  id text primary key,
  org_id text not null references orgs(id),
  product text not null,
  purpose text not null,
  granted_at timestamptz not null default now(),
  withdrawn_at timestamptz
);
create index if not exists consents_lookup_idx on consents(org_id, product, purpose);

create table if not exists data_assets (
  id text primary key,
  contributor_org_id text not null references orgs(id),
  product text not null,
  title text not null,
  description text,
  consent_id text not null references consents(id),
  permitted_uses text[] not null,
  price_cents bigint not null check (price_cents > 0),
  content_hash text not null,
  status text not null default 'listed' check (status in ('listed','withdrawn')),
  expires_at timestamptz,
  created_at timestamptz not null default now()
);

create table if not exists asset_licences (
  id text primary key,
  asset_id text not null references data_assets(id),
  buyer_org_id text not null references orgs(id),
  permitted_use text not null,
  gross_cents bigint not null,
  contributor_cents bigint not null,
  platform_cents bigint not null,
  status text not null check (status in ('pending_payment','active','refunded')),
  provider_session_id text,
  created_at timestamptz not null default now()
);

create table if not exists missions (
  id text primary key,
  buyer_org_id text not null references orgs(id),
  product text not null,
  title text not null,
  brief text not null,
  permitted_use text not null,
  reward_cents bigint not null check (reward_cents > 0),
  slots integer not null check (slots > 0),
  slots_filled integer not null default 0,
  fee_cents bigint not null,
  status text not null check (status in ('pending_funding','open','closed','cancelled')),
  provider_session_id text,
  created_at timestamptz not null default now()
);

create table if not exists mission_submissions (
  id text primary key,
  mission_id text not null references missions(id),
  contributor_org_id text not null references orgs(id),
  asset_id text not null references data_assets(id),
  status text not null default 'submitted' check (status in ('submitted','accepted','rejected')),
  created_at timestamptz not null default now(),
  unique (mission_id, asset_id)
);

-- Contributor / partner earnings. Payouts are negative entries.
create table if not exists earnings_ledger (
  id text primary key,
  org_id text not null references orgs(id),
  delta_cents bigint not null,
  source text not null,                  -- licence | mission | referral | payout | reversal
  ref text not null,
  available_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  unique (source, ref)
);

create table if not exists payout_accounts (
  org_id text primary key references orgs(id),
  method text not null check (method in ('bank','token')),
  provider_account_id text,
  wallet_address text,
  network text,
  updated_at timestamptz not null default now()
);

create table if not exists payouts (
  id text primary key,
  org_id text not null references orgs(id),
  amount_cents bigint not null,
  method text not null,
  status text not null check (status in ('pending','sent','failed')),
  provider_ref text,
  created_at timestamptz not null default now()
);

-- Consulting, warfare advisory and managed-service engagements, billed by milestone.
create table if not exists engagements (
  id text primary key,
  org_id text not null references orgs(id),
  practice text not null,
  title text not null,
  confidential boolean not null default false,
  status text not null default 'proposed' check (status in ('proposed','active','completed','cancelled')),
  created_at timestamptz not null default now()
);

create table if not exists milestones (
  id text primary key,
  engagement_id text not null references engagements(id),
  title text not null,
  amount_cents bigint not null check (amount_cents > 0),
  status text not null default 'pending' check (status in ('pending','invoiced','paid','void')),
  provider_invoice_id text unique,
  invoice_url text,
  due_days integer not null default 30,
  paid_at timestamptz
);

-- Signed, offline-verifiable licences for on-prem / device software.
create table if not exists licence_keys (
  id text primary key,
  org_id text not null references orgs(id),
  product text not null,
  edition text not null,
  seats integer not null,
  device_fingerprint text,
  expires_at timestamptz not null,
  token text not null,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);

create table if not exists referral_codes (
  code text primary key,
  owner_org_id text not null references orgs(id),
  commission_bps integer not null default 2000,
  months integer not null default 12,
  created_at timestamptz not null default now()
);

create table if not exists referral_attributions (
  org_id text primary key references orgs(id),
  code text not null references referral_codes(code),
  created_at timestamptz not null default now()
);

-- One row per completed one-off payment, so refunds can be matched back to what was bought.
create table if not exists payments (
  payment_intent_id text primary key,
  org_id text not null references orgs(id),
  purpose text not null,                 -- credits | order | licence | mission
  ref text not null,
  amount_cents bigint not null,
  refunded_cents bigint not null default 0,
  created_at timestamptz not null default now()
);

create table if not exists webhook_events (
  id text primary key,
  type text not null,
  received_at timestamptz not null default now()
);

create table if not exists audit_log (
  id text primary key,
  org_id text,
  actor text not null,
  action text not null,
  detail jsonb,
  created_at timestamptz not null default now()
);
`;

/**
 * Genesis Drop (1 Jan 2027): early-viewer registrations for the Solana token drop.
 * Shipped as its own migration so the applied base migration stays untouched.
 * `seq` orders the queue; a wallet's early-viewer number is its rank by seq.
 */
export const DROP_SCHEMA_SQL = String.raw`
create table if not exists drop_registrations (
  wallet text primary key,                      -- Solana address (base58, 32-byte public key)
  seq bigint generated always as identity unique,
  picks text[] not null,                        -- tickers the wallet opted into
  ip_hash text,                                 -- sha256 of client IP + salt, for rate limiting only
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists drop_registrations_ip_idx on drop_registrations(ip_hash, created_at);
`;

/**
 * Cumulus ID sign-in (12 Nov 2026): a product app may call the customer API with the user's
 * Cumulus ID access token. Each Cumulus ID subject maps to one billing org, created on first use.
 * Shipped as its own migration so the applied ones stay untouched.
 */
export const CID_SCHEMA_SQL = String.raw`
create table if not exists cid_links (
  subject text primary key,                     -- Cumulus ID "sub" claim
  org_id text not null unique references orgs(id),
  created_at timestamptz not null default now()
);
`;

/**
 * Stripe event ordering (30 Nov 2026): Stripe does not deliver webhooks in order, so each
 * subscription remembers when the event it last applied was created, and older ones are skipped.
 */
export const SUBSCRIPTION_EVENT_ORDER_SQL = String.raw`
alter table subscriptions add column if not exists provider_event_at timestamptz;
`;

/**
 * Late overage (30 Nov 2026): overage Stripe's meters can no longer accept (older than 35 days)
 * is billed on a one-off invoice per org. Each usage event joins at most one such invoice.
 */
export const OVERAGE_INVOICES_SQL = String.raw`
create table if not exists overage_invoices (
  id text primary key,
  org_id text not null references orgs(id),
  amount_cents bigint not null check (amount_cents > 0),
  events integer not null,
  status text not null default 'pending' check (status in ('pending','sent','paid')),
  provider_invoice_id text unique,
  invoice_url text,
  created_at timestamptz not null default now(),
  sent_at timestamptz,
  paid_at timestamptz
);
alter table usage_events add column if not exists overage_invoice_id text references overage_invoices(id);
create index if not exists usage_events_overage_invoice_idx on usage_events(overage_invoice_id);
`;

/**
 * Invoice refunds (30 Nov 2026): a milestone or late-overage invoice refunded in full is marked
 * refunded, so it stops counting as paid revenue.
 */
export const INVOICE_REFUNDS_SQL = String.raw`
alter table milestones drop constraint if exists milestones_status_check;
alter table milestones add constraint milestones_status_check check (status in ('pending','invoiced','paid','void','refunded'));
alter table overage_invoices drop constraint if exists overage_invoices_status_check;
alter table overage_invoices add constraint overage_invoices_status_check check (status in ('pending','sent','paid','refunded'));
alter table milestones add column if not exists refunded_cents bigint not null default 0;
alter table overage_invoices add column if not exists refunded_cents bigint not null default 0;
`;

/** API key use (30 Nov 2026): when each key was last used, to the hour, so stale keys can be revoked. */
export const API_KEY_LAST_USED_SQL = String.raw`
alter table api_keys add column if not exists last_used_at timestamptz;
`;

/**
 * Automatic refunds (30 Nov 2026): money for something that was gone before the payment landed (an
 * asset withdrawn or a mission cancelled mid-Checkout) is owed back. Recorded with the webhook event,
 * sent right after, and retried by the cron under the same idempotency key until it goes through.
 */
export const AUTOMATIC_REFUNDS_SQL = String.raw`
create table if not exists automatic_refunds (
  ref text primary key,                         -- the licence or mission (or 'mission_cancel:<id>') the money is for
  org_id text references orgs(id),
  reason text not null,                         -- asset_withdrawn | mission_cancelled | mission_unspent
  payment_intent_id text,                       -- null: can't be refunded automatically
  amount_cents bigint not null,
  status text not null default 'pending' check (status in ('pending','sent','needs_review')),
  provider_refund_id text,
  attempts integer not null default 0,
  last_error text,
  created_at timestamptz not null default now(),
  sent_at timestamptz
);
alter table asset_licences drop constraint if exists asset_licences_status_check;
alter table asset_licences add constraint asset_licences_status_check check (status in ('pending_payment','active','refund_pending','refunded'));
`;

/**
 * Managed-service retainers (30 Nov 2026): an engagement handed over as a recurring Stripe
 * subscription, billed by invoice. Not a catalog plan, so it lives beside subscriptions.
 */
export const RETAINERS_SQL = String.raw`
create table if not exists retainers (
  id text primary key,
  engagement_id text not null references engagements(id),
  org_id text not null references orgs(id),
  title text not null,
  amount_cents bigint not null check (amount_cents > 0),
  interval text not null check (interval in ('month','year')),
  status text not null default 'incomplete',   -- Stripe subscription status
  provider_subscription_id text unique,
  current_period_end timestamptz,
  cancel_at_period_end boolean not null default false,
  provider_event_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists retainers_engagement_idx on retainers(engagement_id);
`;
