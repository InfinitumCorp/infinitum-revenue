import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { migrate, pgliteDb, type Db } from "../src/db.js";
import { FakePayments, type PaymentEvent } from "../src/payments.js";
import type { Ctx } from "../src/context.js";
import { flushUnreportedUsage } from "../src/services/billing.js";
import { withdrawConsent } from "../src/services/marketplace.js";

const ADMIN = "a".repeat(40);
let db: Db, pay: FakePayments, ctx: Ctx, app: ReturnType<typeof createApp>, evt = 0;

beforeEach(async () => {
  db = await pgliteDb();
  await migrate(db);
  pay = new FakePayments();
  ctx = { db, pay, config: { publicUrl: "https://infinitum.test", returnHosts: ["rchtch.app", "scalvs.app"], adminApiKey: ADMIN, tokenPayoutsEnabled: false } };
  app = createApp(ctx);
});

async function call(method: string, path: string, key?: string, body?: unknown) {
  const res = await app.request(path, {
    method, headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any; try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, body: json };
}
const webhook = (e: Omit<PaymentEvent, "eventId"> & { eventId?: string }) =>
  (app.request("/v1/webhooks/payments", { method: "POST", headers: { "stripe-signature": "test" },
    body: JSON.stringify({ eventId: e.eventId ?? `evt_${++evt}`, ...e }) }) as Promise<Response>).then((r) => r.json() as any);
const signup = async (name: string, kind = "business", referralCode?: string) =>
  (await call("POST", "/v1/signup", undefined, { name, kind, email: `${name.toLowerCase()}@x.test`, referralCode })).body as { orgId: string; apiKey: string };
const lastCheckout = () => [...pay.calls].reverse().find((c) => c.op.endsWith("Checkout"))!.args;

describe("catalog & auth", () => {
  it("publishes the catalog and rejects bad keys", async () => {
    const cat = await call("GET", "/v1/catalog");
    expect(cat.body.plans.length).toBeGreaterThan(30);
    expect(cat.body.hardware.some((h: any) => h.id === "throne_book_14")).toBe(true);
    expect((await call("GET", "/v1/me/entitlements", "ik_nope")).status).toBe(401);
    expect((await call("GET", "/v1/admin/reports/revenue", "wrong")).status).toBe(401);
  });
});

describe("$FIRM Suite", () => {
  it("comes with Cumulus://ID, Mail and Drive; a paid Drive plan still takes precedence", async () => {
    const cat = await call("GET", "/v1/catalog");
    const suite = cat.body.plans.find((p: any) => p.id === "firm_suite");
    expect(suite.features).toEqual(expect.arrayContaining(["cumulus_id", "cumulus_mail", "cumulus_drive", "any_token_swap"]));
    expect(suite.bundle).toContain("cumulus_drive_free");

    const { apiKey, orgId } = await signup("Satoshi", "individual");
    const ent = (await call("GET", "/v1/me/entitlements", apiKey)).body.products;
    const firm = ent.find((p: any) => p.product === "firm_wallet");
    expect(firm.plan).toBe("firm_suite");
    expect(firm.features).toEqual(expect.arrayContaining(["cumulus_id", "cumulus_mail", "cumulus_drive"]));
    const drive = ent.find((p: any) => p.product === "cumulus");
    expect(drive).toMatchObject({ plan: "cumulus_drive_free", grantedBy: "firm_suite", status: "bundled" });

    const co = await call("POST", "/v1/subscriptions/checkout", apiKey, { planId: "cumulus_drive_200" });
    expect(co.status).toBe(200);
    await webhook({ kind: "subscription.updated", orgId, planId: "cumulus_drive_200", status: "active", quantity: 1,
      providerSubscriptionId: "sub_drive", periodStart: new Date(), periodEnd: new Date(Date.now() + 864e5), cancelAtPeriodEnd: false } as any);
    const after = (await call("GET", "/v1/me/entitlements", apiKey)).body.products.find((p: any) => p.product === "cumulus");
    expect(after).toMatchObject({ plan: "cumulus_drive_200", grantedBy: null });
  });
});

describe("subscription events delivered out of order", () => {
  const setup = async () => {
    const { apiKey, orgId } = await signup("Grace", "individual");
    const send = (status: string) => webhook({ kind: "subscription.updated", orgId, planId: "cumulus_drive_200", status, quantity: 1,
      providerSubscriptionId: "sub_order", periodStart: new Date(), periodEnd: new Date(Date.now() + 864e5), cancelAtPeriodEnd: false } as any);
    const failed = () => webhook({ kind: "invoice.failed", invoiceId: "in_late", customerId: "cus_x", providerSubscriptionId: "sub_order" } as any);
    const stored = async () => (await db.query("select status from subscriptions where provider_subscription_id='sub_order'"))[0]!.status;
    const plan = async () => (await call("GET", "/v1/me/entitlements", apiKey)).body.products.find((p: any) => p.product === "cumulus").plan;
    return { send, failed, stored, plan };
  };

  it("never brings a cancelled subscription back", async () => {
    const { send, failed, stored, plan } = await setup();
    await send("active");
    await send("canceled");
    await send("active");
    await failed();
    await send("past_due");
    expect(await stored()).toBe("canceled");
    expect(await plan()).not.toBe("cumulus_drive_200");
  });

  it("ignores a late 'incomplete' but still follows real status changes", async () => {
    const { send, failed, stored, plan } = await setup();
    await send("incomplete");
    await failed();
    expect(await stored()).toBe("incomplete");
    await send("active");
    await send("incomplete");
    expect(await plan()).toBe("cumulus_drive_200");
    await failed();
    expect(await stored()).toBe("past_due");
    await send("active");
    expect(await stored()).toBe("active");
  });
});

describe("usage, free tiers and prepaid credits", () => {
  it("allows free allowance, blocks beyond it, then draws on credits; idempotent", async () => {
    const { apiKey, orgId } = await signup("Ada", "individual");
    const ok = await call("POST", "/v1/usage", apiKey, { meter: "scalvs_agent_task", quantity: 100, idempotencyKey: "u1" });
    expect(ok.body.billed_as).toBe("included");
    const blocked = await call("POST", "/v1/usage", apiKey, { meter: "scalvs_agent_task", quantity: 10, idempotencyKey: "u2" });
    expect(blocked.status).toBe(402);

    const co = await call("POST", "/v1/credits/checkout", apiKey, { packId: "credits_25" });
    expect(co.body.url).toContain("https://pay.test/");
    await webhook({ kind: "checkout.completed", sessionId: co.body.id, purpose: "credits", ref: "credits_25", orgId, amountCents: 2500 } as any);

    const paid = await call("POST", "/v1/usage", apiKey, { meter: "scalvs_agent_task", quantity: 10, idempotencyKey: "u2" });
    expect(paid.body.billed_as).toBe("credits");
    expect(Number(paid.body.cost_cents)).toBe(20);
    const replay = await call("POST", "/v1/usage", apiKey, { meter: "scalvs_agent_task", quantity: 10, idempotencyKey: "u2" });
    expect(replay.body.replay).toBe(true);
    const ent = await call("GET", "/v1/me/entitlements", apiKey);
    expect(ent.body.credits_cents).toBe(2480);
  });

  it("refuses an idempotency key reused for a different quantity or meter, recording nothing", async () => {
    const { apiKey, orgId } = await signup("Reuse", "individual");
    const first = { meter: "scalvs_agent_task", quantity: 2.5, idempotencyKey: "same" };
    expect((await call("POST", "/v1/usage", apiKey, first)).status).toBe(200);
    expect((await call("POST", "/v1/usage", apiKey, first)).body.replay).toBe(true);
    for (const change of [{ quantity: 3 }, { meter: "cndctr_execution_credit" }]) {
      const res = await call("POST", "/v1/usage", apiKey, { ...first, ...change });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe("idempotency_key_reused");
    }
    expect((await db.query<{ n: number }>("select count(*)::int as n from usage_events where org_id=$1", [orgId]))[0].n).toBe(1);
  });

  it("adopts the event a concurrent request inserted instead of charging a second time", async () => {
    const { apiKey, orgId } = await signup("Race", "individual");
    const co = await call("POST", "/v1/credits/checkout", apiKey, { packId: "credits_25" });
    await webhook({ kind: "checkout.completed", sessionId: co.body.id, purpose: "credits", ref: "credits_25", orgId, amountCents: 2500 } as any);
    const before = (await call("GET", "/v1/me/entitlements", apiKey)).body.credits_cents;

    // Simulate the other pooled connection committing the same idempotency key
    // while this one is between its post-lock re-read and the insert.
    let raced = false;
    const wrapper = (d: Db): Db => ({
      query: async (q, p = []) => {
        if (!raced && q.includes("insert into usage_events")) {
          raced = true;
          const [, o, meter, quantity, billedAs, cost, key] = p as any[];
          // Same transaction handle: the outer connection only runs one thing at a time.
          await d.query(`insert into usage_events (id, org_id, meter, quantity, billed_as, cost_cents, idempotency_key)
            values ('use_winner',$1,$2,$3,$4,$5,$6)`, [o, meter, quantity, billedAs, cost, key]);
        }
        return d.query(q, p);
      },
      tx: (fn) => d.tx((t) => fn(wrapper(t))),
      exec: (q) => d.exec(q),
    });
    const racedApp = createApp({ ...ctx, db: wrapper(db) });
    const res = await racedApp.request("/v1/usage", { method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ meter: "scalvs_agent_task", quantity: 150, idempotencyKey: "race" }) });
    expect(res.status).toBe(200);
    expect((await res.json() as any).replay).toBe(true);
    expect((await db.query<{ n: number }>("select count(*)::int as n from usage_events where org_id=$1", [orgId]))[0].n).toBe(1);
    expect((await call("GET", "/v1/me/entitlements", apiKey)).body.credits_cents).toBe(before);
  });
});

