import { and, desc, eq } from "drizzle-orm";
import { environmentLeases, type Db } from "@paperclipai/db";
import { preserveReusableLeaseHandoff, retiredReusableLeasePredecessors } from "./environment-lease-handoff.js";
import { notifyEnvironmentCleanup } from "./environment-cleanup-notifications.js";
import { withoutCleanupVerification } from "./cleanup-verification-proof.js";

type Lease = typeof environmentLeases.$inferSelect;

type LeaseIdentity = {
  id: string; companyId: string; heartbeatRunId: string | null;
  provider: string | null; providerLeaseId: string | null;
};

/** Bind a provider receipt to the exact host-owned lease and run. Old plugins
 * return void; that remains supported but grants no continuation authority. */
export function remoteTerminationReceipt(lease: LeaseIdentity, value: unknown) {
  const receipt = value as { providerLeaseId?: unknown; state?: unknown } | null;
  if (!lease.heartbeatRunId || !lease.provider || lease.provider === "local" ||
      !lease.providerLeaseId || receipt?.providerLeaseId !== lease.providerLeaseId ||
      !["stopped", "destroyed"].includes(String(receipt?.state))) return undefined;
  return {
    schema: "paperclip.remote-termination.v1", companyId: lease.companyId,
    runId: lease.heartbeatRunId, leaseId: lease.id, provider: lease.provider,
    providerLeaseId: lease.providerLeaseId, state: receipt!.state,
    confirmedAt: new Date().toISOString(),
  };
}

type ReceiptLease = LeaseIdentity & {
  releasedAt: unknown; cleanupStatus: string | null; status: string;
  metadata: Record<string, unknown> | null;
};

/** The lease carries a provider stop receipt bound to its exact company, run,
 * lease, provider and physical task. It proves execution there stopped, not
 * that the lease's resources were released. */
export function hasBoundRemoteStopReceipt(lease: Pick<ReceiptLease, keyof LeaseIdentity | "metadata">): boolean {
  const receipt = lease.metadata?.remoteExecutionTermination as Record<string, unknown> | undefined;
  return Boolean(receipt && receipt.schema === "paperclip.remote-termination.v1" &&
    receipt.companyId === lease.companyId && receipt.runId === lease.heartbeatRunId &&
    receipt.leaseId === lease.id && receipt.provider === lease.provider &&
    remoteTerminationReceipt(lease, receipt));
}

/** An SSH workspace lease is the environment provider's working directory on a host (metadata carries
 * `driver: "ssh"` and the workspace realization). It runs no execution process, so no
 * provider-execution receipt can ever exist for it: its own recorded release with successful
 * cleanup is its termination record. Measured 2026-12-12 (SYNA-6309): 35 historical leases of
 * this kind blocked two agents forever because the receipt clause was applied to them. */
export function isWorkspaceLease(lease: Pick<ReceiptLease, "metadata">): boolean {
  const metadata = lease.metadata ?? {};
  return metadata.driver === "ssh" && metadata.workspaceRealization !== undefined;
}

/** The workspace lease was released: its provider-side teardown is the release itself. The SSH driver
 * releases without a cleanup status (environment-runtime.ts releaseRunLease), so requiring one would
 * keep normal releases blocked — the very defect this exemption closes. An active or still-cleaning
 * lease is never accepted. */
export function hasWorkspaceLeaseRelease(lease: ReceiptLease): boolean {
  return Boolean(lease.releasedAt && lease.status !== "active" && lease.status !== "pending_cleanup" &&
    isWorkspaceLease(lease));
}

/** A locked merge of one metadata patch onto the lease: it re-reads under FOR UPDATE, so a
 * concurrent evidence write can never be erased by a snapshot taken before it (review round 2,
 * finding 6). Same side effects as the environments service update. */
async function mergeLeaseMetadata(db: Db, leaseId: string, patch: Record<string, unknown>): Promise<boolean> {
  const merged = await db.transaction(async tx => {
    const [lease] = await tx.select({ companyId: environmentLeases.companyId, heartbeatRunId: environmentLeases.heartbeatRunId, metadata: environmentLeases.metadata })
      .from(environmentLeases).where(eq(environmentLeases.id, leaseId)).for("update");
    if (!lease) return null;
    await notifyEnvironmentCleanup(tx, { companyId: lease.companyId, runId: lease.heartbeatRunId ?? undefined, leaseId });
    return tx.update(environmentLeases).set({
      metadata: preserveReusableLeaseHandoff(lease.metadata, withoutCleanupVerification({ ...(lease.metadata ?? {}), ...patch })),
      lastUsedAt: new Date(), updatedAt: new Date(),
    }).where(eq(environmentLeases.id, leaseId)).returning({ id: environmentLeases.id }).then(rows => rows[0] ?? null);
  });
  return Boolean(merged);
}

/** Write the bound stop receipt onto the lease. Only the party that observed the remote command
 * end writes it: the SSH adapter on an observed exit, or the liveness probe when it found no
 * remote process. See docs/design/remote-execution-stop-proof.md. */
