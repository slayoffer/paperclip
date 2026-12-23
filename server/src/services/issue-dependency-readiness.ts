import { notFound } from "../errors.js";
import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import { type Db, executionWorkspaces, issues, issueRelations, workspaceOperations } from "@paperclipai/db";
import { createIssueDependencyReadiness } from "./issue-blocker-details.js";
import { blockerIsResolved } from "./blocked-state-integrity.js";
import { hasActiveWorkspaceFinalizationFor } from "./workspace-finalization-activity.js";

const TERMINAL_HEARTBEAT_RUN_STATUSES = new Set([
  "succeeded",
  "interrupted",
  "failed",
  "cancelled",
  "timed_out",
]);
const ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE = 500;

function chunkList<T>(values: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < values.length; index += size) {
    chunks.push(values.slice(index, index + size));
  }
  return chunks;
}

import type { IssueDependencyReadiness } from "@paperclipai/shared/types/issue-dependency-readiness";
export type { IssueDependencyReadiness } from "@paperclipai/shared/types/issue-dependency-readiness";
export { createIssueDependencyReadiness } from "./issue-blocker-details.js";

type BlockerReadinessRow = {
  issueId: string;
  blockerIssueId: string;
  blockerStatus: string;
  blockerExecutionWorkspaceId: string | null;
};

/** Workspace-wide facts are shared by blockers, rather than rereading retained
 * operation history for every issue pointing at the same workspace. The ordered
 * OFFSET boundary keeps the rare finalize filter from becoming a company
 * history scan; the existing workspace/started-at index can stream candidates. */
export function blockerWorkspaceFacts(companyId: string, workspaceScope: SQL) {
  return sql`(
    with candidate_workspaces as materialized (
      select distinct workspace_id from (${workspaceScope}) scoped_workspaces(workspace_id)
    ), workspace_facts as materialized (
      select candidate.workspace_id, finalized.started_at as finalized_at,
        finalized.created_at as finalized_created_at,
        legacy.phase, legacy.status, legacy.started_at, legacy.created_at, legacy.heartbeat_run_id
      from candidate_workspaces candidate
      left join lateral (
        select started_at, created_at from (
          select id, phase, status, started_at, created_at from workspace_operations
          where company_id = ${companyId}::uuid
            and execution_workspace_id = candidate.workspace_id
          order by started_at desc offset 0
        ) workspace_history
        where phase = 'workspace_finalize' and status = 'succeeded'
        order by started_at desc, created_at desc, id desc limit 1
      ) finalized on true
      left join lateral (
        select phase, status, started_at, created_at, heartbeat_run_id from workspace_operations
        where company_id = ${companyId}::uuid
          and execution_workspace_id = candidate.workspace_id and issue_id is null
        order by started_at desc, created_at desc, id desc limit 1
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
      select phase, status, started_at, created_at, finished_at, heartbeat_run_id from workspace_operations blocker_operation
      where blocker_operation.company_id = ${companyId}::uuid
        and blocker_operation.execution_workspace_id = ${workspaceId}
        and blocker_operation.issue_id = ${issueId}
      order by blocker_operation.started_at desc, blocker_operation.created_at desc, blocker_operation.id desc limit 1
    ) latest_blocker_operation on true
    where (
      exists (
        select 1 from workspace_operations live_operation
        join heartbeat_runs live_owner_run
          on live_owner_run.id = live_operation.heartbeat_run_id
          and live_owner_run.company_id = ${companyId}::uuid
        where live_operation.company_id = ${companyId}::uuid
          and live_operation.execution_workspace_id = ${workspaceId}
          and (live_operation.issue_id = ${issueId} or live_operation.issue_id is null)
          and live_owner_run.status in ('queued', 'running', 'scheduled_retry')
          and not exists (
            select 1 from workspace_operations live_run_finalize
            where live_run_finalize.company_id = ${companyId}::uuid
              and live_run_finalize.heartbeat_run_id = live_operation.heartbeat_run_id
              and live_run_finalize.phase = 'workspace_finalize'
              and live_run_finalize.status = 'succeeded'
              and live_run_finalize.execution_workspace_id = ${workspaceId}
              and (live_run_finalize.issue_id = ${issueId} or live_run_finalize.issue_id is null)
              and live_run_finalize.started_at >= live_operation.started_at
          )
      )
      or (
        coalesce(latest_blocker_operation.started_at, blocker_workspace_facts.started_at) is not null
        and not (coalesce(latest_blocker_operation.phase, blocker_workspace_facts.phase) = 'workspace_finalize'
          and coalesce(latest_blocker_operation.status, blocker_workspace_facts.status) = 'succeeded')
        and (blocker_workspace_facts.finalized_at is null
          or (blocker_workspace_facts.finalized_at, blocker_workspace_facts.finalized_created_at)
            <= (coalesce(latest_blocker_operation.started_at, blocker_workspace_facts.started_at),
              coalesce(latest_blocker_operation.created_at, blocker_workspace_facts.created_at)))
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
        and not (
          coalesce(latest_blocker_operation.heartbeat_run_id,
            case when latest_blocker_operation.started_at is null then blocker_workspace_facts.heartbeat_run_id end) is not null
          and exists (
            select 1 from heartbeat_runs stopped_owner_run
            where stopped_owner_run.company_id = ${companyId}::uuid
              and stopped_owner_run.id = coalesce(latest_blocker_operation.heartbeat_run_id,
                case when latest_blocker_operation.started_at is null then blocker_workspace_facts.heartbeat_run_id end)
              and stopped_owner_run.status in ('failed', 'cancelled', 'timed_out', 'interrupted')
              and coalesce(stopped_owner_run.native_issue_id::text, stopped_owner_run.issue_id::text,
                case when jsonb_typeof(stopped_owner_run.context_snapshot->'issueId') = 'string'
                  then nullif(btrim(stopped_owner_run.context_snapshot->>'issueId'), '') end,
                case when jsonb_typeof(stopped_owner_run.context_snapshot->'taskId') = 'string'
                  then nullif(btrim(stopped_owner_run.context_snapshot->>'taskId'), '') end) = ${issueId}::text
          )
        )
      )
    )
  )`;
}

