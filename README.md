# Infinitum revenue API

Billing and monetization backend for every Infinitum product: subscriptions, usage metering, prepaid credits,
hardware orders and deposits, a consented data marketplace with missions and payouts, milestone-billed
engagements (including ODIN°), signed on-prem licences, referrals and a revenue report.

See [MONETIZATION.md](MONETIZATION.md) for the strategy behind it.

**Stack:** TypeScript · Hono · Postgres (Supabase) · Stripe (Checkout, Billing Meters, Invoicing, Connect) · Cloudflare Workers

## Run locally (no accounts needed)

```bash
npm install
npm test          # end-to-end API tests on embedded Postgres + fake payments; test/postgres.test.ts also needs local Postgres server binaries and is skipped without them
npm run dev       # http://localhost:8787, data in ./.data, fake payments
```

## Hosting: Cloudflare Workers

`src/worker.ts` is the Worker entry, configured in `wrangler.jsonc`. Each request boots the Hono app with its own short-lived Postgres connection and closes it once the response is sent. The cron trigger (`*/15 * * * *`) runs the Stripe usage flush that used to be a Vercel Cron.

```bash
npm run dev:worker       # wrangler dev (needs DATABASE_URL in .dev.vars)
npm run build            # bundle check: wrangler deploy --dry-run --outdir dist
npm run deploy:preview   # upload a preview version (does not go live)
npm run deploy           # production deploy, which needs sign-off first
```

`npm run dev` still runs the plain Node server on embedded PGlite, with no accounts needed.

## Database: Supabase

Data lives in the shared **Infinitum Corp** Supabase project (ref `ivqiskeziohbbtkcvlun`) in the `infinitum_revenue` schema. Every table has RLS on with no policies, and `anon` and `authenticated` have no grants, so the Data API keys can't reach billing data. Only the Worker can, over `DATABASE_URL`. No Supabase key goes to any client.

- `supabase/migrations/20261107202600_infinitum_revenue.sql` is generated from `src/schema.ts` with `npm run db:gen`, and a test fails if the two drift. To change the schema, edit `src/schema.ts`, run `db:gen`, then add the change as a **new** migration file. Don't edit an applied one.
- Apply it with `npm run db:push` (`supabase db push`, after `supabase link --project-ref ivqiskeziohbbtkcvlun`). Because the project is shared, the CLI will report migration versions that other products pushed. If it does, apply this file in the SQL editor or with `psql "$DATABASE_URL" -f <file>` instead.
- After deploying the 14 Dec 2026 adapter fix, apply `supabase/migrations/20261214180000_jsonb_repair.sql`. Earlier builds stored order items, shipping addresses and audit details as a JSON string inside `jsonb`; this unwraps them. Deploy first, then apply, so no old Worker writes more such rows afterwards. It is safe to run twice.
- The Worker never migrates at request time. The Node server (`npm start` with `DATABASE_URL`) creates the schema and applies `src/schema.ts` on boot, as before.

## Environment variables

Set secrets with `npx wrangler secret put <NAME>` (or in the Cloudflare dashboard). For `wrangler dev`, put them in `.dev.vars`, which is git-ignored. Never commit them.

