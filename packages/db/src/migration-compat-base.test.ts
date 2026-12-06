import { describe, expect, it } from "vitest";
import { compatBaseRefs } from "./migration-compat-base.js";
import { checkNewMigrationCompatibility } from "./migration-compatibility.js";

describe("sync line base scoping", () => {
  it("an explicit base wins, then the line base, then the historical defaults", () => {
    expect(compatBaseRefs("origin/main", "v2026.1202.0")).toEqual(["origin/main"]);
    expect(compatBaseRefs(null, "v2026.1202.0\n")).toEqual(["v2026.1202.0"]);
    expect(compatBaseRefs(null, "  ")).toEqual(["origin/master", "master"]);
    expect(compatBaseRefs(null, null)).toEqual(["origin/master", "master"]);
  });

  it("still rejects a fabricated migration unknown on both sides of the base", () => {
    const fabricated = { fileName: "9999_fabricated_unknown.sql", sql: "DO $$ BEGIN RAISE NOTICE 'fabricated'; END $$;" };
    const result = checkNewMigrationCompatibility([fabricated], {
      priorMigrationSql: [],
      nonTransactionalMigrations: new Set<string>(),
    });
    expect(result.passed).toBe(false);
    expect(result.errors.join("\n")).toContain("9999_fabricated_unknown.sql");
  });
});
