/**
 * Dependency-readiness rule for issues: which blockers keep a dependent
 * unready, and the workspace-finalize barrier that holds a dependent back
 * after its blocker's status says `done`.
 *
 * Extracted verbatim from `issues.ts` (SYNA-5897). `issues.ts` re-exports every
 * public name here, so existing importers keep their surface.
 */
import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import {
  executionWorkspaces,
  heartbeatRuns,
  issues,
  issueRelations,
  workspaceOperations,
  type Db,
} from "@paperclipai/db";
import { chunkList } from "./chunk-list.js";
import { TERMINAL_HEARTBEAT_RUN_STATUSES } from "./heartbeat-run-status.js";

const READINESS_RELATED_QUERY_CHUNK_SIZE = 500;

export type IssueDependencyReadiness = {
  issueId: string;
  blockerIssueIds: string[];
  unresolvedBlockerIssueIds: string[];
  unresolvedBlockerCount: number;
  /** Blockers whose status is `done` but whose execution workspace has not yet finalized. */
  pendingFinalizeBlockerIssueIds: string[];
  allBlockersDone: boolean;
  isDependencyReady: boolean;
};

export function createIssueDependencyReadiness(
  issueId: string,
): IssueDependencyReadiness {
  return {
    issueId,
    blockerIssueIds: [],
    unresolvedBlockerIssueIds: [],
    unresolvedBlockerCount: 0,
    pendingFinalizeBlockerIssueIds: [],
    allBlockersDone: true,
    isDependencyReady: true,
  };
}

/**
 * Returns the set of execution-workspace ids whose most recent workspace operation
 * is NOT a successful `workspace_finalize`. These workspaces have either an in-flight
 * run, a failed finalize, or never reached the finalize barrier — dependents that
 * read this workspace must wait until finalize succeeds.
 *
 * Workspaces with no recorded operations are considered finalized (nothing has
 * touched them since they were realized).
 */
export async function listUnfinalizedExecutionWorkspaceIds(
  dbOrTx: Pick<Db, "select">,
  companyId: string,
  executionWorkspaceIds: string[],
): Promise<Set<string>> {
  const unfinalized = new Set<string>();
  if (executionWorkspaceIds.length === 0) return unfinalized;

  // Pull every workspace op for the candidate workspaces and pick the latest per
  // workspace in memory. Per-workspace LATERAL queries would be tighter, but the
  // candidate set is tiny in practice (one workspace per blocker per readiness call).
  const rows = await dbOrTx
    .select({
      executionWorkspaceId: workspaceOperations.executionWorkspaceId,
      phase: workspaceOperations.phase,
      status: workspaceOperations.status,
      startedAt: workspaceOperations.startedAt,
    })
    .from(workspaceOperations)
    .where(
      and(
        eq(workspaceOperations.companyId, companyId),
        inArray(
          workspaceOperations.executionWorkspaceId,
          executionWorkspaceIds,
        ),
      ),
    );

  const latestByWorkspace = new Map<
    string,
    { phase: string; status: string; startedAt: Date }
  >();
  for (const row of rows) {
    if (!row.executionWorkspaceId) continue;
    const current = latestByWorkspace.get(row.executionWorkspaceId);
    if (!current || row.startedAt > current.startedAt) {
      latestByWorkspace.set(row.executionWorkspaceId, {
        phase: row.phase,
        status: row.status,
        startedAt: row.startedAt,
      });
    }
  }

  for (const workspaceId of executionWorkspaceIds) {
    const latest = latestByWorkspace.get(workspaceId);
    if (!latest) continue; // no ops recorded → treat as finalized
    if (latest.phase === "workspace_finalize" && latest.status === "succeeded")
      continue;
    unfinalized.add(workspaceId);
  }

  return unfinalized;
}

/** Workspace-wide facts are shared by blockers, rather than rereading retained
 * operation history for every issue pointing at the same workspace. The ordered
 * OFFSET boundary keeps the rare finalize filter from turning into a company
 * history scan; the existing workspace/started-at index can stream candidates. */
