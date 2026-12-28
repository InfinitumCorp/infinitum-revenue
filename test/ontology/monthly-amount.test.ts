import { describe, expect, it } from "vitest";
import { monthlyAmountCents } from "../../src/ontology/revenue-actions.js";

describe("monthlyAmountCents", () => {
  it("returns the monthly price for flat monthly plans, ignoring quantity", () => {
    expect(monthlyAmountCents({ priceCents: 4900, interval: "month" }, 7)).toBe(4900);
  });
  it("multiplies by seats only for per-seat plans", () => {
    expect(monthlyAmountCents({ priceCents: 1000, interval: "month", perSeat: true }, 5)).toBe(5000);
  });
  it("divides yearly prices by 12 and rounds to whole cents", () => {
    expect(monthlyAmountCents({ priceCents: 120000, interval: "year" }, 1)).toBe(10000);
    expect(monthlyAmountCents({ priceCents: 10000, interval: "year" }, 1)).toBe(833);
    expect(monthlyAmountCents({ priceCents: 10100, interval: "year" }, 1)).toBe(842);
  });
  it("combines yearly and per-seat", () => {
    expect(monthlyAmountCents({ priceCents: 60000, interval: "year", perSeat: true }, 3)).toBe(15000);
  });
  it("yields 0 for free plans", () => {
    expect(monthlyAmountCents({ priceCents: 0, interval: "month" }, 3)).toBe(0);
  });
});
