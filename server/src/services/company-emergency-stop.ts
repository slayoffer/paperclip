import { and, count, eq, gt, inArray, isNotNull, isNull, notInArray, or, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  agents,
  agentWakeupRequests,
  browserUseRuns,
  browserUseSessions,
  companies,
  environmentLeases,
  decisionInvocations,
  fastResponseRequests,
  heartbeatRuns,
  issues,
  nativeRunFinalizations,
  promptInjectionInvocations,
  responsibilitySummaryInvocations,
  sandboxCreationOperations,
} from "@paperclipai/db";
import type { CompanyStatus, CompanyStopStatus, PauseReason } from "@paperclipai/shared";
import { notFound, unprocessable } from "../errors.js";
import { logger } from "../middleware/logger.js";
import { fenceActiveCompanyAgentStopsInTransaction } from "./agent-lifecycle.js";
import { agentExecutionStopBlocker } from "./agent-execution-stop.js";
import { logActivity } from "./activity-log.js";
import type { CompanyActivityActor } from "./companies.js";
import { notifyChatInboundWakeNotices } from "./chat-inbound-wake-notice-notifications.js";
import { notifyDeferredExecutionEligibility } from "./deferred-execution-notifications.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "./delivery-work-notifications.js";
import { environmentService } from "./environments.js";
import { sharesRemoteWorkspaceInsteadOfSandbox } from "./environment-run-lease-settlement.js";
import { isWorkspaceLease, remoteTerminationReceipt } from "./remote-execution-termination.js";
import { probeLeaseRemoteLiveness } from "./remote-liveness-probe.js";
import { confirmSshInPlaceTermination, stopSshInPlaceWritersForRestart } from "./ssh-in-place-termination.js";
import { readSshInPlaceWriterTracking } from "./ssh-in-place-writer-tracking.js";
import { notifyExternalObjectRefresh } from "./external-object-refresh-notifications.js";
import { notifyGitHubCompanyChange } from "./github-connection-notifications.js";
import { notifyCompanyRetentionWork } from "./retention-work-notifications.js";
import { notifyRunDispatch } from "./run-dispatch-notifications.js";
import { notifyStatusCardIssueChange } from "./status-card-notifications.js";
import { promoteDeferredWorkIntents } from "./work-intent-outbox.js";
import { notifyMuseContactVerification } from "../modules/external-agents/index.js";

const TERMINAL_BROWSER_SESSION_STATUSES = ["stopped", "closed", "failed", "cancelled", "expired"] as const;
const TERMINAL_BROWSER_RUN_STATUSES = ["completed", "succeeded", "stopped", "failed", "cancelled"] as const;
const TERMINAL_FINALIZATION_PHASES = ["done", "completed", "failed", "cancelled", "terminal"] as const;

export interface EmergencyStopDependencies {
  cancelRun?: (runId: string, reason?: string, options?: { errorCode?: string }) => Promise<unknown>;
  releaseLease?: (
    leaseId: string,
    status: "released" | "pending_cleanup",
    options?: {
      failureReason?: string;
      cleanupStatus?: "success" | "failed" | "pending" | "not_needed";
      remoteExecutionTermination?: Record<string, unknown>;
    },
  ) => Promise<unknown>;
}

