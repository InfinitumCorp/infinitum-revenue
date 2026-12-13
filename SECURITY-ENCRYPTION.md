# Security: inf512-v1 encryption at rest

**There is no "AES-512".** Here, inf512-v1 means *512-bit key material*: a 512-bit master key and
AES-256-GCM (256-bit keys) with HKDF-SHA-512 subkey derivation. The reference implementation,
envelope spec and known-answer vectors are vendored unmodified in
[`third_party/inf512-v1/`](third_party/UPSTREAM.md) (upstream `InfinitumCorp/infinitum-crypto`,
commit `6d7b7751354059ee594cf3635e9cdf07780da371`). The envelope bytes are frozen; the vectors are
the contract.

## What is covered

Sensitive fields persisted in Postgres are sealed with AES-256-GCM envelopes (`INF5|1|1|1|0` header,
32-byte random salt, 12-byte random nonce, 16-byte tag). Each field's HKDF info string is
`inf512-v1|infinitum-revenue|<purpose>|<record id>`, binding the envelope to its row so an envelope
cannot be replayed onto another record.

| Field | Column | Purpose / info id | Where |
|---|---|---|---|
| Org email | `orgs.email` | `org_email` / org id | write: `createOrg`, `orgForCid`; open: `customerId`, payout onboarding |
| Order shipping address | `orders.shipping` (jsonb) | `order_shipping` / order id | write: `createOrder`; open: `GET /v1/orders` |
| Licence token | `licence_keys.token` | `licence_token` / licence id | write: `issueLicence` (never read back by app code) |
| Device fingerprint | `licence_keys.device_fingerprint` | `licence_device` / licence id | write: `issueLicence` |
| Payout wallet address | `payout_accounts.wallet_address` | `payout_wallet` / org id | write: `setupPayoutAccount`; open: `GET /v1/admin/payouts/pending` (response only, never written back) |
| Payout destination snapshot | `payouts.destination` | `payout_wallet` / org id | write: `requestPayout` (copy of the envelope above); open: `GET /v1/admin/payouts/pending` |

The WebCrypto GCM path (`third_party/inf512-v1/src/web.ts`) is used everywhere, producing envelopes
byte-identical to the Node path; this server runs on both Node and Cloudflare Workers with one code
path. Tests: [`test/inf512.test.ts`](test/inf512.test.ts) — frozen-vector KATs (GCM, XTS, HKDF,
HMAC-SHA-512, SHA-512, Argon2id, negative cases), round-trips through the real HTTP/service path on
PGlite, tamper (single flipped byte fails), wrong key, wrong info string / wrong record id, migration
of pre-existing plaintext, Node-vs-WebCrypto parity, and the no-master-key fallback.

## What is deliberately not covered

- **Transport**: TLS terminates at Cloudflare; connections to Supabase use TLS. Not handled here.
- **Equality-searchable fields**: `api_keys.key_hash` (SHA-256 of API keys),
  `drop_registrations.ip_hash` (truncated HMAC, rate limiting only), `cid_links.subject`,
  Stripe/provider ids, referral codes, wallets used as lookup keys. Sealing these would break index
  lookups; they stay hashed or plaintext by design.
- **Free-form searchable text**: org names, asset titles/descriptions, mission briefs, audit log
  details remain plaintext because product features query them directly.
- **Files / volumes / local DBs**: this service persists no local files (the WASM geo datasets and
  PGlite dev store are derived/public or ephemeral), so AES-256-XTS is not used anywhere here — XTS
  is for file/volume/DB encryption and is not faked in this codebase.
- **Keys inside a compromised running process**, metadata (column sizes, timing), and third-party
  internals (Stripe, Supabase-side storage snapshots/backups retain whatever was written when they
  were taken).

## Master key management

- Read once per process from the environment variable `INF512_MASTER_KEY`
  (`src/crypto/atrest.ts`): exactly 64 bytes as 128 hex chars, base64 or base64url. One master key
  serves this deployment; row-level separation comes from per-envelope salts + HKDF and the
  record-id-bound info strings.
- Generate: `node -e "console.log(require('crypto').randomBytes(64).toString('hex'))"`.
- Node deployments set it in `.env` (see `.env.example`); the Worker gets it via
  `wrangler secret put INF512_MASTER_KEY`. Never commit it.
- A malformed configured key throws at boot (fail fast). An unset key disables sealing: writes store
  plaintext and exactly one warning is logged — behaviour is otherwise unchanged.
- **Rotation**: generate a new key, then re-seal by reading each covered column through
  `AtRest.openText`/`openJson` with the old key and writing back with the new one (all sealed values
  carry their own salt, so old rows stay readable under the old key until rewritten). There is no
  built-in rotation job yet.

## Migration

Enveloped values carry a marker — text columns start with `inf5:` (base64url payload), jsonb
shipping stores `{"inf5":"inf5:…"}`. Reading is tolerant: any value without the marker passes
through unchanged (pre-inf512 plaintext), and the next write of that row seals it. There is no
backfill migration job; existing rows convert lazily. If the master key is later removed while
sealed values exist, reads of those fields throw rather than silently returning envelopes.
