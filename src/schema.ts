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
 * Balance invoices for deposit hardware orders. Kept out of the base migration
 * because that one has already been applied; `invoiceOrderBalance` stores the
 * invoice id here so an operator cannot invoice the same balance twice.
 */
export const ORDER_BALANCE_SCHEMA_SQL = String.raw`
alter table orders add column if not exists balance_invoice_id text;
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
 * Public signup throttle (13 Dec 2026). One row per org created through POST /v1/signup
 * with a known client IP. Only a keyed hash of the IP is stored, never the address,
 * and only for rate limiting. Its own migration so the applied ones stay untouched.
 */
export const SIGNUP_SCHEMA_SQL = String.raw`
create table if not exists signup_ips (
  org_id text primary key references orgs(id),
  ip_hash text not null,                        -- HMAC of client IP, for rate limiting only
  created_at timestamptz not null default now()
);
create index if not exists signup_ips_ip_idx on signup_ips(ip_hash, created_at);
`;

/**
 * Genesis Drop owner proof. Set when a registration or picks change carried a
 * valid ed25519 signature from the wallet's own key; from then on the wallet's
 * picks can only be changed by signed requests. Its own migration so the
 * applied ones stay untouched.
 */
export const DROP_OWNER_SCHEMA_SQL = String.raw`
alter table drop_registrations add column if not exists owner_verified_at timestamptz;
`;

/**
 * Genesis Drop replay guard (13 Dec 2026). The `issuedAt` of the newest signed
 * request accepted for a wallet. A signed request must carry a strictly later
 * `issuedAt`, so a captured signature can't be sent again inside its 10-minute
 * window to roll the picks back. Its own migration so the applied ones stay untouched.
 */
export const DROP_PROOF_REPLAY_SCHEMA_SQL = String.raw`
alter table drop_registrations add column if not exists owner_proof_at timestamptz;
`;

/**
 * Payout destination snapshot (13 Dec 2026). A token payout remembers the wallet
 * and network it was requested for, so changing the payout account later cannot
 * redirect it. The wallet is copied as stored (inf512 envelope when a master key
 * is set). Its own migration so the applied ones stay untouched.
 */
export const PAYOUT_DESTINATION_SCHEMA_SQL = String.raw`
alter table payouts add column if not exists destination text;
alter table payouts add column if not exists network text;
`;

/**
 * jsonb repair (14 Dec 2026). The Postgres adapter used to encode JSON twice, so order items,
 * shipping addresses and audit details were stored as a JSON string holding the JSON. Unwrap them.
 * Safe to run again. Its own migration so the applied ones stay untouched.
 */
export const JSONB_REPAIR_SCHEMA_SQL = String.raw`
update orders set items = (items #>> '{}')::jsonb where jsonb_typeof(items) = 'string';
update orders set shipping = (shipping #>> '{}')::jsonb where jsonb_typeof(shipping) = 'string';
update audit_log set detail = (detail #>> '{}')::jsonb where jsonb_typeof(detail) = 'string';
`;

/**
 * Ontology object store (20 Dec 2026). Instances of the governed object types in
 * src/ontology (Customer, Subscription, ...) as validated JSON, plus the links
 * between them, and the registry snapshot that defines both. Search, traversal and
 * metric queries run over these tables. Its own migration so the applied ones stay untouched.
 */
export const ONTOLOGY_SCHEMA_SQL = String.raw`
create table if not exists ontology_registry (
  id text primary key,
  snapshot jsonb not null,
  updated_at timestamptz not null default now()
);

create table if not exists ontology_objects (
  object_type text not null,
  pk text not null,
  props jsonb not null,
  version integer not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (object_type, pk)
);
create index if not exists ontology_objects_props_idx on ontology_objects using gin (props);

create table if not exists ontology_links (
  link_type text not null,
  source_type text not null,
  source_pk text not null,
  target_type text not null,
  target_pk text not null,
  created_at timestamptz not null default now(),
  primary key (link_type, source_pk, target_pk)
);
create index if not exists ontology_links_source_idx on ontology_links(source_type, source_pk);
create index if not exists ontology_links_target_idx on ontology_links(target_type, target_pk);
`;

/**
 * Ontology lineage (20 Dec 2026): the declared sources, columns, transforms and
 * consumers plus the edges between them, as one validated snapshot per graph id.
 * Edges derived from the registry are not stored; they are rebuilt on load.
 */
export const ONTOLOGY_LINEAGE_SCHEMA_SQL = String.raw`
create table if not exists ontology_lineage (
  id text primary key,
  snapshot jsonb not null,
  updated_at timestamptz not null default now()
);
`;

/**
 * Ontology action audit (20 Dec 2026): every action outcome (dry_run, applied,
 * denied, rejected) as one hash-chained entry. hash = sha256 of the canonical
 * entry, which includes the previous entry's hash. The trigger makes the table
 * append-only: updates, deletes and truncation are refused.
 */
export const ONTOLOGY_AUDIT_SCHEMA_SQL = String.raw`
create table if not exists ontology_audit (
  seq bigint primary key,
  at text not null,
  actor text not null,
  action text not null,
  outcome text not null check (outcome in ('dry_run', 'applied', 'denied', 'rejected')),
  entry jsonb not null,
  prev_hash text not null,
  hash text not null unique
);
create index if not exists ontology_audit_action_idx on ontology_audit(action, seq);
create index if not exists ontology_audit_actor_idx on ontology_audit(actor, seq);

create or replace function ontology_audit_append_only() returns trigger language plpgsql as $fn$
begin
  raise exception 'ontology_audit is append-only';
end
$fn$;
drop trigger if exists ontology_audit_no_change on ontology_audit;
create trigger ontology_audit_no_change before update or delete on ontology_audit
  for each row execute function ontology_audit_append_only();
drop trigger if exists ontology_audit_no_truncate on ontology_audit;
create trigger ontology_audit_no_truncate before truncate on ontology_audit
  for each statement execute function ontology_audit_append_only();
`;