export function blockerWorkspaceFacts(companyId: string, workspaceScope: SQL) {
  return sql`(
    with candidate_workspaces as materialized (
      select distinct workspace_id from (${workspaceScope}) scoped_workspaces(workspace_id)
    ), workspace_facts as materialized (
      select candidate.workspace_id, finalized.started_at as finalized_at,
        legacy.phase, legacy.status, legacy.started_at
      from candidate_workspaces candidate
      left join lateral (
        select started_at from (
          select phase, status, started_at from workspace_operations
          where company_id = ${companyId}::uuid
            and execution_workspace_id = candidate.workspace_id
          order by started_at desc offset 0
        ) workspace_history
        where phase = 'workspace_finalize' and status = 'succeeded'
        order by started_at desc limit 1
      ) finalized on true
      left join lateral (
        select phase, status, started_at from workspace_operations
        where company_id = ${companyId}::uuid
          and execution_workspace_id = candidate.workspace_id and issue_id is null
        order by started_at desc limit 1
      ) legacy on true
    ) select * from workspace_facts
  ) as blocker_workspace_facts`;
}

/** An issue's own operation takes precedence over the legacy NULL fallback.
 * A later successful finalize clears either barrier. A successful operation
 * enclosed by its owning finalize is also saved, although it started later. */
export function pendingFinalizeBlockerCondition(companyId: string, issueId: SQL, workspaceId: SQL) {
  return sql`${workspaceId} is not null and exists (
    select 1 from (values (1)) seed(value)
    left join lateral (
      select phase, status, started_at, finished_at, heartbeat_run_id from workspace_operations blocker_operation
      where blocker_operation.company_id = ${companyId}::uuid
        and blocker_operation.execution_workspace_id = ${workspaceId}
        and blocker_operation.issue_id = ${issueId}
      order by blocker_operation.started_at desc limit 1
    ) latest_blocker_operation on true
    where coalesce(latest_blocker_operation.started_at, blocker_workspace_facts.started_at) is not null
      and not (coalesce(latest_blocker_operation.phase, blocker_workspace_facts.phase) = 'workspace_finalize'
        and coalesce(latest_blocker_operation.status, blocker_workspace_facts.status) = 'succeeded')
      and (blocker_workspace_facts.finalized_at is null
        or blocker_workspace_facts.finalized_at <= coalesce(latest_blocker_operation.started_at, blocker_workspace_facts.started_at))
      and not (
        latest_blocker_operation.status = 'succeeded'
        and latest_blocker_operation.finished_at is not null
        and exists (
          select 1 from workspace_operations owning_finalize
          where owning_finalize.company_id = ${companyId}::uuid
            and owning_finalize.execution_workspace_id = ${workspaceId}
            and owning_finalize.issue_id = ${issueId}
            and owning_finalize.heartbeat_run_id = latest_blocker_operation.heartbeat_run_id
            and owning_finalize.phase = 'workspace_finalize' and owning_finalize.status = 'succeeded'
            and owning_finalize.started_at <= latest_blocker_operation.started_at
            and owning_finalize.finished_at >= latest_blocker_operation.finished_at
        )
      )
      and not (
        latest_blocker_operation.status in ('succeeded', 'failed', 'skipped')
        and exists (
          select 1 from workspace_operations recovery_finalize
          where recovery_finalize.company_id = ${companyId}::uuid
            and recovery_finalize.issue_id = ${issueId}
            and recovery_finalize.heartbeat_run_id = latest_blocker_operation.heartbeat_run_id
            and recovery_finalize.phase = 'workspace_finalize' and recovery_finalize.status = 'succeeded'
            and recovery_finalize.metadata->>'owningService' = 'workspace_recovery'
            and (recovery_finalize.execution_workspace_id is null
              or recovery_finalize.execution_workspace_id = ${workspaceId})
            and recovery_finalize.started_at >= coalesce(latest_blocker_operation.finished_at, latest_blocker_operation.started_at)
        )
      )
      and not (
        latest_blocker_operation.status in ('succeeded', 'failed', 'skipped')
        and exists (
          select 1 from heartbeat_runs settled_owner_run
          where settled_owner_run.company_id = ${companyId}::uuid
            and settled_owner_run.id = latest_blocker_operation.heartbeat_run_id
            and settled_owner_run.status in (${sql.join([...TERMINAL_HEARTBEAT_RUN_STATUSES].map(status => sql`${status}`), sql`, `)})
        )
        and exists (
          select 1 from workspace_operations settled_run_finalize
          where settled_run_finalize.company_id = ${companyId}::uuid
            and settled_run_finalize.issue_id = ${issueId}
            and settled_run_finalize.heartbeat_run_id = latest_blocker_operation.heartbeat_run_id
            and settled_run_finalize.phase = 'workspace_finalize' and settled_run_finalize.status = 'succeeded'
            and (settled_run_finalize.execution_workspace_id is null
              or settled_run_finalize.execution_workspace_id = ${workspaceId})
        )
      )
  )`;
}

