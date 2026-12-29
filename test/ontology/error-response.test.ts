import { describe, expect, it } from "vitest";
import { ActionError } from "../../src/ontology/actions.js";
import { ontologyErrorResponse } from "../../src/ontology/http.js";
import { OntologyValidationError } from "../../src/ontology/registry.js";
import { OntologyStoreError } from "../../src/ontology/store.js";

describe("ontologyErrorResponse", () => {
  it("maps every ActionError code to its HTTP status", () => {
    const want = { invalid: 400, not_found: 404, forbidden: 403, precondition: 422, conflict: 409 } as const;
    for (const [code, status] of Object.entries(want)) {
      const r = ontologyErrorResponse(new ActionError(code as keyof typeof want, "m"));
      expect(r?.status).toBe(status);
      expect((r?.body.error as any).code).toBe(code);
    }
  });
  it("maps every OntologyStoreError code to its HTTP status", () => {
    const want = { not_found: 404, conflict: 409, invalid: 400, referenced: 409, cardinality: 409 } as const;
    for (const [code, status] of Object.entries(want)) {
      expect(ontologyErrorResponse(new OntologyStoreError(code as keyof typeof want, "m"))?.status).toBe(status);
    }
  });
  it("maps validation errors to 400 invalid_request with issues", () => {
    const r = ontologyErrorResponse(new OntologyValidationError("bad", [{ path: "x", message: "y" } as any]));
    expect(r?.status).toBe(400);
    expect((r?.body.error as any).code).toBe("invalid_request");
    expect((r?.body.error as any).issues).toHaveLength(1);
  });
  it("returns undefined for foreign errors", () => {
    expect(ontologyErrorResponse(new Error("boom"))).toBeUndefined();
    expect(ontologyErrorResponse("str")).toBeUndefined();
  });
});
