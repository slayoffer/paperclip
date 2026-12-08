import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";

const MODULE = new URL("./migration-compatibility.ts", import.meta.url);

// The release build and the migration policy job import this module with plain
// Node type stripping, before any dependency is installed. An import added here,
// or a changed public export, breaks that path with no other test noticing; this
// check runs the real path in a child process.
const EXPECTED_EXPORTS = [
  "MIGRATION_COMPATIBILITY_VALUES",
  "MIGRATION_COMPAT_DIRECTIVE",
  "MIGRATION_COMPAT_MIN_JUSTIFICATION_LENGTH",
  "MIGRATION_COMPAT_REASON_CODES",
  "checkNewMigrationCompatibility",
  "classifyMigrationSequence",
  "classifyMigrationSql",
  "collectCreatedTables",
  "parseMigrationCompatOverride",
  "parseNonTransactionalMigrations",
  "summarizeMigrationCompatibility",
];

describe("migration-compatibility load path", () => {
  it("loads under plain Node with no dependencies and keeps its public surface", () => {
    const script = `const m = await import(${JSON.stringify(MODULE.href)}); console.log(Object.keys(m).sort().join(","));`;
    const output = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();

    expect(output.split(",")).toEqual(EXPECTED_EXPORTS);
  });
});
