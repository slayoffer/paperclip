// Barrel part: Agents, adapters, runners, skills, instructions and agent policy.
// Re-exports only; the public surface is ./index.ts (SYNA-5827).

export { agentAdapterTypeSchema, optionalAgentAdapterTypeSchema } from "../adapter-type.js";

export {
  RUNNER_GOAL_MAX_OBJECTIVE_CHARS,
  runnerGoalAvailabilitySchema,
  runnerGoalCapabilityActionSchema,
  runnerGoalStatusSchema,
  runnerGoalActionSchema,
  runnerGoalPendingActionSchema,
  runnerGoalActionRequestSchema,
  type RunnerGoalAvailability,
  type RunnerGoalCapabilityAction,
  type RunnerGoalStatus,
  type RunnerGoalAction,
  type RunnerGoalPendingAction,
  type RunnerGoalCapability,
  type RunnerGoalSnapshot,
  type RunnerGoalProjection,
  type RunnerGoalActionRequest,
  type RunnerGoalActionAccepted,
} from "../runner-goal.js";

export { ADAPTER_AUTH_MISSING_CHECK_CODE } from "../adapter-auth-check-code.js";

export {
  getAgentOrgChainHealth,
  getAgentWorkEligibility,
  isAgentAssignableToWork,
  isAgentInvokable,
  isAgentStatusAssignableToWork,
  isAgentStatusInvokable,
  type AgentEligibilityAgent,
  type AgentEligibilityLifecycleReason,
  type AgentInvalidOrgChainAncestor,
  type AgentOrgChainEntry,
  type AgentOrgChainHealth,
  type AgentOrgChainInvalidReason,
  type AgentWorkEligibility,
} from "../agent-eligibility.js";

export {
  analyzeFrontmatterBlock,
  asBoolean,
  asString,
  asStringArray,
  detectFrontmatterRoundTripIssues,
  getSkillFrontmatterUnknownKeys,
  isPlainRecord as isFrontmatterPlainRecord,
  joinFrontmatterBlock,
  parseFrontmatterFields,
  parseFrontmatterMarkdown,
  skillFrontmatterKnownKeys,
  skillFrontmatterSchema,
  splitFrontmatterBlock,
  stringifyFrontmatter,
  type FrontmatterAnalysis,
  type FrontmatterBlock,
  type FrontmatterRoundTripIssue,
  type FrontmatterRoundTripIssueKind,
  type MarkdownDoc,
} from "../frontmatter.js";

export {
  TRUST_PRESETS,
  DEFAULT_TRUST_PRESET,
  LOW_TRUST_REVIEW_PRESET,
  LOW_TRUST_REVIEW_PRESET_VERSION,
  LOW_TRUST_REVIEW_RAW_OUTPUT_DISPOSITION,
  LOW_TRUST_TOOL_CLASSES,
  type TrustPreset,
  type LowTrustToolClass,
  type LowTrustOutputPromotionTarget,
  type LowTrustBoundary,
  type LowTrustReviewPresetPolicy,
  type AssignmentAuthorizationPolicy,
  type ProtectedAgentAuthorizationPolicy,
  type TrustAuthorizationPolicy,
  type SourceTrustArtifactKind,
  type SourceTrustDisposition,
  type SourceTrustPromotionSource,
  type SourceTrustMetadata,
} from "../trust-policy.js";