export async function listPendingFinalizeBlockerIssueIds(
  dbOrTx: Pick<Db, "select">,
  companyId: string,
  blockerWorkspacePairs: Array<{ blockerIssueId: string; executionWorkspaceId: string }>,
  lockSources = false,
): Promise<Set<string>> {
  const pending = new Set<string>();
  const pairs = [...new Map(blockerWorkspacePairs.map(pair => [`${pair.blockerIssueId}:${pair.executionWorkspaceId}`, pair])).values()];
  if (lockSources) {
    const workspaceIds = [...new Set(pairs.map(pair => pair.executionWorkspaceId))];
    for (const chunk of chunkList(workspaceIds, READINESS_RELATED_QUERY_CHUNK_SIZE)) {
      await dbOrTx.select({ id: executionWorkspaces.id }).from(executionWorkspaces)
        .where(and(eq(executionWorkspaces.companyId, companyId), inArray(executionWorkspaces.id, chunk)))
        .for("update", { noWait: true });
      await dbOrTx.select({ id: workspaceOperations.id }).from(workspaceOperations)
        .where(and(eq(workspaceOperations.companyId, companyId), inArray(workspaceOperations.executionWorkspaceId, chunk)))
        .for("share", { noWait: true });
    }
  }
  // Each pair occurs in both the source and the workspace scope.
  for (const chunk of chunkList(pairs, READINESS_RELATED_QUERY_CHUNK_SIZE / 2)) {
    const values = sql.join(chunk.map(pair => sql`(${pair.blockerIssueId}::uuid, ${pair.executionWorkspaceId}::uuid)`), sql`, `);
    const rows = await dbOrTx.select({ id: sql<string>`blocker_source.issue_id` })
      .from(sql`(values ${values}) as blocker_source(issue_id, workspace_id)`)
      .leftJoin(blockerWorkspaceFacts(companyId, sql`select workspace_id from (values ${values}) workspace_scope(issue_id, workspace_id)`),
        sql`blocker_workspace_facts.workspace_id = blocker_source.workspace_id`)
      .where(pendingFinalizeBlockerCondition(companyId, sql`blocker_source.issue_id`, sql`blocker_source.workspace_id`));
    for (const row of rows) pending.add(row.id);
  }
  return pending;
}

/**
 * Whether a heartbeat run has reached a terminal state or no longer exists.
 * A terminal/missing run can make no further progress on its execution
 * workspace, so callers must not wait on it to advance an in-flight operation.
 */
export async function heartbeatRunIsTerminalOrMissing(
  dbOrTx: Pick<Db, "select">,
  runId: string,
): Promise<boolean> {
  const run = await dbOrTx
    .select({ status: heartbeatRuns.status })
    .from(heartbeatRuns)
    .where(eq(heartbeatRuns.id, runId))
    .then((rows: Array<{ status: string }>) => rows[0] ?? null);
  if (!run) return true;
  return TERMINAL_HEARTBEAT_RUN_STATUSES.has(run.status);
}

/**
 * Returns whether a specific run's sync-back on a specific execution workspace
 * has settled — i.e. the accept/review gates that guard against a still-in-flight
 * worktree sync no longer need to block on this run.
 *
 * Semantics:
 * - No operations recorded → settled. The run never touched the workspace state
 *   the gates protect.
 * - Earlier phases recorded but no `workspace_finalize` yet → NOT settled. The
 *   sync-back hasn't been attempted; the gate should wait for it.
 * - Latest `workspace_finalize` reached a terminal status (`succeeded`, `failed`,
 *   or `skipped`) → settled. A finalize that ran and finished is done even if it
 *   failed: it will not retry within this run, so continuing to block would wedge
 *   the gate forever — a failed sync-back must not permanently block a
 *   confirmation accept behind a misleading "still syncing" error.
 * - Latest `workspace_finalize` is still `running` → in flight, so NOT settled —
 *   unless the owning run has itself ended, in which case the `running` record is
 *   stale (the process died mid-finalize) and we treat it as settled rather than
 *   wait on a run that can never make progress.
 */