describe("credit spending lock", () => {
  it("takes an org-wide lock before reading the balance, so two meters can't spend the same credits", async () => {
    const { apiKey, orgId } = await signup("TwoMeters");
    const seen: string[] = [];
    const spy = (d: Db): Db => ({ ...d,
      query: <T>(q: string, p?: unknown[]) => {
        if (q.includes("pg_advisory_xact_lock")) seen.push(`lock ${p?.[0]}`);
        if (q.includes("sum(delta_cents)")) seen.push("balance");
        return d.query<T>(q, p);
      },
      tx: (fn) => d.tx((t) => fn(spy(t))),
    });
    const spied = createApp({ ...ctx, db: spy(db) });
    const res = await spied.request("/v1/usage", { method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ meter: "scalvs_agent_task", quantity: 100000, idempotencyKey: "lock1" }) });
    expect(res.status).toBe(402);
    expect(seen).toEqual([`lock ${orgId}:scalvs_agent_task`, `lock credits:${orgId}`, "balance"]);
  });
});

describe("usage flush", () => {
  it("keeps reporting when a recorded meter has been retired from the catalog", async () => {
    const { orgId } = await signup("Flush", "individual");
    await db.query("update orgs set provider_customer_id=$2 where id=$1", [orgId, "cus_flush"]);
    await db.query(`insert into usage_events (id, org_id, meter, quantity, billed_as, cost_cents, idempotency_key) values
      ('use_gone',$1,'retired_meter',5,'overage',10,'g1'), ('use_live',$1,'scalvs_agent_task',3,'overage',6,'g2')`, [orgId]);
    const out = await flushUnreportedUsage(ctx);
    expect(out).toEqual({ pending: 2, sent: 2 });
    expect((await db.query<{ reported_at: Date | null }>("select reported_at from usage_events where id='use_gone'"))[0].reported_at).not.toBeNull();
  });

  const overageOrg = async (name: string) => {
    const { orgId } = await signup(name, "individual");
    await db.query("update orgs set provider_customer_id=$2 where id=$1", [orgId, `cus_${name}`]);
    return orgId;
  };
  /** `n` unreported overage events of 2 cents each, the newest `daysAgo` days old. */
  const unreported = (orgId: string, prefix: string, n: number, daysAgo: number) => db.query(
    `insert into usage_events (id, org_id, meter, quantity, billed_as, cost_cents, idempotency_key, occurred_at)
     select $2::text || i, $1, 'scalvs_agent_task', 1, 'overage', 2, $2::text || i,
       now() - make_interval(days => $4::int, secs => i)
     from generate_series(1, $3::int) i`, [orgId, prefix, n, daysAgo]);

  it("is not blocked by events too old for the provider to accept, and says how many there are", async () => {
    const orgId = await overageOrg("Stale");
    await unreported(orgId, "use_old", 501, 40);
    await unreported(orgId, "use_new", 1, 34);
    const out = await flushUnreportedUsage(ctx);
    expect(out).toEqual({ pending: 1, sent: 1, expired: 501, expiredCents: 1002 });
    expect(pay.calls.filter((c) => c.op === "reportUsage").map((c) => c.args.identifier)).toEqual(["use_new1"]);
  });

  it("does not let one account's failing events hold back everyone else's", async () => {
    const broken = await overageOrg("Broken"), healthy = await overageOrg("Healthy");
    await unreported(broken, "use_bad", 501, 10);
    await unreported(healthy, "use_ok", 3, 1);
    const report = pay.reportUsage.bind(pay);
    pay.reportUsage = async (a: any) => {
      if (a.customerId === "cus_Broken") throw new Error("No such customer");
      return report(a);
    };
    expect(await flushUnreportedUsage(ctx)).toEqual({ pending: 500, sent: 3 });
  });
});