| Variable | Kind | Purpose |
|---|---|---|
| `DATABASE_URL` | secret, **required** | Supabase Postgres via the **session pooler** (port 5432) or a direct connection, for the Infinitum Corp project. The session-level `search_path` has to hold for the whole request, so don't use the transaction pooler (6543). |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` | secret, **required** | Real payments. Production refuses to start with the fake provider (`NODE_ENV=production` is set in `wrangler.jsonc`). |
| `ADMIN_API_KEY` | secret | At least 32 chars. Operator key for `/v1/admin/*` and for product backends reporting usage. |
| `LICENCE_SIGNING_KEY` | secret | Ed25519 PKCS8 PEM (`openssl genpkey -algorithm ed25519`). Needed for licences to stay valid across requests. Without it each request signs with a throwaway key. |
| `CUMULUS_ID_ISSUER` | var | Cumulus ID issuer for token sign-in. Default `https://id.cumuluscloud.app/realms/cumulus`; `off` disables it. |
| `CUMULUS_ID_AUDIENCES` | var | Optional comma-separated client ids; when set, a token's `azp`/`aud` must match one. |
| `CRON_SECRET` | secret | Protects the manual `GET /cron/flush-usage` route. The Worker's own cron trigger doesn't need it. |
| `RECAPTCHA_SECRET_KEY` | secret, optional | Standard reCAPTCHA v2/v3 secret (`https://www.google.com/recaptcha/api/siteverify`). Not reCAPTCHA Enterprise. When set, `POST /v1/signup` requires a token in the `X-Recaptcha-Token` header or a `recaptchaToken` JSON field. v2 passes on `success`; v3 must also score at least 0.5. Unset leaves signup unchanged. The site key stays in the product frontend. Checkout, portal and webhook routes are not challenged. |
| `PUBLIC_URL` | var | Fallback Checkout / portal landing pages (`/billing/success`, `/billing/cancelled`, `/billing`). |
| `RETURN_HOSTS` | var | Comma-separated product domains apps may pass as `returnUrl` on checkout, credits and portal calls; these origins also get CORS on the customer API. |
| `STRIPE_AUTOMATIC_TAX` | var | `true` to enable Stripe Tax (default `false` in `wrangler.jsonc`). |
| `TOKEN_PAYOUTS_ENABLED` | var | Leave `false` until the token programme has had legal review. |
| `INFINITUM_GEO_ENABLED` | var | `true` forces geo routing on. `false` forces it off. When unset, the persisted toggle is used. Default off. |
| `AWS_REGION`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | secret, optional | All three are required before either AWS adapter below turns on. `AWS_SESSION_TOKEN` is optional (temporary credentials). Unset, or set without the adapter's own variable, leaves behavior unchanged. |
| `SNS_TOPIC_ARN` | var, optional | After a verified Stripe webhook is processed (not on a bad signature, not on a duplicate), publish a minimal id-only notice to this SNS topic. |
| `CLOUDWATCH_NAMESPACE` | var, optional | Namespace for the three custom metrics below. Standard resolution, no dimensions. |
| `INF512_MASTER_KEY` | secret, optional | inf512-v1 at-rest sealing of sensitive DB fields (org email, order shipping, licence tokens, payout wallets). 64 bytes as 128 hex chars or base64. Unset keeps records plaintext with one warning. See `SECURITY-ENCRYPTION.md`. |

### Optional AWS (Always Free)

Off unless `AWS_REGION` plus access keys are set, and the adapter's own variable is set. Signing uses [aws4fetch](https://github.com/mhart/aws4fetch) (SigV4, Cloudflare Workers). Calls are queued after the response is decided, best-effort, with a 2 second timeout and no retries. A failure is logged by name and never changes the HTTP status. No `STRIPE_*` value is read or sent.

