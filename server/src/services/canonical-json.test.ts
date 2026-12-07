import { describe, expect, it } from "vitest";
import { canonicalJson } from "./canonical-json.js";

describe("canonicalJson", () => {
  it("ignores object key order at every depth", () => {
    expect(canonicalJson({ a: 1, b: { c: 2, d: [3, { e: 4, f: 5 }] } }))
      .toBe(canonicalJson({ b: { d: [3, { f: 5, e: 4 }], c: 2 }, a: 1 }));
  });

  it("keeps array order significant", () => {
    expect(canonicalJson([1, 2])).not.toBe(canonicalJson([2, 1]));
  });

  it("treats absent and null the same at the top level, and keeps explicit nulls", () => {
    expect(canonicalJson(undefined)).toBe(canonicalJson(null));
    expect(canonicalJson({ a: null })).not.toBe(canonicalJson({}));
  });
});