describe("subscriptions", () => {
  it("checks out, activates via webhook, bills overage to the provider", async () => {
    const { apiKey, orgId } = await signup("Acme");
    const co = await call("POST", "/v1/subscriptions/checkout", apiKey, { planId: "scalvs_pro" });
    expect(co.status).toBe(200);
    expect(lastCheckout().trialDays).toBe(14);

    const sub = { kind: "subscription.updated", providerSubscriptionId: "sub_1", orgId, planId: "scalvs_pro", status: "active",
      quantity: 1, periodStart: new Date(Date.now() - 86400000), periodEnd: new Date(Date.now() + 86400000 * 29), cancelAtPeriodEnd: false };
    await webhook({ ...sub, eventId: "evt_sub" } as any);
    expect((await webhook({ ...sub, eventId: "evt_sub" } as any)).duplicate).toBe(true);

    const dup = await call("POST", "/v1/subscriptions/checkout", apiKey, { planId: "scalvs_pro" });
    expect(dup.status).toBe(409);

    await call("POST", "/v1/usage", apiKey, { meter: "scalvs_agent_task", quantity: 1990, idempotencyKey: "a" });
    const over = await call("POST", "/v1/usage", apiKey, { meter: "scalvs_agent_task", quantity: 30, idempotencyKey: "b" });
    expect(over.body.billed_as).toBe("overage");
    const reported = pay.calls.filter((c) => c.op === "reportUsage");
    expect(reported).toHaveLength(1);
    expect(reported[0].args.quantity).toBe(20); // only the part beyond the 2,000 allowance

    const report = await call("GET", "/v1/admin/reports/revenue", ADMIN);
    expect(report.body.recurring.byProduct.scalvs).toBe(2900);
  });

  it("enforces channels: sales-assisted needs approval, contract plans never self-serve, kinds are respected", async () => {
    const { apiKey, orgId } = await signup("Bank");
    expect((await call("POST", "/v1/subscriptions/checkout", apiKey, { planId: "eidetic_enterprise" })).body.error.code).toBe("approval_required");
    await call("POST", `/v1/admin/orgs/${orgId}/approve`, ADMIN, { products: ["eidetic"] });
    expect((await call("POST", "/v1/subscriptions/checkout", apiKey, { planId: "eidetic_enterprise" })).status).toBe(200);
    expect((await call("POST", "/v1/subscriptions/checkout", apiKey, { planId: "odin_suite" })).body.error.code).toBe("plan_not_available");
    const person = await signup("Bob", "individual");
    expect((await call("POST", "/v1/subscriptions/checkout", person.apiKey, { planId: "spectre_starter" })).status).toBe(403);
  });
});

describe("hardware", () => {
  it("takes a deposit, invoices the balance, then fulfils", async () => {
    const { apiKey, orgId } = await signup("Ops");
    const o = await call("POST", "/v1/orders", apiKey, { items: [{ sku: "orbis_kit", quantity: 2 }] });
    expect(o.body).toMatchObject({ totalCents: 499800, dueNowCents: 99960, balanceCents: 399840 });
    await webhook({ kind: "checkout.completed", sessionId: "cs", purpose: "order", ref: o.body.orderId, orgId, amountCents: 99960 } as any);
    expect((await call("GET", "/v1/orders", apiKey)).body[0].status).toBe("deposit_paid");
    expect((await call("POST", `/v1/admin/orders/${o.body.orderId}/fulfil`, ADMIN)).status).toBe(409);

    await call("POST", `/v1/admin/orders/${o.body.orderId}/invoice-balance`, ADMIN);
    // A second click before payment must not send a second, orphaned invoice.
    expect((await call("POST", `/v1/admin/orders/${o.body.orderId}/invoice-balance`, ADMIN)).body.error.code).toBe("balance_already_invoiced");
    expect(pay.calls.filter((c) => c.op === "sendInvoice").length).toBe(1);
    await webhook({ kind: "invoice.paid", invoiceId: "in_1", customerId: `cus_${orgId}`, amountCents: 399840, metadata: { order_id: o.body.orderId } } as any);
    expect((await call("POST", `/v1/admin/orders/${o.body.orderId}/fulfil`, ADMIN)).body.status).toBe("fulfilled");
    expect((await call("POST", "/v1/orders", apiKey, { items: [{ sku: "daemon_warden_site", quantity: 1 }] })).body.error.code).toBe("contact_sales");
  });
});

