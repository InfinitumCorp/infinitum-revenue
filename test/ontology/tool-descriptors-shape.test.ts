import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import type { Ctx } from "../../src/context.js";
import { migrate, pgliteDb } from "../../src/db.js";
import { FakePayments } from "../../src/payments.js";

const ADMIN = "a".repeat(40);
let app: ReturnType<typeof createApp>;
let key: string;

async function get(path: string, k: string) {
  const res = await app.request(path, { headers: { authorization: `Bearer ${k}` } });
  return { status: res.status, body: (await res.json()) as any };
}

beforeEach(async () => {
  const db = await pgliteDb();
  await migrate(db);
  const ctx: Ctx = { db, pay: new FakePayments(), config: { publicUrl: "https://infinitum.test", adminApiKey: ADMIN, tokenPayoutsEnabled: false } };
  app = createApp(ctx);
  const res = await app.request("/v1/signup", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Acme", kind: "business", email: "acme@x.test" }),
  });
  key = ((await res.json()) as any).apiKey;
});

describe("agent tool descriptors are well-formed", () => {
  it("has unique names, descriptions and strict object input schemas for org and operator surfaces", async () => {
    const org = (await get("/v1/ontology/tools", key)).body.tools as any[];
    const op = (await get("/v1/admin/ontology/tools", ADMIN)).body.tools as any[];
    for (const tools of [org, op]) {
      const names = tools.map((t) => t.name);
      expect(new Set(names).size).toBe(names.length);
      for (const t of tools) {
        expect(t.name).toMatch(/^ontology_[a-z_]+$/);
        expect(t.description.length).toBeGreaterThan(10);
        expect(t.inputSchema.type).toBe("object");
        for (const r of t.inputSchema.required ?? []) expect(Object.keys(t.inputSchema.properties)).toContain(r);
      }
    }
  });

  it("keeps operator-only tools off the org surface", async () => {
    const org = ((await get("/v1/ontology/tools", key)).body.tools as any[]).map((t) => t.name);
    for (const n of ["ontology_metric", "ontology_impact", "ontology_provenance", "ontology_paths"]) expect(org).not.toContain(n);
  });
});
