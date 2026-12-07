import { describe, expect, it } from "vitest";
import { interactionChangeEtag, matchesIfNoneMatch } from "./issues.js";

describe("interactions conditional reads", () => {
  it("builds a stable strong etag from the change token", () => {
    const etag = interactionChangeEtag({ issueStatus: "in_progress", rows: 3, latestUpdatedAt: "2026-12-07T13:00:00.000Z", latestCreatedAt: "2026-12-07T12:00:00.000Z" });
    expect(etag).toMatch(/^"[0-9a-f]{32}"$/);
    expect(interactionChangeEtag({ issueStatus: "in_progress", rows: 3, latestUpdatedAt: "2026-12-07T13:00:00.000Z", latestCreatedAt: "2026-12-07T12:00:00.000Z" })).toBe(etag);
  });

  it("changes the etag when the row count changes", () => {
    const base = { issueStatus: "in_progress", rows: 3, latestUpdatedAt: "2026-12-07T13:00:00.000Z", latestCreatedAt: "2026-12-07T12:00:00.000Z" };
    expect(interactionChangeEtag(base)).not.toBe(interactionChangeEtag({ ...base, rows: 4 }));
  });

  it("changes the etag when the newest interaction is updated", () => {
    const base = { issueStatus: "in_progress", rows: 3, latestUpdatedAt: "2026-12-07T13:00:00.000Z", latestCreatedAt: "2026-12-07T12:00:00.000Z" };
    expect(interactionChangeEtag(base)).not.toBe(interactionChangeEtag({ ...base, latestUpdatedAt: "2026-12-07T13:05:00.000Z" }));
  });

  it("changes the etag when the issue status changes (expired projection)", () => {
    const base = { issueStatus: "in_progress", rows: 3, latestUpdatedAt: "2026-12-07T13:00:00.000Z", latestCreatedAt: "2026-12-07T12:00:00.000Z" };
    expect(interactionChangeEtag(base)).not.toBe(interactionChangeEtag({ ...base, issueStatus: "done" }));
  });

  it("matches If-None-Match exactly, in lists, and on the wildcard", () => {
    const etag = interactionChangeEtag({ issueStatus: "in_progress", rows: 0, latestUpdatedAt: null, latestCreatedAt: null });
    expect(matchesIfNoneMatch(undefined, etag)).toBe(false);
    expect(matchesIfNoneMatch(etag, etag)).toBe(true);
    expect(matchesIfNoneMatch(`"other", ${etag}`, etag)).toBe(true);
    expect(matchesIfNoneMatch("*", etag)).toBe(true);
    expect(matchesIfNoneMatch("W/" + etag, etag)).toBe(true);
    expect(matchesIfNoneMatch('"other"', etag)).toBe(false);
    expect(matchesIfNoneMatch(etag + "x", etag)).toBe(false);
  });
});