describe("invoice settlement", () => {
  const paid = (orgId: string, invoiceId: string, amountCents: number, metadata: Record<string, string>) =>
    webhook({ kind: "invoice.paid", invoiceId, customerId: `cus_${orgId}`, amountCents, metadata } as any);

  it("does not settle an order balance from an empty or partial invoice left by a failed attempt", async () => {
    const { apiKey, orgId } = await signup("Ops");
    const o = await call("POST", "/v1/orders", apiKey, { items: [{ sku: "orbis_kit", quantity: 2 }] });
    const order_id = o.body.orderId as string;
    await webhook({ kind: "checkout.completed", sessionId: "cs", purpose: "order", ref: order_id, orgId, amountCents: 99960 } as any);
    const status = async () => (await call("GET", "/v1/orders", apiKey)).body[0].status;

    await paid(orgId, "in_orphan", 0, { order_id });
    expect(await status()).toBe("deposit_paid");
    const inv = await call("POST", `/v1/admin/orders/${order_id}/invoice-balance`, ADMIN);
    await paid(orgId, "in_orphan_2", 100, { order_id });
    expect(await status()).toBe("deposit_paid");
    // The recorded invoice settles it, even when nothing was charged (paid out of band in Stripe).
    await paid(orgId, inv.body.id, 0, { order_id });
    expect(await status()).toBe("paid");
  });

  it("settles a milestone only from its own invoice or one covering the full amount", async () => {
    const corp = await signup("Corp");
    const e = await call("POST", "/v1/admin/engagements", ADMIN, { orgId: corp.orgId, practice: "training", title: "t",
      milestones: [{ title: "m1", amountCents: 5000 }, { title: "m2", amountCents: 7000 }] });
    const [a, b] = e.body.milestones;
    const statuses = async () => (await call("GET", "/v1/engagements", corp.apiKey)).body[0].milestones.map((m: any) => m.status);

    const inv = await call("POST", `/v1/admin/milestones/${a.id}/invoice`, ADMIN);
    await paid(corp.orgId, "in_orphan", 0, { milestone_id: a.id });
    await paid(corp.orgId, "in_orphan_2", 0, { milestone_id: b.id });
    expect(await statuses()).toEqual(["invoiced", "pending"]);
    await paid(corp.orgId, inv.body.id, 0, { milestone_id: a.id });
    // Sent but never recorded, then paid in full: it must count, or the client is billed again.
    await paid(corp.orgId, "in_unrecorded", 7000, { milestone_id: b.id });
    expect(await statuses()).toEqual(["paid", "paid"]);
    expect((await call("POST", `/v1/admin/milestones/${b.id}/invoice`, ADMIN)).body.error.code).toBe("bad_state");
  });
});

describe("data marketplace", () => {
  it("requires consent, splits revenue, holds earnings, delists on withdrawal", async () => {
    const seller = await signup("Seller", "individual");
    const buyer = await signup("Retailer");
    const asset = { product: "hrvst", title: "Shelf gaps, 40 stores", permittedUses: ["retail_analytics"], priceCents: 10000, contentHash: "sha256:" + "f".repeat(64) };
    expect((await call("POST", "/v1/marketplace/assets", seller.apiKey, asset)).body.error.code).toBe("consent_required");
    await call("POST", "/v1/consents", seller.apiKey, { product: "hrvst" });
    const a = await call("POST", "/v1/marketplace/assets", seller.apiKey, asset);
    expect(a.status).toBe(201);

    expect((await call("POST", `/v1/marketplace/assets/${a.body.id}/licence`, buyer.apiKey, { use: "ad_targeting" })).body.error.code).toBe("use_not_permitted");
    const lic = await call("POST", `/v1/marketplace/assets/${a.body.id}/licence`, buyer.apiKey, { use: "retail_analytics" });
    await webhook({ kind: "checkout.completed", sessionId: "cs", purpose: "licence", ref: lic.body.licenceId, orgId: buyer.orgId, amountCents: 10000 } as any);
    expect((await call("GET", "/v1/earnings", seller.apiKey)).body).toEqual({ availableCents: 0, pendingCents: 8500 });

    const w = await call("DELETE", "/v1/consents/hrvst", seller.apiKey);
    expect(w.body.delisted).toBe(1);
    expect((await call("GET", "/v1/marketplace/hrvst/assets", buyer.apiKey)).body).toHaveLength(0);

    const report = await call("GET", "/v1/admin/reports/revenue", ADMIN);
    expect(report.body.marketplace).toMatchObject({ gmv: 10000, licenceTake: 1500 });
  });

  it("runs a funded mission end to end and pays out after the hold", async () => {
    const buyer = await signup("City", "government");
    const seller = await signup("Walker", "individual");
    const m = await call("POST", "/v1/missions", buyer.apiKey, { product: "hrvst", title: "Accessible entrances", brief: "Photograph ramps on Main St",
      permittedUse: "accessibility_mapping", rewardCents: 1500, slots: 2 });
    expect(m.body).toMatchObject({ budgetCents: 3000, feeCents: 600 });
    await webhook({ kind: "checkout.completed", sessionId: "cs", paymentIntentId: "pi_mission", purpose: "mission", ref: m.body.missionId, orgId: buyer.orgId, amountCents: 3600 } as any);

    await call("POST", "/v1/consents", seller.apiKey, { product: "hrvst" });
    const a = await call("POST", "/v1/marketplace/assets", seller.apiKey, { product: "hrvst", title: "Ramp at 12 Main", permittedUses: ["accessibility_mapping"], priceCents: 500, contentHash: "sha256:" + "a".repeat(64) });
    const s = await call("POST", `/v1/missions/${m.body.missionId}/submissions`, seller.apiKey, { assetId: a.body.id });
    expect((await call("POST", `/v1/submissions/${s.body.id}/review`, buyer.apiKey, { accept: true })).body.status).toBe("accepted");

    expect((await call("POST", "/v1/payout-account", seller.apiKey, { method: "token", walletAddress: "x", network: "solana" })).body.error.code).toBe("token_payouts_disabled");
    await call("POST", "/v1/payout-account", seller.apiKey, { method: "bank" });
    expect((await call("POST", "/v1/payouts", seller.apiKey)).body.error.code).toBe("below_minimum");
    await db.query("update earnings_ledger set available_at = now() - interval '1 day'"); // hold period passes
    const p = await call("POST", "/v1/payouts", seller.apiKey);
    expect(p.body).toMatchObject({ amountCents: 1500, status: "sent" });
    expect((await call("GET", "/v1/earnings", seller.apiKey)).body.availableCents).toBe(0);

    const c = await call("POST", `/v1/missions/${m.body.missionId}/cancel`, buyer.apiKey);
    expect(c.body.refundDueCents).toBe(1500 + 300);
    expect(c.body.refundIssued).toBe(true);
    expect(pay.calls.find((x) => x.op === "refund")!.args).toMatchObject({ paymentIntentId: "pi_mission", amountCents: 1800 });
    // Cancelling again must not issue a second refund.
    expect((await call("POST", `/v1/missions/${m.body.missionId}/cancel`, buyer.apiKey)).status).toBe(404);
    expect(pay.calls.filter((x) => x.op === "refund")).toHaveLength(1);
  });

  it("does not pay the same earnings twice when recording a successful transfer fails", async () => {
    const seller = await signup("Payee", "individual");
    await call("POST", "/v1/payout-account", seller.apiKey, { method: "bank" });
    await db.query(
      "insert into earnings_ledger (id, org_id, delta_cents, source, ref, available_at) values ($1,$2,$3,'mission',$4, now() - interval '1 day')",
      ["ern_seed", seller.orgId, 5000, "seed"],
    );
    const original = ctx.db.query.bind(ctx.db);
    let tripped = false;
    ctx.db.query = ((sql: string, params?: unknown[]) => {
      if (!tripped && sql.includes("status='sent'")) {
        tripped = true;
        throw new Error("db blip");
      }
      return original(sql, params);
    }) as typeof ctx.db.query;
    const res = await call("POST", "/v1/payouts", seller.apiKey);
    ctx.db.query = original;
    expect(res.status).toBe(500);
    expect(pay.calls.filter((c) => c.op === "transfer")).toHaveLength(1);
    expect((await call("GET", "/v1/earnings", seller.apiKey)).body.availableCents).toBe(0);
    const [row] = await db.query<{ status: string }>("select status from payouts where org_id=$1", [seller.orgId]);
    expect(row.status).toBe("sent");
  });

  it("restores earnings when the bank transfer itself fails", async () => {
    const seller = await signup("Payee", "individual");
    await call("POST", "/v1/payout-account", seller.apiKey, { method: "bank" });
    await db.query(
      "insert into earnings_ledger (id, org_id, delta_cents, source, ref, available_at) values ($1,$2,$3,'mission',$4, now() - interval '1 day')",
      ["ern_seed", seller.orgId, 5000, "seed"],
    );
    pay.transfer = async () => { throw new Error("stripe down"); };
    const res = await call("POST", "/v1/payouts", seller.apiKey);
    expect(res.status).toBe(500);
    expect((await call("GET", "/v1/earnings", seller.apiKey)).body.availableCents).toBe(5000);
    const [row] = await db.query<{ status: string }>("select status from payouts where org_id=$1", [seller.orgId]);
    expect(row.status).toBe("failed");
  });
});

