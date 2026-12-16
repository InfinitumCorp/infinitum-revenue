import type Stripe from "stripe";
import { describe, expect, it } from "vitest";
import { StripePayments } from "../src/payments.js";

const open = (id: string, planId?: string, mode = "subscription") => ({ id, mode, metadata: planId ? { plan_id: planId } : null });

/** Offline stand-in for Checkout; `refused` maps a session that cannot be expired to its current status. */
function setup(sessions: ReturnType<typeof open>[], refused: Record<string, string> = {}) {
  const listed: unknown[] = [], expired: string[] = [];
  const stripe = {
    checkout: { sessions: {
      list: (params: unknown) => { listed.push(params); return (async function* () { yield* sessions; })(); },
      expire: async (id: string) => { if (refused[id]) throw new Error("cannot expire"); expired.push(id); },
      retrieve: async (id: string) => ({ id, status: refused[id] }),
    } },
  } as unknown as Stripe;
  const run = () => new StripePayments(stripe, "whsec_test_offline").expireSubscriptionCheckouts("cus_1", "cumulus");
  return { listed, expired, run };
}

describe("expiring Stripe subscription checkouts", () => {
  it("expires only this product's open subscription sessions", async () => {
    const t = setup([
      open("cs_drive", "cumulus_drive_200"), open("cs_other", "scalvs_pro"),
      open("cs_byhand"), open("cs_payment", "cumulus_drive_200", "payment"),
    ]);
    expect(await t.run()).toEqual({ paid: false });
    expect(t.listed).toEqual([{ customer: "cus_1", status: "open", limit: 100 }]);
    expect(t.expired).toEqual(["cs_drive"]);
  });

  it("reports a session that was paid before it could be expired", async () => {
    const t = setup([open("cs_1", "cumulus_drive_200")], { cs_1: "complete" });
    expect(await t.run()).toEqual({ paid: true });
  });

  it("carries on when a session lapsed on its own", async () => {
    const t = setup([open("cs_1", "cumulus_drive_200"), open("cs_2", "cumulus_drive_200")], { cs_1: "expired" });
    expect(await t.run()).toEqual({ paid: false });
    expect(t.expired).toEqual(["cs_2"]);
  });

  it("fails when a session stays open, rather than leaving two payable", async () => {
    const t = setup([open("cs_1", "cumulus_drive_200")], { cs_1: "open" });
    await expect(t.run()).rejects.toThrow("cannot expire");
  });
});
