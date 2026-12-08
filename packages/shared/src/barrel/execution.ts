// Barrel part: Execution, workspaces, runtimes, environments and heartbeat.
// Re-exports only; the public surface is ./index.ts (SYNA-5827).

export {
  nativeFinalizationResultSchema,
  nativeFinalizationResultV1Schema,
  nativeReportedWorkDispositionSchema,
  type NativeFinalizationResultInput,
} from "../validators/native-finalization.js";

export {
  NATIVE_FINALIZATION_SCHEMA,
  type NativeFinalizationResult,
  type NativeFinalizationResultV1,
  type NativeReportedWorkDisposition,
  type NativeRuntimeMode,
  type NativeRunTerminalState,
} from "../types/native-finalization.js";

export * from "../google-workspace-connectors.js";

export {
  ALL_INTERFACES_BIND_HOST,
  LOOPBACK_BIND_HOST,
  inferBindModeFromHost,
  isAllInterfacesHost,
  isLoopbackHost,
  resolveRuntimeBind,
  validateConfiguredBindMode,
} from "../network-bind.js";

export {
  REDACTED_ENVIRONMENT_CUSTOM_IMAGE_VALUE,
  redactEnvironmentCustomImageSetupSession,
  redactEnvironmentCustomImageTemplate,
  redactEnvironmentCustomImageValue,
  type EnvironmentCustomImageSetupSessionRedactionInput,
  type EnvironmentCustomImageTemplateRedactionInput,
} from "../environment-custom-images.js";

export type {
  Environment,
  EnvironmentDeleteBlastRadius,
  EnvironmentDeleteReusableLeaseHolder,
  EnvironmentDeleteBlockedReason,
  EnvironmentLease,
  EnvironmentProbeResult,
  FakeSandboxEnvironmentConfig,
  LocalEnvironmentConfig,
  PluginSandboxEnvironmentConfig,
  PluginEnvironmentConfig,
  SandboxEnvironmentConfig,
  SandboxEnvironmentProvider,
  SshEnvironmentConfig,
  ExecutionWorkspace,
  ExecutionWorkspaceSummary,
  ExecutionWorkspaceConfig,
  ExecutionWorkspaceCloseAction,
  ExecutionWorkspaceCloseActionKind,
  ExecutionWorkspaceCloseGitReadiness,
  ExecutionWorkspaceCloseLinkedIssue,
  ExecutionWorkspaceCloseReadiness,
  ExecutionWorkspaceCloseReadinessState,
  ExecutionWorkspaceDeliveryState,
  WorkspaceOverviewItem,
  WorkspaceOverviewLinkedIssue,
  WorkspaceOverviewPrimaryService,
  WorkspaceOverviewResponse,
  ProjectWorkspaceRuntimeConfig,
  WorkspaceCommandDefinition,
  WorkspaceCommandKind,
  WorkspaceRuntimeControlTarget,
  WorkspaceRuntimeService,
  WorkspaceRuntimeServiceStateMap,
  WorkspaceOperation,
  WorkspaceOperationPhase,
  WorkspaceOperationStatus,
  WorkspaceLoginHandoffTicketResponse,
  WorkspaceReadiness,
  WorkspaceReadinessProbeResult,
  WorkspaceReadinessState,
  WorkspaceSeedReadinessState,
  NormalizedWorkspaceFileAvailabilityQuery,
  WorkspaceFileAvailabilityQuery,
  WorkspaceFileAvailabilityRequest,
  WorkspaceFileAvailabilityResponse,
  WorkspaceFileAvailabilityResult,
  WorkspaceFileContent,
  WorkspaceFileContentEncoding,
  WorkspaceFileSource,
  WorkspaceFileListDirectoryItem,
  WorkspaceFileListFileItem,
  WorkspaceFileListItem,
  WorkspaceFileListMode,
  WorkspaceFileListResponse,
  WorkspaceFilePreviewKind,
  WorkspaceFileRef,
  WorkspaceFileResourceKind,
  WorkspaceFileSelector,
  WorkspaceFileWorkspaceKind,
  ResolvedWorkspaceResource,
  WorkspaceRuntimeDesiredState,
  WorkspaceRealizationRecord,
  WorkspaceRealizationRequest,
  ExecutionWorkspaceStrategyType,
  ExecutionWorkspaceMode,
  SharedWorkspaceConcurrency,
  ExecutionWorkspaceProviderType,
  ExecutionWorkspaceStatus,
  ExecutionWorkspaceStrategy,
  ProjectExecutionWorkspaceDefaultMode,
  AgentWakeupResponse,
  ChatFailedRunRetryResponse,
  AgentWakeupSkipped,
  GitWorktreeBranchAncestryVerdict,
  GitWorktreeBranchIncoherenceEvidence,
  GitWorktreeInProgressOperation,
  HeartbeatRun,
  HeartbeatRunEvent,
  HeartbeatRunStatusPhase,
  ProviderTraceDebugRequest,
  ProviderTraceDirection,
  ProviderTraceDisposition,
  ProviderTraceFieldMapping,
  ProviderTraceFieldMappingAction,
  ProviderTraceFrame,
  ProviderTraceInterpretation,
  ProviderTraceMetadata,
  ProviderTraceStatus,
  RunPresentationDecision,
  RunPresentationSource,
  AgentRuntimeState,
  AgentTaskSession,
  AgentWakeupRequest,
  InstanceSchedulerHeartbeatAgent,
} from "../types/index.js";

