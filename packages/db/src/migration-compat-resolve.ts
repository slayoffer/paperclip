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
 * Resolve a compat base ref. Order: use the ref if present; fetch tags once;
 * if the checkout is shallow, unshallow once. An offline or archive checkout
 * still returns null so the caller fails loudly.
 */
export function resolveBaseRef(ref: string, cwd: string): string | null {
  // cat-file -e proves the object exists; `rev-parse --verify --quiet` exits 0
  // for a full 40-hex sha that is merely well-formed (measured 2026-12-13).
  const resolves = () => gitIn(cwd, ["cat-file", "-e", `${ref}^{commit}`]) !== null;
  if (resolves()) return ref;
  if (gitIn(cwd, ["rev-parse", "--is-inside-work-tree"])?.trim() !== "true") return null;
  if (gitIn(cwd, ["remote", "get-url", "origin"]) === null) return null;
  gitIn(cwd, ["fetch", "--tags", "--force", "origin"]);
  if (resolves()) return ref;
  if (gitIn(cwd, ["rev-parse", "--is-shallow-repository"])?.trim() === "true") {
    gitIn(cwd, ["fetch", "--unshallow", "origin"]);
  }
  return resolves() ? ref : null;
}
