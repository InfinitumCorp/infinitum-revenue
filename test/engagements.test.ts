import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { migrate, pgliteDb, type Db } from "../src/db.js";
import { FakePayments } from "../src/payments.js";
import type { Ctx } from "../src/context.js";

const ADMIN = "e".repeat(40);
let db: Db, app: ReturnType<typeof createApp>, pay: FakePayments, evt = 0;

beforeEach(async () => {
  db = await pgliteDb();
  await migrate(db);
  pay = new FakePayments();
  const ctx: Ctx = { db, pay, config: { publicUrl: "https://infinitum.test", adminApiKey: ADMIN, tokenPayoutsEnabled: false } };
  app = createApp(ctx);
});

const call = async (method: string, path: string, key?: string, body?: unknown, headers: Record<string, string> = {}) => {
  const res = await app.request(path, { method, headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
};
const paid = (invoiceId: string, milestoneId: string) => call("POST", "/v1/webhooks/payments", undefined,
  { eventId: `evt_e_${++evt}`, kind: "invoice.paid", invoiceId, customerId: "cus_x", amountCents: 0, metadata: { milestone_id: milestoneId } }, { "stripe-signature": "test" });

async function engagement(milestones = [{ title: "1 Discovery", amountCents: 100000 }, { title: "2 Delivery", amountCents: 400000 }]) {
  const org = (await call("POST", "/v1/signup", undefined, { name: "Client", kind: "business" })).body;
  const e = (await call("POST", "/v1/admin/engagements", ADMIN, { orgId: org.orgId, practice: "it_consulting", title: "Cloud move", milestones })).body;
  return { org, e, ms: (i: number) => e.milestones[i].id as string };
}

describe("engagement lifecycle", () => {
  it("completes once every milestone is paid or void", async () => {
    const { org, e, ms } = await engagement();
    const inv = (await call("POST", `/v1/admin/milestones/${ms(0)}/invoice`, ADMIN)).body;
    await paid(inv.id, ms(0));
    expect((await call("GET", "/v1/engagements", org.apiKey)).body[0].status).toBe("active");

    expect((await call("POST", `/v1/admin/milestones/${ms(1)}/void`, ADMIN, { reason: "descoped" })).body).toEqual({ id: ms(1), status: "void" });
    expect((await call("POST", `/v1/admin/milestones/${ms(1)}/void`, ADMIN, { reason: "again" })).body.status).toBe("void");
    const after = (await call("GET", "/v1/engagements", org.apiKey)).body[0];
    expect(after.status).toBe("completed");
    expect((await call("POST", `/v1/admin/engagements/${e.id}/milestones`, ADMIN, { title: "3 More", amountCents: 100 })).status).toBe(409);
    expect((await call("POST", `/v1/admin/milestones/${ms(0)}/void`, ADMIN, { reason: "x" })).body.error.code).toBe("already_paid");
  });

  it("voids a sent invoice with the provider, unless the customer already paid it", async () => {
    const { ms } = await engagement();
    const i0 = (await call("POST", `/v1/admin/milestones/${ms(0)}/invoice`, ADMIN)).body;
    const i1 = (await call("POST", `/v1/admin/milestones/${ms(1)}/invoice`, ADMIN)).body;
    expect((await call("POST", `/v1/admin/milestones/${ms(0)}/void`, ADMIN, { reason: "wrong amount" })).status).toBe(200);
    expect(pay.calls.filter((c) => c.op === "voidInvoice").map((c) => c.args.id)).toEqual([i0.id]);

    pay.paidInvoices.add(i1.id);
    const r = await call("POST", `/v1/admin/milestones/${ms(1)}/void`, ADMIN, { reason: "late" });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe("already_paid");
    const [m] = await db.query("select status from milestones where id=$1", [ms(1)]);
    expect(m.status).toBe("paid");
    expect((await call("POST", `/v1/admin/milestones/${ms(0)}/invoice`, ADMIN)).body.error.code).toBe("bad_state");
  });

  it("adds milestones to an active engagement", async () => {
    const { e } = await engagement([{ title: "1", amountCents: 500 }]);
    const r = await call("POST", `/v1/admin/engagements/${e.id}/milestones`, ADMIN, { title: "2 Change request", amountCents: 2500, dueDays: 14 });
    expect(r.status).toBe(201);
    const added = r.body.milestones.find((m: any) => m.title === "2 Change request");
    expect(added).toMatchObject({ due_days: 14, status: "pending" });
    expect(Number(added.amount_cents)).toBe(2500);
    expect((await call("POST", `/v1/admin/engagements/${e.id}/milestones`, ADMIN, { title: "bad", amountCents: 0 })).status).toBe(400);
    expect((await call("POST", `/v1/admin/engagements/eng_nope/milestones`, ADMIN, { title: "x", amountCents: 10 })).status).toBe(404);
  });

  it("cancels an engagement, voiding everything unpaid and keeping what was paid", async () => {
    const { org, e, ms } = await engagement([{ title: "1", amountCents: 100 }, { title: "2", amountCents: 200 }, { title: "3", amountCents: 300 }]);
    const i0 = (await call("POST", `/v1/admin/milestones/${ms(0)}/invoice`, ADMIN)).body;
    await paid(i0.id, ms(0));
    const i1 = (await call("POST", `/v1/admin/milestones/${ms(1)}/invoice`, ADMIN)).body;
    expect((await call("POST", `/v1/admin/engagements/${e.id}/cancel`, org.apiKey, { reason: "x" })).status).toBe(401);
    const c = await call("POST", `/v1/admin/engagements/${e.id}/cancel`, ADMIN, { reason: "client ended contract" });
    expect(c.status).toBe(200);
    expect(c.body.status).toBe("cancelled");
    expect(c.body.milestones.map((m: any) => m.status)).toEqual(["paid", "void", "void"]);
    expect(pay.calls.filter((x) => x.op === "voidInvoice").map((x) => x.args.id)).toEqual([i1.id]);
    expect((await call("POST", `/v1/admin/engagements/${e.id}/cancel`, ADMIN, { reason: "again" })).body.status).toBe("cancelled");
    const trail = (await call("GET", `/v1/admin/orgs/${org.orgId}/audit?limit=200`, ADMIN)).body.data.map((r: any) => r.action);
    expect(trail).toEqual(expect.arrayContaining(["engagement.cancelled", "milestone.voided"]));
  });
});
