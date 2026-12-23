import { SSH_WORKSPACE_EXCLUDES } from "./ssh-workspace-excludes.js";
import { localTaggedCacheDirectories, parseTaggedCacheDirectories, taggedCacheScanScript } from "./ssh-cache-directories.js";
import { createSshWorkspaceSyncPolicy, sshWorkspaceExcludes, type SshWorkspaceSyncPolicy } from "./ssh-workspace-policy.js";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { listProjectRepositoryStagingPaths, PROJECT_REPOSITORIES_DIR, resetLocalGitIndexToHead } from "./git-workspace-sync.js";
import type { DirectorySnapshot } from "./workspace-restore-merge.js";
import { captureDirectorySnapshot, disposeDirectorySnapshot, mergeDirectoryWithBaseline, selectDirectorySnapshot } from "./workspace-restore-merge.js";
import { scheduleSshWorkspaceOperation, timeWorkspaceStep } from "./workspace-operation-schedule.js";
import { type RuntimeProgressSink } from "./runtime-progress.js";
import { shellQuote, type SshRemoteExecutionSpec } from "./ssh-config.js";
import { runLocalGit, runSshCommand } from "./ssh-command.js";
import { clearRemoteDirectory, syncDirectoryToSsh, syncDirectoryFromSsh } from "./ssh-sync.js";
import { workspacePaths } from "./workspace-manifest.js";
import {
  readLocalGitWorkspaceSnapshot,
  exportGitWorkspaceFromSsh,
  integrateImportedGitHead,
  PROJECT_REPOSITORY_NAME_PATTERN,
  listLocalProjectRepositories,
  transportGitWorkspaceToSsh,
  excludeProjectRepositoriesOnSsh,
} from "./ssh-git.js";

export function prepareWorkspaceForSshExecution(input: Parameters<typeof prepareWorkspaceForSshExecutionInner>[0]): Promise<{ gitBacked: boolean; repositories?: string[]; excludedPaths?: string[] }> {
  return scheduleSshWorkspaceOperation(input.onProgress, "prepare", () => prepareWorkspaceForSshExecutionInner(input));
}

async function hasLocalCacheMarker(directory: string): Promise<boolean> {
  return fs.stat(path.join(directory, "CACHEDIR.TAG"))
    .then((entry) => entry.isFile())
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return false;
      throw error;
    });
}

async function prepareWorkspaceForSshExecutionInner(input: {
  spec: SshRemoteExecutionSpec;
  localDir: string;
  remoteDir?: string;
  onProgress?: RuntimeProgressSink;
  workspaceFileMode?: "all";
  workspaceExclude?: string[];
  syncPolicy?: SshWorkspaceSyncPolicy;
}): Promise<{ gitBacked: boolean; repositories?: string[]; excludedPaths?: string[] }> {
  const remoteDir = input.remoteDir ?? input.spec.remoteCwd;
  const policy = input.syncPolicy ?? createSshWorkspaceSyncPolicy();
  const excludedPaths = await listProjectRepositoryStagingPaths(input.localDir);
  const excludedResult = excludedPaths.length > 0 ? { excludedPaths } : {};
  const gitSnapshot = input.workspaceFileMode === "all" ? null : await timeWorkspaceStep(
    input.onProgress, "Git snapshot", () => readLocalGitWorkspaceSnapshot(input.localDir),
  );

  if (gitSnapshot) {
    const taggedAncestor = await hasLocalCacheMarker(input.localDir)
      || await hasLocalCacheMarker(path.join(input.localDir, PROJECT_REPOSITORIES_DIR));
    const repositories = taggedAncestor ? [] : await listLocalProjectRepositories(input.localDir);
    const exclude = await sshWorkspaceExcludes({ policy, localDir: input.localDir,
      exclude: [".paperclip-runtime", ...SSH_WORKSPACE_EXCLUDES, ...(repositories.length > 0 ? [PROJECT_REPOSITORIES_DIR] : excludedPaths)],
      onProgress: input.onProgress });
    await transportGitWorkspaceToSsh({
      spec: input.spec,
      localDir: input.localDir,
      remoteDir,
      snapshot: gitSnapshot,
      exclude,
      skippedPaths: policy.excluded.get(input.localDir),
      onProgress: input.onProgress,
      progressLabel: "workspace",
    });
    if (repositories.length > 0) {
      await excludeProjectRepositoriesOnSsh(input.spec, remoteDir);
    }
    for (const relative of repositories) {
      const localDir = path.join(input.localDir, relative);
      const snapshot = await readLocalGitWorkspaceSnapshot(localDir);
      if (!snapshot) throw new Error(`Cannot read the Git state of project repository: ${relative}`);
      const exclude = await sshWorkspaceExcludes({ policy, localDir,
        exclude: [".paperclip-runtime", ...SSH_WORKSPACE_EXCLUDES], onProgress: input.onProgress });
      await transportGitWorkspaceToSsh({
        spec: input.spec,
        localDir,
        remoteDir: path.posix.join(remoteDir, relative),
        snapshot,
        exclude,
        skippedPaths: policy.excluded.get(localDir),
        onProgress: input.onProgress,
        progressLabel: relative,
      });
    }
    return { gitBacked: true, ...(repositories.length > 0 ? { repositories } : {}), ...excludedResult };
  }

  const exclude = await sshWorkspaceExcludes({ policy, localDir: input.localDir,
    exclude: [".paperclip-runtime", ...SSH_WORKSPACE_EXCLUDES, ...excludedPaths, ...(input.workspaceFileMode === "all" ? input.workspaceExclude ?? [] : [])],
    onProgress: input.onProgress });
  await clearRemoteDirectory({
    spec: input.spec,
    remoteDir,
    preserveEntries: [".paperclip-runtime"],
  });
  await timeWorkspaceStep(input.onProgress, "Workspace sync", () => syncDirectoryToSsh({
    spec: input.spec,
    localDir: input.localDir,
    remoteDir,
    excludeTaggedCaches: true,
    exclude,
    literalExclude: policy.excluded.get(input.localDir),
    onProgress: input.onProgress,
    progressLabel: "workspace",
  }));
  return { gitBacked: false, ...excludedResult };
}

