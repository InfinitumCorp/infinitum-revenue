/** Stored free text is bounded, so one account cannot bloat the lists other accounts read. */
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { migrate, pgliteDb, type Db } from "../src/db.js";
import { FakePayments } from "../src/payments.js";
import type { Ctx } from "../src/context.js";

let db: Db, app: ReturnType<typeof createApp>;

beforeEach(async () => {
  db = await pgliteDb();
  await migrate(db);
  const ctx: Ctx = { db, pay: new FakePayments(), config: { publicUrl: "https://infinitum.test", adminApiKey: "a".repeat(40), tokenPayoutsEnabled: false } };
  app = createApp(ctx);
});

async function call(method: string, path: string, key?: string, body?: unknown) {
  const res = await app.request(path, {
    method, headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() as any };
}
const signup = async (kind: string) =>
  (await call("POST", "/v1/signup", undefined, { name: "Org", kind })).body.apiKey as string;
const count = async (table: string) => Number((await db.query(`select count(*)::int as n from ${table}`))[0]!.n);

const long = (n: number) => "x".repeat(n);
const asset = { product: "hrvst", title: "Ramp", permittedUses: ["research"], priceCents: 500, contentHash: "sha256:" + "a".repeat(64) };
const mission = { product: "hrvst", title: "Ramps", brief: "Photograph ramps", permittedUse: "research", rewardCents: 1500, slots: 2 };

describe("input length limits", () => {
  it("refuses oversized marketplace listings and consent purposes without storing them", async () => {
    const key = await signup("individual");
    const bad = await call("POST", "/v1/consents", key, { product: "hrvst", purpose: long(101) });
    expect(bad.status).toBe(400);
    expect(await count("consents")).toBe(0);
    await call("POST", "/v1/consents", key, { product: "hrvst" });

    for (const over of [{ contentHash: long(257) }, { permittedUses: [long(101)] }, { permittedUses: Array(21).fill("research") }]) {
      const r = await call("POST", "/v1/marketplace/assets", key, { ...asset, ...over });
      expect([r.status, r.body.error.code]).toEqual([400, "invalid_request"]);
    }
    expect(await count("data_assets")).toBe(0);

    // Values at the limits are still accepted.
    const ok = await call("POST", "/v1/marketplace/assets", key,
      { ...asset, contentHash: long(256), permittedUses: Array(20).fill(long(100)) });
    expect(ok.status).toBe(201);
  });

  it("refuses oversized missions, licence uses and orders", async () => {
    const key = await signup("business");
    for (const over of [{ title: long(201) }, { brief: long(5001) }, { permittedUse: long(101) }, { permittedUse: "" }]) {
      const r = await call("POST", "/v1/missions", key, { ...mission, ...over });
      expect([r.status, r.body.error.code]).toEqual([400, "invalid_request"]);
    }
    expect(await count("missions")).toBe(0);
    expect((await call("POST", "/v1/missions", key, { ...mission, title: long(200), brief: long(5000) })).status).toBe(201);

    expect((await call("POST", "/v1/marketplace/assets/ast_none/licence", key, { use: long(101) })).status).toBe(400);
    const order = await call("POST", "/v1/orders", key, { items: Array(101).fill({ sku: "none", quantity: 1 }) });
    expect([order.status, order.body.error.code]).toEqual([400, "invalid_request"]);
  });
});
