import { and, eq, inArray } from "drizzle-orm";
import { activityLog, agents, environmentLeases, heartbeatRuns, type Db } from "@paperclipai/db";
import { hasBoundRemoteStopReceipt, isWorkspaceLease } from "./remote-execution-termination.js";

/** One explicit operator decision to clear the workspace leases that can never be proven
 * stopped (SYNA-6309 design rev 5, section "Operator lease reset"). This module is never called
 * by code automatically, and NO stop-proof path imports it: the reset itself is the operator's
 * decision, recorded BEFORE anything is cleared, and the activity_log row is what Anton reads.
 * It never touches an execution lease and never a live (unreleased) lease; a request that would
 * need one fails whole, with nothing cleared. Running a reset is a data deletion and stays with
 * the operator. */
export type AgentLeaseResetRequest = { agentId: string; reason: string; actor: string };

export type AgentLeaseResetOutcome =
  | { ok: true; auditId: string; clearedLeaseIds: string[] }
  | { ok: false; code: "reason_required" | "actor_required" | "agent_not_found" | "no_leases" | "execution_lease" | "live_lease" | "setup_lease_unproven"; detail?: Record<string, unknown> };

export async function resetAgentWorkspaceLeases(db: Db, request: AgentLeaseResetRequest): Promise<AgentLeaseResetOutcome> {
  const reason = request.reason?.trim() ?? "";
  const actor = request.actor?.trim() ?? "";
  // A reset without a reason (or without a named actor) must fail, and nothing is even read.
  if (!reason) return { ok: false, code: "reason_required" };
  if (!actor) return { ok: false, code: "actor_required" };

  // Deletion paths (agent purge, company deletion) lock the agent, run and lease rows in their
  // own orders, so no global lock order exists; a deadlock abort (40P01) or lock timeout (55P03)
  // retries the whole transaction, where every re-read sees the survivor's committed state.
  const runOnce = async (): Promise<AgentLeaseResetOutcome> => await db.transaction(async tx => {
    // The agent row is locked FIRST: the purge path locks the agent before its runs/leases, so a
    // reset that always takes the same order can never deadlock with it (round 2 on #172).
    const [agent] = await tx.select({ id: agents.id, companyId: agents.companyId })
      .from(agents).where(eq(agents.id, request.agentId)).limit(1).for("update");
    if (!agent) return { ok: false, code: "agent_not_found" };

    const rows = await tx.select({ lease: environmentLeases, runStatus: heartbeatRuns.status, runId: heartbeatRuns.id })
      .from(environmentLeases).innerJoin(heartbeatRuns, eq(heartbeatRuns.id, environmentLeases.heartbeatRunId))
      .where(and(eq(heartbeatRuns.agentId, request.agentId), eq(heartbeatRuns.status, "cancelled")))
      // The lock makes a concurrent second reset wait, then re-read an empty set: one deletion,
      // one audit row.
      .for("update", { of: environmentLeases });
    // Only the stop-blocking set is a candidate: a released workspace lease that carries no
    // receipt. Everything else is outside the reset's scope and stays untouched.
    const candidates = rows
      .map(row => row.lease)
      .filter(lease => !hasBoundRemoteStopReceipt(lease));
    // Every refusal that read the database names the EXACT lease and run ids involved, so the
    // operator's answer can name them (a card must be able to cite rows without another query).
    const candidateIds = () => candidates.map(lease => lease.id);
    const candidateRunIds = () => [...new Set(candidates.map(lease => lease.heartbeatRunId))];
    if (candidates.length === 0) return { ok: false, code: "no_leases", detail: { leaseIds: [], runIds: [] } };
    // The SSH driver acquires the workspace lease BEFORE workspaceRealization is attached. Such a
    // lease cannot be cleared: provisioning may still be running on a reachable host, and the
    // delete would let the startup stop check pass without a remote receipt. It fails the whole
    // reset with its own code instead (the card can then name it).
    const setupKind = (lease: (typeof candidates)[number]) =>
      lease.provider === "ssh" && lease.metadata?.driver === "ssh" && !isWorkspaceLease(lease);
    const setup = candidates.filter(setupKind);
    if (setup.length > 0) {
      return { ok: false, code: "setup_lease_unproven",
        detail: { leaseIds: candidateIds(), runIds: candidateRunIds(),
          setupLeaseIds: setup.map(lease => lease.id), providerLeaseIds: setup.map(lease => lease.providerLeaseId) } };
    }
    const execution = candidates.filter(lease => !isWorkspaceLease(lease));
    if (execution.length > 0) {
      return { ok: false, code: "execution_lease",
        detail: { leaseIds: candidateIds(), runIds: candidateRunIds(),
          executionLeaseIds: execution.map(lease => lease.id),
          providerLeaseIds: execution.map(lease => lease.providerLeaseId) } };
    }
    const live = candidates.filter(lease => !lease.releasedAt || lease.status === "active" || lease.status === "pending_cleanup");
    if (live.length > 0) {
      return { ok: false, code: "live_lease",
        detail: { leaseIds: candidateIds(), runIds: candidateRunIds(),
          liveLeaseIds: live.map(lease => lease.id), statuses: live.map(lease => lease.status) } };
    }

    const clearedLeaseIds = candidates.map(lease => lease.id);
    // The audit record is written FIRST, inside the same transaction: if the clear cannot commit,
    // the record cannot exist either, so no audit row ever describes a state that did not happen.
    const [audit] = await tx.insert(activityLog).values({
      companyId: agent.companyId, actorType: "operator", actorId: actor,
      action: "environment_lease_reset", entityType: "agent", entityId: request.agentId,
      agentId: request.agentId,
      details: { reason, leaseIds: clearedLeaseIds, runIds: candidateRunIds(),
        at: new Date().toISOString() },
    }).returning({ id: activityLog.id });
    const deleted = await tx.delete(environmentLeases).where(inArray(environmentLeases.id, clearedLeaseIds))
      .returning({ id: environmentLeases.id });
    if (deleted.length !== clearedLeaseIds.length) {
      // Under the row lock this cannot happen; if it does, roll everything back rather than
      // report an audit row for a partial deletion.
      throw new Error(`lease reset deleted ${deleted.length} of ${clearedLeaseIds.length} rows; rolled back`);
    }
    return { ok: true, auditId: audit!.id, clearedLeaseIds };
  });
  let lastError: unknown = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      return await runOnce();
    } catch (error) {
      // Drizzle wraps a statement failure in DrizzleQueryError and keeps the SQLSTATE in
      // error.cause.code; a driver-level error may carry it directly.
      const shaped = error as { code?: unknown; cause?: { code?: unknown } } | null;
      const code = shaped?.cause?.code ?? shaped?.code;
      if (code !== "40P01" && code !== "55P03") throw error;
      lastError = error;
      await new Promise(resolve => setTimeout(resolve, attempt * 50));
    }
  }
  throw lastError;
}