export async function recordRemoteStopReceipt(
  db: Db, lease: Lease, source: "observed-exit" | "probe", resolvedPath?: string,
): Promise<boolean> {
  if (hasBoundRemoteStopReceipt(lease)) return true;
  const termination = remoteTerminationReceipt(lease, { providerLeaseId: lease.providerLeaseId, state: "stopped" });
  if (!termination) return false;
  return await mergeLeaseMetadata(db, lease.id, { remoteExecutionTermination: {
    ...termination, source, ...(resolvedPath ? { resolvedPath } : {}),
  } });
}

/** The run adapter observed the remote command's exit, so every workspace lease of the run that
 * still lacks a receipt gets one. Execution leases write their own receipts. Exit 255 is the SSH
 * client's own transport failure, not the remote command's exit (the SSH execution path's stop
 * notification excludes it the same way); a missing or out-of-range code is no observation. */
export async function recordObservedRemoteExitForRun(
  db: Db, heartbeatRunId: string, exitCode: number | null,
): Promise<number> {
  if (typeof exitCode !== "number" || !Number.isInteger(exitCode) || exitCode < 0 || exitCode >= 255) return 0;
  const leases = await db.select().from(environmentLeases).where(eq(environmentLeases.heartbeatRunId, heartbeatRunId));
  let written = 0;
  for (const lease of leases) {
    if (lease.provider === "local" || !lease.providerLeaseId || !isWorkspaceLease(lease)) continue;
    if (await recordRemoteStopReceipt(db, lease, "observed-exit")) written += 1;
  }
  return written;
}

/** The persisted outcome of the liveness probe for this lease (evidence for the acceptance). */
export function readRemoteLivenessResult(lease: Pick<ReceiptLease, "metadata">): {
  result: string; at: string; host: unknown; port: unknown; resolved: string | null;
} | null {
  const observed = lease.metadata?.remoteLiveness as Record<string, unknown> | undefined;
  if (!observed || typeof observed.result !== "string" || typeof observed.at !== "string") return null;
  return { result: observed.result, at: observed.at, host: observed.host, port: observed.port,
    resolved: typeof observed.resolved === "string" ? observed.resolved : null };
}

/** Coordinator-signed acceptance for a row whose host is ABSENT (route or DNS gone), never merely
 * unreachable. It counts only when the lease itself recorded a probe result of host_absent for the
 * same endpoint the marker names; the shape is pinned in docs/design/remote-execution-stop-proof.md. */
export function hasHostAbsentAcceptance(lease: ReceiptLease): boolean {
  const record = lease.metadata?.remoteStopHostAbsentAcceptance as Record<string, unknown> | undefined;
  const observed = readRemoteLivenessResult(lease);
  return Boolean(record && record.version === 1 && record.leaseId === lease.id &&
    record.runId === lease.heartbeatRunId && record.host === lease.metadata?.host &&
    record.port === lease.metadata?.port && typeof record.port === "number" &&
    typeof record.evidence === "string" && record.evidence.trim().length >= 10 &&
    typeof record.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(record.date) &&
    !Number.isNaN(Date.parse(record.date)) &&
    typeof record.operator === "string" && record.operator.trim().length > 0 &&
    observed?.result === "host_absent" && observed.host === lease.metadata?.host &&
    observed.port === lease.metadata?.port);
}

/** Persist a probe outcome on the lease, so a later check reads it instead of probing again. */
export async function recordRemoteLivenessResult(
  db: Db, lease: Lease, result: "host_absent" | "stopped", resolvedPath?: string,
): Promise<boolean> {
  return await mergeLeaseMetadata(db, lease.id, {
    remoteLiveness: { result, at: new Date().toISOString(), host: lease.metadata?.host,
      port: lease.metadata?.port, ...(resolvedPath ? { resolved: resolvedPath } : {}) },
  });
}

/** The lease was released with successful cleanup and its bound stop receipt.
 * Resource cleanup gates use this; it never accepts an unreleased lease. */
export function hasRemoteTerminationReceipt(lease: ReceiptLease): boolean {
  return Boolean(lease.releasedAt && lease.cleanupStatus === "success" &&
    ["released", "expired", "failed"].includes(lease.status) && hasBoundRemoteStopReceipt(lease));
}

/** Release or destroy of this lease has started: plugin release and destroy
 * record their cleanup method first, and task settlement, startup cleanup and
 * interrupted-creation cleanup mark the task retiring. The provider can then be
 * releasing the task's resources while the lease row is still active. */
function leaseReleaseStarted(lease: Pick<ReceiptLease, "metadata">): boolean {
  return lease.metadata?.pluginLeaseCleanupMethod !== undefined || lease.metadata?.runnerTaskRetiring === true;
}

/** Execution on this lease has stopped: it was released with its termination
 * receipt, or it is still active, its release has not started, and its plugin
 * task recorded the provider's stop when it settled. Release can be held long
 * after that stop (for example by a pending workspace export); once release
 * starts, it owns the receipt until the lease is released. */
function remoteLeaseExecutionStopped(lease: ReceiptLease): boolean {
  return hasRemoteTerminationReceipt(lease) ||
    lease.status === "active" && !lease.releasedAt && !leaseReleaseStarted(lease) && hasBoundRemoteStopReceipt(lease);
}

