import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { migrate, pgliteDb } from "../src/db.js";
import { FakePayments } from "../src/payments.js";
import { MAX_CHECKOUT_CENTS } from "../src/catalog.js";

let app: ReturnType<typeof createApp>, pay: FakePayments;

beforeEach(async () => {
  const db = await pgliteDb();
  await migrate(db);
  pay = new FakePayments();
  app = createApp({ db, pay, config: { publicUrl: "https://infinitum.test", adminApiKey: "a".repeat(40), tokenPayoutsEnabled: false } });
});

async function call(method: string, path: string, key?: string, body?: unknown) {
  const res = await app.request(path, { method, headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as any };
}
const signup = async (kind = "business") => (await call("POST", "/v1/signup", undefined, { name: "Limits", kind })).body as { orgId: string; apiKey: string };
const checkouts = () => pay.calls.filter((c) => c.op.endsWith("Checkout")).length;

describe("inputs Stripe would refuse are refused first, with a 400", () => {
  it("caps a single card payment at Stripe's maximum", async () => {
    const { apiKey } = await signup();
    // 1,000 kits ($2.5M) is a ~$500k deposit: fine. Three such lines need a ~$1.5M deposit: too big for one card payment.
    expect((await call("POST", "/v1/orders", apiKey, { items: [{ sku: "orbis_kit", quantity: 1000 }] })).status).toBe(201);
    const kits = { sku: "orbis_kit", quantity: 1000 };
    const huge = await call("POST", "/v1/orders", apiKey, { items: [kits, kits, kits] });
    expect(huge.status).toBe(400);
    expect(huge.body.error.code).toBe("order_too_large");
    const big = await call("POST", "/v1/missions", apiKey, { product: "hrvst", title: "Huge", brief: "B", permittedUse: "x",
      rewardCents: 10_000_000, slots: 10 });
    expect(big.status).toBe(400);
    expect(big.body.error.code).toBe("bad_budget");
    const before = checkouts();
    const ok = await call("POST", "/v1/missions", apiKey, { product: "hrvst", title: "Fits", brief: "B", permittedUse: "x", rewardCents: 8_000_000, slots: 10 });
    expect(ok.status).toBe(201);
    expect(ok.body.budgetCents + ok.body.feeCents).toBeLessThanOrEqual(MAX_CHECKOUT_CENTS);
    expect(checkouts()).toBe(before + 1);

    const seller = await signup("individual");
    await call("POST", "/v1/consents", seller.apiKey, { product: "hrvst" });
    const asset = (price: number) => call("POST", "/v1/marketplace/assets", seller.apiKey, { product: "hrvst", title: "A",
      permittedUses: ["research"], priceCents: price, contentHash: "sha256:" + "1".repeat(64) });
    expect((await asset(MAX_CHECKOUT_CENTS)).status).toBe(201);
    expect((await asset(MAX_CHECKOUT_CENTS + 1)).body.error.code).toBe("bad_price");
  });

  it("bounds text and list sizes", async () => {
    const { apiKey } = await signup();
    const long = (n: number) => "x".repeat(n);
    const mission = (over: Record<string, unknown>) => call("POST", "/v1/missions", apiKey, { product: "hrvst", title: "T", brief: "B",
      permittedUse: "x", rewardCents: 100, slots: 1, ...over });
    for (const over of [{ title: long(201) }, { brief: long(5001) }, { permittedUse: long(101) }, { slots: 10001 }])
      expect((await mission(over)).status).toBe(400);
    expect((await call("POST", "/v1/orders", apiKey, { items: [{ sku: "orbis_kit", quantity: 1 }], shipping: { note: long(5000) } })).status).toBe(400);
    expect((await call("POST", "/v1/orders", apiKey, { items: [{ sku: "orbis_kit", quantity: 1 }], shipping: { line1: "1 Main St" } })).status).toBe(201);
  });
});