export async function getCompanyStopStatus(db: Db, companyId: string): Promise<CompanyStopStatus> {
  const checkedAt = new Date();
  const [company] = await db
    .select({
      id: companies.id,
      status: companies.status,
      pauseReason: companies.pauseReason,
      stopReason: companies.stopReason,
      stoppedAt: companies.stoppedAt,
    })
    .from(companies)
    .where(eq(companies.id, companyId))
    .limit(1);

  if (!company) {
    throw notFound("Company not found");
  }

  const [runCounts, browserSessionRow, controllerLeaseRow, activeLeaseRows, receiptRow, activeCreationRow] = await Promise.all([
    db
      .select({
        queued: sql<number>`count(*) filter (where ${heartbeatRuns.status} = 'queued')::int`,
        scheduledRetry: sql<number>`count(*) filter (where ${heartbeatRuns.status} = 'scheduled_retry')::int`,
        running: sql<number>`count(*) filter (where ${heartbeatRuns.status} = 'running')::int`,
      })
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.companyId, companyId),
          inArray(heartbeatRuns.status, ["queued", "scheduled_retry", "running"]),
        ),
      )
      .then((rows) => rows[0] ?? { queued: 0, scheduledRetry: 0, running: 0 }),
    db
      .select({ value: count() })
      .from(browserUseSessions)
      .where(
        and(
          eq(browserUseSessions.companyId, companyId),
          notInArray(browserUseSessions.status, [...TERMINAL_BROWSER_SESSION_STATUSES]),
        ),
      )
      .then((rows) => rows[0] ?? { value: 0 }),
    db
      .select({ value: count() })
      .from(nativeRunFinalizations)
      .where(
        and(
          eq(nativeRunFinalizations.companyId, companyId),
          isNotNull(nativeRunFinalizations.leaseOwner),
          gt(nativeRunFinalizations.leaseExpiresAt, checkedAt),
          notInArray(nativeRunFinalizations.phase, [...TERMINAL_FINALIZATION_PHASES]),
        ),
      )
      .then((rows) => rows[0] ?? { value: 0 }),
    db
      .select({
        id: environmentLeases.id,
        provider: environmentLeases.provider,
        providerLeaseId: environmentLeases.providerLeaseId,
        status: environmentLeases.status,
        cleanupStatus: environmentLeases.cleanupStatus,
        failureReason: environmentLeases.failureReason,
      })
      .from(environmentLeases)
      .where(
        and(
          eq(environmentLeases.companyId, companyId),
          or(
            inArray(environmentLeases.status, ["active", "pending_cleanup"]),
            and(
              eq(environmentLeases.status, "retained"),
              or(isNotNull(environmentLeases.providerLeaseId), sql`coalesce(${environmentLeases.cleanupStatus}, '') <> 'success'`),
            ),
            eq(environmentLeases.cleanupStatus, "failed"),
            // A cancelled run's released provider lease without confirmed
            // termination is still unconfirmed and must be listed for repair.
            and(
              inArray(environmentLeases.status, ["released", "expired", "failed"]),
              sql`${environmentLeases.provider} is distinct from 'local'`,
              sql`coalesce(${environmentLeases.cleanupStatus}, '') <> 'success'`,
              sql`coalesce(${environmentLeases.metadata}->'remoteExecutionTermination'->>'state', '') not in ('stopped', 'destroyed')`,
              sql`exists (select 1 from heartbeat_runs unconfirmed_run where unconfirmed_run.id = ${environmentLeases.heartbeatRunId} and unconfirmed_run.company_id = ${environmentLeases.companyId} and unconfirmed_run.status = 'cancelled')`,
            ),
          ),
        ),
      ),
    db
      .select({ value: count() })
      .from(environmentLeases)
      .where(
        and(
          eq(environmentLeases.companyId, companyId),
          inArray(environmentLeases.status, ["released", "expired", "failed"]),
          or(
            eq(environmentLeases.cleanupStatus, "success"),
            sql`${environmentLeases.metadata}->'remoteExecutionTermination'->>'state' = 'destroyed'`,
          ),
        ),
      )
      .then((rows) => rows[0] ?? { value: 0 }),
    db
      .select({ value: count() })
      .from(sandboxCreationOperations)
      .where(and(
        eq(sandboxCreationOperations.companyId, companyId),
        sql`${sandboxCreationOperations.state} <> 'resolved'`,
        // An attached creation whose lease is proven stopped is no longer live.
        sql`not (${sandboxCreationOperations.state} = 'attached' and exists (
          select 1 from environment_leases creation_lease
          where creation_lease.id = ${sandboxCreationOperations.leaseId}
            and creation_lease.company_id = ${sandboxCreationOperations.companyId}
            and creation_lease.status in ('released', 'expired', 'failed')
            and (creation_lease.cleanup_status = 'success'
              or creation_lease.metadata->'remoteExecutionTermination'->>'state' in ('stopped', 'destroyed'))
        ))`,
      ))
      .then((rows) => rows[0] ?? { value: 0 }),
  ]);

  const queuedRuns = Number(runCounts.queued ?? 0);
  const scheduledRetryRuns = Number(runCounts.scheduledRetry ?? 0);
  const activeRuns = Number(runCounts.running ?? 0);
  const activeBrowserSessions = Number(browserSessionRow.value ?? 0);
  const activeControllerLeases = Number(controllerLeaseRow.value ?? 0);
  const liveProviderSandboxes = activeLeaseRows.filter(
    (lease) =>
      lease.status === "active" ||
      lease.status === "pending_cleanup" ||
      lease.status === "retained" ||
      lease.cleanupStatus === "failed",
  ).length;
  const terminationReceipts = Number(receiptRow.value ?? 0);
  const activeSandboxCreations = Number(activeCreationRow.value ?? 0);
  const paidInvocationRows = await Promise.all([
    db.select({ value: count() }).from(decisionInvocations).where(and(
      eq(decisionInvocations.companyId, companyId), eq(decisionInvocations.status, "running"))),
    db.select({ value: count() }).from(promptInjectionInvocations).where(and(
      eq(promptInjectionInvocations.companyId, companyId), eq(promptInjectionInvocations.status, "running"))),
    db.select({ value: count() }).from(responsibilitySummaryInvocations).where(and(
      eq(responsibilitySummaryInvocations.companyId, companyId), eq(responsibilitySummaryInvocations.status, "running"))),
    db.select({ value: count() }).from(fastResponseRequests).where(and(
      eq(fastResponseRequests.companyId, companyId), eq(fastResponseRequests.status, "running"))),
  ]);
  const activePaidInvocations = paidInvocationRows.reduce(
    (sum, rows) => sum + Number(rows[0]?.value ?? 0), 0);
  const companyAgents = await db
    .select({ id: agents.id })
    .from(agents)
    .where(eq(agents.companyId, companyId));
  // Local process ownership and failed termination acknowledgements must also
  // pass; a terminal run row alone does not prove that execution ended.
  const stopProofBlocker = companyAgents.length > 0
    ? await agentExecutionStopBlocker(db, companyAgents.map((agent) => agent.id), {
        leaseProven: (lease) => {
          const state = (lease.metadata as { remoteExecutionTermination?: { state?: unknown } } | null)
            ?.remoteExecutionTermination?.state;
          return Boolean(lease.releasedAt && lease.status !== "active" && lease.status !== "pending_cleanup" &&
            (lease.cleanupStatus === "success" || state === "stopped" || state === "destroyed"));
        },
      })
    : null;
  const admissionBlocked = company.status !== "active";
  const emergencyStopped = company.status === "paused" && company.pauseReason === "emergency_stop";
  const verifiedStopped =
    admissionBlocked &&
    queuedRuns === 0 &&
    scheduledRetryRuns === 0 &&
    activeRuns === 0 &&
    activeBrowserSessions === 0 &&
    activeControllerLeases === 0 &&
    liveProviderSandboxes === 0 &&
    activeLeaseRows.length === 0 &&
    activeSandboxCreations === 0 &&
    activePaidInvocations === 0 &&
    stopProofBlocker === null;

  return {
    companyId,
    companyStatus: company.status as CompanyStatus,
    emergencyStopped,
    pauseReason: (company.pauseReason as PauseReason | null) ?? null,
    stopReason: company.stopReason ?? null,
    stoppedAt: company.stoppedAt ?? null,
    admissionBlocked,
    queuedRuns,
    scheduledRetryRuns,
    activeRuns,
    activeBrowserSessions,
    activeControllerLeases,
    liveProviderSandboxes,
    terminationReceipts,
    unconfirmedLeases: activeLeaseRows.map((lease) => ({
      leaseId: lease.id,
      provider: lease.provider ?? null,
      providerLeaseId: lease.providerLeaseId ?? null,
      status: lease.status,
      cleanupStatus: lease.cleanupStatus ?? null,
      failureReason: lease.failureReason ?? null,
    })),
    verifiedStopped,
    checkedAt,
  };
}