export type {
  CompanySkillSourceType,
  CompanySkillTrustLevel,
  CompanySkillCompatibility,
  CompanySkillSourceBadge,
  CompanySkillSharingScope,
  CompanySkillListSort,
  CompanySkillListInclude,
  CompanySkillLastEditor,
  CompanySkillFileInventoryEntry,
  CompanySkillVersionFileInventoryEntry,
  CompanySkill,
  CompanySkillListItem,
  CompanySkillUsageAgent,
  CompanySkillDetail,
  CompanySkillListQuery,
  CompanySkillCategoryCount,
  CompanySkillVersion,
  CompanySkillVersionSummary,
  CompanySkillVersionCreateRequest,
  CompanySkillStarResult,
  CompanySkillComment,
  CompanySkillCommentCreateRequest,
  CompanySkillCommentUpdateRequest,
  CompanySkillForkRequest,
  CompanySkillOriginalSummary,
  CompanySkillForkSummary,
  CompanySkillForkReassignment,
  CompanySkillForkResult,
  CompanySkillForkPrecheckResult,
  CompanySkillRenameRequest,
  CompanySkillRenameResult,
  CompanySkillUpdateRequest,
  CompanySkillUpdateStatus,
  CompanySkillAuditSeverity,
  CompanySkillAuditVerdict,
  CompanySkillUpdateHoldReason,
  CompanySkillAuditFinding,
  CompanySkillAuditResult,
  CompanySkillInstallUpdateRequest,
  CompanySkillResetRequest,
  CompanySkillImportRequest,
  CompanySkillImportResult,
  CompanySkillProjectScanRequest,
  CompanySkillProjectBrowseRequest,
  CompanySkillProjectBrowseEntry,
  CompanySkillProjectBrowseResult,
  CompanySkillProjectScanCandidateStatus,
  CompanySkillProjectScanCandidate,
  CompanySkillProjectScanSkipped,
  CompanySkillProjectScanConflict,
  CompanySkillProjectScanResult,
  CompanySkillCreateRequest,
  CompanySkillFileDetail,
  CompanySkillFileUpdateRequest,
  CompanySkillFileDeleteRequest,
  CompanySkillFileDeleteResult,
  CompanySkillTestRunStatus,
  CompanySkillTestInput,
  CompanySkillTestInputCreateRequest,
  CompanySkillTestInputUpdateRequest,
  CompanySkillTestRunTemplate,
  CompanySkillTestRunTemplateCreateRequest,
  CompanySkillTestRunTemplateUpdateRequest,
  CompanySkillTestRunTemplateSnapshot,
  CompanySkillTestRunCostSummary,
  CompanySkillTestRun,
  CompanySkillTestRunCreateRequest,
  CompanySkillTestRunListQuery,
  CompanySkillTestRunHarnessContentUnavailableReason,
  CompanySkillTestRunHarnessContent,
  CompanySkillTestRunDetail,
  CatalogSkillKind,
  CatalogSkillFileKind,
  CatalogSkillFile,
  CatalogSkillGitHubSource,
  CatalogSkillSource,
  CatalogSkill,
  CatalogSkillListQuery,
  CatalogSkillFileDetail,
  CompanySkillInstallCatalogRequest,
  CompanySkillInstallCatalogResult,
  AgentSkillSyncMode,
  AgentSkillAssignmentMode,
  AgentSkillState,
  AgentSkillOrigin,
  AgentDesiredSkillEntry,
  AgentSkillEntry,
  AgentSkillSnapshot,
  AgentSkillSyncRequest,
  Agent,
  AgentAccessState,
  AgentChainOfCommandEntry,
  AgentDetail,
  ClearAgentErrorResponse,
  AgentPermissions,
  AgentProjectAccess,
  AgentPublicIdentity,
  AgentInstructionsBundleMode,
  AgentInstructionsFileSummary,
  AgentInstructionsFileDetail,
  AgentInstructionsBundle,
  AgentKeyCreated,
  AgentConfigRevision,
  AdapterEnvironmentCheckLevel,
  AdapterEnvironmentTestStatus,
  AdapterEnvironmentCheck,
  AdapterEnvironmentTestResult,
  AdapterAuthSignal,
  AdapterAuthSignalResponse,
  AdapterAuthSessionStatus,
  AdapterAuthSessionInternalStatus,
  AdapterAuthSessionFailure,
  AdapterAuthSessionResponse,
  AdapterAuthSessionPrompt,
  AdapterAuthSessionOwnerResponse,
  CodexAccountBindingClaim,
  StartAdapterAuthSessionRequest,
  AdapterAuthPanelMode,
  ClaudeSetupTokenSessionPrompt,
  ClaudeSetupTokenSessionResponse,
  ClaudeSetupTokenSessionOwnerResponse,
  SubmitBrowserCodeRequest,
  ClaudeSetupTokenCompletionResponse,
  SetupTokenTransportAdvisory,
  SetupTokenTransportAdvisoryCode,
} from "../types/index.js";

export {
  ADAPTER_AUTH_SESSION_STATUSES,
  ADAPTER_AUTH_SESSION_INTERNAL_STATUSES,
  ADAPTER_AUTH_PANEL_MODES,
  SETUP_TOKEN_TRANSPORT_ADVISORY_CODE,
} from "../types/index.js";