export async function runWorkspaceIsFinalized(
  dbOrTx: Pick<Db, "select">,
  companyId: string,
  executionWorkspaceId: string,
  runId: string,
): Promise<boolean> {
  const rows = await dbOrTx
    .select({
      phase: workspaceOperations.phase,
      status: workspaceOperations.status,
      startedAt: workspaceOperations.startedAt,
    })
    .from(workspaceOperations)
    .where(
      and(
        eq(workspaceOperations.companyId, companyId),
        eq(workspaceOperations.executionWorkspaceId, executionWorkspaceId),
        eq(workspaceOperations.heartbeatRunId, runId),
      ),
    );

  if (rows.length === 0) return true;

  let latestFinalize: { status: string; startedAt: Date } | null = null;
  for (const row of rows) {
    if (row.phase !== "workspace_finalize") continue;
    if (!latestFinalize || row.startedAt > latestFinalize.startedAt)
      latestFinalize = row;
  }

  // The run touched the workspace but hasn't reached the sync-back phase yet.
  if (!latestFinalize) return false;

  // A finalize that reached any terminal status is settled — including `failed`
  // and `skipped`. It will not retry within this run, so gates must stop waiting.
  if (latestFinalize.status !== "running") return true;

  // Finalize is still marked `running`. It is only genuinely in flight while the
  // owning run is alive; a `running` record left behind by an ended run is stale.
  return heartbeatRunIsTerminalOrMissing(dbOrTx, runId);
}

export async function listIssueDependencyReadinessMap(
  dbOrTx: Pick<Db, "select">,
  companyId: string,
  issueIds: string[],
  lockSources = false,
) {
  const uniqueIssueIds = [...new Set(issueIds.filter(Boolean))];
  const readinessMap = new Map<string, IssueDependencyReadiness>();
  for (const issueId of uniqueIssueIds) {
    readinessMap.set(issueId, createIssueDependencyReadiness(issueId));
  }
  if (uniqueIssueIds.length === 0) return readinessMap;

  const blockerQuery = dbOrTx
    .select({
      issueId: issueRelations.relatedIssueId,
      blockerIssueId: issueRelations.issueId,
      blockerStatus: issues.status,
      blockerExecutionWorkspaceId: issues.executionWorkspaceId,
    })
    .from(issueRelations)
    .innerJoin(issues, eq(issueRelations.issueId, issues.id))
    .where(
      and(
        eq(issueRelations.companyId, companyId),
        eq(issueRelations.type, "blocks"),
        inArray(issueRelations.relatedIssueId, uniqueIssueIds),
      ),
    );

  const blockerRows = await (lockSources ? blockerQuery.for("update", { noWait: true }) : blockerQuery);

  // Collect issue/workspace pairs of "done" blockers — these are the only ones
  // subject to the workspace-finalize barrier. Blockers that aren't done already
  // mark the dependent as not-ready and don't need a finalize check.
  const doneBlockerWorkspacePairs: Array<{
    blockerIssueId: string;
    executionWorkspaceId: string;
  }> = [];
  for (const row of blockerRows) {
    if (row.blockerStatus === "done" && row.blockerExecutionWorkspaceId) {
      doneBlockerWorkspacePairs.push({
        blockerIssueId: row.blockerIssueId,
        executionWorkspaceId: row.blockerExecutionWorkspaceId,
      });
    }
  }
  const pendingFinalizeBlockerIssueIds =
    await listPendingFinalizeBlockerIssueIds(
      dbOrTx,
      companyId,
      doneBlockerWorkspacePairs,
      lockSources,
    );

  for (const row of blockerRows) {
    const current =
      readinessMap.get(row.issueId) ??
      createIssueDependencyReadiness(row.issueId);
    current.blockerIssueIds.push(row.blockerIssueId);
    // Only done blockers resolve dependents; cancelled blockers stay unresolved
    // until an operator removes or replaces the blocker relationship explicitly.
    if (row.blockerStatus !== "done") {
      current.unresolvedBlockerIssueIds.push(row.blockerIssueId);
      current.unresolvedBlockerCount += 1;
      current.allBlockersDone = false;
      current.isDependencyReady = false;
    } else if (
      row.blockerExecutionWorkspaceId &&
      pendingFinalizeBlockerIssueIds.has(row.blockerIssueId)
    ) {
      // Workspace-finalize barrier: the blocker's most recent run on its
      // execution workspace hasn't recorded a successful workspace_finalize.
      // Treat the dependent as not-ready until sync-back lands (or the run
      // finalizes); a subsequent finalize wake will re-evaluate readiness.
      // `allBlockersDone` is cleared too so that callers using it as a
      // proxy for "this dependent can proceed" still see the gate.
      current.unresolvedBlockerIssueIds.push(row.blockerIssueId);
      current.unresolvedBlockerCount += 1;
      current.pendingFinalizeBlockerIssueIds.push(row.blockerIssueId);
      current.allBlockersDone = false;
      current.isDependencyReady = false;
    }
    readinessMap.set(row.issueId, current);
  }

  return readinessMap;
}
