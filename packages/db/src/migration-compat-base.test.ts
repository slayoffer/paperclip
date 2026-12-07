import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { compatBaseRefs } from "./migration-compat-base.js";

const dbDir = fileURLToPath(new URL("..", import.meta.url));

function runCheck(lineBaseFile: string): { status: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(process.execPath, ["--import", "tsx", "scripts/migration-compatibility.ts", "--check"], {
      cwd: dbDir,
      encoding: "utf8",
      env: { ...process.env, MIGRATION_LINE_BASE_FILE: lineBaseFile },
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { status: 0, stdout, stderr: "" };
  } catch (error) {
    const failed = error as { status?: number; stdout?: string; stderr?: string };
    return { status: failed.status ?? 1, stdout: failed.stdout ?? "", stderr: failed.stderr ?? "" };
  }
}

function tempBase(content: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), "migration-line-base-"));
  const file = path.join(dir, "base.txt");
  writeFileSync(file, content);
  return file;
}

describe("sync line base scoping", () => {
  it("an explicit base wins, then the line base, then the historical defaults", () => {
    expect(compatBaseRefs("origin/main", "v2026.1202.0")).toEqual(["origin/main"]);
    expect(compatBaseRefs(null, "v2026.1202.0\n")).toEqual(["v2026.1202.0"]);
    expect(compatBaseRefs(null, "  ")).toEqual(["origin/master", "master"]);
    expect(compatBaseRefs(null, null)).toEqual(["origin/master", "master"]);
  });

  it("the shipped command classifies against the configured base", () => {
    const run = runCheck(tempBase("v2026.1202.0\n"));
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("9 new migration(s) since");
    expect(run.stdout).toContain("none unclassified");
  }, 60_000);

  it("the shipped command REFUSES when the configured base tag is missing", () => {
    const run = runCheck(tempBase("v2026.9999.0\n"));
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("is not available in this checkout");
    expect(run.stderr).not.toContain("skipped");
  }, 60_000);
});
