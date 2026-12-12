import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { migrate, pgliteDb } from "../src/db.js";
import { FakePayments } from "../src/payments.js";
import type { Ctx } from "../src/context.js";

const SECRET = "cron-secret-for-tests-0123456789";
let app: ReturnType<typeof createApp>, saved: string | undefined;

beforeEach(async () => {
  saved = process.env.CRON_SECRET;
  const db = await pgliteDb();
  await migrate(db);
  const ctx: Ctx = { db, pay: new FakePayments(), config: { publicUrl: "https://infinitum.test", returnHosts: [], adminApiKey: "a".repeat(40), tokenPayoutsEnabled: false } };
  app = createApp(ctx);
});
afterEach(() => { if (saved === undefined) delete process.env.CRON_SECRET; else process.env.CRON_SECRET = saved; });

const flush = (key?: string) =>
  app.request("/cron/flush-usage", { headers: key === undefined ? {} : { authorization: `Bearer ${key}` } }) as Promise<Response>;

describe("/cron/flush-usage auth", () => {
  it("is closed when CRON_SECRET is unset or empty", async () => {
    delete process.env.CRON_SECRET;
    expect((await flush()).status).toBe(401);
    expect((await flush("")).status).toBe(401);
    process.env.CRON_SECRET = "";
    expect((await flush()).status).toBe(401);
    expect((await flush("")).status).toBe(401);
  });

  it("rejects wrong, prefixed and differently sized secrets", async () => {
    process.env.CRON_SECRET = SECRET;
    expect((await flush()).status).toBe(401);
    expect((await flush("wrong")).status).toBe(401);
    expect((await flush(SECRET.slice(0, -1))).status).toBe(401);
    expect((await flush(SECRET + "x")).status).toBe(401);
    expect((await flush(SECRET.slice(0, -1) + "X")).status).toBe(401);
  });

  it("runs the flush with the right secret", async () => {
    process.env.CRON_SECRET = SECRET;
    const res = await flush(SECRET);
    expect(res.status).toBe(200);
    expect(typeof (await res.json())).toBe("object");
  });
});