[SNS Always Free](https://aws.amazon.com/free/serverless/) includes 1,000,000 publishes and 100,000 HTTP/S deliveries a month. This worker only calls `Publish` to the topic ARN. It does not create subscriptions, does not set `PhoneNumber`, and does not send email or SMS (SMS is not free; do not attach those protocols to the topic). The message is `kind`, `eventId`, and identifier fields such as `orgId` or `invoiceId`. Amounts, metadata, emails, and card-like numbers are omitted.

[CloudWatch Always Free](https://aws.amazon.com/cloudwatch/pricing/) includes 10 custom metrics and 1 million API requests a month (`PutMetricData` counts; this worker never calls `GetMetricData`). Each unique dimension combination is another metric, so these three are sent with no dimensions, at 60-second resolution, in one batched request:

- `WebhookProcessed`
- `WebhookFailed`
- `CheckoutCreated` (subscription, credit, order, licence, and mission Checkout sessions)

### Geo routing (off by default)

Country and site-category annotation for cyber review uses the v2fly `geoip.dat` and `geosite.dat` datasets. Requests stay the same while it is off.

- `npx tsx src/server.ts --geo-routing on` (or `off` / `status`) persists the toggle in `.data/geo-routing.json`. The shipped default in `config/settings.json` is off.
- `npm run geo:fetch` downloads the pinned datasets into `data/geo/` and checks each file against the official `.sha256sum` asset and `geo-lock.json`. A mismatch stops the script. The binaries are not committed.
- Attribution is in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Loyalsoldier and sing-box builds are not used.

## Go live

1. `STRIPE_SECRET_KEY=sk_test_... npm run stripe:sync` creates products, prices (lookup keys `inf_<plan>`) and billing meters. Run it again whenever you change `src/catalog.ts`.
2. In Stripe, add a webhook to `https://<api>/v1/webhooks/payments` for `checkout.session.completed`, `checkout.session.async_payment_succeeded` (delayed payment methods such as bank debits), `customer.subscription.*`, `invoice.paid`, `invoice.payment_failed`, `charge.refunded` and `charge.dispute.closed`. Enable Connect (Express) for contributor payouts.
   Events may arrive in any order: a `canceled` or `incomplete_expired` subscription never becomes live again, and a late `incomplete` is ignored.
3. Set the secrets above, apply the Supabase migration, then deploy with `npm run deploy` (production, which needs sign-off first).

## API

Auth: `Authorization: Bearer <org API key>` (from signup), **or the signed-in user's Cumulus ID access token** (verified against `id.cumuluscloud.app` JWKS; each Cumulus ID gets its own billing org on first use), or the admin key for `/v1/admin/*`.

Product apps take payments by sending the user's Cumulus ID token to `POST /v1/subscriptions/checkout` with a `planId` and a `returnUrl` on their own domain (listed in `RETURN_HOSTS`), then redirecting to the returned Stripe Checkout `url`. `GET /v1/me/entitlements` tells the app which tier the user holds, and `POST /v1/billing/portal` opens Stripe's portal for upgrades and cancellation. No Stripe key ever goes to a product app.

| Method & path | What it does |
|---|---|
| `GET /v1/catalog` | Plans, meters, hardware, marketplace terms, credit packs |
| `POST /v1/signup` | Create an org (+ optional `referralCode`) → API key |
| `GET /v1/drop` | Genesis Drop (public): dates, tiers with spots taken, tokens, total registered |
| `POST /v1/drop/registrations` | Public. Register a Solana address (`wallet`, `picks`) → early-viewer number and tier; re-registering keeps the number. 5 new wallets per IP per day; picks can change once a minute per wallet (429 `too_many_updates`), re-sending the same picks is a no-op; closes at the snapshot. Optional owner proof: `signature` (base58 ed25519 by the wallet over `Infinitum Genesis Drop\nWallet: <wallet>\nPicks: <sorted,comma-joined>\nIssued: <issuedAt>`) plus `issuedAt` (ISO, within 10 min). A signed request marks the wallet `ownerVerified`; after that unsigned changes get 403 `signature_required`, and a bad or stale proof gets 401; each signed request needs an `issuedAt` later than the last one accepted for that wallet, so a reused proof gets 401 `replayed_signature` |
| `GET /v1/drop/wallets/:wallet` | Public. A registered wallet's number, tier and picks |
| `GET /v1/api-keys`, `POST /v1/api-keys`, `DELETE /v1/api-keys/:id` | List, create and revoke the org's API keys (10 active at most). A new key is shown once. To rotate: create, switch over, revoke the old one. The last active key can't be revoked (409 `last_api_key`) unless the org is linked to a Cumulus ID. A Cumulus ID token can list and revoke but not create (403 `api_key_required`) |
| `POST /v1/me/org` | Rename the org or switch it between `individual` and `business` (needed for business-only plans) |
| `GET /v1/me/entitlements` | Plan, features, allowance used per product, credit balance |
| `POST /v1/subscriptions/checkout` | Checkout URL for a plan (`planId`, `quantity` for seats). 409 `already_subscribed` if the product already has a subscription; 409 `payment_overdue` while one is `past_due`, `unpaid` or `paused` (send the user to the billing portal). Starting a checkout closes the earlier unpaid ones for that product; 409 `payment_processing` if Stripe already holds a subscription for it that is not confirmed here yet (retry shortly) |
| `POST /v1/billing/portal` | Stripe customer portal (upgrade, cancel, payment method) |
| `POST /v1/usage` | Record usage (`meter`, `quantity`, `idempotencyKey`) → included / overage / credits, or 402. Retrying a key replays the first result (`replay: true`); the same key with a different meter or quantity gets 409 `idempotency_key_reused` |
| `POST /v1/credits/checkout` | Buy a prepaid credit pack |
| `POST /v1/orders`, `GET /v1/orders` | Hardware order (full payment or deposit) |
| `POST /v1/consents`, `DELETE /v1/consents/:product` | Grant / withdraw data-licensing consent |
| `POST /v1/marketplace/assets` | List a consented data asset (title 200, description 5000, `contentHash` 256 characters; up to 20 `permittedUses` of 100 each) |
| `GET /v1/marketplace/:product/assets` | Browse live assets |
| `POST /v1/marketplace/assets/:id/licence` | Buy a licence for a permitted use |
| `POST /v1/missions`, `GET /v1/marketplace/:product/missions` | Post / browse buyer-funded missions (title 200, brief 5000, `permittedUse` 100 characters). Both browse routes return up to 200, newest first; when there are more, the places are shared between accounts in turns, so one account can't fill the page |
| `POST /v1/missions/:id/submissions`, `POST /v1/submissions/:id/review`, `POST /v1/missions/:id/cancel` | Mission workflow. A buyer can't submit to, or accept from, their own mission (400 `own_mission`) |
| `GET /v1/earnings`, `POST /v1/payout-account`, `POST /v1/payouts` | Contributor / partner earnings and payouts. A token account needs a `walletAddress` well formed for its `network` (Solana: base58, 32 bytes; `ethereum` / `base`: `0x` + 40 hex, not the zero address; no EIP-55 checksum check), else 400 `bad_wallet` |
| `GET /v1/admin/payouts/pending`, `POST /v1/admin/payouts/:id/sent`, `POST /v1/admin/payouts/:id/failed` | Operator: token payouts waiting to be sent on chain (wallet as requested) and unconfirmed or abandoned bank transfers (`method: "bank"`); record the `txRef`, or fail it with a `reason` to return the earnings |
| `GET /v1/admin/orgs/:id/api-keys`, `POST /v1/admin/orgs/:id/api-keys/revoke` | Operator: list an org's keys, and revoke one (`keyId`) or all of them at once, with a `reason` kept in the audit log. Revoking the last key of an org with no Cumulus ID link needs `lockOut: true` (else 409 `would_lock_out`); no replacement key is issued and there is no route to restore access. It does not end Cumulus ID token or billing hub access, and does not cancel subscriptions |
| `POST /v1/referral-codes` | Create a partner code |
| `GET /v1/engagements` | Client view of engagements and milestones |
| `GET /v1/ontology/schema`, `GET /v1/ontology/tools` | Ontology (docs/ONTOLOGY.md): governed object types, link types, metrics and actions, and MCP-style tool descriptors for agents |
| `GET /v1/ontology/objects/:type/:pk`, `POST /v1/ontology/objects/:type/search` | Read/search the caller's own ontology rows (policy-filtered; other orgs' keys answer 404). `POST` body: `filter`, `orderBy`, `limit`, `offset` |
| `GET /v1/ontology/objects/:type/:pk/neighbours`, `POST .../traverse` | Link traversal over the caller's readable rows (depth limit 6) |
| `POST /v1/ontology/actions/:name` | Dry-run (default) or apply a governed action (`targetPk`, `dryRun: false`, typed params). Org keys may only dry-run `change_plan` on their own subscriptions |
| `POST /v1/admin/ontology/metrics/:name`, `POST /v1/admin/ontology/paths` | Operator: evaluate a governed metric (MRR, ARR, churn rate, LTV; optional `groupBy`/`where`) and shortest link paths |
| `GET /v1/admin/ontology/lineage`, `.../lineage/impact`, `.../lineage/provenance`, `.../lineage/unsourced` | Operator: lineage graph, downstream impact and upstream provenance of an object or field, fields with no known source |
| `GET /v1/admin/ontology/audit`, `GET /v1/admin/ontology/audit/verify` | Operator: append-only hash-chained action audit log and its integrity check |
| `POST /v1/admin/ontology/sync` | Operator: import the real tables (`orgs`, `subscriptions`, `payments`, `usage_events`) and the plan catalog into the ontology store; idempotent, reports rejected rows |
| `POST /v1/licences/verify`, `GET /v1/licences/public-key` | Verify a signed licence (devices can verify offline with the public key) |
| `POST /v1/webhooks/payments` | Stripe webhook (signature-verified, processed once) |
| **Admin** | `orgs/:id/approve`, `orgs/:id/verify-defense`, `orgs/:id/usage`, `engagements`, `milestones/:id/invoice`, `orders/:id/invoice-balance`, `orders/:id/fulfil`, `licences` (issue/revoke), `usage/flush`, `reports/revenue` |

Product backends (SCALVS.ai, Cumulus, etc.) report usage with `POST /v1/admin/orgs/:orgId/usage` using the admin key, and gate
features with `GET /v1/me/entitlements` (or a 402 from `/usage`).

Overage that could not be sent to Stripe is retried by the usage flush. Stripe only accepts meter events from the
past 35 days, so older ones are no longer retried: the flush reports them as `expired` / `expiredCents` (and logs
an error). Invoice those by hand, then set their `usage_events.reported_at`.

## Known gaps

- Refunds and lost disputes are reversed automatically (credits clawed back, contributor share reversed, licence/order/mission closed on a full refund). Money already paid out to a contributor is not pulled back from their bank; it becomes a negative balance recovered from future earnings.
- A refund or lost dispute on an invoice payment also reverses the referrer's commission pro rata (the invoice is looked up in Stripe, so the API key needs read access to invoice payments). It does not change the order, milestone or subscription the invoice paid for.
- An order balance or milestone is marked paid only by its recorded invoice, or by a payment covering the full amount due. An invoice that fails part way is deleted or voided; if that also fails, its id is logged so it can be voided in Stripe.
- A mission cancelled before its Checkout payment arrives is refunded in full when the payment lands.
- Stripe can deliver a refund or lost dispute before the checkout event. It is kept in the audit log (`refund.unmatched`) and applied when the payment is recorded, so the purchase is fulfilled and then reversed.
- Cancelling a mission refunds the unspent budget automatically, less anything already returned on that payment (partial refund or lost dispute); if the original payment can't be matched, the response says `refundIssued: false` and the refund must be issued manually.
- A bank transfer that ends in a connection error or a Stripe server error may still have happened. The payout stays `pending` with the earnings held; look up the payout id (the transfer group) in Stripe, then record the transfer id through `.../sent`, or `.../failed` if there is none.
- If the process stops before it records a bank transfer's result, the payout stays `pending`. After 15 minutes it appears in the same operator list; check Stripe and settle it the same way.
- On-chain sending (token payouts via FIRM Wallet) is not automated: token payouts stay `pending` until the operator sends them and records the result through `/v1/admin/payouts`.
- No end-user UI; this is the API the site and products call.
- Not yet run against live Stripe; the Stripe adapter is typechecked, but only the fake provider is exercised by tests.
