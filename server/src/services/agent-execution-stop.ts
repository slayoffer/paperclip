import { readProcessStartedAt } from "./hot-restart.js";
import { readLeaseReleaseDeferral } from "./environment-lease-release-deferral.js";
import { runUsedConversationAdapter, type HeartbeatRunStopEvidence } from "./conversation-continuation.js";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { environmentLeases, heartbeatRuns, nativeRunFinalizations, type Db } from "@paperclipai/db";
import { hasNativeLocalProcessStop } from "./native-local-process-stop.js";
import { hasRemoteTerminationReceipt } from "./remote-execution-termination.js";
import { isCancelledNativeStartup } from "./cancelled-native-startup.js";
import { isRunDispatchRefusalCode } from "../modules/run-dispatch/domain/refusal-codes.js";

/**
 * A legacy run the dispatcher refused before it handed work to an adapter. The skip needs POSITIVE
 * evidence, never a missing marker (four review rounds on #164: the claim marker, the absence of a
 * marker and the error code alone each failed as discriminators). The only evidence that survived
 * is the dispatch gate's own record: it stamps usageJson.budgetDispatch under the run lock and adds
 * handedOffAt immediately before calling the adapter. Read that record through ONE accessor so the
 * tri-state cannot be misread:
 *
 *   handedOffAt set     -> dispatched: full stop proof stays required, whatever the code
 *   present, field null -> the gate refused before hand-off: pre-dispatch, the stop can finish
 *   no record           -> nothing is proven: the stop stays pending
 *
 * legacy_disposition_repair_suppressed is the one unconditional skip: the dispatcher itself writes
 * it and returns dispatched:false. SYNA-5938: demanding a proof that never comes from these runs
 * parked an agent's stop forever (two runs, 291,657 pending checks).
 */
type PreDispatchRunEvidence = {
  runtimeMode: string | null;
  status: string;
  processPid: number | null;
  processGroupId: number | null;
  errorCode: string | null;
  resultJson: Record<string, unknown> | null | undefined;
  usageJson?: Record<string, unknown> | null;
};

type DispatchGateState = "dispatched" | "refused" | "absent";

function readDispatchGate(run: PreDispatchRunEvidence): DispatchGateState {
  const record = run.usageJson?.budgetDispatch;
  if (!record || typeof record !== "object") return "absent";
  return (record as { handedOffAt?: unknown }).handedOffAt ? "dispatched" : "refused";
}

export function isPreDispatchPolicyRefusal(run: PreDispatchRunEvidence) {
  if (run.runtimeMode !== "legacy" || run.status !== "cancelled") return false;
  if (run.processPid || run.processGroupId) return false;
  const cancellation = run.resultJson?.executionCancellation as { state?: unknown } | undefined;
  if (cancellation?.state === "acknowledged") return false;
  if (readDispatchGate(run) === "dispatched") return false;
  if (run.errorCode === "legacy_disposition_repair_suppressed") return true;
  // "cancelled" is deliberately not listed anywhere: an unproven HTTP dispatch keeps its proof.
  if (!(isRunDispatchRefusalCode(run.errorCode) || run.errorCode === "agent_paused")) return false;
  return readDispatchGate(run) === "refused";
}

/**
 * The columns the stop proof reads. result_json and context_snapshot detoast
 * only for cancelled runs: the CASE keeps those blobs out of the scan for every
 * other row, in one snapshot, without a second query.
 */
const stopEvidenceColumns = {
  id: heartbeatRuns.id,
  companyId: heartbeatRuns.companyId,
  issueId: heartbeatRuns.issueId,
  status: heartbeatRuns.status,
  finishedAt: heartbeatRuns.finishedAt,
  processPid: heartbeatRuns.processPid,
  processGroupId: heartbeatRuns.processGroupId,
  processStartedAt: heartbeatRuns.processStartedAt,
  startedAt: heartbeatRuns.startedAt,
  sessionIdAfter: heartbeatRuns.sessionIdAfter,
  runtimeMode: heartbeatRuns.runtimeMode,
  runtimeModeResolvedAt: heartbeatRuns.runtimeModeResolvedAt,
  executionStage: heartbeatRuns.executionStage,
  nativeIssueId: heartbeatRuns.nativeIssueId,
  nativeSessionId: heartbeatRuns.nativeSessionId,
  error: heartbeatRuns.error,
  errorCode: heartbeatRuns.errorCode,
  controllerBootId: heartbeatRuns.controllerBootId,
  controllerLeaseExpiresAt: heartbeatRuns.controllerLeaseExpiresAt,
  runnerProfileJson: heartbeatRuns.runnerProfileJson,
  resultJson: sql<HeartbeatRunStopEvidence["resultJson"]>`case when ${heartbeatRuns.status} = 'cancelled' then ${heartbeatRuns.resultJson} else null end`,
  usageJson: sql<Record<string, unknown> | null>`case when ${heartbeatRuns.status} = 'cancelled' then ${heartbeatRuns.usageJson} else null end`,
  contextSnapshot: sql<HeartbeatRunStopEvidence["contextSnapshot"]>`case when ${heartbeatRuns.status} = 'cancelled' then ${heartbeatRuns.contextSnapshot} else null end`,
} as const;

/** Cancellation changes admission. Process and lease evidence controls cleanup. */
/** Cancellation changes admission. Process and lease evidence controls cleanup. */
export async function agentExecutionsHaveStopped(db: Db, agentIds: string[]) {
  return (await agentExecutionStopBlocker(db, agentIds)) === null;
}

