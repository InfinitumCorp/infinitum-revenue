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

  it("drops undefined object keys, maps undefined array items to null, and handles primitives", () => {
    expect(canonicalJson({ a: 1, b: undefined })).toBe(canonicalJson({ a: 1 }));
    expect(canonicalJson([undefined, 1])).toBe("[null,1]");
    expect(canonicalJson(undefined)).toBe("null");
    expect(canonicalJson(null)).toBe("null");
    expect(canonicalJson("x")).toBe('"x"');
  });

  it("sorts keys by code unit, escapes strings, and keeps nested null/number/boolean values", () => {
    expect(canonicalJson({ b: null, a: true, "c\"d": 0 })).toBe('{"a":true,"b":null,"c\\"d":0}');
    expect(canonicalJson({ B: 1, a: 2 })).toBe('{"B":1,"a":2}');
    expect(canonicalJson({ a: { b: [null, false, 1.5] } })).toBe('{"a":{"b":[null,false,1.5]}}');
  });
});
