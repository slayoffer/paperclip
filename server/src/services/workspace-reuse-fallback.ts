import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { and, eq } from "drizzle-orm";
import { projectWorkspaces, type Db } from "@paperclipai/db";
import type { ExecutionWorkspace } from "@paperclipai/shared";
import { resolveExecutionWorkspaceReuseRequestForIssue, resolveNativeRecoveryExecutionWorkspaceBinding } from "./execution-workspace-reuse.js";
import { parseObject } from "../adapters/utils.js";
import { resolvePaperclipInstanceRoot } from "../home-paths.js";
import { assertWorkspaceReuseIsSafe } from "./workspace-reuse-safety.js";
import { WorkspaceRuntimeValidationFailure } from "./workspace-runtime.js";

type ReuseWorkspace = {
  id: string;
  companyId?: string;
  cwd: string | null;
  providerRef: string | null;
  sourceIssueId: string | null;
  projectId?: string | null;
  repoUrl?: string | null;
};

const execGit = promisify(execFile);

// Read the stored identity, never `remote get-url`, which expands transport-only
// insteadOf settings. An ambiguous origin proves nothing.
async function readGitOrigin(repoRoot: string): Promise<string | null> {
  return execGit("git", ["config", "--local", "--null", "--get-all", "remote.origin.url"], {
    cwd: repoRoot, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" }, timeout: 10_000, maxBuffer: 16 * 1024,
  }).then((result) => {
    const urls = result.stdout.split("\0");
    if (urls.at(-1) === "") urls.pop();
    return urls.length === 1 ? urls[0]!.trim() || null : null;
  }).catch(() => null);
}

/**
 * A workspace created before a host move can point at a linked worktree whose
 * owner repository is no longer a managed source. Reusing it fails the persisted
 * source check, so the whole run stops. Allocate a fresh workspace instead, but
 * ONLY when the original repository is independently verified: the worktree's
 * recorded owner origin, the workspace's own repo URL and a project workspace row
 * must all name the same repository. An old path alone proves no identity.
 */
async function resolveVerifiedMigrationFallback(input: {
  db?: Db | null;
  companyId: string;
  workspace: ReuseWorkspace;
  cwd: string;
}): Promise<{ reason: string; executionWorkspaceId: string; repository: string; warning: string } | null> {
  const repository = input.workspace.repoUrl?.trim() ?? "";
  const projectId = input.workspace.projectId ?? null;
  if (!repository || !projectId || !input.db) return null;
  const dotGit = await fs.lstat(path.join(input.cwd, ".git")).catch(() => null);
  // Only a linked worktree can be a migration case; a plain clone keeps the strict path.
  if (!dotGit?.isFile()) return null;
  const recordedGitDir = await fs.readFile(path.join(input.cwd, ".git"), "utf8")
    .then((text) => /^gitdir:\s*(.+)$/m.exec(text)?.[1]?.trim() ?? null)
    .catch(() => null);
  if (!recordedGitDir) return null;
  const absoluteGitDir = path.resolve(input.cwd, recordedGitDir);
  // A pointer alone proves nothing: the admin dir must be this worktree's own
  // entry and must carry the backlink to the worktree we are about to reuse.
  const worktreesDir = path.dirname(absoluteGitDir);
  if (path.basename(worktreesDir) !== "worktrees" || path.basename(path.dirname(worktreesDir)) !== ".git") return null;
  const canonicalGitDir = await fs.realpath(absoluteGitDir).catch(() => null);
  const canonicalWorktree = await fs.realpath(input.cwd).catch(() => null);
  if (!canonicalGitDir || !canonicalWorktree) return null;
  const backlink = await fs.readFile(path.join(canonicalGitDir, "gitdir"), "utf8")
    .then((text) => text.trim())
    .catch(() => null);
  if (!backlink) return null;
  const canonicalBacklink = await fs.realpath(path.resolve(canonicalGitDir, backlink)).catch(() => null);
  const expectedBacklink = await fs.realpath(path.join(canonicalWorktree, ".git")).catch(() => null);
  if (!canonicalBacklink || !expectedBacklink || canonicalBacklink !== expectedBacklink) return null;
  const ownerGitDir = path.dirname(worktreesDir);
  // A missing instance root cannot contain the owner; fall back to the plain
  // resolved path instead of refusing the migration case outright.
  const canonicalize = (value: string) => fs.realpath(value).catch(() => path.resolve(value));
  const ownerRoot = await canonicalize(path.dirname(ownerGitDir));
  const instanceRoot = await canonicalize(resolvePaperclipInstanceRoot());
  // Only a root outside the instance root can be a migration case; a workspace
  // already under the managed root must keep its normal reuse path, or every
  // wake would allocate a fresh workspace again. Compare canonical paths and a
  // segment boundary, never raw strings: a symlink alias must not sneak inside.
  const relativeOwner = path.relative(instanceRoot, ownerRoot);
  if (relativeOwner === "" || (!relativeOwner.startsWith(`..${path.sep}`) && relativeOwner !== ".."
    && !path.isAbsolute(relativeOwner))) return null;
  const origin = await readGitOrigin(ownerRoot);
  if (!origin || origin !== repository) return null;
  const rows = await input.db
    .select({ repoUrl: projectWorkspaces.repoUrl })
    .from(projectWorkspaces)
    .where(and(eq(projectWorkspaces.companyId, input.companyId), eq(projectWorkspaces.projectId, projectId)));
  // The verified repository must be the project's ONLY repository: with a second
  // repository configured, the fresh workspace could be provisioned from it and
  // the issue rebound to a repository this fallback never verified (P1).
  if (!rows.some((row) => row.repoUrl?.trim() === repository)) return null;
  if (rows.some((row) => row.repoUrl != null && row.repoUrl.trim() !== "" && row.repoUrl.trim() !== repository)) return null;
  return {
    reason: "persisted_workspace_source_foreign_root",
    executionWorkspaceId: input.workspace.id,
    repository,
    warning: `Workspace ${input.workspace.id} was created from ${repository} under a repository root that is no longer managed. This run uses a separate issue workspace.`,
  };
}