describe("contracts, licences, referrals", () => {
  it("restricts ODIN° to verified defense orgs and bills milestones", async () => {
    const corp = await signup("Corp");
    const r = await call("POST", "/v1/admin/engagements", ADMIN, { orgId: corp.orgId, practice: "odin", title: "x", milestones: [{ title: "m", amountCents: 100 }] });
    expect(r.body.error.code).toBe("defense_only");

    const army = await signup("Army", "military");
    await call("POST", `/v1/admin/orgs/${army.orgId}/verify-defense`, ADMIN);
    const e = await call("POST", "/v1/admin/engagements", ADMIN, { orgId: army.orgId, practice: "odin", title: "ODIN° pilot",
      milestones: [{ title: "01 Assessment", amountCents: 25000000 }] });
    expect(e.body.confidential).toBe(true);
    const ms = e.body.milestones[0];
    await call("POST", `/v1/admin/milestones/${ms.id}/invoice`, ADMIN);
    expect(pay.calls.find((c) => c.op === "sendInvoice")!.args.description).not.toContain("ODIN");
    // Invoicing twice would leave the second invoice orphaned.
    expect((await call("POST", `/v1/admin/milestones/${ms.id}/invoice`, ADMIN)).body.error.code).toBe("bad_state");
    await webhook({ kind: "invoice.paid", invoiceId: "in_m", customerId: `cus_${army.orgId}`, amountCents: 25000000, metadata: { milestone_id: ms.id } } as any);
    expect((await call("GET", "/v1/engagements", army.apiKey)).body[0].milestones[0].status).toBe("paid");
  });

  it("issues verifiable licences and detects tampering and revocation", async () => {
    const o = await signup("DC");
    const l = await call("POST", "/v1/admin/licences", ADMIN, { orgId: o.orgId, product: "throne", edition: "rack_onprem", seats: 50, days: 365 });
    expect((await call("POST", "/v1/licences/verify", undefined, { token: l.body.token })).body.valid).toBe(true);
    const tampered = l.body.token.replace(/^./, (c: string) => (c === "e" ? "f" : "e"));
    expect((await call("POST", "/v1/licences/verify", undefined, { token: tampered })).body.valid).toBe(false);
    expect((await call("POST", "/v1/licences/verify", undefined, { token: `${l.body.token}.junk` })).body.reason).toBe("malformed");
    await call("DELETE", `/v1/admin/licences/${l.body.licenceId}`, ADMIN);
    expect((await call("POST", "/v1/licences/verify", undefined, { token: l.body.token })).body.reason).toBe("revoked");
  });

  it("pays referral commission on referred invoices", async () => {
    const partner = await signup("Partner");
    await call("POST", "/v1/referral-codes", partner.apiKey, { code: "veil-launch" });
    // Codes are stored uppercase; a lowercase signup must still attribute.
    const referred = await signup("NewCo", "business", "veil-launch");
    await call("POST", "/v1/billing/portal", referred.apiKey); // creates the customer
    await webhook({ kind: "invoice.paid", invoiceId: "in_r", customerId: `cus_${referred.orgId}`, amountCents: 9900, metadata: {} } as any);
    expect((await call("GET", "/v1/earnings", partner.apiKey)).body.pendingCents).toBe(1980);
  });

  const referredPair = async () => {
    const partner = await signup("Partner");
    await call("POST", "/v1/referral-codes", partner.apiKey, { code: "veil-launch" });
    const referred = await signup("NewCo", "business", "veil-launch");
    await call("POST", "/v1/billing/portal", referred.apiKey);
    pay.invoicePayments.set("pi_r", { invoiceId: "in_r", customerId: `cus_${referred.orgId}`, amountCents: 9900 });
    const paid = () => webhook({ kind: "invoice.paid", invoiceId: "in_r", customerId: `cus_${referred.orgId}`, amountCents: 9900, metadata: {} } as any);
    const net = async () => Number((await db.query("select coalesce(sum(delta_cents),0)::bigint as c from earnings_ledger where org_id=$1", [partner.orgId]))[0]!.c);
    return { paid, net };
  };
  const refund = (amountCents: number) => webhook({ kind: "charge.refunded", paymentIntentId: "pi_r", amountCents } as any);

  it("reverses referral commission pro rata when a referred invoice is refunded", async () => {
    const { paid, net } = await referredPair();
    await paid();
    expect((await refund(3300)).refund.commissionReversedCents).toBe(660);
    expect(await net()).toBe(1320);
    expect((await refund(3300)).refund.applied).toBe(false);
    await refund(9900);
    expect(await net()).toBe(0);
  });

  it("reverses referral commission when the refund arrives before invoice.paid", async () => {
    const { paid, net } = await referredPair();
    await refund(9900);
    expect(await net()).toBe(0);
    await paid();
    expect(await net()).toBe(0);
  });

  it("reverses referral commission on a lost dispute", async () => {
    const { paid, net } = await referredPair();
    await paid();
    await webhook({ kind: "dispute.lost", paymentIntentId: "pi_r", amountCents: 9900 } as any);
    expect(await net()).toBe(0);
  });
});

