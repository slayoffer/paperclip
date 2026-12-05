import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { isolatedWorkspaceReuseConfig, resolveUnsafeWorkspaceReuseFallback, requestedWorkspaceReuseBranch, shouldKeepWorkspaceReuseIsolation } from "../services/workspace-reuse-fallback.js";
import { ensurePersistedExecutionWorkspaceAvailable, realizeExecutionWorkspace } from "../services/workspace-runtime.js";

const exec = promisify(execFile);
const roots: string[] = [];
const sourceIssueId = randomUUID();
const issueId = randomUUID();
const companyId = randomUUID();
const issue = { id: issueId, identifier: "TEST-2", title: "Child" };
const agent = { id: null, name: "Fixture", companyId };

async function git(cwd: string, ...args: string[]) {
  return (await exec("git", args, { cwd })).stdout.trim();
}

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-reuse-fallback-"));
  roots.push(root);
  await git(root, "init", "-b", "base");
  await git(root, "config", "user.name", "Fixture");
  await git(root, "config", "user.email", "fixture@example.test");
  await fs.writeFile(path.join(root, "tracked.txt"), "original\n");
  await git(root, "add", "tracked.txt");
  await git(root, "commit", "-m", "Initial fixture");
  const parent = path.join(root, "parent");
  await git(root, "worktree", "add", "-b", "parent", parent);
  const workspace = { id: randomUUID(), sourceIssueId, mode: "isolated_workspace", strategyType: "git_worktree",
    cwd: parent, providerRef: parent, projectId: null, projectWorkspaceId: null,
    repoUrl: null, baseRef: "base", branchName: "parent" };
  return { root, parent, workspace, base: { baseCwd: root, source: "project_primary" as const,
    projectId: null, workspaceId: null, repoUrl: null, repoRef: "base" } };
}

