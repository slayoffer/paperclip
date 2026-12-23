import { and, eq, sql } from "drizzle-orm";
import { heartbeatRuns, type Db } from "@paperclipai/db";
import { forbidden } from "./errors.js";

/** Stop revokes write authority before waiting for the executor to settle.
 * A run that a fresh continuation replaced loses it too: its agent may still
 * be alive in an unreachable sandbox, and only the new run acts on the task. */
export function agentRunWritesRevoked(run: {
  status: string;
  writesRevoked?: boolean | null;
  resultJson?: Record<string, unknown> | null;
} | null | undefined): boolean {
  const cancellation = run?.resultJson?.executionCancellation;
  return run?.writesRevoked === true || run?.status === "cancelled" || agentRunSupersededByFreshContinuation(run) || Boolean(cancellation && typeof cancellation === "object"
    && "state" in cancellation && cancellation.state === "requested");
}

/** Recorded by the fresh-continuation fallback on the run it replaced. */
export const FRESH_CONTINUATION_SUPERSEDED_KEY = "freshContinuationSupersededAt";

export function agentRunSupersededByFreshContinuation(run: { resultJson?: Record<string, unknown> | null } | null | undefined) {
  return typeof run?.resultJson?.[FRESH_CONTINUATION_SUPERSEDED_KEY] === "string";
}

/** The caller must supply its write transaction, so Stop and commit serialize. */
export async function assertAgentRunWriteAllowed(tx: Db, companyId: string, actor: {
  agentId?: string | null;
  runId?: string | null;
  stopId?: string | null;
}) {
  if (!actor.agentId || !actor.runId) return;
  const [run] = await tx.select({ status: heartbeatRuns.status, writesRevoked: heartbeatRuns.writesRevoked,
    issueMutationStopId: sql<unknown>`case when ${heartbeatRuns.status} = 'cancelled' then ${heartbeatRuns.resultJson}->'issueMutationStopId' else null end`,
    freshContinuationSupersededAt: sql<string | null>`${heartbeatRuns.resultJson}->>'freshContinuationSupersededAt'`,
    runtimeMode: heartbeatRuns.runtimeMode, companyId: heartbeatRuns.companyId,
    contextSnapshot: sql<Record<string, unknown>>`jsonb_build_object('issueId', ${heartbeatRuns.contextSnapshot}->'issueId')`,
  })
    .from(heartbeatRuns).where(and(eq(heartbeatRuns.id, actor.runId),
      eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.agentId, actor.agentId)))
    .for("share");
  const stoppedForThisMutation = run?.status === "cancelled" && actor.stopId &&
    run.issueMutationStopId === actor.stopId;
  if (typeof run?.freshContinuationSupersededAt === "string") {
    throw forbidden("A newer run continues this task. End the turn.", { code: "agent_run_superseded" });
  }
  if (agentRunWritesRevoked(run) && !stoppedForThisMutation) {
    throw forbidden("This run was cancelled", { code: "agent_run_cancelled" });
  }
  return run;
}
