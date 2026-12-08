import { describe, expect, it } from "vitest";
import * as readiness from "./issue-dependency-readiness.js";
import * as terminalRuns from "./heartbeat-run-status.js";
import * as issues from "./issues.js";

// SYNA-5897: the readiness rule moved out of issues.ts. issues.ts must keep
// re-exporting exactly the names other modules import from it, or an importer
// breaks silently at build time only.
describe("dependency readiness lives in its own module (SYNA-5897)", () => {
  it("issues.ts re-exports the same function objects", () => {
    expect(issues.runWorkspaceIsFinalized).toBe(readiness.runWorkspaceIsFinalized);
    expect(issues.heartbeatRunIsTerminalOrMissing).toBe(readiness.heartbeatRunIsTerminalOrMissing);
    expect(issues.listUnfinalizedExecutionWorkspaceIds).toBe(readiness.listUnfinalizedExecutionWorkspaceIds);
  });

  it("keeps one terminal-run status set", () => {
    expect(issues.TERMINAL_HEARTBEAT_RUN_STATUSES).toBe(terminalRuns.TERMINAL_HEARTBEAT_RUN_STATUSES);
  });

  it("exports the readiness map builder used by issues.ts", () => {
    expect(typeof readiness.createIssueDependencyReadiness).toBe("function");
    expect(typeof readiness.listIssueDependencyReadinessMap).toBe("function");
    expect(readiness.createIssueDependencyReadiness("i-1")).toMatchObject({
      issueId: "i-1",
      allBlockersDone: true,
      isDependencyReady: true,
      unresolvedBlockerCount: 0,
    });
  });
});