export {
  ADAPTER_AUTH_SESSION_ACTIVE_STATUSES,
  isActiveAdapterAuthSessionStatus,
  toPublicAdapterAuthSessionStatus,
  type AdapterAuthSessionActiveStatus,
} from "../adapter-auth-session.js";

export {
  adapterAuthSessionStatusSchema,
  adapterAuthSessionFailureSchema,
  adapterAuthSessionResponseSchema,
  adapterAuthSessionPromptSchema,
  adapterAuthSessionOwnerResponseSchema,
  startAdapterAuthSessionRequestSchema,
} from "../validators/adapter-auth-session.js";

export {
  inboxAgentPolicyModeSchema,
  updateInboxAgentPolicySchema,
  type UpdateInboxAgentPolicy,
} from "../validators/inbox-agent-policy.js";

export {
  INBOX_AGENT_POLICY_MODES,
  type InboxAgentPolicyMode,
  type InboxAgentPolicy,
} from "../types/inbox-agent-policy.js";

export {
  trustPresetSchema,
  lowTrustBoundarySchema,
  lowTrustReviewPresetPolicySchema,
  assignmentAuthorizationPolicySchema,
  protectedAgentAuthorizationPolicySchema,
  trustAuthorizationPolicySchema,
  type TrustPresetInput,
  type LowTrustBoundaryInput,
  type TrustAuthorizationPolicyInput,
} from "../validators/index.js";

export {
  agentSkillStateSchema,
  agentSkillSyncModeSchema,
  agentSkillAssignmentModeSchema,
  agentDesiredSkillEntrySchema,
  agentDesiredSkillSelectionSchema,
  agentSkillEntrySchema,
  agentSkillSnapshotSchema,
  agentSkillSyncSchema,
  type AgentSkillSync,
  createAgentSchema,
  agentRuntimeConfigSchema,
  builtInAgentEmptyMutationSchema,
  builtInAgentProvisionSchema,
  builtInAgentResetSchema,
  createAgentHireSchema,
  updateAgentSchema,
  agentRuntimeSettingsPatchSchema,
  type AgentRuntimeSettingsPatch,
  agentInstructionsBundleModeSchema,
  updateAgentInstructionsBundleSchema,
  upsertAgentInstructionsFileSchema,
  updateAgentInstructionsPathSchema,
  agentApiKeyScopeSchema,
  normalizeAgentApiKeyScope,
  standardAgentKeyScopeSchema,
  taskBridgeAgentKeyScopeSchema,
  skillTestAgentKeyScopeSchema,
  createAgentKeySchema,
  agentMineInboxQuerySchema,
  wakeAgentSchema,
  resetAgentSessionSchema,
  testAdapterEnvironmentSchema,
  qualifyAgentRunnerSchema,
  agentPermissionsSchema,
  updateAgentPermissionsSchema,
  addAgentProjectAccessSchema,
  type CreateAgent,
  type BuiltInAgentProvision,
  type BuiltInAgentReset,
  type CreateAgentHire,
  type UpdateAgent,
  type UpdateAgentInstructionsBundle,
  type UpsertAgentInstructionsFile,
  type UpdateAgentInstructionsPath,
  type AgentApiKeyScope,
  type TaskBridgeAgentKeyScope,
  type SkillTestAgentKeyScope,
  type CreateAgentKey,
  type AgentMineInboxQuery,
  type WakeAgent,
  type ResetAgentSession,
  type TestAdapterEnvironment,
  type UpdateAgentPermissions,
  companySkillSourceTypeSchema,
  companySkillTrustLevelSchema,
  companySkillCompatibilitySchema,
  companySkillSourceBadgeSchema,
  companySkillSharingScopeSchema,
  companySkillListSortSchema,
  companySkillFileInventoryEntrySchema,
  companySkillVersionFileInventoryEntrySchema,
  companySkillSchema,
  companySkillListItemSchema,
  companySkillUsageAgentSchema,
  companySkillListQuerySchema,
  companySkillCategoryCountSchema,
  companySkillVersionSchema,
  companySkillDetailSchema,
  companySkillVersionCreateSchema,
  companySkillStarResultSchema,
  companySkillCommentSchema,
  companySkillCommentCreateSchema,
  companySkillCommentUpdateSchema,
  companySkillForkSchema,
  companySkillRenameSchema,
  companySkillRenameResultSchema,
  companySkillUpdateSchema,
  companySkillUpdateStatusSchema,
  companySkillAuditFindingSchema,
  companySkillAuditResultSchema,
  companySkillImportSchema,
  companySkillProjectScanRequestSchema,
  companySkillProjectBrowseRequestSchema,
  companySkillProjectBrowseEntrySchema,
  companySkillProjectBrowseResultSchema,
  companySkillProjectScanSkippedSchema,
  companySkillProjectScanConflictSchema,
  companySkillProjectScanResultSchema,
  companySkillCreateSchema,
  companySkillFileDetailSchema,
  companySkillFileUpdateSchema,
  companySkillFileDeleteSchema,
  companySkillTestRunStatusSchema,
  companySkillTestInputSchema,
  companySkillTestInputCreateSchema,
  companySkillTestInputUpdateSchema,
  companySkillTestRunTemplateSchema,
  companySkillTestRunTemplateCreateSchema,
  companySkillTestRunTemplateUpdateSchema,
  companySkillTestRunTemplateSnapshotSchema,
  companySkillTestRunCostSummarySchema,
  companySkillTestRunSchema,
  companySkillTestRunCreateSchema,
  companySkillTestRunListQuerySchema,
  catalogSkillKindSchema,
  catalogSkillFileSchema,
  catalogSkillGitHubSourceSchema,
  catalogSkillSourceSchema,
  catalogSkillSchema,
  catalogSkillListQuerySchema,
  catalogSkillFileDetailSchema,
  companySkillInstallCatalogSchema,
  companySkillInstallCatalogResultSchema,
  companySkillInstallUpdateSchema,
  companySkillResetSchema,
} from "../validators/index.js";