afterEach(async () => {
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

describe("unsafe inherited workspace fallback", () => {
  it.each(["staged", "unstaged", "untracked"])("isolates foreign %s changes and resumes the new workspace", async (kind) => {
    const f = await fixture();
    const file = kind === "untracked" ? "untracked.txt" : "tracked.txt";
    await fs.writeFile(path.join(f.parent, file), "parent work\n");
    if (kind === "staged") await git(f.parent, "add", file);
    const before = await git(f.parent, "status", "--porcelain", "--untracked-files=all");
    const fallback = await resolveUnsafeWorkspaceReuseFallback({ companyId, issueId, workspace: f.workspace });
    expect(fallback).toMatchObject({ reason: "cross_issue_workspace_not_clean", cleanliness: "dirty", sourceIssueId });
    expect(fallback?.warning).toContain(f.workspace.id);
    const config = isolatedWorkspaceReuseConfig({
      config: { workspaceStrategy: { type: "project_primary", branchTemplate: "shared", baseRef: "base" } },
      issueId, issueIdentifier: issue.identifier,
    });
    const child = await realizeExecutionWorkspace({ base: f.base, config, issue, agent });
    expect(child.cwd).not.toBe(f.parent);
    expect(child.branchName).toBe(`TEST-2-isolated-${issueId}`);
    expect(await git(child.cwd, "rev-parse", "HEAD")).toBe(await git(f.root, "rev-parse", "base"));
    expect(await fs.readFile(path.join(child.cwd, "tracked.txt"), "utf8")).toBe("original\n");
    await expect(fs.access(path.join(child.cwd, "untracked.txt"))).rejects.toThrow();
    expect(await git(f.parent, "status", "--porcelain", "--untracked-files=all")).toBe(before);
    expect(await fs.readFile(path.join(f.parent, file), "utf8")).toBe("parent work\n");

    // Model the new task binding. Later wakes can resume the task's own dirty files.
    const ownWorkspace = { ...f.workspace, id: randomUUID(), sourceIssueId: issueId,
      cwd: child.cwd, providerRef: child.cwd, branchName: child.branchName };
    await fs.writeFile(path.join(child.cwd, "tracked.txt"), "child work\n");
    for (let wake = 0; wake < 2; wake += 1) {
      expect(await resolveUnsafeWorkspaceReuseFallback({ companyId, issueId, workspace: ownWorkspace })).toBeNull();
      await expect(ensurePersistedExecutionWorkspaceAvailable({ base: f.base, workspace: ownWorkspace, issue, agent }))
        .resolves.toMatchObject({ cwd: child.cwd });
    }
    expect(await git(f.parent, "status", "--porcelain", "--untracked-files=all")).toBe(before);
  });

  it("keeps clean explicit sharing", async () => {
    const f = await fixture();
    expect(await resolveUnsafeWorkspaceReuseFallback({ companyId, issueId, workspace: f.workspace })).toBeNull();
    await expect(ensurePersistedExecutionWorkspaceAvailable({ base: f.base, workspace: f.workspace, issue, agent }))
      .resolves.toMatchObject({ cwd: f.parent });
  });

  it.each(["recovery", "existing_branch"])("keeps %s bound to its exact workspace", async (kind) => {
    const f = await fixture();
    await fs.writeFile(path.join(f.parent, "tracked.txt"), "parent work\n");
    expect(await resolveUnsafeWorkspaceReuseFallback({ companyId, issueId, workspace: f.workspace,
      ...(kind === "recovery" ? { recoveryExecutionWorkspaceId: f.workspace.id } : { requestedExistingBranch: "parent" }),
    })).toBeNull();
    await expect(ensurePersistedExecutionWorkspaceAvailable({ base: f.base, workspace: f.workspace, issue, agent }))
      .rejects.toMatchObject({ code: "workspace_validation_failed" });
  });

  it("keeps missing directories on the existing restore path", async () => {
    const f = await fixture();
    await fs.rm(f.parent, { recursive: true });
    expect(await resolveUnsafeWorkspaceReuseFallback({ companyId, issueId, workspace: f.workspace })).toBeNull();
  });

  it("uses isolation when foreign Git status cannot be established", async () => {
    const f = await fixture();
    await fs.rm(path.join(f.root, ".git"), { recursive: true });
    expect(await resolveUnsafeWorkspaceReuseFallback({ companyId, issueId, workspace: f.workspace }))
      .toMatchObject({ reason: "cross_issue_workspace_not_clean", cleanliness: "unknown" });
  });

  it.each([0, 1, 2, 3])("recognizes branch pins from strategy source %s", async (index) => {
    const f = await fixture();
    await fs.writeFile(path.join(f.parent, "tracked.txt"), "foreign work\n");
    const strategies: unknown[] = [null, null, null, null];
    strategies[index] = { existingBranch: "parent" };
    const branch = requestedWorkspaceReuseBranch(strategies);
    expect(branch).toBe("parent");
    expect(await resolveUnsafeWorkspaceReuseFallback({ companyId, issueId, workspace: f.workspace,
      requestedExistingBranch: branch })).toBeNull();
  });

  it("preserves an operator branch and stops isolation when an explicit branch is selected", async () => {
    const f = await fixture();
    await fs.writeFile(path.join(f.parent, "tracked.txt"), "foreign work\n");
    expect(await resolveUnsafeWorkspaceReuseFallback({ companyId, issueId, workspace: f.workspace, operatorBranch: true })).toBeNull();
    const workspace = { sourceIssueId: issueId, metadata: { workspaceReuseFallback: { reason: "cross_issue_workspace_not_clean" } } };
    expect(shouldKeepWorkspaceReuseIsolation({ issueId, workspace })).toBe(true);
    expect(shouldKeepWorkspaceReuseIsolation({ issueId, workspace, requestedExistingBranch: "chosen" })).toBe(false);
    expect(shouldKeepWorkspaceReuseIsolation({ issueId, workspace: { ...workspace, sourceIssueId } })).toBe(false);
  });

  it("refuses another company's workspace before a Git check", async () => {
    const f = await fixture();
    await expect(resolveUnsafeWorkspaceReuseFallback({ companyId, issueId,
      workspace: { ...f.workspace, companyId: randomUUID() } })).rejects.toThrow("another company");
  });

  it("removes an inherited branch pin without changing the configured hooks", () => {
    const strategy = { type: "git_worktree", existingBranch: "parent", branchTemplate: "shared",
      baseRef: "base", provisionCommand: "prepare-workspace" };
    const config = isolatedWorkspaceReuseConfig({ config: { workspaceStrategy: strategy }, issueId });
    expect(config.workspaceStrategy).toMatchObject({ type: "git_worktree", baseRef: "base", provisionCommand: "prepare-workspace" });
    expect(config.workspaceStrategy).not.toHaveProperty("existingBranch");
    expect(strategy.existingBranch).toBe("parent");
  });
});

// A workspace created on the old instance root is a linked worktree whose owner
// repository is no longer a managed source. Reuse must allocate a fresh workspace
// only when the original repository is INDEPENDENTLY VERIFIED (designer verdict,
// 2026-12-05): the worktree's recorded owner origin, the workspace repo URL and a
// project workspace row must all name the same repository.
const migrationRepoUrl = "https://example.test/org/synthiq-bot.git";

async function migrationFixture(ownerOrigin: string | null) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-migration-fallback-"));
  roots.push(root);
  await git(root, "init", "-b", "base");
  await git(root, "config", "user.name", "Fixture");
  await git(root, "config", "user.email", "fixture@example.test");
  await fs.writeFile(path.join(root, "tracked.txt"), "original\n");
  await git(root, "add", "tracked.txt");
  await git(root, "commit", "-m", "Initial fixture");
  if (ownerOrigin) await git(root, "remote", "add", "origin", ownerOrigin);
  const worktree = path.join(root, "migrated");
  await git(root, "worktree", "add", "-b", "migrated", worktree);
  const projectId = randomUUID();
  const workspace = { id: randomUUID(), sourceIssueId, mode: "isolated_workspace", strategyType: "git_worktree",
    cwd: worktree, providerRef: worktree, projectId, projectWorkspaceId: null,
    repoUrl: migrationRepoUrl, baseRef: "base", branchName: "migrated" };
  const dbRows = (rows: Array<{ repoUrl: string | null; cwd?: string | null }>) => ({
    select: () => ({ from: () => ({ where: async () => rows }) }),
  });
  return { root, worktree, workspace, dbRows };
}

describe("verified migration fallback for a foreign-root worktree", () => {
  it("isolates a verified pre-move workspace instead of failing the run", async () => {
    const f = await migrationFixture(migrationRepoUrl);
    const fallback = await resolveUnsafeWorkspaceReuseFallback({ db: f.dbRows([{ repoUrl: migrationRepoUrl }]) as never,
      companyId, issueId, workspace: f.workspace });
    expect(fallback).toMatchObject({ reason: "persisted_workspace_source_foreign_root",
      repository: migrationRepoUrl, executionWorkspaceId: f.workspace.id });
    expect(fallback?.warning).toContain(f.workspace.id);
    // The source worktree is untouched by the decision.
    expect(await git(f.worktree, "rev-parse", "HEAD")).toBe(await git(f.root, "rev-parse", "base"));
  });

  it("keeps the strict failure when the owner origin does not prove the repository", async () => {
    const f = await migrationFixture("https://example.test/org/other.git");
    expect(await resolveUnsafeWorkspaceReuseFallback({ db: f.dbRows([{ repoUrl: migrationRepoUrl }]) as never,
      companyId, issueId, workspace: f.workspace })).toBeNull();
  });

  it("keeps the strict failure when the project does not declare the repository", async () => {
    const f = await migrationFixture(migrationRepoUrl);
    expect(await resolveUnsafeWorkspaceReuseFallback({ db: f.dbRows([]) as never,
      companyId, issueId, workspace: f.workspace })).toBeNull();
    expect(await resolveUnsafeWorkspaceReuseFallback({ companyId, issueId, workspace: f.workspace })).toBeNull();
  });
});

// P1: the verified repository must be the project's only repository. With a
// second repository configured, the fresh workspace could be provisioned from
// it and the issue rebound to a repository the fallback never verified.
describe("verified migration fallback refuses an ambiguous project repository", () => {
  it("keeps the strict failure when the project declares a second repository", async () => {
    const f = await migrationFixture(migrationRepoUrl);
    const rows = [{ repoUrl: migrationRepoUrl }, { repoUrl: "https://example.test/org/other.git" }];
    expect(await resolveUnsafeWorkspaceReuseFallback({ db: f.dbRows(rows) as never,
      companyId, issueId, workspace: f.workspace })).toBeNull();
  });

  // P1 round 3: a URL-less local checkout carries its identity only by path.
  it("refuses a URL-less local checkout of another repository", async () => {
    const f = await migrationFixture(migrationRepoUrl);
    const other = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-other-checkout-"));
    roots.push(other);
    await git(other, "init", "-b", "base");
    await git(other, "remote", "add", "origin", "https://example.test/org/other.git");
    const rows = [{ repoUrl: migrationRepoUrl }, { repoUrl: null, cwd: other }];
    expect(await resolveUnsafeWorkspaceReuseFallback({ db: f.dbRows(rows) as never,
      companyId, issueId, workspace: f.workspace })).toBeNull();
  });

  it("preserves reuse when a URL-less row registers the owner path", async () => {
    const f = await migrationFixture(migrationRepoUrl);
    const rows = [{ repoUrl: migrationRepoUrl }, { repoUrl: null, cwd: f.root }];
    expect(await resolveUnsafeWorkspaceReuseFallback({ db: f.dbRows(rows) as never,
      companyId, issueId, workspace: f.workspace })).toBeNull();
  });

  it("refuses a URL row whose local checkout has another origin", async () => {
    const f = await migrationFixture(migrationRepoUrl);
    const other = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-other-checkout-"));
    roots.push(other);
    await git(other, "init", "-b", "base");
    await git(other, "remote", "add", "origin", "https://example.test/org/other.git");
    const rows = [{ repoUrl: migrationRepoUrl, cwd: other }];
    expect(await resolveUnsafeWorkspaceReuseFallback({ db: f.dbRows(rows) as never,
      companyId, issueId, workspace: f.workspace })).toBeNull();
  });

  it("refuses a URL row whose local checkout has no readable origin", async () => {
    const f = await migrationFixture(migrationRepoUrl);
    const noOrigin = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-no-origin-"));
    roots.push(noOrigin);
    await git(noOrigin, "init", "-b", "base");
    const rows = [{ repoUrl: migrationRepoUrl, cwd: noOrigin }];
    expect(await resolveUnsafeWorkspaceReuseFallback({ db: f.dbRows(rows) as never,
      companyId, issueId, workspace: f.workspace })).toBeNull();
  });

  // The old P1 (comment 4809668311): a project that registers its local source
  // outside the instance root is still managed — preserve reuse, never migrate.
  it("preserves reuse when a URL row registers the owner path", async () => {
    const f = await migrationFixture(migrationRepoUrl);
    const rows = [{ repoUrl: migrationRepoUrl, cwd: f.root }];
    expect(await resolveUnsafeWorkspaceReuseFallback({ db: f.dbRows(rows) as never,
      companyId, issueId, workspace: f.workspace })).toBeNull();
  });
});

// P2 round 3: the admin dir's `commondir` must name the owner whose origin is
// read, and an unreadable proof path must never pass as a foreign root.
describe("verified migration fallback proves the worktree registration", () => {
  it("refuses a pointer whose admin dir belongs to another repository", async () => {
    const f = await migrationFixture(migrationRepoUrl);
    const other = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-other-owner-"));
    roots.push(other);
    await git(other, "init", "-b", "base");
    const admin = path.join(f.root, ".git", "worktrees", "migrated");
    await fs.writeFile(path.join(admin, "commondir"), `${path.join(other, ".git")}\n`);
    // The corrupted pointer breaks Git status too, so the strict path isolates
    // for the unknown-cleanliness reason — never as a verified migration.
    const fallback = await resolveUnsafeWorkspaceReuseFallback({ db: f.dbRows([{ repoUrl: migrationRepoUrl }]) as never,
      companyId, issueId, workspace: f.workspace });
    expect(fallback?.reason).toBe("cross_issue_workspace_not_clean");
  });

  it("refuses a stale registration whose admin dir has no HEAD", async () => {
    const f = await migrationFixture(migrationRepoUrl);
    await fs.rm(path.join(f.root, ".git", "worktrees", "migrated", "HEAD"));
    const fallback = await resolveUnsafeWorkspaceReuseFallback({ db: f.dbRows([{ repoUrl: migrationRepoUrl }]) as never,
      companyId, issueId, workspace: f.workspace });
    expect(fallback?.reason).toBe("cross_issue_workspace_not_clean");
  });

  it("refuses an unreadable URL-less source instead of treating it as missing", async () => {
    const f = await migrationFixture(migrationRepoUrl);
    const blocked = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-blocked-"));
    roots.push(blocked);
    const unreadable = path.join(blocked, "checkout");
    await fs.mkdir(unreadable);
    await fs.chmod(blocked, 0o000);
    try {
      // Permission denied is not absence: the migration proof must refuse.
      const rows = [{ repoUrl: migrationRepoUrl }, { repoUrl: null, cwd: unreadable }];
      expect(await resolveUnsafeWorkspaceReuseFallback({ db: f.dbRows(rows) as never,
        companyId, issueId, workspace: f.workspace })).toBeNull();
    } finally {
      await fs.chmod(blocked, 0o755);
    }
  });

  it("refuses the proof when the instance root cannot be read", async () => {
    const f = await migrationFixture(migrationRepoUrl);
    const blocked = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-blocked-home-"));
    roots.push(blocked);
    const savedHome = process.env.PAPERCLIP_HOME;
    await fs.chmod(blocked, 0o000);
    process.env.PAPERCLIP_HOME = path.join(blocked, "home");
    try {
      // An unreadable instance root cannot prove containment: refusing keeps the
      // strict path, while a raw-path fallback would misclassify the owner as
      // foreign and isolate a workspace that may still be managed.
      expect(await resolveUnsafeWorkspaceReuseFallback({ db: f.dbRows([{ repoUrl: migrationRepoUrl }]) as never,
        companyId, issueId, workspace: f.workspace })).toBeNull();
    } finally {
      if (savedHome === undefined) delete process.env.PAPERCLIP_HOME;
      else process.env.PAPERCLIP_HOME = savedHome;
      await fs.chmod(blocked, 0o755);
    }
  });
});