/** Workspace recovery saved this run's files, re-stopped its sandbox, and then
 * queued the stopped sandbox for destroy. The destroy is resource cleanup: the
 * stop receipt it carried forward still proves no provider can run there. */
export function hasRecoveredCleanupStopReceipt(lease: LeaseIdentity & {
  releasedAt: unknown; status: string; metadata: Record<string, unknown> | null;
}): boolean {
  const cleanup = lease.metadata?.workspaceRecoveryCleanup as Record<string, unknown> | undefined;
  if (!cleanup || cleanup.runId !== lease.heartbeatRunId || !lease.releasedAt ||
      !["pending_cleanup", "released", "expired", "failed"].includes(lease.status)) return false;
  return hasRemoteTerminationReceipt({ ...lease, status: "released", cleanupStatus: "success",
    metadata: { remoteExecutionTermination: cleanup.stopReceipt } });
}

export function remoteLeaseCleanupScope(lease: Pick<LeaseIdentity, "provider" | "providerLeaseId">) {
  return lease.provider && lease.provider !== "local" && lease.providerLeaseId
    ? JSON.stringify([lease.provider, lease.providerLeaseId]) : undefined;
}

export async function resolveRemoteTerminationLease(db: Db, lease: Lease): Promise<Lease> {
  if (hasRemoteTerminationReceipt(lease) || lease.status !== "expired" ||
      lease.leasePolicy !== "reuse_by_environment" || !lease.provider || !lease.providerLeaseId) return lease;
  const history = await db.select().from(environmentLeases).where(and(
    eq(environmentLeases.provider, lease.provider), eq(environmentLeases.providerLeaseId, lease.providerLeaseId),
  ));
  const current = history.find(row => row.id === lease.id);
  if (!current || current.companyId !== lease.companyId || current.heartbeatRunId !== lease.heartbeatRunId) return lease;
  const tips = history.filter(row => !Object.hasOwn(row.metadata ?? {}, "reusableLeaseSuccessor"));
  if (tips.length !== 1) return current;
  const tip = tips[0]!;
  const receipt = tip.metadata?.remoteExecutionTermination as Record<string, unknown> | undefined;
  if (!hasRemoteTerminationReceipt(tip) || receipt?.state !== "destroyed") return current;
  const predecessors = retiredReusableLeasePredecessors(tip, history.filter(row => row.id !== tip.id));
  if (!predecessors?.some(row => row.id === current.id)) return current;
  const termination = remoteTerminationReceipt(current, { providerLeaseId: current.providerLeaseId, state: "destroyed" });
  if (!termination) return current;
  return { ...current, metadata: { ...current.metadata, remoteExecutionTermination: {
    ...termination, confirmedAt: receipt.confirmedAt,
  } } };
}

async function runRemoteLeases(db: Db, companyId: string, runId: string) {
  const leases = await db.select().from(environmentLeases).where(and(
    eq(environmentLeases.companyId, companyId), eq(environmentLeases.heartbeatRunId, runId),
  ));
  return Promise.all(leases.map(lease => resolveRemoteTerminationLease(db, lease)));
}

/** Cleanup scopes of a run whose every lease has stopped execution, or null. */
export async function stoppedRemoteCleanupScopes(db: Db, companyId: string, runId: string) {
  const leases = await runRemoteLeases(db, companyId, runId);
  if (leases.length === 0 || !leases.every(remoteLeaseExecutionStopped)) return null;
  return [...new Set(leases.map(lease => remoteLeaseCleanupScope(lease)!))];
}

/** Every lease of the run has stopped execution. Its resources can still be held. */
export async function remoteExecutionHasStopped(db: Db, companyId: string, runId: string) {
  return await stoppedRemoteCleanupScopes(db, companyId, runId) !== null;
}

/** Every lease of the run was released with its termination receipt. */
export async function remoteExecutionHasReleased(db: Db, companyId: string, runId: string) {
  const leases = await runRemoteLeases(db, companyId, runId);
  return leases.length > 0 && leases.every(hasRemoteTerminationReceipt);
}

export async function terminatedRemoteCleanupScope(db: Db, companyId: string, remoteCleanupScope: string) {
  let parsed: unknown;
  try {
    parsed = JSON.parse(remoteCleanupScope);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length !== 2 || typeof parsed[0] !== "string" || typeof parsed[1] !== "string"
    || parsed[0] === "local") return null;
  const [provider, providerLeaseId] = parsed as [string, string];
  const leases = await db.select().from(environmentLeases).where(and(eq(environmentLeases.companyId, companyId),
    eq(environmentLeases.provider, provider), eq(environmentLeases.providerLeaseId, providerLeaseId)))
    .orderBy(desc(environmentLeases.createdAt), desc(environmentLeases.id));
  if (leases.length === 0 || leases.some(lease => !lease.releasedAt)) return null;
  const newest = await resolveRemoteTerminationLease(db, leases[0]!);
  return hasRemoteTerminationReceipt(newest) ? newest : null;
}