describe("refunds and disputes", () => {
  it("rejects a non-finite cumulative refund amount without touching the payment", async () => {
    const { orgId, apiKey } = await signup("CrN");
    const co = await call("POST", "/v1/credits/checkout", apiKey, { packId: "credits_100" });
    await webhook({ kind: "checkout.completed", sessionId: co.body.id, paymentIntentId: "pi_nan", purpose: "credits", ref: "credits_100", orgId, amountCents: 1000 } as any);
    const { applyRefund } = await import("../src/services/refunds.js");
    const r = await applyRefund(db, { paymentIntentId: "pi_nan", cumulativeCents: Number.NaN, eventId: "evt_nan" });
    expect(r).toEqual({ applied: false, reason: "invalid_amount" });
    const [p] = await db.query("select refunded_cents from payments where payment_intent_id='pi_nan'");
    expect(Number(p!.refunded_cents)).toBe(0);
  });

  it("ignores refunds on a zero-value payment instead of dividing by zero", async () => {
    const { orgId, apiKey } = await signup("CrV");
    const co = await call("POST", "/v1/credits/checkout", apiKey, { packId: "credits_100" });
    await webhook({ kind: "checkout.completed", sessionId: co.body.id, paymentIntentId: "pi_zero", purpose: "credits", ref: "credits_100", orgId, amountCents: 0 } as any);
    const before = (await call("GET", "/v1/me/entitlements", apiKey)).body.credits_cents;
    const r = await webhook({ kind: "charge.refunded", paymentIntentId: "pi_zero", amountCents: 500 } as any);
    expect(r.refund.applied).toBe(false);
    expect((await call("GET", "/v1/me/entitlements", apiKey)).body.credits_cents).toBe(before);
  });

  it("writes no zero-value ledger row when a refund claws back nothing", async () => {
    const { orgId, apiKey } = await signup("CrZ");
    const co = await call("POST", "/v1/credits/checkout", apiKey, { packId: "credits_100" });
    await webhook({ kind: "checkout.completed", sessionId: co.body.id, paymentIntentId: "pi_cz", purpose: "credits", ref: "credits_100", orgId, amountCents: 100000 } as any);
    const before = (await call("GET", "/v1/me/entitlements", apiKey)).body.credits_cents;
    const r = await webhook({ kind: "charge.refunded", paymentIntentId: "pi_cz", amountCents: 1 } as any);
    expect(r.refund.creditsClawedBackCents).toBe(0);
    expect((await call("GET", "/v1/me/entitlements", apiKey)).body.credits_cents).toBe(before);
  });

  it("claws back exactly the pack credits across partial refunds despite rounding", async () => {
    const { orgId, apiKey } = await signup("Cr");
    const co = await call("POST", "/v1/credits/checkout", apiKey, { packId: "credits_100" });
    await webhook({ kind: "checkout.completed", sessionId: co.body.id, paymentIntentId: "pi_c", purpose: "credits", ref: "credits_100", orgId, amountCents: 10000 } as any);
    const before = (await call("GET", "/v1/me/entitlements", apiKey)).body.credits_cents;
    for (const c of [3333, 6666, 10000]) await webhook({ kind: "charge.refunded", paymentIntentId: "pi_c", amountCents: c } as any);
    expect((await call("GET", "/v1/me/entitlements", apiKey)).body.credits_cents).toBe(before - 10500);
  });

  it("reverses the contributor share and ends the licence on a full refund, exactly once", async () => {
    const seller = await signup("S", "individual");
    const buyer = await signup("B");
    await call("POST", "/v1/consents", seller.apiKey, { product: "hrvst" });
    const a = await call("POST", "/v1/marketplace/assets", seller.apiKey, { product: "hrvst", title: "t", permittedUses: ["research"], priceCents: 10000, contentHash: "sha256:" + "b".repeat(64) });
    const lic = await call("POST", `/v1/marketplace/assets/${a.body.id}/licence`, buyer.apiKey, { use: "research" });
    await webhook({ kind: "checkout.completed", sessionId: "cs", paymentIntentId: "pi_l", purpose: "licence", ref: lic.body.licenceId, orgId: buyer.orgId, amountCents: 10000 } as any);

    const r = await webhook({ kind: "charge.refunded", eventId: "evt_ref1", paymentIntentId: "pi_l", amountCents: 10000 } as any);
    expect(r.refund).toMatchObject({ applied: true, contributorReversedCents: 8500, full: true });
    expect((await webhook({ kind: "charge.refunded", eventId: "evt_ref1", paymentIntentId: "pi_l", amountCents: 10000 } as any)).duplicate).toBe(true);
    expect((await webhook({ kind: "charge.refunded", paymentIntentId: "pi_l", amountCents: 10000 } as any)).refund.applied).toBe(false);

    const e = (await call("GET", "/v1/earnings", seller.apiKey)).body;
    expect(e.availableCents + e.pendingCents).toBe(0); // the held 7,000 is cancelled out by the reversal
    const report = await call("GET", "/v1/admin/reports/revenue", ADMIN);
    expect(report.body.marketplace.gmv).toBe(0);
  });

  it("reverses exactly the contributor share across partial licence refunds despite rounding", async () => {
    const seller = await signup("S", "individual");
    const buyer = await signup("B");
    await call("POST", "/v1/consents", seller.apiKey, { product: "hrvst" });
    const a = await call("POST", "/v1/marketplace/assets", seller.apiKey, { product: "hrvst", title: "t", permittedUses: ["research"], priceCents: 10000, contentHash: "sha256:" + "c".repeat(64) });
    const lic = await call("POST", `/v1/marketplace/assets/${a.body.id}/licence`, buyer.apiKey, { use: "research" });
    await webhook({ kind: "checkout.completed", sessionId: "cs", paymentIntentId: "pi_lp", purpose: "licence", ref: lic.body.licenceId, orgId: buyer.orgId, amountCents: 10000 } as any);
    const reversed: number[] = [];
    for (const c of [3333, 6666, 10000]) reversed.push((await webhook({ kind: "charge.refunded", paymentIntentId: "pi_lp", amountCents: c } as any)).refund.contributorReversedCents);
    expect(reversed.reduce((x, y) => x + y, 0)).toBe(8500);
    const e = (await call("GET", "/v1/earnings", seller.apiKey)).body;
    expect(e.availableCents + e.pendingCents).toBe(0);
  });

  it("refuses and fully refunds a licence paid after consent was withdrawn, without crediting the contributor", async () => {
    const seller = await signup("S2", "individual");
    const buyer = await signup("B2");
    await call("POST", "/v1/consents", seller.apiKey, { product: "hrvst" });
    const a = await call("POST", "/v1/marketplace/assets", seller.apiKey, { product: "hrvst", title: "t", permittedUses: ["research"], priceCents: 10000, contentHash: "sha256:" + "c".repeat(64) });
    const lic = await call("POST", `/v1/marketplace/assets/${a.body.id}/licence`, buyer.apiKey, { use: "research" });
    await withdrawConsent(db, { id: seller.orgId } as any, "hrvst");
    await webhook({ kind: "checkout.completed", sessionId: "cs", paymentIntentId: "pi_w", purpose: "licence", ref: lic.body.licenceId, orgId: buyer.orgId, amountCents: 10000 } as any);

    const [row] = await db.query("select status from asset_licences where id=$1", [lic.body.licenceId]);
    expect(row.status).toBe("refunded");
    const refunds = pay.calls.filter((c) => c.op === "refund");
    expect(refunds).toHaveLength(1);
    expect(refunds[0].args).toMatchObject({ paymentIntentId: "pi_w", amountCents: 10000, idempotencyKey: `licence_unavailable_${lic.body.licenceId}` });
    let e = (await call("GET", "/v1/earnings", seller.apiKey)).body;
    expect(e.availableCents + e.pendingCents).toBe(0);

    // The provider then reports the refund: nothing was credited, so nothing is reversed.
    const r = await webhook({ kind: "charge.refunded", paymentIntentId: "pi_w", amountCents: 10000 } as any);
    expect(r.refund).toMatchObject({ applied: true, contributorReversedCents: 0, full: true });
    e = (await call("GET", "/v1/earnings", seller.apiKey)).body;
    expect(e.availableCents + e.pendingCents).toBe(0);
  });

  it("claws back credits pro rata on a partial refund, blocking paid usage when negative", async () => {
    const { apiKey, orgId } = await signup("C", "individual");
    await webhook({ kind: "checkout.completed", sessionId: "cs_c", paymentIntentId: "pi_c", purpose: "credits", ref: "credits_100", orgId, amountCents: 10000 } as any);
    expect((await call("GET", "/v1/me/entitlements", apiKey)).body.credits_cents).toBe(10500);
    await webhook({ kind: "charge.refunded", paymentIntentId: "pi_c", amountCents: 5000 } as any);
    expect((await call("GET", "/v1/me/entitlements", apiKey)).body.credits_cents).toBe(5250);
    await webhook({ kind: "charge.refunded", paymentIntentId: "pi_c", amountCents: 10000 } as any);
    expect((await call("GET", "/v1/me/entitlements", apiKey)).body.credits_cents).toBe(0);
  });

  it("marks an order refunded when a chargeback is lost", async () => {
    const { apiKey, orgId } = await signup("D");
    const o = await call("POST", "/v1/orders", apiKey, { items: [{ sku: "eon_wearable", quantity: 1 }] });
    await webhook({ kind: "checkout.completed", sessionId: "cs", paymentIntentId: "pi_o", purpose: "order", ref: o.body.orderId, orgId, amountCents: o.body.dueNowCents } as any);
    await webhook({ kind: "dispute.lost", paymentIntentId: "pi_o", amountCents: o.body.dueNowCents } as any);
    expect((await call("GET", "/v1/orders", apiKey)).body[0].status).toBe("refunded");
  });
});

