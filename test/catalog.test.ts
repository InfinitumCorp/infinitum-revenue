import { describe, expect, it } from "vitest";
import { CREDIT_PACKS, HARDWARE, MARKETPLACES, METERS, PLANS, PRODUCTS } from "../src/catalog.js";

/** Guards against catalog edits that would silently break entitlements, checkout or Stripe sync. */
describe("catalog integrity", () => {
  const unique = (xs: string[]) => xs.filter((x, i) => xs.indexOf(x) !== i);

  it("has unique ids", () => {
    expect(unique(PLANS.map((p) => p.id))).toEqual([]);
    expect(unique(METERS.map((m) => m.id))).toEqual([]);
    expect(unique(HARDWARE.map((h) => h.id))).toEqual([]);
    expect(unique(CREDIT_PACKS.map((c) => c.id))).toEqual([]);
    expect(unique(MARKETPLACES.map((m) => m.product))).toEqual([]);
  });

  it("only references products, plans and meters that exist", () => {
    const problems: string[] = [];
    for (const p of PLANS) {
      if (!PRODUCTS.includes(p.product)) problems.push(`${p.id}: product ${p.product}`);
      for (const b of p.bundle ?? []) if (!PLANS.some((x) => x.id === b)) problems.push(`${p.id}: bundles unknown plan ${b}`);
      for (const m of Object.keys(p.included ?? {})) {
        const meter = METERS.find((x) => x.id === m);
        if (!meter) problems.push(`${p.id}: includes unknown meter ${m}`);
        else if (meter.product !== p.product) problems.push(`${p.id}: includes ${m}, a ${meter.product} meter`);
      }
      if (p.overage && !METERS.some((m) => m.product === p.product)) problems.push(`${p.id}: overage with no meter to bill it`);
    }
    for (const m of METERS) if (!PRODUCTS.includes(m.product)) problems.push(`meter ${m.id}: product ${m.product}`);
    for (const h of HARDWARE) if (!PRODUCTS.includes(h.product)) problems.push(`sku ${h.id}: product ${h.product}`);
    for (const m of MARKETPLACES) if (!PRODUCTS.includes(m.product as any)) problems.push(`marketplace ${m.product}`);
    expect(problems).toEqual([]);
  });

  it("has sane prices, deposits and terms", () => {
    for (const p of PLANS) expect(Number.isInteger(p.priceCents) && p.priceCents >= 0, p.id).toBe(true);
    for (const m of METERS) expect(m.unitPriceCents > 0, m.id).toBe(true);
    for (const h of HARDWARE) {
      expect(Number.isInteger(h.priceCents) && h.priceCents >= 0, h.id).toBe(true);
      // Contract SKUs are quoted, never sold online, so they carry no deposit.
      if (h.channel !== "contract") expect(h.depositRatio > 0 && h.depositRatio <= 1, h.id).toBe(true);
    }
    for (const c of CREDIT_PACKS) expect(c.creditCents >= c.priceCents, c.id).toBe(true);
    for (const m of MARKETPLACES) {
      expect(m.contributorShareBps > 0 && m.contributorShareBps <= 10000, m.product).toBe(true);
      expect(m.missionFeeBps >= 0 && m.holdDays >= 0, m.product).toBe(true);
    }
  });

  it("gives each product at most one free self-serve tier", () => {
    for (const product of PRODUCTS) {
      const free = PLANS.filter((p) => p.product === product && p.priceCents === 0 && p.channel === "self_serve" && !p.overage);
      expect(free.length, product).toBeLessThanOrEqual(1);
    }
  });
});