export function restoreWorkspaceFromSshExecution(input: Parameters<typeof restoreWorkspaceFromSshExecutionInner>[0]): Promise<void> {
  return scheduleSshWorkspaceOperation(input.onProgress, "restore", () => restoreWorkspaceFromSshExecutionInner(input));
}

async function restoreWorkspaceFromSshExecutionInner(input: {
  spec: SshRemoteExecutionSpec;
  localDir: string;
  remoteDir?: string;
  baselineSnapshot?: DirectorySnapshot;
  restoreGitHistory?: boolean;
  onProgress?: RuntimeProgressSink;
  repositories?: Array<{ path: string; baselineSnapshot?: DirectorySnapshot }>;
  syncPolicy?: SshWorkspaceSyncPolicy;
}): Promise<void> {
  if (input.baselineSnapshot?.exclude.includes(".")) return;
  const remoteDir = input.remoteDir ?? input.spec.remoteCwd;
  const syncPolicy = input.syncPolicy ?? createSshWorkspaceSyncPolicy();
  const repositories = input.repositories ?? [];
  for (const repository of repositories) {
    if (
      path.posix.dirname(repository.path) !== PROJECT_REPOSITORIES_DIR ||
      !PROJECT_REPOSITORY_NAME_PATTERN.test(path.posix.basename(repository.path))
    ) {
      throw new Error(`Invalid project repository path: ${repository.path}`);
    }
    if (input.baselineSnapshot && !repository.baselineSnapshot) {
      throw new Error(`Project repository has no workspace baseline: ${repository.path}`);
    }
  }
  if (
    input.baselineSnapshot &&
    repositories.length > 0 &&
    !input.baselineSnapshot.exclude.includes(PROJECT_REPOSITORIES_DIR)
  ) {
    throw new Error(`Workspace baseline must exclude ${PROJECT_REPOSITORIES_DIR} when project repositories are restored separately`);
  }
  const taggedCacheDirectories = await readWorkspaceTaggedDirectories({ ...input, remoteDir, syncPolicy });
  if (taggedCacheDirectories.includes(".")) return;
  const taggedRepositoryContainer = repositories.length > 0 && (
    await hasLocalCacheMarker(path.join(input.localDir, PROJECT_REPOSITORIES_DIR)) ||
    (await runSshCommand(input.spec,
      `if [ -f ${shellQuote(path.posix.join(remoteDir, PROJECT_REPOSITORIES_DIR, "CACHEDIR.TAG"))} ]; then printf tagged; fi`,
      { timeoutMs: 60_000, maxBuffer: 1024 },
    )).stdout === "tagged"
  );
  for (const repository of taggedRepositoryContainer ? [] : repositories) {
    await restoreWorkspaceRootFromSsh({
      spec: input.spec,
      localDir: path.join(input.localDir, repository.path),
      remoteDir: path.posix.join(remoteDir, repository.path),
      baselineSnapshot: repository.baselineSnapshot,
      restoreGitHistory: input.restoreGitHistory,
      onProgress: input.onProgress,
      progressLabel: repository.path,
      syncPolicy,
    });
  }
  await restoreWorkspaceRootFromSsh({
    spec: input.spec,
    localDir: input.localDir,
    remoteDir,
    baselineSnapshot: input.baselineSnapshot,
    restoreGitHistory: input.restoreGitHistory,
    onProgress: input.onProgress,
    progressLabel: "workspace",
    hasProjectRepositories: repositories.length > 0,
    taggedCacheDirectories,
    syncPolicy,
  });
}

