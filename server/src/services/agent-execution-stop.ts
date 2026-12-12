import { readProcessStartedAt } from "./hot-restart.js";
import { readLeaseReleaseDeferral } from "./environment-lease-release-deferral.js";
import { runUsedConversationAdapter, type HeartbeatRunStopEvidence } from "./conversation-continuation.js";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { environmentLeases, heartbeatRunEvents, heartbeatRuns, nativeRunFinalizations, type Db } from "@paperclipai/db";
import { hasNativeLocalProcessStop } from "./native-local-process-stop.js";
import { hasBoundRemoteStopReceipt, hasHostAbsentAcceptance, hasRemoteTerminationReceipt, hasWorkspaceLeaseRelease, isWorkspaceLease, readRemoteLivenessResult, recordRemoteLivenessResult, recordRemoteStopReceipt } from "./remote-execution-termination.js";
import { probeLeaseRemoteLiveness, type SshRemoteLivenessProbe } from "./remote-liveness-probe.js";
import { isCancelledNativeStartup } from "./cancelled-native-startup.js";
import { executionStartedEventPredicate } from "./pre-dispatch-execution-evidence.js";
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
  contextSnapshot: sql<HeartbeatRunStopEvidence["contextSnapshot"]>`case when ${heartbeatRuns.status} = 'cancelled' then ${heartbeatRuns.contextSnapshot} else null end`,
} as const;

/** Cancellation changes admission. Process and lease evidence controls cleanup. */
/** Cancellation changes admission. Process and lease evidence controls cleanup. */
export async function agentExecutionsHaveStopped(
  db: Db, agentIds: string[], options: StopProofOptions = {},
) {
  return (await agentExecutionStopBlocker(db, agentIds, options)) === null;
}

/** Test seam for the c3 liveness probe; production uses the SSH probe the lease's environment resolves. */
export type StopProofOptions = { probeRemote?: (lease: { id: string; environmentId: string | null; companyId: string; metadata: Record<string, unknown> | null }) => Promise<SshRemoteLivenessProbe> };

/** A check never runs more than this many liveness probes (each is one SSH round trip with a
 * 10 s timeout); over budget the cure is a refusal, never a pass. */
const REMOTE_LIVENESS_PROBES_PER_CHECK = 5;

export async function agentExecutionStopBlocker(
  db: Db, agentIds: string[], options: StopProofOptions = {},
): Promise<string | null> {
  if (!agentIds.length) return null;
  const probeRemote: NonNullable<StopProofOptions["probeRemote"]> = options.probeRemote ??
    (lease => probeLeaseRemoteLiveness(db, lease));
  const probeBudget = { remaining: REMOTE_LIVENESS_PROBES_PER_CHECK };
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
  // The runs' own journal, read once: any execution-start event means the run reached a provider, so
  // its released workspace lease cannot vouch for a remote command's end (review round 2 on SYNA-6309).
  const startedRows = await db.select({ runId: heartbeatRunEvents.runId }).from(heartbeatRunEvents)
    .where(and(inArray(heartbeatRunEvents.runId, runIds), executionStartedEventPredicate()));
  const executionStartedIds = new Set(startedRows.map(row => row.runId));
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
      // A provider lease's workspace may host a remote command, and the lease release alone cannot
      // prove that command ended: a killed local ssh client leaves the remote process running. A
      // released SSH workspace lease is accepted when the run's own journal holds NO execution-start
      // evidence (it never reached a provider), or on the receipt of an observed exit, or after the
      // liveness probe finds no remote process (c3, SYNA-6309 — docs/design/remote-execution-stop-proof.md).
      // Execution leases keep the receipt requirement. Measured 2026-12-12: 35 such leases blocked
      // two agents forever; the driver wrote no receipt on any path.
      if (run.status === "cancelled") {
        for (const lease of runLeases) {
          if (hasRemoteTerminationReceipt(lease)) continue;
          // The SSH driver releases without a cleanup status, so a workspace lease's bound receipt
          // is its stop proof on its own (the resource requirement is the release itself).
          if (isWorkspaceLease(lease) && hasBoundRemoteStopReceipt(lease)) continue;
          if (!hasWorkspaceLeaseRelease(lease)) return "remote_stop_unconfirmed";
          if (!executionStartedIds.has(run.id)) continue;
          // A recorded absence with its signed acceptance settles the row without another probe,
          // so accepted rows never spend the budget again.
          if (readRemoteLivenessResult(lease)?.result === "host_absent" && hasHostAbsentAcceptance(lease)) continue;
          if (probeBudget.remaining <= 0) return "remote_stop_unconfirmed";
          probeBudget.remaining -= 1;
          const { result: liveness, resolved } = await probeRemote(lease);
          if (liveness === "alive" || liveness === "unreadable") return "remote_stop_unconfirmed";
          if (liveness === "host_absent") {
            // A host that went away is distinct from one that stopped answering, and only a
            // coordinator-signed, evidence-backed acceptance releases the row. Record the outcome
            // even when no acceptance exists, so the evidence and the short-circuit above persist;
            // an acceptance counts only against the STORED evidence, never an in-memory copy.
            const stored = await recordRemoteLivenessResult(db, lease, "host_absent", resolved ?? undefined).catch(() => false);
            if (!stored) return "remote_stop_unconfirmed:host_absent";
            const [fresh] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, lease.id));
            if (!fresh || !hasHostAbsentAcceptance(fresh)) return "remote_stop_unconfirmed:host_absent";
            continue;
          }
          // The probe proved the remote command ended; persist the receipt so later checks read
          // it instead of probing again.
          await recordRemoteStopReceipt(db, lease, "probe", resolved ?? undefined).catch(() => false);
        }
      }
      continue;
    }
    // Process evidence applies to runs without a provider lease: a sandbox PID lives in another
    // process namespace, so checking it here would read an unrelated local process.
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
    // The dispatch gate refused this run before any adapter was invoked and said so in its own
    // cancelling transaction, so no stop confirmation can ever follow. Demanding one parks the
    // agent's stop forever (SYNA-5938: two such runs produced 291,657 pending stop checks).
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
