import { describe, expect, it } from "vitest";
import {
  MIGRATION_COMPAT_REASON_CODES,
  classifyMigrationSequence,
  classifyMigrationSql,
  collectCreatedTables,
  parseMigrationCompatOverride,
} from "./migration-compatibility.js";
import { BP, NEW_TABLE, cases, codes } from "./migration-compatibility.cases.js";

describe("classifyMigrationSql", () => {
  it.each(cases)("%s", (_name, sql, compatibility, code) => {
    const result = classifyMigrationSql(sql);
    expect(result.reasons.map((reason) => reason.code)).toContain(code);
    expect(result.compatibility).toBe(compatibility);
    expect(result.classified).toBe(compatibility);
    expect(result.override).toBeNull();
  });

  it("has a test case for every reason code", () => {
    const covered = new Set<string>([...cases.map((entry) => entry[3]), "invalid_override"]);
    expect(MIGRATION_COMPAT_REASON_CODES.filter((code) => !covered.has(code))).toEqual([]);
  });

  it("takes the worst statement: staging over unknown over compatible", () => {
    const additive = `ALTER TABLE "issues" ADD COLUMN "a" text;`;
    const hazard = `CREATE INDEX "i" ON "issues" ("a");`;
    const breaking = `ALTER TABLE "issues" DROP COLUMN "b";`;
    expect(classifyMigrationSql([additive, hazard].join(BP)).compatibility).toBe("unknown");
    expect(classifyMigrationSql([additive, hazard, breaking].join(BP)).compatibility).toBe("requires_staging");
    expect(classifyMigrationSql([additive, hazard, breaking].join(BP)).reasons).toEqual([
      expect.objectContaining({ code: "add_column", compatibility: "online_compatible", statements: [1] }),
      expect.objectContaining({ code: "lock_hazard_create_index", compatibility: "unknown", statements: [2] }),
      expect.objectContaining({ code: "drop_column", compatibility: "requires_staging", statements: [3] }),
    ]);
  });

  it("splits statements that share a chunk without a breakpoint", () => {
    expect(codes(`ALTER TABLE "issues" ADD COLUMN "a" text;\nDROP TABLE "issues";`)).toEqual(["add_column", "drop_table"]);
  });

  it("classifies each action of a multi-action ALTER TABLE", () => {
    expect(codes(`ALTER TABLE "issues" ADD COLUMN "a" text, DROP COLUMN "b", ALTER COLUMN "c" TYPE bigint;`))
      .toEqual(["add_column", "drop_column", "alter_column_type"]);
  });

  it("does not let comments or string contents hide or invent statements", () => {
    expect(classifyMigrationSql(`-- DROP TABLE "issues";\n/* TRUNCATE issues; */\nALTER TABLE "issues" ADD COLUMN "a" text DEFAULT 'x; DROP TABLE issues;';`).compatibility)
      .toBe("online_compatible");
    expect(classifyMigrationSql(`COMMENT ON TABLE "issues" IS E'it\\'s';${BP}DROP TABLE "issues";`).compatibility).toBe("requires_staging");
    expect(classifyMigrationSql(`COMMENT ON TABLE "issues" IS 'it''s';\nDROP TABLE "issues";`).compatibility).toBe("requires_staging");
  });

  it("keeps a quoted identifier with an escaped quote distinct from other names", () => {
    // "iss""ues" is a table named iss"ues, not issues.
    const sql = `CREATE TABLE "iss""ues" (id uuid);${BP}DROP TABLE "issues";${BP}ALTER TABLE issues DROP COLUMN title;`;
    expect(codes(sql)).toEqual(["create_table", "drop_table", "drop_column"]);
    expect(classifyMigrationSql(sql).compatibility).toBe("requires_staging");
    expect(collectCreatedTables(sql)).toEqual(['"iss%22ues"']);
    expect(classifyMigrationSql(`CREATE TABLE "iss""ues" (id uuid);${BP}CREATE INDEX i ON "iss""ues" (id);`).compatibility).toBe("online_compatible");
    expect(classifyMigrationSql(`CREATE TABLE "Issues" (id uuid);${BP}DROP TABLE issues;`).compatibility).toBe("requires_staging");
  });

  it("treats quoted, unquoted and schema-qualified names of a new table alike", () => {
    expect(classifyMigrationSql(`CREATE TABLE public.widgets (id uuid);${BP}CREATE INDEX "w" ON "widgets" (id);${BP}ALTER TABLE "public"."widgets" ADD COLUMN a text NOT NULL;`).compatibility)
      .toBe("online_compatible");
  });

  it("does not take CREATE TABLE IF NOT EXISTS as proof that a table is new", () => {
    const sql = `CREATE TABLE IF NOT EXISTS issues (id uuid);${BP}ALTER TABLE issues DROP COLUMN title;${BP}CREATE INDEX "i" ON issues (id);`;
    expect(classifyMigrationSql(sql)).toMatchObject({ compatibility: "requires_staging" });
    expect(codes(sql)).toEqual(["create_table_if_not_exists", "drop_column", "lock_hazard_create_index"]);
    // An earlier migration created the table: it exists.
    expect(classifyMigrationSql(sql, { existingTables: new Set(["issues"]) }).compatibility).toBe("requires_staging");
    // No earlier migration created it: the table is new, whatever the spelling.
    expect(classifyMigrationSql(sql, { existingTables: new Set(["projects"]) }).compatibility).toBe("online_compatible");
    expect(classifyMigrationSql(sql.replace("issues (id uuid)", `"public"."issues" (id uuid)`), { existingTables: new Set() }).compatibility)
      .toBe("online_compatible");
    // A temporary table always belongs to the migration session.
    expect(classifyMigrationSql(`CREATE TEMP TABLE IF NOT EXISTS scratch (id uuid);${BP}DROP TABLE scratch;`).compatibility).toBe("online_compatible");
  });

  it("classifies a sequence knowing the tables earlier migrations created", () => {
    const create = `DO $$ BEGIN IF to_regclass('public.widgets') IS NULL THEN CREATE TABLE "widgets" ("id" uuid); END IF; END $$;`;
    const repair = `CREATE TABLE IF NOT EXISTS "widgets" ("id" uuid);${BP}ALTER TABLE "widgets" ADD COLUMN "n" integer NOT NULL;`;
    const rename = `ALTER TABLE "widgets" RENAME TO "gadgets";`;
    const again = `CREATE TABLE IF NOT EXISTS "gadgets" ("id" uuid);${BP}CREATE INDEX "g" ON "gadgets" ("id");`;
    expect(collectCreatedTables(create)).toEqual(["widgets"]);
    expect(collectCreatedTables(rename)).toEqual(["gadgets"]);
    expect(classifyMigrationSequence([repair, create, repair, rename, again]).map((result) => result.compatibility))
      .toEqual(["online_compatible", "online_compatible", "requires_staging", "requires_staging", "unknown"]);
    expect(classifyMigrationSequence([repair], [create])[0].compatibility).toBe("requires_staging");
  });

  it("reports whether a migration needs to run outside a transaction", () => {
    expect(classifyMigrationSql(`CREATE INDEX CONCURRENTLY "i" ON "issues" ("a");`).usesConcurrently).toBe(true);
    expect(classifyMigrationSql(`DROP INDEX CONCURRENTLY IF EXISTS "i";`).usesConcurrently).toBe(true);
    expect(classifyMigrationSql(`COMMENT ON TABLE "issues" IS 'built CONCURRENTLY';${BP}CREATE INDEX "i" ON "issues" ("a");`).usesConcurrently).toBe(false);
  });

  it("does not treat an existing table as new because another table was created", () => {
    expect(classifyMigrationSql(`${NEW_TABLE}CREATE INDEX "i" ON "widgets_archive" ("id");`).compatibility).toBe("unknown");
  });

  it("never classifies an unrecognized ADD CONSTRAINT form as a column", () => {
    expect(codes(`ALTER TABLE "issues" ADD CONSTRAINT "c" NOT NULL "title";`)).toEqual(["add_constraint_other"]);
  });

  it("classifies every statement inside a guarded DO block", () => {
    const sql = `DO $$ BEGIN\n IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'x') THEN\n  ALTER TABLE "issues" DROP CONSTRAINT "x";\n END IF;\n ALTER TABLE "issues" ADD CONSTRAINT "x" FOREIGN KEY ("a") REFERENCES "b"("id") NOT VALID;\nEND $$;`;
    expect(codes(sql)).toEqual(["drop_constraint", "add_constraint_not_valid"]);
  });
});

