// Public SSH API. Implementation modules preserve the existing exports.
export { type SshConnectionConfig, type SshCommandResult, type SshRemoteExecutionSpec, type SshEnvLabSupport, type SshEnvLabFixtureState, shellQuote, parseSshRemoteExecutionSpec } from "./ssh-config.js";
export { createSshCommandManagedRuntimeRunner, runSshCommand, runSshCommandIsolated, buildSshSpawnTarget, ensureSshWorkspaceReady, fileExists, createSshAuthArgs } from "./ssh-command.js";
export { syncDirectoryToSsh, syncDirectoryFromSsh } from "./ssh-sync.js";
export { listLocalProjectRepositories } from "./ssh-git.js";
export { prepareWorkspaceForSshExecution, restoreWorkspaceFromSshExecution } from "./ssh-workspace.js";
export { getSshEnvLabSupport, buildKnownHostsEntry, readSshEnvLabFixtureState, stopSshEnvLabFixture, startSshEnvLabFixture, buildSshEnvLabFixtureConfig, readSshEnvLabFixtureStatus } from "./ssh-fixture.js";
export { type HostWorktreeLayout, resolveHostWorktreeLayout, acquireHostWorktreeLock, readHostWorktreeState, writeHostWorktreeState, inventoryHostRepo, materializeHostWorktree, exportHostWorktree, adoptHostWorktree, removeHostWorktree, HostWorktreeError } from "./ssh-host-worktree.js";
export { streamDirectoryToSsh, streamFileToSsh } from "./ssh-stream.js";
