# Infinitum revenue API

Billing and monetization backend for every Infinitum product: subscriptions, usage metering, prepaid credits,
hardware orders and deposits, a consented data marketplace with missions and payouts, milestone-billed
engagements (including ODIN°), signed on-prem licences, referrals and a revenue report.

See [MONETIZATION.md](MONETIZATION.md) for the strategy behind it.

**Stack:** TypeScript · Hono · Postgres (Supabase) · Stripe (Checkout, Billing Meters, Invoicing, Connect) · Cloudflare Workers

## Run locally (no accounts needed)

```bash
npm install
npm test          # end-to-end API tests on embedded Postgres + fake payments
npm run dev       # http://localhost:8787, data in ./.data, fake payments
```

The tests run on embedded PGlite. To run the core flows through postgres.js on a real Postgres too (as CI does), point `TEST_DATABASE_URL` at a scratch database. Its `infinitum_revenue` schema is dropped and recreated, so never use Supabase:

```bash
TEST_DATABASE_URL=postgres://rev:rev@127.0.0.1:5432/rev npm run test:pg
```

## Hosting: Cloudflare Workers

`src/worker.ts` is the Worker entry, configured in `wrangler.jsonc`. Each request boots the Hono app with its own short-lived Postgres connection and closes it once the response is sent. The cron trigger (`*/15 * * * *`) runs the Stripe usage flush that used to be a Vercel Cron, then resends bank payouts whose transfer outcome was unknown and automatic refunds that didn't go through (same idempotency keys, so never twice).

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
| `CRON_SECRET` | secret | Protects `GET /cron/run` (every scheduled job, as the Worker's cron runs them: point an external scheduler here when not on Workers) and `GET /cron/flush-usage`. The Worker's own cron trigger doesn't need it. |
| `RECAPTCHA_SECRET_KEY` | secret, optional | Standard reCAPTCHA v2/v3 secret (`https://www.google.com/recaptcha/api/siteverify`). Not reCAPTCHA Enterprise. When set, `POST /v1/signup` requires a token (and `POST /v1/drop/registrations` too when `RECAPTCHA_DROP=true`, once the drop page sends tokens from the matching site key) in the `X-Recaptcha-Token` header or a `recaptchaToken` JSON field. v2 passes on `success`; v3 must also score at least 0.5. Unset leaves signup unchanged. The site key stays in the product frontend. Checkout, portal and webhook routes are not challenged. |
| `PUBLIC_URL` | var | Fallback Checkout / portal / Connect landing pages (`/billing/success`, `/billing/cancelled`, `/billing`, `/billing/payouts`). |
| `RETURN_HOSTS` | var | Comma-separated product domains apps may pass as `returnUrl` on any call that opens Stripe; these origins also get CORS on the customer API. |
| `STRIPE_AUTOMATIC_TAX` | var | `true` to enable Stripe Tax (default `false` in `wrangler.jsonc`). |
| `TOKEN_PAYOUTS_ENABLED` | var | Leave `false` until the token programme has had legal review. |
| `INFINITUM_GEO_ENABLED` | var | `true` forces geo routing on. `false` forces it off. When unset, the persisted toggle is used. Default off. |
| `AWS_REGION`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | secret, optional | All three are required before either AWS adapter below turns on. `AWS_SESSION_TOKEN` is optional (temporary credentials). Unset, or set without the adapter's own variable, leaves behavior unchanged. |
| `SNS_TOPIC_ARN` | var, optional | After a verified Stripe webhook is processed (not on a bad signature, not on a duplicate), publish a minimal id-only notice to this SNS topic. |
| `CLOUDWATCH_NAMESPACE` | var, optional | Namespace for the three custom metrics below. Standard resolution, no dimensions. |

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
2. In Stripe, add a webhook to `https://<api>/v1/webhooks/payments` for `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.expired`, `customer.subscription.*`, `invoice.paid`, `invoice.payment_failed`, `charge.refunded` and `charge.dispute.closed`. Enable Connect (Express) for contributor payouts. Plan switches made in the customer portal are picked up from the new price's lookup key (`inf_<plan>`), so list only those prices as portal products.
3. Set the secrets above, apply the Supabase migration, then deploy with `npm run deploy` (production, which needs sign-off first).

## API

Auth: `Authorization: Bearer <org API key>` (from signup), **or the signed-in user's Cumulus ID access token** (verified against `id.cumuluscloud.app` JWKS; each Cumulus ID gets its own billing org on first use), or the admin key for `/v1/admin/*`.

Product apps take payments by sending the user's Cumulus ID token to `POST /v1/subscriptions/checkout` with a `planId` and a `returnUrl` on their own domain (listed in `RETURN_HOSTS`), then redirecting to the returned Stripe Checkout `url`. `GET /v1/me/entitlements` tells the app which tier the user holds, and `POST /v1/billing/portal` opens Stripe's portal for upgrades and cancellation. No Stripe key ever goes to a product app.

Every call that opens Stripe (`/subscriptions/checkout`, `/credits/checkout`, `/orders`, `/marketplace/assets/:id/licence`, `/missions`, `/billing/portal`, `/payout-account`) takes the same optional `returnUrl`. Checkout appends `billing=success&session_id=…` or `billing=cancelled` to it. A URL off `RETURN_HOSTS`, or one that isn't https, is refused with 400 before anything is created. Without one, the customer lands on this API's own `/billing/*` pages.

| Method & path | What it does |
|---|---|
| `GET /v1/catalog` | Plans, meters, hardware, marketplace terms, credit packs |
| `POST /v1/signup` | Create an org (+ optional `referralCode`) → API key |
| `GET /v1/drop` | Genesis Drop (public): dates, tiers with spots taken, tokens, total registered |
| `POST /v1/drop/registrations` | Public. Register a Solana address (`wallet`, `picks`) → early-viewer number and tier; re-registering keeps the number. 5 new wallets per IP per day; closes at the snapshot |
| `GET /v1/drop/wallets/:wallet` | Public. A registered wallet's number, tier and picks |
| `POST /v1/me/org` | Rename the org or switch it between `individual` and `business` (needed for business-only plans) |
| `GET /v1/me/api-keys`, `POST /v1/me/api-keys`, `DELETE /v1/me/api-keys/:id` | List (with when each was last used, to the hour), create (`role`: `admin` or `member`; the secret is shown once) and revoke the org's keys. Admin keys, a Cumulus ID token or the billing hub only. The last admin key can't be revoked unless the org has a linked Cumulus ID; at most 20 live keys |
| `GET /v1/me/entitlements` | Plan, features, allowance used per product, credit balance |
| `POST /v1/subscriptions/checkout` | Checkout URL for a plan (`planId`, `quantity` for seats) |
| `POST /v1/billing/portal` | Stripe customer portal (upgrade, cancel, payment method) |
| `GET /v1/me/usage?meter=&days=`, `GET /v1/me/credits` | Daily usage totals per meter and billing (last 1–366 days, default 30), and the prepaid credit ledger with its balance |
| `POST /v1/usage` | Record usage (`meter`, `quantity`, `idempotencyKey`) → included / overage / credits, or 402 |
| `POST /v1/credits/checkout` | Buy a prepaid credit pack |
| `POST /v1/orders`, `GET /v1/orders` | Hardware order (full payment or deposit) |
| `POST /v1/consents`, `DELETE /v1/consents/:product` | Grant / withdraw data-licensing consent |
| `POST /v1/marketplace/assets` | List a consented data asset |
| `DELETE /v1/marketplace/assets/:id` | Take one of your listings down (licences already sold stay valid) |
| `GET /v1/marketplace/:product/assets` | Browse live assets |
| `POST /v1/marketplace/assets/:id/licence` | Buy a licence for a permitted use |
| `POST /v1/missions`, `GET /v1/marketplace/:product/missions` | Post / browse buyer-funded missions |
| `POST /v1/missions/:id/submissions`, `POST /v1/submissions/:id/review`, `POST /v1/missions/:id/cancel` | Mission workflow |
| `GET /v1/missions`, `GET /v1/missions/:id/submissions?status=` | The buyer's missions with submissions awaiting review, and one mission's submissions (asset title, description and hash, not the contributor) to review |
| `GET /v1/me/assets`, `/v1/me/licences`, `/v1/me/submissions`, `/v1/earnings/history` | The org's own listings (listed, expired or withdrawn, with licences sold), licences bought, mission submissions, and earnings ledger |
| `GET /v1/earnings`, `POST /v1/payout-account`, `POST /v1/payouts` | Contributor / partner earnings and payouts |
| `POST /v1/referral-codes`, `GET /v1/referral-codes` | Create a partner code; list your codes with signups (all-time and still in the commission window) and your net referral commission |
| `GET /v1/engagements` | Client view of engagements, milestones and retainers |
| `GET /v1/me/licence-keys` | The org's signed on-prem / device licences with their state; the token is included while the licence is in force |
| `POST /v1/licences/verify`, `GET /v1/licences/public-key` | Verify a signed licence (devices can verify offline with the public key) |
| `POST /v1/webhooks/payments` | Stripe webhook (signature-verified, processed once) |
| **Admin** | `GET orgs?q=&kind=` (find an org by id, name, email, Stripe customer or Cumulus ID), `GET orgs/:id/audit?limit=`, `GET orgs/:id` (support view: plans, credits, earnings, subscriptions, payouts, orders, engagements), `GET payouts?status=`, `payouts/:id/settle` / `payouts/:id/fail` (token payouts), `subscriptions/duplicates` (orgs billed twice for one product), `refunds?status=` and `refunds/retry` (automatic refunds), `orgs/:id/approve`, `orgs/:id/unapprove`, `orgs/:id/verify-defense`, `orgs/:id/usage`, `engagements`, `engagements/:id/retainer` (hand over as a recurring invoiced retainer: `title`, `amountCents`, `interval`), `retainers/:id/end`, `milestones/:id/invoice`, `milestones/:id/void` (`reason`; pending only), `orders/:id/invoice-balance`, `orders/:id/fulfil`, `licences` (issue/revoke), `orgs/:id/licences`, `usage/flush`, `usage/invoice-expired`, `reports/revenue` |

Product backends (SCALVS.ai, Cumulus, etc.) report usage with `POST /v1/admin/orgs/:orgId/usage` using the admin key, and gate
features with `GET /v1/me/entitlements` (or a 402 from `/usage`).

## Known gaps

- Refunds and lost disputes are reversed automatically (a milestone or late-overage invoice refunded in full is marked `refunded` and leaves paid revenue; credits clawed back, contributor share reversed, licence/order/mission closed on a full refund, and a partner's referral commission taken back pro rata when the referred customer's invoice is refunded or charged back). Money already paid out to a contributor is not pulled back from their bank; it becomes a negative balance recovered from future earnings.
- Stripe delivers webhooks out of order. Each subscription remembers when the event it last applied was created and skips older ones, a canceled subscription is never revived by a late update, and a late `invoice.payment_failed` only moves a live subscription to `past_due`. Skipped events answer `stale: true`.
- Overage events Stripe can no longer accept (older than 35 days, for example after a long outage) are skipped by the usage flush and reported as `expired` with their total, so they don't block newer usage. `POST /v1/admin/usage/invoice-expired` bills those older than 36 days (a day's margin, so it never overlaps the flush) on one Stripe invoice per org (`?dryRun=true` lists what it would bill). Each event joins at most one invoice; an invoice whose send failed is resent by the next run with the same idempotency key, and one still unsent after 23 hours is counted as `needsReview`. Totals under $0.50 wait until more builds up. It is not on the cron, so late usage is never billed without an operator deciding to.
- A bank payout whose Stripe transfer timed out or hit a 5xx stays `pending` (the money is not handed back, so it can't be paid twice) and is resent by the cron with the same idempotency key. One still pending after 23 hours is counted as `needsReview` by `POST /v1/admin/payouts/retry` and has to be checked in Stripe by hand.
- A payment that buys nothing (the contributor withdrew consent, or the buyer cancelled the mission, while Checkout was open) is refunded automatically. The refund is recorded with the webhook event, sent right after, and retried by the cron under the same idempotency key; a licence shows `refund_pending` until it goes through. One Stripe refuses, or one still unsent after 23 hours, is listed by `GET /v1/admin/refunds?status=needs_review` for a person. Cancelling a mission that awaits funding also closes its Checkout.
- Cancelling a mission refunds the unspent budget through the same automatic-refund queue: if Stripe can't be reached the response says `refundIssued: false` and the cron sends it later; if the original payment can't be matched it is listed under `needs_review` for a person.
- Token settlement (on-chain payouts via FIRM Wallet) is not automated. Token payouts stay `pending` until an operator sends them and records the transaction with `POST /v1/admin/payouts/:id/settle` (`txRef`), or marks them failed with `/fail`, which returns the amount to the contributor's available earnings. Token payouts stay off (`TOKEN_PAYOUTS_ENABLED=false`) until legal review.
- No end-user UI; this is the API the site and products call.
- Not yet run against live Stripe. `test/stripe.test.ts` drives the real Stripe adapter with Stripe-signed webhooks and a recording HTTP double, so request shapes and event mapping are tested, but not Stripe's server-side validation.