async function readWorkspaceTaggedDirectories(input: {
  spec: SshRemoteExecutionSpec;
  localDir: string;
  remoteDir: string;
  baselineSnapshot?: DirectorySnapshot;
  syncPolicy: SshWorkspaceSyncPolicy;
  onProgress?: RuntimeProgressSink;
}): Promise<string[]> {
  const scanExclude = input.baselineSnapshot?.exclude ?? [".paperclip-runtime", ...SSH_WORKSPACE_EXCLUDES];
  await sshWorkspaceExcludes({ policy: input.syncPolicy, localDir: input.localDir,
    exclude: scanExclude, ignoredPaths: input.baselineSnapshot?.ignoredPaths, onProgress: input.onProgress });
  const localIgnored = [...new Set([
    ...workspacePaths(input.baselineSnapshot?.ignoredPaths ?? []),
    ...(input.syncPolicy.excluded.get(input.localDir) ?? []),
  ])];
  const localTagged = await localTaggedCacheDirectories(input.localDir, scanExclude, localIgnored);
  if (localTagged.includes(".")) return localTagged;
  const remoteIgnored = [...new Set([...localIgnored, ...localTagged])];
  await sshWorkspaceExcludes({ policy: input.syncPolicy, localDir: input.localDir,
    remote: { spec: input.spec, dir: input.remoteDir }, exclude: scanExclude,
    ignoredPaths: remoteIgnored, onProgress: input.onProgress });
  const scanIgnored = [...new Set([
    ...remoteIgnored, ...(input.syncPolicy.excluded.get(input.localDir) ?? []),
  ])];
  return [...new Set([
    ...localTagged,
    ...parseTaggedCacheDirectories((await runSshCommand(input.spec, "sh -s", {
      stdin: taggedCacheScanScript(input.remoteDir, scanExclude, scanIgnored),
      timeoutMs: 60_000, maxBuffer: 16 * 1024 * 1024,
    })).stdout, scanExclude, scanIgnored),
  ])];
}

