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

const signup = (body: string) =>
  app.request("/v1/signup", { method: "POST", body, headers: { "content-type": "application/json" } }) as Promise<Response>;

const expectBaseline = (res: Response) => {
  expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  expect(res.headers.get("x-frame-options")).toBe("DENY");
  expect(res.headers.get("referrer-policy")).toBe("no-referrer");
  expect(res.headers.get("strict-transport-security")).toBe("max-age=31536000");
};

describe("security response headers", () => {
  it("never lets a response carrying a new API key be cached", async () => {
    const res = await signup(JSON.stringify({ name: "Acme", kind: "business" }));
    expect(res.status).toBe(201);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expectBaseline(res);
  });

  it("covers error responses, including ones refused before routing", async () => {
    const unauthorized = (await app.request("/v1/admin/reports/revenue")) as Response;
    expect(unauthorized.status).toBe(401);
    const tooLarge = await signup("x".repeat(MAX_BODY_BYTES + 1));
    expect(tooLarge.status).toBe(413);
    for (const res of [unauthorized, tooLarge]) {
      expect(res.headers.get("cache-control")).toBe("no-store");
      expectBaseline(res);
    }
  });

  it("leaves the public catalogue and landing pages cacheable", async () => {
    for (const path of ["/v1/catalog", "/billing/success"]) {
      const res = (await app.request(path)) as Response;
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBeNull();
      expectBaseline(res);
    }
  });
});