export async function agentExecutionStopBlocker(db: Db, agentIds: string[]): Promise<string | null> {
  if (!agentIds.length) return null;
  // The stop proof reads master's evidence projection: result_json and context_snapshot detoast
  // only for cancelled runs (one agent owned 1,889 runs; a full-row select detoasted 492 MB at
  // 30-37 s per check). Kept on this function's shape.
  const runs: HeartbeatRunStopEvidence[] = await db.select(stopEvidenceColumns).from(heartbeatRuns)
    .where(inArray(heartbeatRuns.agentId, agentIds));
  const runIds = db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(inArray(heartbeatRuns.agentId, agentIds));
  const leases = await db.select().from(environmentLeases).where(or(
    inArray(environmentLeases.heartbeatRunId, runIds),
    inArray(sql`${environmentLeases.metadata}->>'agentId'`, agentIds),
  ));
  const deferred = leases.find(lease => lease.status === "active" && readLeaseReleaseDeferral(lease.metadata));
  if (deferred) return `environment_lease_release_deferred:${readLeaseReleaseDeferral(deferred.metadata)!.reason}`;
  if (leases.some(lease => (!lease.releasedAt && !(lease.status === "retained" && lease.cleanupStatus === "success")) || lease.status === "pending_cleanup" || lease.cleanupStatus === "failed")) return "environment_lease_unreleased";
  const coordinators = await db.select().from(nativeRunFinalizations)
    .where(inArray(nativeRunFinalizations.runId, runIds));
  const now = new Date();
  const abandoned = coordinators.filter(row => row.leaseOwner);
  if (abandoned.some(row => !row.leaseExpiresAt || row.leaseExpiresAt > now || row.resultId ||
      runs.find(run => run.id === row.runId)?.status !== "cancelled")) return "native_finalization_owned";
  const absent = (pid: number) => {
    try { process.kill(pid, 0); return false; }
    catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
  };
  for (const coordinator of abandoned) {
    if (!coordinator.controllerPid || absent(coordinator.controllerPid)) continue;
    const observed = await readProcessStartedAt(coordinator.controllerPid).catch(() => null);
    if (!observed || !coordinator.controllerProcessStartedAt ||
        new Date(observed).getTime() === coordinator.controllerProcessStartedAt.getTime()) return "native_controller_alive";
  }
  for (const run of runs) {
    if (!["succeeded", "failed", "cancelled", "timed_out", "interrupted"].includes(run.status)) return "run_not_terminal";
    if (run.controllerLeaseExpiresAt && run.controllerLeaseExpiresAt > new Date()) return "run_controller_lease_held";
    const runLeases = leases.filter(lease => lease.heartbeatRunId === run.id);
    if (runLeases.some(lease => lease.provider && lease.provider !== "local")) {
      if (run.status === "cancelled" && !runLeases.every(hasRemoteTerminationReceipt)) return "remote_stop_unconfirmed";
      continue;
    }
    let processAlive = Boolean(run.processPid && !absent(run.processPid));
    let groupAlive = Boolean(run.processGroupId && !absent(-run.processGroupId));
    if (processAlive && run.processStartedAt) {
      const observed = await readProcessStartedAt(run.processPid!).catch(() => null);
      if (observed && new Date(observed).getTime() !== run.processStartedAt.getTime()) {
        processAlive = false;
        if (run.processGroupId === run.processPid) groupAlive = false;
      }
    }
    if (processAlive || groupAlive) return "run_process_alive";
    if (run.status !== "cancelled" || !run.startedAt) continue;
    if (run.runtimeMode === "native" && !run.processPid && !run.processGroupId &&
        !await hasNativeLocalProcessStop(db, run.companyId, run.id) &&
        !await isCancelledNativeStartup(db, run, coordinators.find(row => row.runId === run.id))) return "native_stop_unproven";
    // The dispatcher itself cancelled this run before any adapter was invoked (a policy gate's
    // allowed:false / dispatched:false, or the legacy repair suppression and session pauses), so no stop
    // confirmation can ever follow. Demanding one parks the agent's stop forever (SYNA-5938: two such
    // runs produced 291,657 pending stop checks on PM·Codex).
    if (isPreDispatchPolicyRefusal(run)) continue;
    if (run.runtimeMode === "legacy" && !run.processPid && !run.processGroupId &&
        (run.resultJson?.executionCancellation as Record<string, unknown> | undefined)?.state !== "acknowledged" &&
        !(run.executionStage === "settled" && !await runUsedConversationAdapter(db, run)) &&
        !await isCancelledNativeStartup(db, run, coordinators.find(row => row.runId === run.id))) return "legacy_stop_unproven";
  }
  // Release an expired owner only after its cancelled execution has stop proof.
  for (const coordinator of abandoned) {
    const [cleared] = await db.update(nativeRunFinalizations).set({ leaseOwner: null, leaseExpiresAt: null, updatedAt: now })
      .where(and(eq(nativeRunFinalizations.runId, coordinator.runId),
        eq(nativeRunFinalizations.leaseOwner, coordinator.leaseOwner!),
        sql`date_trunc('milliseconds', ${nativeRunFinalizations.leaseExpiresAt}) = ${coordinator.leaseExpiresAt!.toISOString()}::timestamptz`,
        eq(nativeRunFinalizations.controllerGeneration, coordinator.controllerGeneration),
        eq(nativeRunFinalizations.phase, coordinator.phase), isNull(nativeRunFinalizations.resultId)))
      .returning({ runId: nativeRunFinalizations.runId });
    if (!cleared) return "native_finalization_release_raced";
  }
  return null;
}
