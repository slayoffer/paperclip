/**
 * The refs the compatibility guard compares against, in order. An explicit
 * --base wins. A line base (packages/db/migration-line-base.txt, written by a
 * sync line that renumbers its journal onto a new upstream tag) scopes the
 * guard to that line: migrations up to the tag are old, and anything after it
 * still has to be classified. Without either, the historical defaults apply.
 */
export function compatBaseRefs(requestedBase: string | null, lineBase: string | null): string[] {
  if (requestedBase) return [requestedBase];
  const scoped = lineBase?.trim();
  if (scoped) return [scoped];
  return ["origin/master", "master"];
}
