import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { agents, applyPendingMigrations, closeRegisteredClients, companies, createDb, environmentLeases, heartbeatRunEvents, heartbeatRuns, issues, nativeRunFinalizations, type Db } from "@paperclipai/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../../__tests__/helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "../../../__tests__/helpers/external-test-database.js";
import { createAgentLifecycle, configureAgentLifecycle } from "../../../services/agent-lifecycle.js";
import { createLifecycleDriver } from "../../../services/agent-lifecycle-driver.js";
import { agentExecutionsHaveStopped, isPreDispatchPolicyRefusal } from "../../../services/agent-execution-stop.js";
import { environmentService } from "../../../services/environments.js";
import { withoutAdapterPreDispatchRefusal } from "../../run-dispatch/domain/pre-dispatch-refusal.js";
import { canRetryStoppedRun } from "../../../services/cancelled-native-startup.js";
import { legacyExecutionNeedsReconciliation } from "../../../services/legacy-execution-recovery.js";
import { legacyControllerBootId } from "../../../services/legacy-controller-lease.js";
import { PROCESS_START_REQUESTED } from "../../../services/native-local-process-stop.js";
import { remoteTerminationReceipt } from "../../../services/remote-execution-termination.js";

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_AGENT_LIFECYCLE_TEST_DATABASE_URL");
const support = external ? { supported: true } : await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("pre-dispatch resource wait stop proof", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: Db;
  beforeAll(async () => {
    if (external) { await applyPendingMigrations(external); db = createDb(external); }
    else { database = await startEmbeddedPostgresTestDatabase("paperclip-resource-wait-stop-"); db = createDb(database.connectionString); }
  }, 90_000);
  afterAll(async () => { if (external) await closeRegisteredClients(external); else await database?.cleanup(); });

  async function fixture(errorCode = "workspace_busy", executionStage = "preparing") {
    const id = randomUUID();
    const [company] = await db.insert(companies).values({ name: "Resource wait", issuePrefix: `W${id.slice(0, 7)}` }).returning();
    const [agent] = await db.insert(agents).values({ companyId: company.id, name: "Migrated agent",
      adapterType: "paperclip_runner", status: "idle", lifecycleState: "ready" }).returning();
    const [run] = await db.insert(heartbeatRuns).values({ companyId: company.id, agentId: agent.id,
      status: "cancelled", invocationSource: "on_demand", errorCode, runtimeMode: "legacy", executionStage,
      startedAt: new Date("2000-01-01T00:00:00Z"), finishedAt: new Date("2000-01-01T00:00:01Z"),
      controllerBootId: legacyControllerBootId, controllerLeaseExpiresAt: new Date("2000-01-01T00:01:00Z"),
      runnerProfileJson: { adapterDispatch: { adapterType: "claude_local" } },
      resultJson: {
        executionRecovery: { kind: errorCode === "workspace_busy" ? "workspace_wait" : "ai_connection_wait", providerWorkStarted: false },
        cancellation: { source: "control_plane", expected: true, initiator: { type: "system" },
          reason: "Waiting for a resource", recordedAt: "2000-01-01T00:00:01Z" },
      },
    }).returning();
    return { agent, run };
  }

  it.each(["workspace_busy", "ai_connection_busy", "ai_connection_pool_exhausted", "provider_limit_wait"].flatMap(errorCode =>
    ["preparing", "settled"].map(stage => [errorCode, stage])))("finishes a pause after a %s wait at %s", async (errorCode, stage) => {
    const { agent, run } = await fixture(errorCode, stage);
    const work = configureAgentLifecycle(db, {
      requiredPluginIds: async () => [], runPlugin: async () => "complete",
      runHost: createLifecycleDriver(db, {} as never).runHost,
    });
    try {
      expect(legacyExecutionNeedsReconciliation(run)).toBe(false);
      expect(await canRetryStoppedRun(db, run)).toBe(true);
      await createAgentLifecycle(db).pauseAgent(agent.id);
      await work.process(agent.id);
      const [paused] = await db.select().from(agents).where(eq(agents.id, agent.id));
      expect(paused).toMatchObject({ status: "paused", lifecycleState: "paused", lifecycleHolds: ["manual"] });
      expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agent.id)))).toHaveLength(1);
      expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run.id)))[0].status).toBe("cancelled");
    } finally { await work.stop(); }
  });

  it("finishes a stop for a run the dispatcher cancelled before it claimed an execution", async () => {
    // heartbeat.legacyRepairDispatchBlock cancels with this code and returns dispatched:false, so no
    // process ever started and no stop confirmation can ever follow (SYNA-5938: 291,657 pending
    // stop checks on PM·Codex came from two such runs).
    const { agent, run } = await fixture("legacy_disposition_repair_suppressed", "dispatching");
    const [changed] = await db.update(heartbeatRuns).set({
      resultJson: { cancellation: { source: "unknown", expected: false, reason: "Disposition repair suppressed: recorded_disposition" } },
    }).where(eq(heartbeatRuns.id, run.id)).returning();
    expect(await agentExecutionsHaveStopped(db, [agent.id])).toBe(true);
    expect(await agentExecutionsHaveStopped(db, [agent.id])).toBe(true);
    expect(changed.errorCode).toBe("legacy_disposition_repair_suppressed");
  });

  async function markRefused(run: { id: string; resultJson: Record<string, unknown> | null }, code: string) {
    const [changed] = await db.update(heartbeatRuns).set({
      resultJson: { ...run.resultJson, preDispatchRefusal: {
        version: 1, code, gate: "queued_staleness", at: "2000-01-01T00:00:00.500Z" } },
    }).where(eq(heartbeatRuns.id, run.id)).returning();
    return changed;
  }

  it.each(["issue_assignee_changed", "agent_not_invokable", "execution_reconciliation_required"])(
    "finishes a stop for a run the gate marked as refused before dispatch with %s", async errorCode => {
      // The gate asserts the refusal in its own cancelling transaction; no budget record exists yet
      // (the first gate can cancel before it writes budgetDispatch) and none is needed.
      const { agent, run } = await fixture(errorCode, "dispatching");
      await markRefused(run, errorCode);
      expect(await agentExecutionsHaveStopped(db, [agent.id])).toBe(true);
    });

  it("keeps the stop pending for a refused code with no gate marker", async () => {
    // A historical run cancelled before the marker existed proves nothing; it stays with its proof.
    const { agent, run } = await fixture("issue_assignee_changed", "dispatching");
    expect(await db.select({ pid: heartbeatRuns.processPid }).from(heartbeatRuns).where(eq(heartbeatRuns.id, run.id))
      .then(rows => rows[0]?.pid)).toBeNull();
    expect(await agentExecutionsHaveStopped(db, [agent.id])).toBe(false);
  });

  it("keeps the stop pending when an admission record survives a rollback and no marker exists", async () => {
    // The gate invokes the adapter before its ownership transaction commits; a rollback can leave the
    // admission record on a run whose adapter ran. Only the marker may prove otherwise.
    const { agent, run } = await fixture("agent_paused", "dispatching");
    await db.update(heartbeatRuns).set({ usageJson: { budgetDispatch: { admittedAt: "2000-01-01T00:00:00.500Z" } } })
      .where(eq(heartbeatRuns.id, run.id));
    expect(await agentExecutionsHaveStopped(db, [agent.id])).toBe(false);
  });

  it("drops a pre-dispatch marker an adapter sends in its own output", () => {
    // The marker is control-plane-owned; run completion strips any copy from adapter output.
    expect(withoutAdapterPreDispatchRefusal({ preDispatchRefusal: { version: 1, code: "forged" }, summary: "ok" }))
      .toEqual({ summary: "ok" });
    expect(withoutAdapterPreDispatchRefusal({ summary: "ok" })).toEqual({ summary: "ok" });
  });

  it("the reader rejects a marker when the run recorded a process", () => {
    // A recorded PID means the refusal cannot be assumed, so the reader itself refuses the marker;
    // the stop proof then keeps its full evidence for that run.
    expect(isPreDispatchPolicyRefusal({ runtimeMode: "legacy", status: "cancelled",
      processPid: 1234, processGroupId: 1234, errorCode: "issue_assignee_changed",
      resultJson: { preDispatchRefusal: { version: 1, code: "issue_assignee_changed",
        gate: "queued_staleness", at: "2000-01-01T00:00:00.500Z" } } })).toBe(false);
  });

  it.each([
    { resultJson: {} },
    { resultJson: { executionRecovery: { kind: "workspace_wait", providerWorkStarted: true } } },
    { resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } } },
    { errorCode: "cancelled" }, { executionStage: "dispatching" }, { executionStage: null },
    { runtimeMode: "native" }, { runtimeModeResolvedAt: new Date("2000-01-01T00:00:00Z") },
    { processPid: process.pid }, { processStartedAt: new Date("2000-01-01T00:00:00Z") },
    { nativeSessionId: randomUUID() }, { nativeIssueId: randomUUID() }, { sessionIdAfter: "provider-session" },
    { controllerLeaseExpiresAt: new Date("2099-01-01T00:00:00Z") },
    { runnerProfileJson: { nativeExecutionInput: {} } }, { runnerProfileJson: { remoteWorkspace: {} } },
    { runnerProfileJson: { nativeWorkspaceSync: {} } },
  ])("rejects contradictory run evidence: %j", async patch => {
    const { agent, run } = await fixture();
    await db.update(heartbeatRuns).set(patch).where(eq(heartbeatRuns.id, run.id));
    const [changed] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run.id));
    expect(await canRetryStoppedRun(db, changed)).toBe(false);
    expect(await agentExecutionsHaveStopped(db, [agent.id])).toBe(false);
  });

  it.each(["restore_unsafe_archive", "restore_lock_timeout"])("preserves an outstanding %s workspace obligation", async workspaceRestoreFailure => {
    const { agent, run } = await fixture();
    const [changed] = await db.update(heartbeatRuns).set({ resultJson: { ...run.resultJson, workspaceRestoreFailure,
      workspaceRestoreRecovery: { schema: "paperclip.workspace-restore-recovery.v1" } } }).where(eq(heartbeatRuns.id, run.id)).returning();
    expect(await canRetryStoppedRun(db, changed)).toBe(false);
    expect(await agentExecutionsHaveStopped(db, [agent.id])).toBe(false);
  });

  it.each(["adapter.invoke", PROCESS_START_REQUESTED, "session.started", "provider.event", "tool.execution.started", "source_event"])(
    "retains a wait with a recorded %s event", async eventType => {
      const { agent, run } = await fixture();
      await db.insert(heartbeatRunEvents).values({ companyId: run.companyId, agentId: agent.id, runId: run.id,
        seq: 1, eventType, ...(eventType === "source_event" ? { sourceEventId: "provider-event" } : {}) });
      expect(await canRetryStoppedRun(db, run)).toBe(false);
      expect(await agentExecutionsHaveStopped(db, [agent.id])).toBe(false);
    },
  );

  it.each([
    { provider: "local", status: "active" },
    { provider: "local", status: "pending_cleanup", releasedAt: new Date(0) },
    { provider: "local", status: "released", cleanupStatus: "failed", releasedAt: new Date(0) },
    { provider: "local", status: "released", cleanupStatus: "success", releasedAt: new Date(0), metadata: { pendingCleanupInFlight: true } },
    { provider: "ssh", status: "released", cleanupStatus: "success", releasedAt: new Date(0), providerLeaseId: "synthetic-lease" },
  ])("requires resource cleanup proof: %j", async lease => {
    const { agent, run } = await fixture();
    await db.insert(environmentLeases).values({ companyId: run.companyId, heartbeatRunId: run.id, ...lease });
    expect(await canRetryStoppedRun(db, run)).toBe(false);
    expect(await agentExecutionsHaveStopped(db, [agent.id])).toBe(false);
  });

  it("rejects a native coordinator even without a current owner", async () => {
    const { agent, run } = await fixture();
    const [issue] = await db.insert(issues).values({ companyId: run.companyId, title: "Native ownership" }).returning();
    const [changed] = await db.update(heartbeatRuns).set({ nativeIssueId: issue.id }).where(eq(heartbeatRuns.id, run.id)).returning();
    await db.insert(nativeRunFinalizations).values({ companyId: run.companyId, runId: run.id, issueId: issue.id, phase: "observed" });
    expect(await canRetryStoppedRun(db, changed)).toBe(false);
    expect(await agentExecutionsHaveStopped(db, [agent.id])).toBe(false);
  });

  it("records the release on every expiry write", async () => {
    // SYNA-6309 (a): the only writer of status='expired' sets releasedAt in the same update, so no
    // expired row can exist without it (the historical rows that blocked two agents came from an older build).
    const { run } = await fixture();
    await db.insert(environmentLeases).values({ companyId: run.companyId, heartbeatRunId: run.id,
      provider: "ssh", providerLeaseId: "expiry-lease-1", status: "active" });
    const released = await environmentService(db).releaseLeasesForRun(run.id, "expired");
    expect(released.length).toBe(1);
    expect(released[0]).toMatchObject({ status: "expired" });
    expect(released[0]!.releasedAt).not.toBeNull();
  });

  it("stops a cancelled run whose only lease is a released SSH workspace lease", async () => {
    // SYNA-6309 rev 5: a released workspace lease is settled by the liveness probe against the
    // lease's pinned identity; here the probe is injected as finding no remote process.
    const { agent, run } = await fixture();
    await db.insert(environmentLeases).values({ companyId: run.companyId, heartbeatRunId: run.id,
      provider: "ssh", providerLeaseId: "workspace-lease-1", status: "released", releasedAt: new Date(0),
      cleanupStatus: "success",
      metadata: { driver: "ssh", host: "192.168.1.87", port: 22, remoteCwd: "/home/slayo/paperclip-work",
        workspaceRealization: { createdAt: "2000-01-01T00:00:00Z" } } });
    expect(await agentExecutionsHaveStopped(db, [agent.id], {
      probeRemote: async () => ({ result: "stopped", resolved: null }),
    })).toBe(true);
  });

  it("stops a cancelled run whose workspace lease was released without a cleanup status", async () => {
    // The SSH driver releases without a cleanup status (releaseRunLease passes none); requiring one
    // would keep normal releases blocked. The probe decides, not the cleanup status.
    const { agent, run } = await fixture();
    await db.insert(environmentLeases).values({ companyId: run.companyId, heartbeatRunId: run.id,
      provider: "ssh", providerLeaseId: "workspace-lease-3", status: "released", releasedAt: new Date(0),
      cleanupStatus: null, metadata: { driver: "ssh", workspaceRealization: {} } });
    expect(await agentExecutionsHaveStopped(db, [agent.id], {
      probeRemote: async () => ({ result: "stopped", resolved: null }),
    })).toBe(true);
  });

  it("a workspace release never masks a run with execution evidence", async () => {
    // The release proves the WORKSPACE was released, never that a remote command ended: a run whose
    // own journal carries an execution-start event keeps its proof.
    const { agent, run } = await fixture();
    await db.insert(environmentLeases).values({ companyId: run.companyId, heartbeatRunId: run.id,
      provider: "ssh", providerLeaseId: "workspace-lease-4", status: "released", releasedAt: new Date(0),
      metadata: { driver: "ssh", workspaceRealization: {} } });
    await db.insert(heartbeatRunEvents).values({ companyId: run.companyId, agentId: agent.id, runId: run.id,
      seq: 1, eventType: "adapter.invoke" });
    expect(await agentExecutionsHaveStopped(db, [agent.id])).toBe(false);
  });

  it("keeps the stop pending for an execution lease released without a receipt", async () => {
    // The workspace exemption is kind-specific: a released execution lease still needs its bound receipt.
    const { agent, run } = await fixture();
    await db.insert(environmentLeases).values({ companyId: run.companyId, heartbeatRunId: run.id,
      provider: "ssh", providerLeaseId: "execution-lease-1", status: "released", releasedAt: new Date(0),
      cleanupStatus: "success", metadata: { driver: "sandbox" } });
    expect(await agentExecutionsHaveStopped(db, [agent.id])).toBe(false);
  });

  it("keeps the stop pending for a workspace lease that was never released", async () => {
    const { agent, run } = await fixture();
    await db.insert(environmentLeases).values({ companyId: run.companyId, heartbeatRunId: run.id,
      provider: "ssh", providerLeaseId: "workspace-lease-2", status: "active", cleanupStatus: null,
      metadata: { driver: "ssh", workspaceRealization: {} } });
    expect(await agentExecutionsHaveStopped(db, [agent.id])).toBe(false);
  });

  it("accepts a remote resource only after its exact termination receipt is saved", async () => {
    const { agent, run } = await fixture();
    const [lease] = await db.insert(environmentLeases).values({ companyId: run.companyId, heartbeatRunId: run.id,
      provider: "ssh", providerLeaseId: "synthetic-remote", status: "released", releasedAt: new Date(0), cleanupStatus: "success" }).returning();
    expect(await canRetryStoppedRun(db, run)).toBe(false);
    await db.update(environmentLeases).set({ metadata: { remoteExecutionTermination:
      remoteTerminationReceipt(lease, { providerLeaseId: lease.providerLeaseId, state: "stopped" }) } }).where(eq(environmentLeases.id, lease.id));
    expect(await canRetryStoppedRun(db, run)).toBe(true);
    expect(await agentExecutionsHaveStopped(db, [agent.id])).toBe(true);
  });

  it("does not mistake an unproven HTTP dispatch for a resource wait", async () => {
    const { agent, run } = await fixture("cancelled", "dispatching");
    const [changed] = await db.update(heartbeatRuns).set({ resultJson: null,
      runnerProfileJson: { adapterDispatch: { adapterType: "http" } } }).where(eq(heartbeatRuns.id, run.id)).returning();
    expect(await canRetryStoppedRun(db, changed)).toBe(false);
    expect(await agentExecutionsHaveStopped(db, [agent.id])).toBe(false);
  });
});