async function listPendingFinalizeBlockerIssueIds(
  dbOrTx: Pick<Db, "select">,
  companyId: string,
  blockerWorkspacePairs: Array<{ blockerIssueId: string; executionWorkspaceId: string }>,
  lockSources = false,
): Promise<Set<string>> {
  const pending = new Set<string>();
  const pairs = [...new Map(blockerWorkspacePairs.map(pair => [`${pair.blockerIssueId}:${pair.executionWorkspaceId}`, pair])).values()];
  if (lockSources) {
    const workspaceIds = [...new Set(pairs.map(pair => pair.executionWorkspaceId))];
    for (const chunk of chunkList(workspaceIds, ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE)) {
      await dbOrTx.select({ id: executionWorkspaces.id }).from(executionWorkspaces)
        .where(and(eq(executionWorkspaces.companyId, companyId), inArray(executionWorkspaces.id, chunk)))
        .for("update", { noWait: true });
      await dbOrTx.select({ id: workspaceOperations.id }).from(workspaceOperations)
        .where(and(eq(workspaceOperations.companyId, companyId), inArray(workspaceOperations.executionWorkspaceId, chunk)))
        .for("share", { noWait: true });
    }
  }
  // Each pair occurs in both the source and the workspace scope.
  for (const chunk of chunkList(pairs, ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE / 2)) {
    const values = sql.join(chunk.map(pair => sql`(${pair.blockerIssueId}::uuid, ${pair.executionWorkspaceId}::uuid)`), sql`, `);
    const rows = await dbOrTx.select({ id: sql<string>`blocker_source.issue_id` })
      .from(sql`(values ${values}) as blocker_source(issue_id, workspace_id)`)
      .leftJoin(blockerWorkspaceFacts(companyId, sql`select workspace_id from (values ${values}) workspace_scope(issue_id, workspace_id)`),
        sql`blocker_workspace_facts.workspace_id = blocker_source.workspace_id`)
      .where(pendingFinalizeBlockerCondition(companyId, sql`blocker_source.issue_id`, sql`blocker_source.workspace_id`));
    for (const row of rows) pending.add(row.id);
  }
  for (const pair of pairs) {
    if (hasActiveWorkspaceFinalizationFor(companyId, pair.blockerIssueId)) pending.add(pair.blockerIssueId);
  }
  return pending;
}


