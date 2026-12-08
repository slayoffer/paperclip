import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  checkNewMigrationCompatibility,
  classifyMigrationSequence,
  parseNonTransactionalMigrations,
  summarizeMigrationCompatibility,
  type MigrationCompatibility,
} from "./migration-compatibility.js";
import { BP } from "./migration-compatibility.cases.js";

describe("checkNewMigrationCompatibility", () => {
  const additive = { fileName: "0500_additive.sql", sql: `ALTER TABLE "issues" ADD COLUMN "a" text;` };
  const unknown = { fileName: "0501_unknown.sql", sql: `CREATE INDEX "i" ON "issues" ("a");${BP}UPDATE "issues" SET a = 'x';` };
  const staged = { fileName: "0502_staged.sql", sql: `ALTER TABLE "issues" DROP COLUMN "a";` };

  it("passes with no new migrations and with compatible ones", () => {
    expect(checkNewMigrationCompatibility([])).toMatchObject({ passed: true, errors: [], notices: [] });
    expect(checkNewMigrationCompatibility([additive])).toMatchObject({ passed: true, errors: [], notices: [] });
  });

  it("fails an unknown migration and tells the author what to do", () => {
    const result = checkNewMigrationCompatibility([additive, unknown]);
    expect(result.passed).toBe(false);
    expect(result.errors).toHaveLength(1);
    const [error] = result.errors;
    expect(error).toContain("0501_unknown.sql");
    expect(error).toContain("lock_hazard_create_index (statement 1)");
    expect(error).toContain("lock_hazard_data_backfill (statement 2)");
    expect(error).toContain("CREATE INDEX CONCURRENTLY");
    expect(error).toContain("expand migration now and a contract migration in a later release");
    expect(error).toContain("-- paperclip:migration-compat online_compatible: <why");
    expect(error).toContain("-- paperclip:migration-compat requires_staging: <what");
    expect(error).toContain("doc/DATABASE.md");
  });

  it("passes an unknown migration that carries a justified override, with a notice", () => {
    const result = checkNewMigrationCompatibility([{ ...unknown, sql: `-- paperclip:migration-compat online_compatible: issues is small and the update is idempotent\n${unknown.sql}` }]);
    expect(result).toMatchObject({ passed: true, errors: [] });
    expect(result.notices).toEqual([expect.stringMatching(/0501_unknown\.sql: online_compatible by override \(classifier said unknown\): issues is small/)]);
  });

  it("fails an override without a justification, even on a compatible migration", () => {
    const result = checkNewMigrationCompatibility([{ ...additive, sql: `-- paperclip:migration-compat online_compatible:\n${additive.sql}` }]);
    expect(result.passed).toBe(false);
    expect(result.errors).toEqual([expect.stringMatching(/0500_additive\.sql: .*needs a justification/)]);
  });

  it("fails a CONCURRENTLY migration that the migrator would run inside a transaction", () => {
    const concurrent = { fileName: "packages/db/src/migrations/0503_index.sql", sql: `CREATE INDEX CONCURRENTLY IF NOT EXISTS "i" ON "issues" ("a");` };
    const result = checkNewMigrationCompatibility([concurrent], { nonTransactionalMigrations: new Set(["0313_private_task_access.sql"]) });
    expect(result.passed).toBe(false);
    expect(result.errors).toEqual([expect.stringMatching(/0503_index\.sql: uses CONCURRENTLY[\s\S]*Add "0503_index\.sql" to MIGRATIONS_WITH_TOP_LEVEL_STATEMENTS in packages\/db\/src\/client\.ts/)]);
    expect(checkNewMigrationCompatibility([concurrent], { nonTransactionalMigrations: new Set(["0503_index.sql"]) }).passed).toBe(true);
    // Without the list (a caller that cannot read the migrator) the check is skipped.
    expect(checkNewMigrationCompatibility([concurrent]).passed).toBe(true);
  });

  it("judges new migrations after the ones already on the target branch", () => {
    const repair = { fileName: "0504_repair.sql", sql: `CREATE TABLE IF NOT EXISTS "widgets" ("id" uuid);${BP}CREATE INDEX "w" ON "widgets" ("id");` };
    expect(checkNewMigrationCompatibility([repair], { priorMigrationSql: [] }).passed).toBe(true);
    expect(checkNewMigrationCompatibility([repair], { priorMigrationSql: [`CREATE TABLE "widgets" ("id" uuid);`] }).passed).toBe(false);
    expect(checkNewMigrationCompatibility([repair]).passed).toBe(false);
    // The second new migration sees the table the first one created.
    expect(checkNewMigrationCompatibility([repair, { ...repair, fileName: "0505_again.sql" }], { priorMigrationSql: [] }).errors)
      .toEqual([expect.stringContaining("0505_again.sql")]);
  });

  it("does not fail requires_staging, and prints a notice instead", () => {
    const result = checkNewMigrationCompatibility([staged]);
    expect(result).toMatchObject({ passed: true, errors: [] });
    expect(result.notices).toEqual([expect.stringMatching(/0502_staged\.sql: requires_staging[\s\S]*drop_column \(statement 1\)[\s\S]*does not fail the check yet/)]);
  });
});

