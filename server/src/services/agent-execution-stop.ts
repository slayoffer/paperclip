import { readProcessStartedAt } from "./hot-restart.js";
import { readLeaseReleaseDeferral } from "./environment-lease-release-deferral.js";
import { runUsedConversationAdapter, type HeartbeatRunStopEvidence } from "./conversation-continuation.js";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { environmentLeases, heartbeatRunEvents, heartbeatRuns, nativeRunFinalizations, type Db } from "@paperclipai/db";
import { hasNativeLocalProcessStop } from "./native-local-process-stop.js";
import { hasRemoteTerminationReceipt } from "./remote-execution-termination.js";
import { isCancelledNativeStartup } from "./cancelled-native-startup.js";
import { executionStartedEventPredicate } from "./pre-dispatch-execution-evidence.js";
import { isRunDispatchRefusalCode } from "../modules/run-dispatch/domain/refusal-codes.js";

/**
 * A legacy run the dispatcher refused BEFORE it claimed an execution: a policy
 * gate's allowed:false / stale:true, or heartbeat's legacy repair suppression
 * and the pre-dispatch session pauses. No process ever started, so no stop
 * confirmation can follow; the family is keyed on those policy codes, never on
 * a hand-picked per-run exception (SYNA-5938). A run that DID record a process
 * identity keeps requiring its stop proof even with such a code.
 */
// "cancelled" is deliberately NOT here: a cancelled run with an HTTP adapter dispatch proved
// unprovable, and resource-wait-stop.test.ts keeps that as "unproven, stays pending".
const PRE_DISPATCH_SESSION_REFUSALS: ReadonlySet<string> = new Set([
  "legacy_disposition_repair_suppressed",
  "agent_paused",
]);

type PreDispatchRunEvidence = {
  runtimeMode: string | null;
  status: string;
  processPid: number | null;
  processGroupId: number | null;
  errorCode: string | null;
  resultJson: Record<string, unknown> | null | undefined;
  usageJson?: Record<string, unknown> | null;
};

export function isPreDispatchPolicyRefusal(run: PreDispatchRunEvidence) {
  if (run.runtimeMode !== "legacy" || run.status !== "cancelled") return false;
  if (run.processPid || run.processGroupId) return false;
  const cancellation = run.resultJson?.executionCancellation as { state?: unknown } | undefined;
  if (cancellation?.state === "acknowledged") return false;
  // The dispatch gate stamps budgetDispatch.handedOffAt under the run lock immediately before it
  // calls the adapter (legacy-shutdown-before-dispatch.ts: "the dispatch linearization point"). A
  // handed-off run may have provider work in flight with no pid (the HTTP adapter), so it keeps its
  // stop proof whatever the code (review P1/P2 on #164). adapterDispatch is NOT this evidence: the
  // queue writes it when it claims a run, before the adapter starts.
  const handedOffAt = (run.usageJson?.budgetDispatch as { handedOffAt?: unknown } | undefined)?.handedOffAt;
  if (handedOffAt) return false;
  return isRunDispatchRefusalCode(run.errorCode) ||
    (typeof run.errorCode === "string" && PRE_DISPATCH_SESSION_REFUSALS.has(run.errorCode));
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
  // A policy-refused run is skipped only when no execution-start event was ever recorded for it:
  // together with the absent handedOffAt, that is the repo's retained-evidence proof of "never reached
  // an adapter" (pre-dispatch-execution-evidence.ts), and it closes the historical HTTP-adapter case.
  const refusalCandidates = runs.filter(run => isPreDispatchPolicyRefusal(run));
  const startedRunIds = new Set(refusalCandidates.length ? (await db.select({ runId: heartbeatRunEvents.runId })
    .from(heartbeatRunEvents)
    .where(and(inArray(heartbeatRunEvents.runId, refusalCandidates.map(run => run.id)),
      executionStartedEventPredicate()))).map(row => row.runId) : []);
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
    if (isPreDispatchPolicyRefusal(run) && !startedRunIds.has(run.id)) continue;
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