/** Select a new workspace before inherited configuration or restore can run. */
export async function resolveUnsafeWorkspaceReuseFallback(input: {
  db?: Db | null;
  companyId: string;
  issueId?: string | null;
  workspace: ReuseWorkspace | null;
  recoveryExecutionWorkspaceId?: string | null;
  requestedExistingBranch?: string | null;
  operatorBranch?: boolean;
}) {
  if (!input.issueId || !input.workspace || input.recoveryExecutionWorkspaceId || input.requestedExistingBranch || input.operatorBranch) return null;
  if (input.workspace.companyId && input.workspace.companyId !== input.companyId) {
    // Use the upstream persisted-source failure contract. The run still stops before dispatch.
    throw new WorkspaceRuntimeValidationFailure("The execution workspace belongs to another company.", {
      workspaceValidation: { reason: "persisted_workspace_source_conflict", reasonCode: "source_scope_mismatch",
        executionWorkspaceId: input.workspace.id },
    });
  }
  const cwd = input.workspace.cwd ?? input.workspace.providerRef;
  if (!cwd) return null;
  // Missing directories must retain the existing restore path.
  if (!await fs.stat(cwd).then((stat) => stat.isDirectory()).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return false;
    throw error;
  })) return null;
  const migrationFallback = await resolveVerifiedMigrationFallback({
    db: input.db, companyId: input.companyId, workspace: input.workspace, cwd,
  });
  if (migrationFallback) return migrationFallback;
  try {
    await assertWorkspaceReuseIsSafe({
      db: input.db,
      companyId: input.companyId,
      issueId: input.issueId,
      executionWorkspaceId: input.workspace.id,
      sourceIssueId: input.workspace.sourceIssueId,
      cwd,
    });
    return null;
  } catch (error) {
    const failure = parseObject(error);
    const validation = parseObject(parseObject(failure.resultJson).workspaceValidation);
    if (failure.code !== "workspace_validation_failed" || validation.reason !== "cross_issue_workspace_not_clean") throw error;
    return {
      reason: "cross_issue_workspace_not_clean",
      executionWorkspaceId: input.workspace.id,
      sourceIssueId: validation.sourceIssueId,
      cleanliness: validation.cleanliness,
      warning: `Workspace ${input.workspace.id} belongs to another issue and is not clean. This run uses a separate issue workspace.`,
    };
  }
}