export { normalizeAgentUrlKey, deriveAgentUrlKey, isUuidLike } from "../agent-url-key.js";

export type { AdapterRegistryEntry } from "../types/adapter-registry.js";

export {
  adapterRegistryEntrySchema,
  adapterRegistrySchema,
  type AdapterRegistryEntryParsed,
} from "../validators/adapter-registry.js";

export * from "../validators/skill-policy.js";

export * from "../agent-appearance.js";

export type {
  AgentInstructionErrorCode,
  AgentInstructionErrorDetails,
  AgentInstructionSource,
  AgentInstructionRevision,
  AgentInstructionSnapshot,
  AgentInstructionCommitReceipt,
  AgentInstructionHistory,
  AgentInstructionDiff,
} from "../types/agent.js";

export { restoreAgentInstructionSchema } from "../validators/agent.js";

export type { AgentInstructionCandidate } from "../types/agent.js";

export {
  resolveAgentInstructionCandidateSchema,
  type ResolveAgentInstructionCandidate,
} from "../validators/agent.js";

export * from "../types/skill-source.js";

export * from "../validators/skill-source.js";

export * from "../validators/agent-commentary.js";

export * from "../github-skill-repository.js";

export * from "../connection-instructions.js";

export {
  updatePrimaryAgentSchema,
  type UpdatePrimaryAgent,
  type PrimaryAgentPreference,
} from "../primary-agent.js";

export * from "../agent-avatar-upload.js";

export {
  agentHarnessType,
  agentRuntimeSettingsHarness,
  agentRunner,
  paperclipRunnerCreationLifecycle,
  paperclipRunnerProfileForHarness,
  paperclipRunnerSupportsPlatform,
  PAPERCLIP_RUNNER_MINIMUM_GLIBC_VERSION,
  type AgentRunnerChoice,
  type AgentRunner,
  type AgentRunnerAvailability,
} from "../agent-runner.js";

export {
  normalizeClaudeRunnerOptions,
  type AgentConfigurationWarning,
} from "../runner-configuration-warnings.js";

export {
  EXTERNAL_AGENT_TOOL_GUIDANCE,
  DOT_AGENT_TOOL_GUIDANCE,
  GROK_BOT_AGENT_TOOL_GUIDANCE,
} from "../external-agent-guidance.js";

export {
  AGENT_LIFECYCLE_STATES,
  type AgentLifecycleState,
  type AgentLifecycleOperation,
} from "../types/agent-lifecycle.js";

export type { AgentLifecycleRequest, AgentLifecycleResult } from "../types/agent-lifecycle.js";

export * from "../agent-observability.js";

export * from "../prompt-injection-prevention.js";

export * from "../agent-configuration.js";

export * from "../agent-interaction-permissions.js";

export * from "../mcp-skills.js";