describe("the shipped migrations", () => {
  const dbDir = fileURLToPath(new URL("..", import.meta.url));
  const migrationsDir = `${dbDir}src/migrations`;
  const journal = JSON.parse(readFileSync(`${migrationsDir}/meta/_journal.json`, "utf8")) as { entries: { idx: number; tag: string }[] };
  const files = [...journal.entries]
    .sort((left, right) => left.idx - right.idx || left.tag.localeCompare(right.tag))
    .map((entry) => `${entry.tag}.sql`);
  const classified = classifyMigrationSequence(files.map((file) => readFileSync(`${migrationsDir}/${file}`, "utf8")));
  const results = files.map((file, index) => ({ file, result: classified[index] }));

  it("classifies every file without an invalid override and with a consistent summary", () => {
    expect(results.filter(({ result }) => result.overrideError).map(({ file }) => file)).toEqual([]);
    const summary = summarizeMigrationCompatibility(results.map(({ result }) => result));
    expect(summary.total).toBe(results.length);
    expect(Object.values(summary.byCompatibility).reduce((sum, count) => sum + count, 0)).toBe(results.length);
    // The rules must keep recognizing the common additive shapes.
    expect(summary.byCompatibility.online_compatible).toBeGreaterThan(results.length * 0.4);
  });

  it("keeps known hazardous migrations out of online_compatible", () => {
    const verdict = (prefix: string) => results.find(({ file }) => file.startsWith(prefix))?.result.compatibility;
    // 0224 adds a NOT NULL column without a default to a live table.
    expect(verdict("0224_")).toBe("requires_staging");
    // 0313 backfills privacy columns in batched loops.
    expect(verdict("0313_")).not.toBe("online_compatible");
    // 0466 drops a column the previous release wrote.
    expect(verdict("0466_")).toBe("requires_staging");
  });

  it("finds the migrator's non-transactional list, which holds every CONCURRENTLY migration", () => {
    const listed = parseNonTransactionalMigrations(readFileSync(`${dbDir}src/client.ts`, "utf8"));
    expect(listed?.has("0313_private_task_access.sql")).toBe(true);
    expect(results.filter(({ file, result }) => result.usesConcurrently && !listed?.has(file)).map(({ file }) => file)).toEqual([]);
    expect(parseNonTransactionalMigrations("const other = new Set([]);")).toBeNull();
  });

  it("classifies the files named on the command line, after the migrations that precede them", () => {
    const run = (...args: string[]) => execFileSync(process.execPath, ["--import", "tsx", "scripts/migration-compatibility.ts", ...args], { cwd: dbDir, encoding: "utf8" });
    const one = run("src/migrations/0224_unified_adapter_auth_sessions.sql");
    expect(one).toMatch(/^0224_unified_adapter_auth_sessions\.sql: requires_staging\n/);
    expect(one).toContain("add_not_null_column_without_default");
    expect(one.match(/^\S+\.sql: /gm)).toHaveLength(1);
    const two = JSON.parse(run("--json", "src/migrations/0468_busy_wendell_rand.sql", "src/migrations/0466_drop_project_environment.sql")) as { fileName: string; compatibility: string }[];
    expect(two.map(({ fileName, compatibility }) => [fileName, compatibility])).toEqual([
      ["0468_busy_wendell_rand.sql", "online_compatible"],
      ["0466_drop_project_environment.sql", "requires_staging"],
    ]);
  }, 60_000);
});