export {
  WORKSPACE_READINESS_STATES,
  WORKSPACE_SOURCE_VERIFICATION_REASONS,
  type WorkspaceSourceVerificationFailure,
  type WorkspaceSourceInspection,
} from "../types/index.js";

export {
  startClaudeSetupTokenSessionRequestSchema,
  adapterAuthPanelModeSchema,
  claudeSetupTokenSessionResponseSchema,
  claudeSetupTokenSessionPromptSchema,
  claudeSetupTokenSessionOwnerResponseSchema,
  setupTokenTransportAdvisorySchema,
  submitBrowserCodeRequestSchema,
  browserCodeSchema,
  isValidBrowserCode,
  BROWSER_CODE_MAX_LENGTH,
  BROWSER_CODE_DISALLOWED_CHAR,
  storedSessionIdSchema,
  claudeSetupTokenCompletionResponseSchema,
  claudeSetupTokenOverwriteSchema,
  claudeOAuthTokenStatusResponseSchema,
  type StartClaudeSetupTokenSessionRequest,
  type ClaudeSetupTokenOverwrite,
  type ClaudeOAuthTokenStatusResponse,
  type BrowserCode,
} from "../validators/claude-setup-token-session.js";

export { workspaceRuntimeControlTargetSchema } from "../validators/execution-workspace.js";

export {
  findWorkspaceCommandDefinition,
  listWorkspaceCommandDefinitions,
  listWorkspaceServiceCommandDefinitions,
  matchWorkspaceRuntimeServiceToCommand,
  scoreWorkspaceRuntimeServiceMatch,
} from "../workspace-commands.js";

export {
  getClosedIsolatedExecutionWorkspaceMessage,
  isClosedIsolatedExecutionWorkspace,
} from "../execution-workspace-guards.js";

export {
  environmentDriverSchema,
  environmentStatusSchema,
  environmentLeaseStatusSchema,
  environmentLeaseCleanupStatusSchema,
  createEnvironmentSchema,
  updateEnvironmentSchema,
  probeEnvironmentConfigSchema,
  type CreateEnvironment,
  type UpdateEnvironment,
  type ProbeEnvironmentConfig,
  reconcileExecutionWorkspaceBranchSchema,
  updateExecutionWorkspaceSchema,
  workspaceOverviewQuerySchema,
  executionWorkspaceDeliveryStateSchema,
  executionWorkspaceStatusSchema,
  executionWorkspaceCloseActionKindSchema,
  executionWorkspaceCloseActionSchema,
  executionWorkspaceCloseGitReadinessSchema,
  executionWorkspaceCloseLinkedIssueSchema,
  executionWorkspaceCloseReadinessSchema,
  executionWorkspaceCloseReadinessStateSchema,
  resolvedWorkspaceResourceSchema,
  workspaceFileContentSchema,
  workspaceFileListModeSchema,
  workspaceFileListQuerySchema,
  workspaceFilePreviewKindSchema,
  workspaceFileRefSchema,
  workspaceFileResourceKindSchema,
  workspaceFileResourceQuerySchema,
  workspaceFileSelectorSchema,
  workspaceFileWorkspaceKindSchema,
  type ReconcileExecutionWorkspaceBranch,
  type UpdateExecutionWorkspace,
  type WorkspaceOverviewQuery,
  normalizedWorkspaceFileAvailabilityQuerySchema,
  workspaceFileAvailabilityRequestSchema,
  workspaceFileAvailabilityResponseSchema,
  workspaceFileAvailabilityResultSchema,
  type WorkspaceFileAvailabilityRequestInput,
  type WorkspaceFileListQuery,
  type WorkspaceFileResourceQuery,
} from "../validators/index.js";

export {
  adapterSupportsRemoteManagedEnvironments,
  getEnvironmentCapabilities,
  environmentSupportsLoginPty,
  getAdapterEnvironmentSupport,
  isEnvironmentDriverSupportedForAdapter,
  isSandboxProviderSupportedForAdapter,
  resolveDeclaredSandboxCapabilities,
  supportedEnvironmentDriversForAdapter,
  supportedSandboxProvidersForAdapter,
} from "../environment-support.js";

export type {
  AdapterEnvironmentSupport,
  EnvironmentCapabilities,
  EnvironmentProviderCapability,
  EnvironmentSupportStatus,
} from "../environment-support.js";