describe("migration-compat override", () => {
  const hazard = `CREATE INDEX "i" ON "issues" ("a");`;

  it("replaces the verdict and keeps the classifier's own result", () => {
    const result = classifyMigrationSql(`-- paperclip:migration-compat online_compatible: issues has under 1k rows on every stack\n${hazard}`);
    expect(result).toMatchObject({
      compatibility: "online_compatible",
      classified: "unknown",
      override: { compatibility: "online_compatible", justification: "issues has under 1k rows on every stack" },
      overrideError: null,
    });
    expect(result.reasons.map((reason) => reason.code)).toEqual(["lock_hazard_create_index"]);
  });

  it("can mark a contract migration compatible and an additive one staged", () => {
    expect(classifyMigrationSql(`-- Contract step.\n\n-- paperclip:migration-compat online_compatible: no release since v0.3 reads issues.legacy\nALTER TABLE "issues" DROP COLUMN "legacy";`))
      .toMatchObject({ compatibility: "online_compatible", classified: "requires_staging" });
    expect(classifyMigrationSql(`-- paperclip:migration-compat requires_staging: old servers crash on the new enum value\nALTER TYPE "mood" ADD VALUE 'x';`))
      .toMatchObject({ compatibility: "requires_staging", classified: "online_compatible" });
  });

  it.each([
    ["missing justification", `-- paperclip:migration-compat online_compatible\n${hazard}`],
    ["empty justification", `-- paperclip:migration-compat online_compatible:   \n${hazard}`],
    ["token justification", `-- paperclip:migration-compat online_compatible: ok\n${hazard}`],
    ["unknown value", `-- paperclip:migration-compat unknown: we could not decide today\n${hazard}`],
    ["unsupported value", `-- paperclip:migration-compat safe: this one is certainly fine\n${hazard}`],
    ["missing colon", `-- paperclip:migration-compat online_compatible because it is fine\n${hazard}`],
    ["two directives", `-- paperclip:migration-compat online_compatible: the table is tiny everywhere\n-- paperclip:migration-compat requires_staging: or maybe it is not\n${hazard}`],
    ["after the first statement", `${hazard}\n-- paperclip:migration-compat online_compatible: the table is tiny everywhere\n`],
    ["inside a block comment", `/* paperclip:migration-compat online_compatible: the table is tiny everywhere */\n${hazard}`],
    ["on a breakpoint line", `--> statement-breakpoint paperclip:migration-compat online_compatible: the table is tiny\n${hazard}`],
  ])("rejects an override with %s", (_name, sql) => {
    const result = classifyMigrationSql(sql);
    expect(result.override).toBeNull();
    expect(result.overrideError).toMatch(/paperclip:migration-compat/);
    expect(result.compatibility).toBe("unknown");
    expect(result.reasons.map((reason) => reason.code)).toContain("invalid_override");
  });

  it("never lets a rejected override improve the verdict", () => {
    expect(classifyMigrationSql(`-- paperclip:migration-compat online_compatible\nDROP TABLE "issues";`).compatibility).toBe("requires_staging");
    expect(classifyMigrationSql(`-- paperclip:migration-compat online_compatible\nALTER TABLE "issues" ADD COLUMN "a" text;`).compatibility).toBe("unknown");
  });

  it("reads nothing when the file has no directive", () => {
    expect(parseMigrationCompatOverride(`-- An ordinary comment about compat.\n${hazard}`)).toEqual({ override: null, error: null });
  });
});
