import { beforeEach, describe, expect, it } from "vitest";
import { migrate, pgliteDb } from "../../src/db.js";
import { MetricEngine } from "../../src/ontology/metrics.js";
import { OntologyValidationError } from "../../src/ontology/registry.js";
import { buildRevenueOntology } from "../../src/ontology/revenue.js";

async function issues(p: Promise<unknown>): Promise<string> {
  const e = await p.then(() => undefined, (err) => err);
  expect(e).toBeInstanceOf(OntologyValidationError);
  return JSON.stringify((e as OntologyValidationError).issues);
}

let engine: MetricEngine;
beforeEach(async () => {
  const db = await pgliteDb();
  await migrate(db);
  engine = new MetricEngine(db, buildRevenueOntology());
});

describe("metric engine input limits", () => {
  it("rejects more than 20 metrics in evaluateMany", async () => {
    expect(await issues(engine.evaluateMany(Array(21).fill("mrr")))).toMatch(/1 to 20/);
  });
  it("rejects non-array metric lists", async () => {
    expect(await issues(engine.evaluateMany("mrr" as unknown as string[]))).toMatch(/1 to 20/);
  });
  it("rejects unknown metric names", async () => {
    expect(await issues(engine.evaluate("nope"))).toMatch(/not a registered metric/);
  });
  it("rejects duplicate and non-list groupBy", async () => {
    expect(await issues(engine.evaluate("mrr", { groupBy: ["product", "product"] }))).toMatch(/duplicate/);
    expect(await issues(engine.evaluate("mrr", { groupBy: "product" as unknown as string[] }))).toMatch(/must be a list/);
  });
  it("rejects more than 3 groupBy properties", async () => {
    expect(await issues(engine.evaluate("mrr", { groupBy: ["a", "b", "c", "d"] }))).toMatch(/at most 3/);
  });
});
