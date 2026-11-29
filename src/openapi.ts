/**
 * OpenAPI 3.1 description of the API, served at GET /v1/openapi.json for product teams.
 * test/openapi.test.ts fails when a registered route is missing here or a listed one doesn't exist.
 */

import { z } from "zod";
import { BODIES, QUERIES } from "./api-schemas.js";

type Auth = "none" | "org" | "admin" | "webhook" | "cron";
type Op = [method: "get" | "post" | "delete", path: string, tag: string, auth: Auth, summary: string];

const OPS: Op[] = [
  ["get", "/health", "Public", "none", "Liveness check"],
  ["get", "/billing/success", "Public", "none", "Fallback page after a completed Checkout"],
  ["get", "/billing/cancelled", "Public", "none", "Fallback page after a cancelled Checkout"],
  ["get", "/billing", "Public", "none", "Fallback page after the billing portal"],
  ["get", "/v1/openapi.json", "Public", "none", "This document"],
  ["get", "/v1/catalog", "Public", "none", "Plans, meters, hardware, marketplace terms and credit packs"],
  ["post", "/v1/signup", "Public", "none", "Create an org (name, email?, kind, referralCode?) and get its first API key. reCAPTCHA token in X-Recaptcha-Token when enabled"],
  ["get", "/v1/licences/public-key", "Licences", "none", "Ed25519 public key (PEM) for verifying licences offline"],
  ["post", "/v1/licences/verify", "Licences", "none", "Verify a signed licence token (signature, expiry, revocation)"],
  ["get", "/v1/drop", "Genesis Drop", "none", "Drop dates, tiers with spots taken, tokens, total registered"],
  ["get", "/v1/drop/wallets/{wallet}", "Genesis Drop", "none", "A registered Solana wallet's place, tier and picks"],
  ["post", "/v1/drop/registrations", "Genesis Drop", "none", "Register a Solana wallet (wallet, picks); re-registering keeps the place in line"],
  ["post", "/v1/webhooks/payments", "Webhooks", "webhook", "Stripe webhook (signature-verified, each event processed once)"],

  ["get", "/v1/me/entitlements", "Account", "org", "Plan, features, allowance used per product, credit balance"],
  ["post", "/v1/me/org", "Account", "org", "Rename the org or switch it between individual and business"],
  ["post", "/v1/me/cid-link", "Account", "org", "Billing hub: link this org to a Cumulus ID (needs X-Cid-Partner-Key and X-Cumulus-Id)"],
  ["get", "/v1/me/api-keys", "Account", "org", "List API keys (admin key or Cumulus ID owner)"],
  ["post", "/v1/me/api-keys", "Account", "org", "Create an API key (role: member | admin); the secret is returned once"],
  ["delete", "/v1/me/api-keys/{id}", "Account", "org", "Revoke an API key; the last admin key can't be revoked without a Cumulus ID link"],
  ["post", "/v1/subscriptions/checkout", "Billing", "org", "Stripe Checkout URL for a plan (planId, quantity?, returnUrl?)"],
  ["post", "/v1/billing/portal", "Billing", "org", "Stripe customer portal URL (returnUrl?)"],
  ["post", "/v1/usage", "Billing", "org", "Record usage (meter, quantity, idempotencyKey): included, overage, credits, or 402"],
  ["get", "/v1/usage", "Billing", "org", "Usage events, newest first (meter?, limit?, before?)"],
  ["get", "/v1/credits", "Billing", "org", "Credit balance and ledger, newest first (limit?, before?)"],
  ["post", "/v1/credits/checkout", "Billing", "org", "Checkout for a prepaid credit pack (packId, returnUrl?)"],
  ["post", "/v1/orders", "Hardware", "org", "Hardware order, paid in full or by deposit (items, shipping?, returnUrl?)"],
  ["get", "/v1/orders", "Hardware", "org", "The org's orders"],
  ["get", "/v1/orders/{id}", "Hardware", "org", "One of the org's orders"],
  ["post", "/v1/consents", "Marketplace", "org", "Grant data-licensing consent for a product"],
  ["delete", "/v1/consents/{product}", "Marketplace", "org", "Withdraw consent; delists every asset that relied on it"],
  ["post", "/v1/marketplace/assets", "Marketplace", "org", "List a consented data asset"],
  ["get", "/v1/marketplace/assets/mine", "Marketplace", "org", "Assets the org listed, with active licence counts"],
  ["get", "/v1/marketplace/{product}/assets", "Marketplace", "org", "Browse live assets for a product"],
  ["post", "/v1/marketplace/assets/{id}/licence", "Marketplace", "org", "Buy a licence for a permitted use (use, returnUrl?)"],
  ["get", "/v1/marketplace/licences", "Marketplace", "org", "Data licences the org holds"],
  ["post", "/v1/missions", "Marketplace", "org", "Post a buyer-funded mission (returnUrl?)"],
  ["get", "/v1/marketplace/{product}/missions", "Marketplace", "org", "Browse open missions for a product"],
  ["get", "/v1/missions/mine", "Marketplace", "org", "Missions the org posted, with submission counts"],
  ["get", "/v1/missions/{id}/submissions", "Marketplace", "org", "Buyer: a mission's submissions to review (status?)"],
  ["post", "/v1/missions/{id}/submissions", "Marketplace", "org", "Submit a listed asset to a mission"],
  ["post", "/v1/missions/{id}/cancel", "Marketplace", "org", "Cancel a mission and refund the unspent budget"],
  ["get", "/v1/submissions/mine", "Marketplace", "org", "Contributor: own submissions and their review"],
  ["post", "/v1/submissions/{id}/review", "Marketplace", "org", "Buyer: accept or reject a submission"],
  ["get", "/v1/earnings", "Payouts", "org", "Available and pending contributor earnings"],
  ["post", "/v1/payout-account", "Payouts", "org", "Set up a bank (Stripe Connect) or token payout account"],
  ["post", "/v1/payouts", "Payouts", "org", "Pay out available earnings"],
  ["post", "/v1/referral-codes", "Partners", "org", "Create a partner referral code"],
  ["get", "/v1/engagements", "Engagements", "org", "Engagements and milestones for the org"],
  ["post", "/v1/conjure", "Conjure", "org", "Start a Conjure forecast (not for military orgs)"],
  ["get", "/v1/conjure/{ticket}", "Conjure", "org", "Follow a Conjure forecast"],

  ["get", "/v1/admin/orgs/{id}", "Admin", "admin", "Support summary: plan, keys, credits, earnings, recent audit"],
  ["get", "/v1/admin/orgs/{id}/entitlements", "Admin", "admin", "An org's entitlements, for product backends"],
  ["post", "/v1/admin/orgs/{id}/credits", "Admin", "admin", "Promo credit or adjustment (deltaCents, reason, ref, note?)"],
  ["post", "/v1/admin/orgs/{id}/approve", "Admin", "admin", "Approve sales-assisted products for an org"],
  ["post", "/v1/admin/orgs/{id}/verify-defense", "Admin", "admin", "Mark a military org as defense-verified"],
  ["post", "/v1/admin/orgs/{id}/usage", "Admin", "admin", "Report usage for an org (product backends)"],
  ["post", "/v1/admin/engagements", "Admin", "admin", "Open an engagement with milestones"],
  ["post", "/v1/admin/milestones/{id}/invoice", "Admin", "admin", "Invoice a milestone"],
  ["post", "/v1/admin/orders/{id}/invoice-balance", "Admin", "admin", "Invoice an order's remaining balance (once)"],
  ["post", "/v1/admin/orders/{id}/fulfil", "Admin", "admin", "Mark a paid order fulfilled"],
  ["post", "/v1/admin/licences", "Admin", "admin", "Issue a signed licence"],
  ["delete", "/v1/admin/licences/{id}", "Admin", "admin", "Revoke a licence"],
  ["post", "/v1/admin/usage/flush", "Admin", "admin", "Retry overage reports that didn't reach Stripe"],
  ["get", "/v1/admin/reports/revenue", "Admin", "admin", "Revenue report across every stream"],
  ["get", "/cron/flush-usage", "Admin", "cron", "Manual usage flush (CRON_SECRET)"],
];