/** Never inherit the foreign workspace's branch or a shared branch template. */
export function isolatedWorkspaceReuseConfig(input: {
  config: Record<string, unknown>;
  issueId: string;
  issueIdentifier?: string | null;
}) {
  const { existingBranch: _existingBranch, ...strategy } = parseObject(input.config.workspaceStrategy);
  return {
    workspaceStrategy: {
      ...strategy,
      type: "git_worktree",
      branchTemplate: `${input.issueIdentifier ?? "issue"}-isolated-${input.issueId}`,
    },
  };
}

/** All supported strategy sources can carry an exact branch request. */
export function requestedWorkspaceReuseBranch(strategies: unknown[]): string | null {
  for (const strategy of strategies) {
    const branch = parseObject(strategy).existingBranch;
    if (typeof branch === "string" && branch.trim()) return branch.trim();
  }
  return null;
}

/** Keep the selected strategy stable on subsequent wakes of the new binding. */
export function shouldKeepWorkspaceReuseIsolation(input: {
  issueId?: string | null;
  workspace: { sourceIssueId: string | null; metadata?: Record<string, unknown> | null } | null;
  requestedExistingBranch?: string | null;
  operatorBranch?: boolean;
}) {
  return !input.requestedExistingBranch && !input.operatorBranch && Boolean(input.issueId
    && input.workspace?.sourceIssueId === input.issueId
    && parseObject(input.workspace.metadata?.workspaceReuseFallback).reason === "cross_issue_workspace_not_clean");
}

/** Resolve the reuse guard before inherited configuration can reach dispatch. */
export async function resolveWorkspaceReuseSelection(input: {
  db: Db;
  companyId: string;
  issueId?: string | null;
  requestedExecutionWorkspaceId: string | null;
  persistedRecoveryExecutionWorkspaceId: string | null;
  existingExecutionWorkspace: ExecutionWorkspace | null;
  preference?: string | null;
  operatorBranch: boolean;
  strategies: unknown[];
}) {
  const recoveryExecutionWorkspaceId = resolveNativeRecoveryExecutionWorkspaceBinding({
    bindingId: input.persistedRecoveryExecutionWorkspaceId,
    persistedWorkspaceFound: input.existingExecutionWorkspace !== null,
  });
  const requestedReuseBranch = requestedWorkspaceReuseBranch(input.strategies);
  const workspaceReuseRequest = resolveExecutionWorkspaceReuseRequestForIssue({
    issueExecutionWorkspaceId: input.requestedExecutionWorkspaceId,
    issueExecutionWorkspacePreference: recoveryExecutionWorkspaceId ? "reuse_existing" : input.preference,
    existingExecutionWorkspaceStatus: input.existingExecutionWorkspace?.status,
    requestedExistingBranch: recoveryExecutionWorkspaceId ? null : requestedReuseBranch,
    existingExecutionWorkspaceBranchName: input.existingExecutionWorkspace?.branchName,
  });
  const workspaceReuseFallback = await resolveUnsafeWorkspaceReuseFallback({
    db: input.db, companyId: input.companyId, issueId: input.issueId,
    workspace: workspaceReuseRequest.existingExecutionWorkspaceAvailable ? input.existingExecutionWorkspace : null,
    recoveryExecutionWorkspaceId, requestedExistingBranch: requestedReuseBranch, operatorBranch: input.operatorBranch,
  });
  const requestedShouldReuseExisting = workspaceReuseRequest.requestedShouldReuseExisting && !workspaceReuseFallback;
  return { recoveryExecutionWorkspaceId, requestedReuseBranch, workspaceReuseRequest,
    workspaceReuseFallback, requestedShouldReuseExisting,
    reusableExistingExecutionWorkspace: requestedShouldReuseExisting && workspaceReuseRequest.existingExecutionWorkspaceAvailable
      ? input.existingExecutionWorkspace : null,
  };
}