async function restoreWorkspaceRootFromSsh(input: {
  spec: SshRemoteExecutionSpec;
  localDir: string;
  remoteDir: string;
  baselineSnapshot?: DirectorySnapshot;
  restoreGitHistory?: boolean;
  onProgress?: RuntimeProgressSink;
  progressLabel: string;
  hasProjectRepositories?: boolean;
  taggedCacheDirectories?: string[];
  syncPolicy: SshWorkspaceSyncPolicy;
}): Promise<void> {
  const remoteDir = input.remoteDir;
  if (input.baselineSnapshot?.exclude.includes(".")) return;
  const tagged = input.taggedCacheDirectories ?? await readWorkspaceTaggedDirectories(input);
  if (tagged.includes(".")) return;
  const exclude = [".paperclip-runtime", ...SSH_WORKSPACE_EXCLUDES,
    ...(input.hasProjectRepositories ? [PROJECT_REPOSITORIES_DIR] : []),
    ...(input.baselineSnapshot?.exclude ?? [])];
  // Direct Git restores need the same preflight as managed restores. Fetching
  // objects is safe, but resetting the working tree would remove excluded data.
  const gitSnapshot = input.baselineSnapshot ? null : await readLocalGitWorkspaceSnapshot(input.localDir);
  const suppliedBaseline = input.baselineSnapshot;
  const skippedPaths = [...new Set([...(input.syncPolicy.excluded.get(input.localDir) ?? []), ...tagged])];
  const filteredBaseline = suppliedBaseline && skippedPaths.length > 0 ? await selectDirectorySnapshot(suppliedBaseline, {
    omit: skippedPaths,
    exclude: [...suppliedBaseline.exclude, ...exclude], ignoredPaths: suppliedBaseline.ignoredPaths,
    additionalIgnoredPaths: skippedPaths,
  }) : null;
  const baseline = filteredBaseline ?? suppliedBaseline ?? (gitSnapshot
    ? await captureDirectorySnapshot(input.localDir, {
      exclude: [".git", ...exclude],
      ignoredPaths: skippedPaths,
    })
    : null);
  const restoreGitHistory = gitSnapshot !== null || input.restoreGitHistory;
  if (baseline) {
    const stagingDir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-ssh-sync-back-"));
    const importedRef = restoreGitHistory
      ? `refs/paperclip/ssh-sync/imported/${randomUUID()}`
      : null;
    let localStagedPatchPath: string | null = null;
    try {
      const importedHead = restoreGitHistory
        ? await exportGitWorkspaceFromSsh({
          spec: input.spec,
          remoteDir,
          localDir: input.localDir,
          importedRef: importedRef ?? undefined,
          resetLocalWorkspace: false,
          onProgress: input.onProgress,
        })
        : null;
      const localStagedPatch = importedHead
        ? await runLocalGit(input.localDir, ["diff", "--cached", "--binary", "--no-color"], {
          timeout: 60_000,
          maxBuffer: 64 * 1024 * 1024,
        }).then(result => result.stdout, () => "")
        : "";
      localStagedPatchPath = path.join(os.tmpdir(), `paperclip-ssh-staged-${randomUUID()}.patch`);
      if (localStagedPatch.trim()) await fs.writeFile(localStagedPatchPath, localStagedPatch);
      await syncDirectoryFromSsh({
        spec: input.spec,
        remoteDir,
        localDir: stagingDir,
        exclude: baseline.exclude,
        literalExclude: [...workspacePaths(baseline.ignoredPaths ?? [])],
        onProgress: input.onProgress,
        progressLabel: input.progressLabel,
      });
      await mergeDirectoryWithBaseline({
        baseline,
        sourceDir: stagingDir,
        targetDir: input.localDir,
        onProgress: input.onProgress,
        // Git history advances via integrateImportedGitHead; the working tree
        // still comes from the remote file snapshot so dirty remote edits win.
        beforeApply: importedHead
          ? async () => {
            await integrateImportedGitHead({
              localDir: input.localDir,
              importedHead,
            });
          }
          : undefined,
        // integrateImportedGitHead moves the branch with update-ref, which leaves the index
        // on the old tip. Reset it to HEAD as the sandbox restore does (#8595), then
        // reapply any local staged changes captured before the restore.
        afterApply: importedHead
          ? async () => {
            await resetLocalGitIndexToHead({ localDir: input.localDir });
            if (localStagedPatch.trim()) {
              await runLocalGit(input.localDir, ["apply", "--cached", "--binary", "--whitespace=nowarn", localStagedPatchPath!], {
                timeout: 60_000,
                maxBuffer: 1024 * 1024,
              });
            }
          }
          : undefined,
      });
    } finally {
      if (importedRef) {
        await runLocalGit(input.localDir, ["--git-dir", path.join(input.localDir, ".git"), "update-ref", "-d", importedRef], {
          timeout: 10_000,
          maxBuffer: 16 * 1024,
        }).catch(() => undefined);
      }
      await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
      if (localStagedPatchPath) await fs.rm(localStagedPatchPath, { force: true }).catch(() => undefined);
      if (filteredBaseline || !suppliedBaseline) await disposeDirectorySnapshot(baseline);
    }
    return;
  }

  await syncDirectoryFromSsh({
    spec: input.spec,
    remoteDir,
    localDir: input.localDir,
    exclude,
    literalExclude: skippedPaths,
    onProgress: input.onProgress,
    progressLabel: input.progressLabel,
  });
}
