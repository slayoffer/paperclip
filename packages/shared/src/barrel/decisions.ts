// Barrel part: Decisions, questions, attention and interaction resolution.
// Re-exports only; the public surface is ./index.ts (SYNA-5827).

export {
  decisionEffectStalenessSchema,
  decisionOptionStyleSchema,
  commentOnIssueDecisionEffectSchema,
  createIssueDecisionEffectSchema,
  updateIssueStatusDecisionEffectSchema,
  assignIssueDecisionEffectSchema,
  cancelIssueTreeDecisionEffectSchema,
  resolveBlockerDecisionEffectSchema,
  decisionEffectSchema,
  decisionInputSchema,
  decisionOptionSchema,
  decisionOptionsSchema,
  decisionInputsSchema,
  decisionSpecSchema,
  type DecisionEffectInput,
  type DecisionOptionInput,
  type DecisionInputInput,
  type DecisionSpecInput,
} from "../validators/decision.js";

export { decisionEffectTargetIssueIds } from "../types/decision.js";

export type {
  DecisionEffectStaleness,
  DecisionOptionStyle,
  DecisionInput,
  CommentOnIssueDecisionEffect,
  CreateIssueDecisionEffect,
  UpdateIssueStatusDecisionEffect,
  AssignIssueDecisionEffect,
  CancelIssueTreeDecisionEffect,
  ResolveBlockerDecisionEffect,
  DecisionEffect,
  DecisionOption,
  DecisionStatsCounts,
  DecisionChosenOptionCount,
  DecisionRuleKeyStats,
  DecisionStatsResponse,
  AttentionArchiveManifestEntry,
  AttentionArchiveTargetSnapshot,
} from "../types/decision.js";

export type {
  AttentionAudience,
  AttentionAudienceKind,
  AttentionAudienceReason,
  AttentionAlreadyClosedDetails,
  AttentionClaimableSourceKind,
  AttentionClaimResult,
  AttentionCloseInput,
  AttentionCloseMode,
  AttentionCloseResult,
  AttentionDecisionVerb,
  AttentionTransferInput,
  AttentionTransferResult,
  DecisionHistoryItem,
  DecisionHistoryOutcomeFilter,
  DecisionHistoryQuery,
  DecisionHistoryScope,
  DecisionHistoryPage,
  DecisionHistoryResultOutcome,
  DecisionHistoryAction,
  AttentionDetailImage,
  AttentionFeed,
  AttentionSummary,
  AttentionTaskIndex,
  AttentionFeedView,
  AttentionItem,
  AttentionItemDetail,
  AttentionItemDismissal,
  AttentionFeedQuery,
  AttentionPersonalView,
  AttentionProjectRef,
  AttentionQueueRef,
  AttentionResolverAudience,
  AttentionSeverity,
  AttentionSortMode,
  AttentionSourceKind,
  AttentionStale,
  AttentionStaleReason,
  AttentionHandledDetails,
  AttentionReceipt,
  AttentionRequester,
  AttentionCardKind,
  AttentionCardType,
  AttentionRequestKind,
  AttentionReceiptOutcome,
  AttentionSubject,
  AttentionSubjectKind,
  AttentionTriageAttribution,
  AttentionViewCounts,
  AttentionWorkspaceRef,
} from "../types/attention.js";

export {
  ATTENTION_CLAIMABLE_SOURCE_KINDS,
  attentionCardKind,
  attentionCardType,
  ATTENTION_CLOSE_MODES,
  ATTENTION_PERSONAL_VIEWS,
  ATTENTION_RECEIPT_DAYS,
  ATTENTION_RECEIPT_OUTCOMES,
  ATTENTION_SOURCE_KINDS,
  DECISION_HISTORY_OUTCOME_FILTERS,
  DECISION_HISTORY_SCOPES,
} from "../types/attention.js";

export { questionSetToAskUserQuestionsPayload } from "../question-set.js";

export type {
  DecisionQueue,
  DecisionQueueItem,
  DecisionQueueSeedRule,
  DecisionQueueSeedRuleSignal,
  DecisionTriage,
  DecisionTriageDecideBy,
} from "../types/decision-queue.js";

export {
  decisionAttentionSourceKindSchema,
  decisionQueueKeySchema,
  createDecisionQueueSchema,
  updateDecisionQueueSchema,
  addDecisionQueueItemSchema,
  removeDecisionQueueItemSchema,
  decisionTriageDecideBySchema,
  updateDecisionTriageSchema,
  updateDecisionRetentionSchema,
  createDecisionArchiveProposalSchema,
  type CreateDecisionQueueInput,
  type UpdateDecisionQueueInput,
  type AddDecisionQueueItemInput,
  type RemoveDecisionQueueItemInput,
  type UpdateDecisionTriageInput,
  type UpdateDecisionRetentionInput,
  type CreateDecisionArchiveProposalInput,
} from "../validators/decision-queue.js";

export type {
  DecisionTrainingExample,
  DecisionTrainingNotesHistoryEntry,
  DecisionTrainingPreview,
  DecisionTrainingRetentionPolicy,
  DecisionTrainingSnapshotV1,
  DecisionTrainingSourceKind,
} from "../types/decision-training.js";

export { DECISION_TRAINING_RETENTION_POLICY } from "../types/decision-training.js";

export type { Approval, ApprovalComment } from "../types/index.js";

export {
  createApprovalSchema,
  resolveApprovalSchema,
  requestApprovalRevisionSchema,
  cancelApprovalSchema,
  resubmitApprovalSchema,
  addApprovalCommentSchema,
  type CreateApproval,
  type ResolveApproval,
  type RequestApprovalRevision,
  type CancelApproval,
  type ResubmitApproval,
  type AddApprovalComment,
  attentionCloseSchema,
  attentionTransferSchema,
  type AttentionClose,
  type AttentionTransfer,
} from "../validators/index.js";

export * from "../attention-audience.js";

export * from "../decision-models.js";
