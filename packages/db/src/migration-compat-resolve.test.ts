// The compat guard must reach the sync line's base in a fresh CI checkout:
// CI clones are one-commit and tag-less, and a fetched tag alone does not give
// merge-base the ancestry it needs (SYNA-6382, run 49052552238; Codex r1 on #174).
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { resolveBaseRef } from "./migration-compat-resolve.js";

function gitIn(cwd: string, args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function makeRepo(withTag = true): string {
  const dir = mkdtempSync(path.join(tmpdir(), "migration-compat-"));
  gitIn(dir, ["init", "--quiet"]);
  gitIn(dir, ["config", "user.email", "test@example.test"]);
  gitIn(dir, ["config", "user.name", "Test"]);
  writeFileSync(path.join(dir, "a.txt"), "one\n");
  gitIn(dir, ["add", "."]);
  gitIn(dir, ["commit", "--quiet", "-m", "one"]);
  if (withTag) gitIn(dir, ["tag", "v2026.1202.0"]);
  writeFileSync(path.join(dir, "a.txt"), "two\n");
  gitIn(dir, ["add", "."]);
  gitIn(dir, ["commit", "--quiet", "-m", "two"]);
  return dir;
}

function shallowClone(origin: string): string {
  const clone = mkdtempSync(path.join(tmpdir(), "migration-compat-clone-"));
  gitIn(origin, ["clone", "--quiet", "--depth", "1", `file://${origin}`, clone]);
  return clone;
}

describe("resolveBaseRef", () => {
  it("returns a ref that is present and shares history", () => {
    const repo = makeRepo();
    expect(resolveBaseRef("v2026.1202.0", repo)).toBe("v2026.1202.0");
  });

  it("returns null for an unknown ref with no origin to fetch from", () => {
    // the fixture has no origin remote, so no fetch happens and the ref stays unknown
    const repo = makeRepo();
    expect(resolveBaseRef("v2026.1202.0-does-not-exist", repo)).toBeNull();
  });

  it("unshallows for a shallow clone so the tag has a merge base, not just an object", () => {
    const origin = makeRepo();
    const clone = shallowClone(origin);
    expect(gitIn(clone, ["rev-parse", "--is-shallow-repository"]).trim()).toBe("true");
    expect(resolveBaseRef("v2026.1202.0", clone)).toBe("v2026.1202.0");
    expect(gitIn(clone, ["rev-parse", "--is-shallow-repository"]).trim()).toBe("false");
    expect(gitIn(clone, ["merge-base", "HEAD", "v2026.1202.0"]).trim()).not.toBe("");
  });

  it("unshallows once for a commit the shallow clone does not carry", () => {
    // no tag in this fixture: only unshallowing can reach the older commit
    const origin = makeRepo(false);
    const baseSha = gitIn(origin, ["rev-parse", "HEAD~1"]).trim();
    const clone = shallowClone(origin);
    expect(resolveBaseRef(baseSha, clone)).toBe(baseSha);
    expect(gitIn(clone, ["rev-parse", "--is-shallow-repository"]).trim()).toBe("false");
  });

  it("returns null outside a work tree", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "migration-compat-empty-"));
    expect(resolveBaseRef("v2026.1202.0", dir)).toBeNull();
  });
});
