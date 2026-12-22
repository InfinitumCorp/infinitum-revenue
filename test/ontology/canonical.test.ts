import { describe, expect, it } from "vitest";
import { auditHash, canonicalJson } from "../../src/ontology/actions.js";

describe("canonicalJson / auditHash", () => {
  it("is independent of object key order, including nested objects", () => {
    const a = { b: 1, a: { y: 2, x: [1, { d: 4, c: 3 }] } };
    const b = { a: { x: [1, { c: 3, d: 4 }], y: 2 }, b: 1 };
    expect(canonicalJson(a)).toBe(canonicalJson(b));
    expect(auditHash(a)).toBe(auditHash(b));
  });

  it("changes the hash when any value changes", () => {
    expect(auditHash({ a: 1 })).not.toBe(auditHash({ a: 2 }));
    expect(auditHash({ a: 1 })).toMatch(/^[0-9a-f]{64}$/);
  });

  it("distinguishes arrays from objects and keeps array order significant", () => {
    expect(canonicalJson([1, 2])).not.toBe(canonicalJson([2, 1]));
    expect(canonicalJson([])).not.toBe(canonicalJson({}));
  });
});
