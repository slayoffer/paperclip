import { readProcessStartedAt } from "./hot-restart.js";
import { runUsedConversationAdapter, type HeartbeatRunStopEvidence } from "./conversation-continuation.js";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { environmentLeases, heartbeatRuns, nativeRunFinalizations, type Db } from "@paperclipai/db";
import { hasNativeLocalProcessStop } from "./native-local-process-stop.js";
import { hasRemoteTerminationReceipt } from "./remote-execution-termination.js";
import { isCancelledNativeStartup } from "./cancelled-native-startup.js";
import { readPreDispatchRefusal } from "../modules/run-dispatch/domain/pre-dispatch-refusal.js";

/**
 * A legacy run the dispatch gates refused before any adapter was invoked. The gates assert that
 * fact in the same transaction as the cancellation (resultJson.preDispatchRefusal); the stop proof
 * reads that marker and nothing inferred, because five review rounds showed every counter-evidence
 * reader is unsound (SYNA-5938). legacy_disposition_repair_suppressed stays accepted by its code
 * for rows written before the marker existed.
 */
export function isPreDispatchPolicyRefusal(run: Pick<HeartbeatRunStopEvidence,
  "runtimeMode" | "status" | "processPid" | "processGroupId" | "errorCode" | "resultJson">) {
  if (run.runtimeMode !== "legacy" || run.status !== "cancelled") return false;
  if (run.processPid || run.processGroupId) return false;
  const cancellation = run.resultJson?.executionCancellation as { state?: unknown } | undefined;
  if (cancellation?.state === "acknowledged") return false;
  const marker = readPreDispatchRefusal(run.resultJson);
  // The gate writes the same code it stamps on the run; a marker whose code disagrees cannot be a
  // gate's own assertion (a stored adapter field has no reason to match the run's errorCode).
  if (marker && marker.code === run.errorCode) return true;
  return run.errorCode === "legacy_disposition_repair_suppressed";
}

/**
 * The columns the stop proof reads. result_json detoasts only for cancelled runs: the CASE keeps that blob out of
 * the scan for every other row, in one snapshot and one query (perf: a full-row select over an agent's 1,889 runs
 * read 492 MB, result_json alone 448 MB, at 30-37 s per stop check; SYNA-5295 follow-up).
 */
const stopEvidenceColumns = {
  id: heartbeatRuns.id,
  companyId: heartbeatRuns.companyId,
  status: heartbeatRuns.status,
  finishedAt: heartbeatRuns.finishedAt,
  controllerLeaseExpiresAt: heartbeatRuns.controllerLeaseExpiresAt,
  processPid: heartbeatRuns.processPid,
  processGroupId: heartbeatRuns.processGroupId,
  processStartedAt: heartbeatRuns.processStartedAt,
  startedAt: heartbeatRuns.startedAt,
  runtimeMode: heartbeatRuns.runtimeMode,
  executionStage: heartbeatRuns.executionStage,
  sessionIdAfter: heartbeatRuns.sessionIdAfter,
  runtimeModeResolvedAt: heartbeatRuns.runtimeModeResolvedAt,
  nativeIssueId: heartbeatRuns.nativeIssueId,
  nativeSessionId: heartbeatRuns.nativeSessionId,
  errorCode: heartbeatRuns.errorCode,
  controllerBootId: heartbeatRuns.controllerBootId,
  runnerProfileJson: heartbeatRuns.runnerProfileJson,
  resultJson: sql<Record<string, unknown> | null>`case when ${heartbeatRuns.status} = 'cancelled' then ${heartbeatRuns.resultJson} else null end`,
  // isPreDispatchReviewWait reads the snapshot of a cancelled connection-intent run: same CASE, same one query.
  contextSnapshot: sql<Record<string, unknown> | null>`case when ${heartbeatRuns.status} = 'cancelled' then ${heartbeatRuns.contextSnapshot} else null end`,
} as const;

/** Cancellation changes admission. Process and lease evidence controls cleanup.
 * A pause proves the stop of what it cancelled: a cancel that ended before
 * `historyBefore` needs no stop receipt, since the agent kept admitting work
 * after it. Live processes and open leases still block. */
