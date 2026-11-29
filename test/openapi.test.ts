import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { migrate, pgliteDb } from "../src/db.js";
import { FakePayments } from "../src/payments.js";
import { OPENAPI_OPERATIONS } from "../src/openapi.js";
import { BODIES, QUERIES } from "../src/api-schemas.js";

const app = createApp({ db: {} as any, pay: new FakePayments(), config: { publicUrl: "https://x.test", adminApiKey: "", tokenPayoutsEnabled: false } });
const key = (method: string, path: string) => `${method.toUpperCase()} ${path.replace(/:(\w+)/g, "{$1}")}`;

describe("OpenAPI document", () => {
  it("lists exactly the routes the app serves", () => {
    const served = new Set(app.routes.filter((r) => r.method !== "ALL").map((r) => key(r.method, r.path)));
    served.add("GET /v1/conjure/{ticket}"); // served by the /v1/conjure/* catch-all
    const documented = new Set(OPENAPI_OPERATIONS.map((o) => key(o.method, o.path)));
    expect([...served].filter((r) => !documented.has(r)), "served but not documented").toEqual([]);
    expect([...documented].filter((r) => !served.has(r)), "documented but not served").toEqual([]);
    expect(documented.size).toBe(OPENAPI_OPERATIONS.length); // no duplicates
  });

  it("keys every request schema to a documented route", () => {
    const documented = new Set(OPENAPI_OPERATIONS.map((o) => key(o.method, o.path)));
    expect([...Object.keys(BODIES), ...Object.keys(QUERIES)].filter((k) => !documented.has(k))).toEqual([]);
  });

  it("is served publicly, with the request's origin as the server", async () => {
    const db = await pgliteDb(); await migrate(db);
    const live = createApp({ db, pay: new FakePayments(), config: { publicUrl: "https://x.test", adminApiKey: "", tokenPayoutsEnabled: false } });
    const res = await live.request("https://api.example.test/v1/openapi.json");
    expect(res.status).toBe(200);
    const doc = (await res.json()) as any;
    expect(doc.openapi).toBe("3.1.0");
    expect(doc.servers).toEqual([{ url: "https://api.example.test" }]);
    expect(doc.paths["/v1/me/api-keys/{id}"].delete.parameters).toEqual([{ name: "id", in: "path", required: true, schema: { type: "string" } }]);
    expect(doc.paths["/v1/usage"].post.security).toEqual([{ orgApiKey: [] }, { cumulusId: [] }]);
    expect(doc.paths["/v1/catalog"].get.security).toEqual([]);
    const usage = doc.paths["/v1/usage"].post.requestBody.content["application/json"].schema;
    expect(usage).toMatchObject({ type: "object", required: ["meter", "quantity", "idempotencyKey"] });
    expect(doc.paths["/v1/admin/orgs/{id}/usage"].post.requestBody.content["application/json"].schema).toEqual(usage);
    expect(doc.paths["/v1/subscriptions/checkout"].post.requestBody.content["application/json"].schema.properties.quantity.default).toBe(1);
    expect(doc.paths["/v1/usage"].get.parameters.map((p: any) => p.name)).toEqual(["limit", "before", "meter"]);
    expect(doc.paths["/v1/catalog"].get.requestBody).toBeUndefined();
    // Bodies whose fields are all optional may be left out entirely.
    expect(doc.paths["/v1/usage"].post.requestBody.required).toBe(true);
    expect(doc.paths["/v1/me/api-keys"].post.requestBody.required).toBe(false);
    expect(doc.paths["/v1/billing/portal"].post.requestBody.required).toBe(false);
  });
});
