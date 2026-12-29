import { describe, expect, it } from "vitest";
import { metricInputs, nodeId } from "../../src/ontology/lineage.js";
import { buildRevenueOntology } from "../../src/ontology/revenue.js";

describe("metricInputs", () => {
  const reg = buildRevenueOntology();
  const m = (name: string) => reg.getMetric(name)!;

  it("aggregate: reads its property and filter properties", () => {
    const ins = metricInputs(reg, m("mrr"));
    expect(ins).toContain(nodeId.field("Subscription", "monthlyAmountCents"));
    expect(ins).toContain(nodeId.field("Subscription", "status"));
  });

  it("count metric reads its filter property", () => {
    expect(metricInputs(reg, m("churned_subscriptions"))).toContain(nodeId.field("Subscription", "status"));
  });

  it("ratio reads numerator and denominator metrics", () => {
    expect(metricInputs(reg, m("arpa"))).toEqual(expect.arrayContaining([nodeId.metric("mrr"), nodeId.metric("paying_customers")]));
  });

  it("scale reads the scaled metric", () => {
    expect(metricInputs(reg, m("arr"))).toContain(nodeId.metric("mrr"));
  });

  it("has no duplicates", () => {
    for (const metric of reg.listMetrics()) {
      const ins = metricInputs(reg, metric);
      expect(new Set(ins).size).toBe(ins.length);
    }
  });
});
