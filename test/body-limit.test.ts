import { beforeEach, describe, expect, it } from "vitest";
import { createApp, MAX_BODY_BYTES } from "../src/app.js";
import { migrate, pgliteDb } from "../src/db.js";
import { FakePayments } from "../src/payments.js";
import type { Ctx } from "../src/context.js";

let app: ReturnType<typeof createApp>;

beforeEach(async () => {
  const db = await pgliteDb();
  await migrate(db);
  const ctx: Ctx = { db, pay: new FakePayments(), config: { publicUrl: "https://infinitum.test", returnHosts: [], adminApiKey: "a".repeat(40), tokenPayoutsEnabled: false } };
  app = createApp(ctx);
});

const post = (path: string, body: string, headers: Record<string, string> = {}) =>
  app.request(path, { method: "POST", body, headers: { "content-type": "application/json", ...headers } }) as Promise<Response>;

describe("request body size limit", () => {
  it("rejects an oversized JSON body with 413 before the handler runs", async () => {
    const big = JSON.stringify({ name: "x".repeat(MAX_BODY_BYTES), kind: "business" });
    const res = await post("/v1/signup", big);
    expect(res.status).toBe(413);
    expect((await res.json()).error.code).toBe("payload_too_large");
  });

  it("rejects an oversized payment webhook body with 413", async () => {
    const res = await post("/v1/webhooks/payments", "x".repeat(MAX_BODY_BYTES + 1), { "stripe-signature": "t=1,v1=x" });
    expect(res.status).toBe(413);
  });

  it("rejects a body larger than its declared content-length allows", async () => {
    const res = await post("/v1/licences/verify", "{}", { "content-length": String(MAX_BODY_BYTES + 1) });
    expect(res.status).toBe(413);
  });

  it("still accepts normal-sized requests", async () => {
    const res = await post("/v1/signup", JSON.stringify({ name: "Acme", kind: "business" }));
    expect(res.status).toBe(201);
  });
});