export {
  environmentCustomImageTemplateKindSchema,
  environmentCustomImageTemplateStatusSchema,
  environmentCustomImageSetupSessionStatusSchema,
  environmentCustomImageSetupConnectionTypeSchema,
  environmentCustomImageSetupConnectionSummarySchema,
  environmentCustomImageTemplateSchema,
  environmentCustomImageSetupSessionSchema,
  startEnvironmentCustomImageSetupSessionSchema,
  finishEnvironmentCustomImageSetupSessionSchema,
  cancelEnvironmentCustomImageSetupSessionSchema,
  relinkEnvironmentCustomImageTemplateSchema,
  createEnvironmentCustomImageTerminalSessionTokenSchema,
  environmentCustomImageTerminalSessionTokenSchema,
  type EnvironmentCustomImageSetupConnectionSummary,
  type EnvironmentCustomImageTemplate,
  type EnvironmentCustomImageSetupSession,
  type StartEnvironmentCustomImageSetupSession,
  type FinishEnvironmentCustomImageSetupSession,
  type CancelEnvironmentCustomImageSetupSession,
  type RelinkEnvironmentCustomImageTemplate,
  type CreateEnvironmentCustomImageTerminalSessionToken,
  type EnvironmentCustomImageTerminalSessionToken,
} from "../validators/environment-custom-images.js";

// --- Runtime exposure (opt-in Tailscale HTTPS for managed branch runtimes) ---
// PAP-17049 plan, PAP-17050 threat-model verdict. Contract shared across DB,
// server, UI, runtime, and the least-privilege host broker.
export type {
  RuntimeExposureProvider,
  RuntimeExposureFailurePolicy,
  RuntimeExposureConfig,
  RuntimeExposureState,
  RuntimeExposureListenerPurpose,
  RuntimeExposureListener,
  RuntimeExposureStatus,
} from "../types/runtime-exposure.js";

export {
  runtimeExposureProviderSchema,
  runtimeExposureFailurePolicySchema,
  runtimeExposureConfigSchema,
  runtimeExposureStateSchema,
  runtimeExposureListenerPurposeSchema,
  runtimeExposureListenerSchema,
  runtimeExposureStatusSchema,
  parseRuntimeExposureConfig,
  readRuntimeExposureIntent,
  resolveDeclaredRuntimeExposureConfig,
  DEFAULT_TAILSCALE_HTTPS_EXPOSURE,
  type RuntimeExposureConfigInput,
  type RuntimeExposureIntent,
  type RuntimeExposureStatusInput,
} from "../validators/runtime-exposure.js";

export {
  RUNTIME_EXPOSURE_APP_PORT_MIN,
  RUNTIME_EXPOSURE_APP_PORT_MAX,
  RUNTIME_EXPOSURE_HMR_PORT_OFFSET,
  RUNTIME_EXPOSURE_HMR_PORT_MIN,
  RUNTIME_EXPOSURE_HMR_PORT_MAX,
  isRuntimeExposureAppPort,
  isRuntimeExposureHmrPort,
  isAllowedRuntimeExposurePort,
  deriveViteHmrPort,
  derivePaperclipViteHmrPort,
  buildRuntimeExposureUrl,
  buildRuntimeExposureHealthUrl,
} from "../runtime-exposure/ports.js";

export {
  RUNTIME_EXPOSURE_BIND_MODE,
  RUNTIME_EXPOSURE_BIND_HOST,
  commandSelectsBindMode,
  forceLoopbackBindInCommand,
  isPaperclipDevRunnerCommand,
  rewriteUrlHostToLoopback,
} from "../runtime-exposure/loopback-bind.js";

export type { ExecutionContinuationEnvelope } from "../types/execution-continuation.js";

export type {
  ExecutionAgentQueue,
  ExecutionProjection,
  ExecutionReconciliation,
  ExecutionBlocker,
  TaskInterruptionPresentation,
} from "../types/execution-projection.js";

export {
  EXECUTION_RECONCILIATION_CAUSES,
  requiresExecutionReconciliation,
} from "../types/execution-projection.js";

export * from "../types/voice-sessions.js";

export * from "../validators/voice-sessions.js";

export {
  WORKSPACE_RESTORE_FAILURE_CODES,
  hasWorkspaceRestoreFailure,
  safeWorkspaceRestorePath,
  isNativeWorkspaceExportRepairCause,
} from "../workspace-restore.js";

export { isHeartbeatRunVisibleInMine, latestFailedRunsByAgent } from "../heartbeat-inbox.js";

export * from "../types/task-workspace.js";

export * from "../validators/task-workspace.js";

export {
  prepareWorkspaceRepositorySchema,
  type PrepareWorkspaceRepository,
} from "../validators/workspace-repository.js";

export * from "../workspace-provider.js";

export {
  isValidIanaTimeZone,
  updateWorkspacePreferenceSchema,
  WORKSPACE_PREFERENCE_TIME_ZONE_MAX_LENGTH,
  type UpdateWorkspacePreference,
  type WorkspacePreference,
} from "../workspace-preferences.js";

export {
  remoteWorkspaceSourceSchema,
  remoteWorkspaceAuthoritySchema,
  remoteWorkspaceRunReferenceSchema,
  readRemoteWorkspaceAuthority,
  readRemoteWorkspaceRunReference,
  type RemoteWorkspaceSource,
  type RemoteWorkspaceAuthority,
  type RemoteWorkspaceRunReference,
} from "../remote-workspace.js";

export * from "../run-failure-cause.js";
