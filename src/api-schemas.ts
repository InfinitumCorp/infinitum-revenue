/**
 * Request schemas, keyed by "METHOD /path" in OpenAPI form. The routes in app.ts validate with
 * these, and /v1/openapi.json publishes them, so the document always matches what is accepted.
 */
import { z } from "zod";
import { PRODUCTS } from "./catalog.js";
import * as drop from "./services/drop.js";

const kind = z.enum(["individual", "business", "government", "military"]);
const product = z.enum(PRODUCTS);
const page = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50), before: z.string().max(64).optional() });

export const BODIES = {
  "POST /v1/signup": z.object({ name: z.string().min(1).max(200), email: z.email().optional(), kind: kind.default("business"),
      referralCode: z.string().max(32).optional() }),
  "POST /v1/licences/verify": z.object({ token: z.string().min(10) }),
  "POST /v1/drop/registrations": z.object({ wallet: z.string().min(32).max(44), picks: z.array(z.enum(drop.TICKERS)).min(1).max(drop.TICKERS.length) }),
  "POST /v1/admin/orgs/{id}/approve": z.object({ products: z.array(product).min(1) }),
  "POST /v1/admin/orgs/{id}/credits": z.object({ deltaCents: z.number().int().min(-10_000_000).max(10_000_000), reason: z.enum(["promo", "adjustment"]),
      ref: z.string().min(1).max(200), note: z.string().max(500).optional() }),
  "POST /v1/admin/engagements": z.object({ orgId: z.string(), practice: z.string(), title: z.string().min(1), confidential: z.boolean().optional(),
      milestones: z.array(z.object({ title: z.string().min(1), amountCents: z.number().int(), dueDays: z.number().int().min(0).max(120).optional() })).min(1).max(999) }),
  "POST /v1/admin/licences": z.object({ orgId: z.string(), product, edition: z.string(), seats: z.number().int().min(1),
      days: z.number().int().min(1).max(3650), deviceFingerprint: z.string().optional() }),
  "POST /v1/me/api-keys": z.object({ role: z.enum(["admin", "member"]).default("member") }),
  "POST /v1/me/org": z.object({ name: z.string().min(1).max(200).optional(), kind: z.enum(["individual", "business"]).optional() }),
  "POST /v1/subscriptions/checkout": z.object({ planId: z.string(), quantity: z.number().int().min(1).max(10000).default(1),
      returnUrl: z.string().max(2000).optional() }),
  "POST /v1/billing/portal": z.object({ returnUrl: z.string().max(2000).optional() }),
  "POST /v1/credits/checkout": z.object({ packId: z.string(), returnUrl: z.string().max(2000).optional() }),
  "POST /v1/orders": z.object({ items: z.array(z.object({ sku: z.string(), quantity: z.number().int().min(1).max(1000) })).min(1),
      shipping: z.record(z.string(), z.unknown()).optional(), returnUrl: z.string().max(2000).optional() }),
  "POST /v1/consents": z.object({ product, purpose: z.string().default("data_licensing") }),
  "POST /v1/marketplace/assets": z.object({ product, title: z.string().min(1).max(200), description: z.string().max(5000).optional(),
      permittedUses: z.array(z.string().min(1)).min(1), priceCents: z.number().int(), contentHash: z.string().min(16),
      expiresAt: z.iso.datetime().optional() }),
  "POST /v1/marketplace/assets/{id}/licence": z.object({ use: z.string(), returnUrl: z.string().max(2000).optional() }),
  "POST /v1/missions": z.object({ product, title: z.string().min(1), brief: z.string().min(1), permittedUse: z.string(),
      rewardCents: z.number().int(), slots: z.number().int(), returnUrl: z.string().max(2000).optional() }),
  "POST /v1/missions/{id}/submissions": z.object({ assetId: z.string() }),
  "POST /v1/submissions/{id}/review": z.object({ accept: z.boolean() }),
  "POST /v1/payout-account": z.object({ method: z.enum(["bank", "token"]), walletAddress: z.string().optional(), network: z.string().optional() }),
  "POST /v1/referral-codes": z.object({ code: z.string() }),
  "POST /v1/usage": z.object({ meter: z.string(), quantity: z.number().positive(), idempotencyKey: z.string().min(1).max(200) }),
} satisfies Record<string, z.ZodTypeAny>;

export const QUERIES = {
  "GET /v1/usage": page.extend({ meter: z.string().max(100).optional() }),
  "GET /v1/credits": page,
  "GET /v1/missions/{id}/submissions": z.object({ status: z.enum(["submitted", "accepted", "rejected"]).optional() }),
} satisfies Record<string, z.ZodTypeAny>;
