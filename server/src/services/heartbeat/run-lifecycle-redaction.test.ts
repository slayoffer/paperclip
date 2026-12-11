import { describe, expect, it } from "vitest";
import { suppressedOutputResultJson } from "./run-lifecycle.js";

describe("suppressed run output", () => {
  it("keeps the pre-dispatch refusal marker when the secret registry is unavailable", () => {
    const marker = { version: 1, code: "agent_not_invokable", gate: "execution_start", at: "2000-01-01T00:00:00.500Z" };
    expect(suppressedOutputResultJson({ preDispatchRefusal: marker, stdout: "secret" }))
      .toEqual({ redactionUnavailable: true, preDispatchRefusal: marker });
  });

  it("drops every other result field", () => {
    expect(suppressedOutputResultJson({ stdout: "secret", stderr: "secret" }))
      .toEqual({ redactionUnavailable: true });
  });

  it("handles an absent or non-object patch", () => {
    expect(suppressedOutputResultJson(null)).toEqual({ redactionUnavailable: true });
    expect(suppressedOutputResultJson(undefined)).toEqual({ redactionUnavailable: true });
  });
});