export async function listIssueDependencyReadinessMap(
  dbOrTx: Pick<Db, "select">,
  companyId: string,
  issueIds: string[],
  requestedBlockersOrLockSources?: boolean | { issueId: string; blockerIssueIds: string[] },
) {
  const requestedBlockers = typeof requestedBlockersOrLockSources === "object"
    ? requestedBlockersOrLockSources
    : undefined;
  const lockSources = requestedBlockersOrLockSources === true;
  const uniqueIssueIds = [...new Set(issueIds.filter(Boolean))];
  if (uniqueIssueIds.length === 0) return new Map<string, IssueDependencyReadiness>();

  // Preview the proposed relation without changing the stored graph.
  let blockerRows: BlockerReadinessRow[];
  if (requestedBlockers) {
    blockerRows = (await dbOrTx
      .select({
        blockerIssueId: issues.id,
        blockerStatus: issues.status,
        blockerExecutionWorkspaceId: issues.executionWorkspaceId,
      })
      .from(issues)
      .where(and(
        eq(issues.companyId, companyId),
        inArray(issues.id, [...new Set(requestedBlockers.blockerIssueIds)]),
      )))
      .map((row) => ({ ...row, issueId: requestedBlockers.issueId }));
  } else {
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
          eq(issues.companyId, companyId),
          eq(issueRelations.type, "blocks"),
          inArray(issueRelations.relatedIssueId, uniqueIssueIds),
        ),
      );
    blockerRows = await (lockSources ? blockerQuery.for("update", { noWait: true }) : blockerQuery);
  }

  return computeDependencyReadinessMap(dbOrTx, companyId, uniqueIssueIds, blockerRows, lockSources);
}

/** Evaluate proposed blocker links before the update stores them. */
export async function getRequestedBlockerDependencyReadiness(
  dbOrTx: Pick<Db, "select">,
  companyId: string,
  issueId: string,
  blockerIds: string[],
) {
  const blockers = blockerIds.length === 0 ? [] : await dbOrTx.select({
    blockerIssueId: issues.id,
    blockerStatus: issues.status,
    blockerExecutionWorkspaceId: issues.executionWorkspaceId,
  }).from(issues).where(and(eq(issues.companyId, companyId), inArray(issues.id, blockerIds)));
  const readiness = await computeDependencyReadinessMap(dbOrTx, companyId, [issueId],
    blockers.map(blocker => ({ ...blocker, issueId })));
  return readiness.get(issueId)!;
}

async function computeDependencyReadinessMap(
  dbOrTx: Pick<Db, "select">,
  companyId: string,
  issueIds: string[],
  blockerRows: BlockerReadinessRow[],
  lockSources = false,
) {
  const readinessMap = new Map<string, IssueDependencyReadiness>();
  for (const issueId of issueIds) {
    readinessMap.set(issueId, createIssueDependencyReadiness(issueId));
  }

  // Resolved blockers must pass the workspace-finalize barrier.
  const resolvedBlockerWorkspacePairs = new Map<string, {
    blockerIssueId: string;
    executionWorkspaceId: string;
  }>();
  for (const row of blockerRows) {
    if (blockerIsResolved(row.blockerStatus) && row.blockerExecutionWorkspaceId) {
      resolvedBlockerWorkspacePairs.set(`${row.blockerIssueId}:${row.blockerExecutionWorkspaceId}`, {
        blockerIssueId: row.blockerIssueId,
        executionWorkspaceId: row.blockerExecutionWorkspaceId,
      });
    }
  }
  const pendingFinalizeBlockerIssueIds =
    await listPendingFinalizeBlockerIssueIds(
      dbOrTx,
      companyId,
      [...resolvedBlockerWorkspacePairs.values()],
      lockSources,
    );

  for (const row of blockerRows) {
    const current =
      readinessMap.get(row.issueId) ??
      createIssueDependencyReadiness(row.issueId);
    current.blockerIssueIds.push(row.blockerIssueId);
    // Cancellation voids the dependency.
    if (row.blockerStatus !== "done" && row.blockerStatus !== "cancelled") {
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
    current.unresolvedBlockerIds = current.unresolvedBlockerIssueIds;
    readinessMap.set(row.issueId, current);
  }

  return readinessMap;
}

export async function readIssueDependencyReadiness(
  dbOrTx: any,
  issueId: string,
  blockerIssueIds?: string[],
): Promise<IssueDependencyReadiness> {
  const issue = await dbOrTx
    .select({ id: issues.id, companyId: issues.companyId })
    .from(issues)
    .where(eq(issues.id, issueId))
    .then((rows: Array<{ id: string; companyId: string }>) => rows[0] ?? null);
  if (!issue) throw notFound("Issue not found");
  const readiness = await listIssueDependencyReadinessMap(
    dbOrTx,
    issue.companyId,
    [issueId],
    blockerIssueIds === undefined ? undefined : { issueId, blockerIssueIds },
  );
  return readiness.get(issueId) ?? createIssueDependencyReadiness(issueId);
}
