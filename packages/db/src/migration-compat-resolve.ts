// Resolve the migration-compatibility base ref, fetching the history a CI
// checkout lacks. Moved here from the script on 2026-12-13 so the daemon code
// and its test share one implementation: CI checkouts default to a one-commit,
// tag-less clone, so the line base could never resolve there and every build of
// @paperclipai/db failed on master (run 49052552238, SYNA-6382).
import { execFileSync } from "node:child_process";

/** Run git in cwd; null on any failure or when git is absent. */
export function gitIn(cwd: string, args: string[]): string | null {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return null;
  }
}

/**
 * Resolve a compat base ref that the caller can actually compare with:
 * a ref whose object exists AND that shares history with HEAD (a fetched tag
 * can deliver the object into a shallow clone without the ancestry merge-base
 * needs — Codex r1 on PR #174). Order: use the ref if usable; unshallow once
 * when the clone is shallow; fetch tags once (never with --force: a build must
 * not rewrite a developer's local tags); recheck. An offline or archive
 * checkout returns null so the caller fails loudly.
 */
export function resolveBaseRef(ref: string, cwd: string): string | null {
  // cat-file -e proves the object exists; `rev-parse --verify --quiet` exits 0
  // for a full 40-hex sha that is merely well-formed (measured 2026-12-13).
  const usable = () => {
    if (gitIn(cwd, ["cat-file", "-e", `${ref}^{commit}`]) === null) return false;
    return Boolean(gitIn(cwd, ["merge-base", "HEAD", ref])?.trim());
  };
  if (usable()) return ref;
  if (gitIn(cwd, ["rev-parse", "--is-inside-work-tree"])?.trim() !== "true") return null;
  if (gitIn(cwd, ["remote", "get-url", "origin"]) === null) return null;
  if (gitIn(cwd, ["rev-parse", "--is-shallow-repository"])?.trim() === "true") {
    gitIn(cwd, ["fetch", "--unshallow", "origin"]);
    if (usable()) return ref;
  }
  gitIn(cwd, ["fetch", "--tags", "origin"]);
  return usable() ? ref : null;
}
