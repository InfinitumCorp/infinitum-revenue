import type Stripe from "stripe";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StripePayments } from "../src/payments.js";

/** Offline stand-in for the invoice calls; `failing` names the calls that throw. */
function setup(...failing: string[]) {
  const calls: { op: string; args: unknown[] }[] = [];
  const op = (name: string) => async (...args: unknown[]) => {
    calls.push({ op: name, args });
    if (failing.includes(name)) throw new Error(`${name} failed`);
    return { id: "in_1", hosted_invoice_url: "https://pay.test/in_1" };
  };
  const stripe = {
    invoices: { create: op("create"), finalizeInvoice: op("finalize"), sendInvoice: op("send"), del: op("del"), voidInvoice: op("void") },
    invoiceItems: { create: op("item") },
  } as unknown as Stripe;
  const send = () => new StripePayments(stripe, "whsec_test_offline").sendInvoice(
    { customerId: "cus_1", description: "d", amountCents: 500, dueDays: 14, metadata: { order_id: "ord_1" } });
  return { calls, send, ops: () => calls.map((c) => c.op) };
}

afterEach(() => vi.restoreAllMocks());

describe("Stripe invoicing", () => {
  it("keeps the draft from advancing until it has its line item", async () => {
    const t = setup();
    expect(await t.send()).toEqual({ id: "in_1", url: "https://pay.test/in_1" });
    expect(t.ops()).toEqual(["create", "item", "finalize", "send"]);
    expect(t.calls[0]!.args[0]).toMatchObject({ auto_advance: false });
    expect(t.calls[2]!.args[1]).toMatchObject({ auto_advance: true });
  });

  it("deletes the draft when the line item fails", async () => {
    const t = setup("item");
    await expect(t.send()).rejects.toThrow("item failed");
    expect(t.ops()).toEqual(["create", "item", "del"]);
  });

  it("voids a finalised invoice that could not be sent", async () => {
    const t = setup("send", "del");
    await expect(t.send()).rejects.toThrow("send failed");
    expect(t.ops()).toEqual(["create", "item", "finalize", "send", "del", "void"]);
  });

  it("reports the original error and logs the invoice id when it cannot be discarded", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const t = setup("finalize", "del", "void");
    await expect(t.send()).rejects.toThrow("finalize failed");
    expect(log.mock.calls[0]).toContain("in_1");
  });
});

describe("Stripe invoice lookup for a payment", () => {
  const lookup = (data: unknown[]) => {
    const list = vi.fn(async (_params: unknown) => ({ data }));
    const stripe = { invoicePayments: { list } } as unknown as Stripe;
    return { list, result: new StripePayments(stripe, "whsec_test_offline").invoiceForPayment("pi_1") };
  };
  const hit = { amount_paid: 500, invoice: { id: "in_1", customer: "cus_1" } };

  it("returns the invoice a PaymentIntent paid", async () => {
    const t = lookup([hit]);
    expect(await t.result).toEqual({ invoiceId: "in_1", customerId: "cus_1", amountCents: 500 });
    expect(t.list.mock.calls[0]![0]).toMatchObject({ payment: { type: "payment_intent", payment_intent: "pi_1" }, status: "paid" });
  });

  it("returns nothing unless the payment paid exactly one invoice", async () => {
    expect(await lookup([]).result).toBeNull();
    expect(await lookup([hit, hit]).result).toBeNull();
  });
});