export async function emergencyStopCompany(
  db: Db,
  companyId: string,
  input: { reason?: string | null; actor: CompanyActivityActor },
  deps: EmergencyStopDependencies = {},
): Promise<CompanyStopStatus> {
  const now = new Date();
  const normalizedReason = input.reason?.trim() || null;
  const stopMessage = normalizedReason
    ? `Cancelled by company Emergency STOP: ${normalizedReason}`
    : "Cancelled by company Emergency STOP";

  const captured = await db.transaction(async (tx) => {
    const [existing] = await tx
      .select({
        id: companies.id,
        status: companies.status,
        pauseReason: companies.pauseReason,
        pausedAt: companies.pausedAt,
        stoppedAt: companies.stoppedAt,
      })
      .from(companies)
      .where(eq(companies.id, companyId))
      .for("update");
    if (!existing) throw notFound("Company not found");

    await notifyRunDispatch(tx, { companyId });
    await notifyGitHubCompanyChange(tx, companyId);
    await notifyDeferredExecutionEligibility(tx, { companyId });
    await notifyDeliveryWork(tx, DELIVERY_QUEUES.agentTimers);
    await notifyDeliveryWork(tx, DELIVERY_QUEUES.skillSourceSync);
    await notifyExternalObjectRefresh(tx, companyId);
    await notifyDeliveryWork(tx, DELIVERY_QUEUES.routineSchedules);
    await notifyDeliveryWork(tx, DELIVERY_QUEUES.issueMonitors);
    await notifyStatusCardIssueChange(tx, companyId);
    await notifyCompanyRetentionWork(tx, companyId);
    await notifyChatInboundWakeNotices(tx, { companyId });
    await notifyDeliveryWork(tx, DELIVERY_QUEUES.agentLifecycle, companyId);

    await tx
      .update(companies)
      .set({
        status: existing.status === "archived" ? "archived" : "paused",
        ...(existing.status === "archived" ? {} : {
          pauseReason: "emergency_stop",
          // A repeated STOP keeps the first stop time so stop status still
          // covers every lease released during this stop episode.
          pausedAt: existing.pauseReason === "emergency_stop" && existing.pausedAt ? existing.pausedAt : now,
        }),
        stopReason: normalizedReason,
        stoppedAt: existing.stoppedAt ?? now,
        updatedAt: now,
      })
      .where(eq(companies.id, companyId));

    await fenceActiveCompanyAgentStopsInTransaction(tx as unknown as Db, companyId, "paused");

    // Cancel pending unstarted wakeup requests so nothing promotes after commit.
    await tx
      .update(agentWakeupRequests)
      .set({
        status: "cancelled",
        error: stopMessage,
        finishedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(agentWakeupRequests.companyId, companyId),
          inArray(agentWakeupRequests.status, ["queued", "deferred_issue_execution", "claimed"]),
          isNull(agentWakeupRequests.runId),
        ),
      );

    // Collect runs to cancel via heartbeat control post-commit (and immediately cancel queued/scheduled_retry if no hook).
    const runsToCancel = await tx
      .select({ id: heartbeatRuns.id, status: heartbeatRuns.status })
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.companyId, companyId),
          inArray(heartbeatRuns.status, ["queued", "scheduled_retry", "running"]),
        ),
      );

    if (!deps.cancelRun && runsToCancel.length > 0) {
      await tx
        .update(heartbeatRuns)
        .set({
          status: "cancelled",
          error: stopMessage,
          errorCode: "company_emergency_stop",
          finishedAt: now,
          updatedAt: now,
        })
        .where(
          and(
            eq(heartbeatRuns.companyId, companyId),
            inArray(heartbeatRuns.id, runsToCancel.map((row) => row.id)),
            inArray(heartbeatRuns.status, ["queued", "scheduled_retry", "running"]),
          ),
        );
    }

    // Request provider shutdown for active browser_use_sessions via the browser
    // worker (never overwrite provider-backed sessions to terminal without
    // provider confirmation, and never clear leaseToken while a worker owns it).
    const activeBrowserRun = sql`exists (
      select 1 from ${browserUseRuns}
      where ${browserUseRuns.companyId} = ${browserUseSessions.companyId}
        and ${browserUseRuns.sessionId} = ${browserUseSessions.id}
        and ${browserUseRuns.status} not in (${sql.join(TERMINAL_BROWSER_RUN_STATUSES.map(status => sql`${status}`), sql`, `)})
    )`;
    const providerBrowserSessions = await tx
      .update(browserUseSessions)
      .set({
        status: "stopping",
        stopRequested: "end",
        error: stopMessage,
        nextPollAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(browserUseSessions.companyId, companyId),
          or(isNotNull(browserUseSessions.providerSessionId), activeBrowserRun),
          notInArray(browserUseSessions.status, [...TERMINAL_BROWSER_SESSION_STATUSES]),
        ),
      )
      .returning({ id: browserUseSessions.id });

    if (providerBrowserSessions.length > 0) {
      await notifyDeliveryWork(tx, DELIVERY_QUEUES.browser);
    }

    const localOnlyBrowserSessions = await tx
      .update(browserUseSessions)
      .set({
        status: "closed",
        stopRequested: "end",
        error: stopMessage,
        updatedAt: now,
      })
      .where(
        and(
          eq(browserUseSessions.companyId, companyId),
          isNull(browserUseSessions.providerSessionId),
          sql`not ${activeBrowserRun}`,
          notInArray(browserUseSessions.status, [...TERMINAL_BROWSER_SESSION_STATUSES]),
        ),
      )
      .returning({ id: browserUseSessions.id });

    const cancelledBrowserSessions = [...providerBrowserSessions, ...localOnlyBrowserSessions];

    // Collect active and retained environment leases (Daytona sandboxes) to terminate post-commit.
    const activeLeases = await tx
      .select({
        id: environmentLeases.id,
        companyId: environmentLeases.companyId,
        environmentId: environmentLeases.environmentId,
        heartbeatRunId: environmentLeases.heartbeatRunId,
        provider: environmentLeases.provider,
        providerLeaseId: environmentLeases.providerLeaseId,
        metadata: environmentLeases.metadata,
      })
      .from(environmentLeases)
      .where(
        and(
          eq(environmentLeases.companyId, companyId),
          or(
            eq(environmentLeases.status, "active"),
            and(
              eq(environmentLeases.status, "retained"),
              or(isNotNull(environmentLeases.providerLeaseId), sql`coalesce(${environmentLeases.cleanupStatus}, '') <> 'success'`),
            ),
          ),
        ),
      );

    await logActivity(tx as unknown as Db, {
      companyId,
      actorType: input.actor.actorType,
      actorId: input.actor.actorId,
      agentId: input.actor.agentId ?? null,
      runId: input.actor.runId ?? null,
      action: "company.emergency_stopped",
      entityType: "company",
      entityId: companyId,
      details: {
        stopReason: normalizedReason,
        runsTargeted: runsToCancel.length,
        browserSessionsStopped: cancelledBrowserSessions.length,
        environmentLeasesTargeted: activeLeases.length,
      },
    });

    return { runsToCancel, activeLeases };
  });

  // Post-commit external cancellation & lease teardown (never hold DB locks across provider I/O).
  if (deps.cancelRun) {
    for (const run of captured.runsToCancel) {
      try {
        await deps.cancelRun(run.id, stopMessage, { errorCode: "company_emergency_stop" });
      } catch (error) {
        if (run.status === "running") {
          logger.warn({ err: error, companyId, runId: run.id },
            "Emergency STOP run cancellation failed; running execution remains unconfirmed");
          continue;
        }
        logger.warn({ err: error, companyId, runId: run.id }, "Emergency STOP run cancellation failed; falling back for unstarted run");
        const now = new Date();
        await db.transaction(async (tx) => {
          const [released] = await tx
            .update(heartbeatRuns)
            .set({
              status: "cancelled",
              error: stopMessage,
              errorCode: "company_emergency_stop",
              finishedAt: now,
              updatedAt: now,
            })
            .where(
              and(
                eq(heartbeatRuns.id, run.id),
                eq(heartbeatRuns.companyId, companyId),
                inArray(heartbeatRuns.status, ["queued", "scheduled_retry"]),
              ),
            )
            .returning();
          if (!released) return;
          if (released.wakeupRequestId) {
            await tx
              .update(agentWakeupRequests)
              .set({ status: "cancelled", finishedAt: now, error: stopMessage, updatedAt: now })
              .where(and(
                eq(agentWakeupRequests.id, released.wakeupRequestId),
                eq(agentWakeupRequests.companyId, companyId),
              ));
          }
          const context = released.contextSnapshot && typeof released.contextSnapshot === "object"
            ? released.contextSnapshot as Record<string, unknown>
            : {};
          const issueId = released.issueId ?? released.nativeIssueId
            ?? (typeof context.issueId === "string" ? context.issueId : null);
          if (issueId) {
            await tx
              .update(issues)
              .set({ executionRunId: null, executionAgentNameKey: null, executionLockedAt: null, updatedAt: now })
              .where(and(
                eq(issues.companyId, companyId),
                eq(issues.id, issueId),
                eq(issues.executionRunId, released.id),
              ));
          }
        });
      }
    }
  }

  const releaseLease = deps.releaseLease ?? environmentService(db).releaseLease;
  const leaseReader = environmentService(db);
  for (const lease of captured.activeLeases) {
    try {
      const current = await leaseReader.getLeaseById(lease.id);
      if (!current) continue;
      const termination = (current.metadata as { remoteExecutionTermination?: { state?: string } } | null)
        ?.remoteExecutionTermination;
      if ((current.status !== "retained" && current.cleanupStatus === "success")
          || termination?.state === "destroyed") continue;
      if (sharesRemoteWorkspaceInsteadOfSandbox({ provider: lease.provider, metadata: lease.metadata })) {
        // A workspace lease with writer tracking had a tracked remote process. It confirms
        // termination like any other SSH lease; only an untracked one runs nothing.
        const writerTracking = readSshInPlaceWriterTracking(current);
        if (isWorkspaceLease({ metadata: current.metadata }) && !writerTracking) {
          // No tracked writer record: only the pinned remote liveness probe can prove
          // that no remote command of this workspace is still alive.
          const probe = await probeLeaseRemoteLiveness(db, current);
          const receipt = probe.result === "stopped"
            ? remoteTerminationReceipt(current, { providerLeaseId: current.providerLeaseId, state: "stopped" })
            : undefined;
          if (!receipt) {
            logger.warn({ companyId, leaseId: lease.id, runId: current.heartbeatRunId, probe: probe.result },
              "Emergency STOP untracked SSH workspace lease stop is not confirmed; keeping it unconfirmed");
            continue;
          }
          await releaseLease(lease.id, "released", {
            failureReason: "company_emergency_stop",
            cleanupStatus: "success",
            remoteExecutionTermination: receipt,
          });
        } else {
          if (current.heartbeatRunId) {
            await stopSshInPlaceWritersForRestart(db, { id: current.heartbeatRunId, companyId: current.companyId }, 20, true);
          }
          const environment = current.environmentId
            ? await leaseReader.getById(current.environmentId)
            : null;
          const confirmed = environment
            ? await confirmSshInPlaceTermination(db, environment, current, "released")
            : null;
          if (!confirmed) {
            logger.warn({ companyId, leaseId: lease.id, runId: current.heartbeatRunId },
              "Emergency STOP SSH lease stop is not confirmed; keeping it unconfirmed");
          }
        }
      } else if (lease.providerLeaseId) {
        await releaseLease(lease.id, "pending_cleanup", {
          failureReason: "company_emergency_stop",
          cleanupStatus: "pending",
        });
      } else {
        await releaseLease(lease.id, "released", {
          failureReason: "company_emergency_stop",
          cleanupStatus: "success",
        });
      }
    } catch (error) {
      logger.warn({ err: error, companyId, leaseId: lease.id }, "Emergency STOP environment lease release failed");
    }
  }

  return getCompanyStopStatus(db, companyId);
}