describe("app return URLs and CORS", () => {
  it("sends Checkout back to an allow-listed product URL", async () => {
    const { apiKey } = await signup("Ret");
    const co = await call("POST", "/v1/subscriptions/checkout", apiKey, { planId: "scalvs_pro", returnUrl: "https://scalvs.app/account?tab=plan#x" });
    expect(co.status).toBe(200);
    expect(lastCheckout().successUrl).toBe("https://scalvs.app/account?tab=plan&billing=success&session_id={CHECKOUT_SESSION_ID}");
    expect(lastCheckout().cancelUrl).toBe("https://scalvs.app/account?tab=plan&billing=cancelled");

    await call("POST", "/v1/credits/checkout", apiKey, { packId: "credits_25", returnUrl: "https://www.rchtch.app/" });
    expect(lastCheckout().successUrl).toBe("https://www.rchtch.app/?billing=success&session_id={CHECKOUT_SESSION_ID}");

    await call("POST", "/v1/billing/portal", apiKey, { returnUrl: "https://rchtch.app/settings" });
    expect([...pay.calls].reverse().find((c) => c.op === "billingPortal")!.args.returnUrl).toBe("https://rchtch.app/settings");
  });

  it("falls back to the API's own pages and rejects foreign or insecure return URLs", async () => {
    const { apiKey } = await signup("Ret2");
    await call("POST", "/v1/credits/checkout", apiKey, { packId: "credits_25" });
    expect(lastCheckout().successUrl).toBe("https://infinitum.test/billing/success?session_id={CHECKOUT_SESSION_ID}");
    for (const returnUrl of ["https://evil.example/", "http://scalvs.app/", "https://scalvs.app.evil.example/", "https://u:p@scalvs.app/", "nope"]) {
      const r = await call("POST", "/v1/subscriptions/checkout", apiKey, { planId: "scalvs_pro", returnUrl });
      expect(r.status, returnUrl).toBe(400);
    }
    const page = await app.request("/billing/success");
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Payment complete");
  });

  it("grants CORS only to allow-listed origins and never on admin routes", async () => {
    const pre = (path: string, origin: string) => app.request(path, { method: "OPTIONS",
      headers: { origin, "access-control-request-method": "POST" } });
    expect((await pre("/v1/subscriptions/checkout", "https://scalvs.app")).headers.get("access-control-allow-origin")).toBe("https://scalvs.app");
    expect((await pre("/v1/subscriptions/checkout", "https://evil.example")).headers.get("access-control-allow-origin")).toBeNull();
    expect((await pre("/v1/admin/reports/revenue", "https://scalvs.app")).headers.get("access-control-allow-origin")).toBeNull();
    // Browser apps withdraw consent with DELETE; the preflight must allow it.
    const del = await app.request("/v1/consents/hrvst", { method: "OPTIONS",
      headers: { origin: "https://scalvs.app", "access-control-request-method": "DELETE" } });
    expect(del.headers.get("access-control-allow-methods")).toContain("DELETE");
  });

  it("allow-lists METATRON¹⁰⁰ at mttrn.app in the deployed RETURN_HOSTS", async () => {
    const vars = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8").match(/"RETURN_HOSTS":\s*"([^"]+)"/);
    const returnHosts = vars![1].split(",");
    expect(returnHosts).toContain("mttrn.app");
    const mttrn = createApp({ ...ctx, config: { ...ctx.config, returnHosts } });
    const pre = await mttrn.request("/v1/subscriptions/checkout", { method: "OPTIONS",
      headers: { origin: "https://mttrn.app", "access-control-request-method": "POST" } });
    expect(pre.headers.get("access-control-allow-origin")).toBe("https://mttrn.app");
  });
});

describe("checkout while a subscription is unpaid", () => {
  // Stripe keeps collecting on these, so a second subscription would bill the customer twice.
  it.each(["past_due", "unpaid", "paused"])("refuses a second subscription while one is %s", async (status) => {
    const { apiKey, orgId } = await signup("Ada", "individual");
    const send = (s: string) => webhook({ kind: "subscription.updated", orgId, planId: "cumulus_drive_200", status: s, quantity: 1,
      providerSubscriptionId: "sub_owing", periodStart: new Date(), periodEnd: new Date(Date.now() + 864e5), cancelAtPeriodEnd: false } as any);
    const checkout = () => call("POST", "/v1/subscriptions/checkout", apiKey, { planId: "cumulus_drive_200" });
    await send(status);

    const refused = await checkout();
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe("payment_overdue");
    expect(pay.calls.some((c) => c.op === "subscriptionCheckout")).toBe(false);

    // Once Stripe has ended it, the customer can buy again.
    await send("canceled");
    expect((await checkout()).status).toBe(200);
  });
});

describe("abandoned subscription checkouts", () => {
  const checkout = (apiKey: string, planId: string) => call("POST", "/v1/subscriptions/checkout", apiKey, { planId });
  const states = () => [...pay.sessions.values()].map((s) => `${s.planId}:${s.status}`);

  it("closes the earlier unpaid checkout for the same product, so only one can be paid", async () => {
    const { apiKey } = await signup("Ada", "individual");
    const other = await signup("Bea", "individual");
    await checkout(other.apiKey, "cumulus_drive_200");
    await checkout(apiKey, "cumulus_drive_200");
    await checkout(apiKey, "scalvs_pro");
    expect((await checkout(apiKey, "cumulus_drive_200")).status).toBe(200);
    // Another customer's session and another product's stay payable.
    expect(states()).toEqual([
      "cumulus_drive_200:open", "cumulus_drive_200:expired", "scalvs_pro:open", "cumulus_drive_200:open",
    ]);
  });

  it("opens no new checkout while a paid one is still waiting for its webhook", async () => {
    const { apiKey, orgId } = await signup("Ada", "individual");
    await checkout(apiKey, "cumulus_drive_200");
    // Paid: Stripe holds the subscription and the session is no longer open, but no event has arrived.
    const [session] = pay.sessions.values();
    session.status = "complete";
    pay.subscriptions.push({ customerId: `cus_${orgId}`, planId: "cumulus_drive_200", status: "active" });

    const refused = await checkout(apiKey, "cumulus_drive_200");
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe("payment_processing");
    expect(states()).toEqual(["cumulus_drive_200:complete"]);
    // Other products can still be bought.
    expect((await checkout(apiKey, "scalvs_pro")).status).toBe(200);
  });

  it("opens no new checkout when an earlier one was paid while being closed", async () => {
    const { apiKey } = await signup("Ada", "individual");
    pay.expireSubscriptionCheckouts = async () => ({ paid: true });
    const refused = await checkout(apiKey, "cumulus_drive_200");
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe("payment_processing");
    expect(pay.calls.some((c) => c.op === "subscriptionCheckout")).toBe(false);
  });
});