export async function agentExecutionsHaveStopped(db: Db, agentIds: string[], options: { historyBefore?: Date | null } = {}) {
  if (!agentIds.length) return true;
  const history = (at: Date | null | undefined) => Boolean(options.historyBefore && at && at < options.historyBefore);
  const runs: HeartbeatRunStopEvidence[] = await db.select(stopEvidenceColumns).from(heartbeatRuns)
    .where(inArray(heartbeatRuns.agentId, agentIds));
  const runIds = db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(inArray(heartbeatRuns.agentId, agentIds));
  const leases = await db.select().from(environmentLeases).where(or(
    inArray(environmentLeases.heartbeatRunId, runIds),
    inArray(sql`${environmentLeases.metadata}->>'agentId'`, agentIds),
  ));
  if (leases.some(lease => (!lease.releasedAt && !(lease.status === "retained" && lease.cleanupStatus === "success")) || lease.status === "pending_cleanup" || lease.cleanupStatus === "failed")) return false;
  const coordinators = await db.select().from(nativeRunFinalizations)
    .where(inArray(nativeRunFinalizations.runId, runIds));
  const now = new Date();
  const abandoned = coordinators.filter(row => row.leaseOwner);
  if (abandoned.some(row => !row.leaseExpiresAt || row.leaseExpiresAt > now || row.resultId ||
      runs.find(run => run.id === row.runId)?.status !== "cancelled")) return false;
  const absent = (pid: number) => {
    try { process.kill(pid, 0); return false; }
    catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
  };
  for (const coordinator of abandoned) {
    if (!coordinator.controllerPid || absent(coordinator.controllerPid)) continue;
    const observed = await readProcessStartedAt(coordinator.controllerPid).catch(() => null);
    if (!observed || !coordinator.controllerProcessStartedAt ||
        new Date(observed).getTime() === coordinator.controllerProcessStartedAt.getTime()) return false;
  }
  for (const run of runs) {
    if (!["succeeded", "failed", "cancelled", "timed_out", "interrupted"].includes(run.status)) return false;
    if (run.controllerLeaseExpiresAt && run.controllerLeaseExpiresAt > new Date()) return false;
    const runLeases = leases.filter(lease => lease.heartbeatRunId === run.id);
    if (runLeases.some(lease => lease.provider && lease.provider !== "local")) {
      if (run.status === "cancelled" && !(history(run.finishedAt) && runLeases.every(lease => history(lease.releasedAt))) &&
          !runLeases.every(hasRemoteTerminationReceipt)) return false;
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
    if (processAlive || groupAlive) return false;
    if (run.status !== "cancelled" || !run.startedAt || history(run.finishedAt)) continue;
    if (run.runtimeMode === "native" && !run.processPid && !run.processGroupId &&
        !await hasNativeLocalProcessStop(db, run.companyId, run.id) &&
        !await isCancelledNativeStartup(db, run, coordinators.find(row => row.runId === run.id))) return false;
    // The dispatch gate refused this run before any adapter was invoked and said so in its own
    // cancelling transaction, so no stop confirmation can ever follow. Demanding one parks the
    // agent's stop forever (SYNA-5938: two such runs produced 291,657 pending stop checks).
    if (isPreDispatchPolicyRefusal(run)) continue;
    if (run.runtimeMode === "legacy" && !run.processPid && !run.processGroupId &&
        (run.resultJson?.executionCancellation as Record<string, unknown> | undefined)?.state !== "acknowledged" &&
        !(run.executionStage === "settled" && !await runUsedConversationAdapter(db, run)) &&
        !await isCancelledNativeStartup(db, run, coordinators.find(row => row.runId === run.id))) return false;
  }
  // Release an expired owner only after its cancelled execution has stop proof.
  for (const coordinator of abandoned) {
    const [cleared] = await db.update(nativeRunFinalizations).set({ leaseOwner: null, leaseExpiresAt: null, updatedAt: now })
      .where(and(eq(nativeRunFinalizations.runId, coordinator.runId),
        eq(nativeRunFinalizations.leaseOwner, coordinator.leaseOwner!),
        eq(nativeRunFinalizations.leaseExpiresAt, coordinator.leaseExpiresAt!),
        eq(nativeRunFinalizations.controllerGeneration, coordinator.controllerGeneration),
        eq(nativeRunFinalizations.phase, coordinator.phase), isNull(nativeRunFinalizations.resultId)))
      .returning({ runId: nativeRunFinalizations.runId });
    if (!cleared) return false;
  }
  return true;
}