export async function emergencyResumeCompany(
  db: Db,
  companyId: string,
  input: { reason?: string | null; actor: CompanyActivityActor },
): Promise<CompanyStopStatus> {
  const now = new Date();
  const normalizedReason = input.reason?.trim() || null;

  await db.transaction(async (tx) => {
    const [existing] = await tx
      .select({ id: companies.id, status: companies.status, pauseReason: companies.pauseReason })
      .from(companies)
      .where(eq(companies.id, companyId))
      .for("update");
    if (!existing) throw notFound("Company not found");
    if (existing.status === "archived") {
      throw unprocessable("Archived companies cannot be resumed via Emergency Resume; use the normal company unarchive flow.");
    }
    if (existing.status !== "paused" || existing.pauseReason !== "emergency_stop") {
      throw unprocessable(
        "Company is not paused by Emergency STOP; use the normal status or budget incident resolution flow instead.",
      );
    }

    await notifyMuseContactVerification(tx, { companyId });
    await notifyRunDispatch(tx, { companyId, everyTask: true });
    await notifyGitHubCompanyChange(tx, companyId);
    await notifyDeferredExecutionEligibility(tx, { companyId });
    await promoteDeferredWorkIntents(tx, { companyId, trigger: "pause_lifted" });
    await notifyDeliveryWork(tx, DELIVERY_QUEUES.agentTimers);
    await notifyDeliveryWork(tx, DELIVERY_QUEUES.skillSourceSync);
    await notifyExternalObjectRefresh(tx, companyId);
    await notifyDeliveryWork(tx, DELIVERY_QUEUES.routineSchedules);
    await notifyDeliveryWork(tx, DELIVERY_QUEUES.issueMonitors);
    await notifyStatusCardIssueChange(tx, companyId);
    await notifyCompanyRetentionWork(tx, companyId);
    await notifyChatInboundWakeNotices(tx, { companyId });
    await notifyDeliveryWork(tx, DELIVERY_QUEUES.agentLifecycle, companyId);

    await tx
      .update(companies)
      .set({
        status: "active",
        pauseReason: null,
        pausedAt: null,
        stopReason: null,
        stoppedAt: null,
        updatedAt: now,
      })
      .where(eq(companies.id, companyId));

    await logActivity(tx as unknown as Db, {
      companyId,
      actorType: input.actor.actorType,
      actorId: input.actor.actorId,
      agentId: input.actor.agentId ?? null,
      runId: input.actor.runId ?? null,
      action: "company.emergency_resumed",
      entityType: "company",
      entityId: companyId,
      details: {
        reason: normalizedReason,
        previousStatus: existing.status,
        previousPauseReason: existing.pauseReason,
      },
    });
  });

  return getCompanyStopStatus(db, companyId);
}