const SECURITY: Record<Auth, Record<string, string[]>[] | undefined> = {
  none: [],
  org: [{ orgApiKey: [] }, { cumulusId: [] }],
  admin: [{ adminKey: [] }],
  webhook: [{ stripeSignature: [] }],
  cron: [{ cronSecret: [] }],
};

export const OPENAPI_OPERATIONS = OPS.map(([method, path]) => ({ method, path }));

/** Routes that validate with another route's schema. */
const SAME_BODY: Record<string, string> = { "POST /v1/admin/orgs/{id}/usage": "POST /v1/usage" };

const jsonSchema = (s: z.ZodTypeAny) => {
  const { $schema: _drop, ...rest } = z.toJSONSchema(s, { io: "input", unrepresentable: "any" }) as Record<string, unknown>;
  return rest;
};

function queryParams(s: z.ZodTypeAny) {
  const js = jsonSchema(s) as { properties?: Record<string, unknown>; required?: string[] };
  return Object.entries(js.properties ?? {}).map(([name, schema]) => ({ name, in: "query", required: !!js.required?.includes(name), schema }));
}

export function openApiDocument(serverUrl?: string) {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const [method, path, tag, auth, summary] of OPS) {
    const key = `${method.toUpperCase()} ${path}`;
    const bodySchema = (BODIES as Record<string, z.ZodTypeAny>)[SAME_BODY[key] ?? key];
    const querySchema = (QUERIES as Record<string, z.ZodTypeAny>)[key];
    const params: Record<string, unknown>[] = [...path.matchAll(/\{(\w+)\}/g)].map((m) => ({ name: m[1], in: "path", required: true, schema: { type: "string" } }));
    if (querySchema) params.push(...queryParams(querySchema));
    (paths[path] ??= {})[method] = {
      tags: [tag], summary, security: SECURITY[auth],
      ...(params.length ? { parameters: params } : {}),
      ...(bodySchema ? { requestBody: { required: !bodySchema.safeParse({}).success, content: { "application/json": { schema: jsonSchema(bodySchema) } } } } : {}),
      responses: {
        "2XX": { description: "Success" },
        default: { description: "Error", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
      },
    };
  }
  return {
    openapi: "3.1.0",
    info: { title: "Infinitum revenue API", version: "1.0.0",
      description: "Billing and monetization for every Infinitum product. Money is in integer USD cents." },
    ...(serverUrl ? { servers: [{ url: serverUrl }] } : {}),
    paths,
    components: {
      securitySchemes: {
        orgApiKey: { type: "http", scheme: "bearer", description: "Org API key (ik_…) from signup or /v1/me/api-keys" },
        cumulusId: { type: "http", scheme: "bearer", bearerFormat: "JWT", description: "The signed-in user's Cumulus ID access token" },
        adminKey: { type: "http", scheme: "bearer", description: "Platform operator key" },
        cronSecret: { type: "http", scheme: "bearer", description: "CRON_SECRET" },
        stripeSignature: { type: "apiKey", in: "header", name: "stripe-signature" },
      },
      schemas: {
        Error: { type: "object", required: ["error"], properties: { error: { type: "object", required: ["code", "message"],
          properties: { code: { type: "string" }, message: { type: "string" }, issues: { type: "array" } } } } },
      },
    },
  };
}
