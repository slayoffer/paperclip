import { describe, expect, it } from "vitest";
import { interactionChangeEtag, matchesIfNoneMatch } from "./issues.js";

const base = {
  issueStatus: "in_progress",
  rows: 3,
  revisions: "d41d8cd98f00b204e9800998ecf8427e",
  workspace: null as Array<{ run: string; finalized: boolean }> | null,
  githubProjection: false,
};

describe("interactions conditional reads", () => {
  it("builds a stable strong etag from the change token", () => {
    const etag = interactionChangeEtag(base);
    expect(etag).toMatch(/^"[0-9a-f]{32}"$/);
    expect(interactionChangeEtag({ ...base })).toBe(etag);
  });

  it("changes the etag when the row count changes", () => {
    expect(interactionChangeEtag(base)).not.toBe(interactionChangeEtag({ ...base, rows: 4 }));
  });

  it("changes the etag when an interaction revision changes", () => {
    expect(interactionChangeEtag(base)).not.toBe(
      interactionChangeEtag({ ...base, revisions: "0cc175b9c0f1b6a831c399e269772661" }),
    );
  });

  it("changes the etag when the issue status changes (expired projection)", () => {
    expect(interactionChangeEtag(base)).not.toBe(
      interactionChangeEtag({ ...base, issueStatus: "done" }),
    );
  });

  it("changes the etag when a pending run's workspace becomes finalized", () => {
    const blocked = interactionChangeEtag({ ...base, workspace: [{ run: "run-1", finalized: false }] });
    const ready = interactionChangeEtag({ ...base, workspace: [{ run: "run-1", finalized: true }] });
    expect(blocked).not.toBe(ready);
  });

  it("matches If-None-Match exactly, in lists, and on the wildcard", () => {
    const etag = interactionChangeEtag(base);
    expect(matchesIfNoneMatch(undefined, etag)).toBe(false);
    expect(matchesIfNoneMatch(etag, etag)).toBe(true);
    expect(matchesIfNoneMatch(`"other", ${etag}`, etag)).toBe(true);
    expect(matchesIfNoneMatch("*", etag)).toBe(true);
    expect(matchesIfNoneMatch("W/" + etag, etag)).toBe(true);
    expect(matchesIfNoneMatch('"other"', etag)).toBe(false);
    expect(matchesIfNoneMatch(etag + "x", etag)).toBe(false);
  });
});
