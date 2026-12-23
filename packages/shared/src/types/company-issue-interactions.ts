import type { IssueThreadInteraction, SuggestTasksPayload, AskUserQuestionsPayload, RequestConfirmationPayload, RequestCheckboxConfirmationPayload, RequestItemVerdictsPayload, ConnectionIntentPayload, SuggestTasksResult, AskUserQuestionsResult, RequestConfirmationResult, RequestCheckboxConfirmationResult, RequestItemVerdictsResult, ConnectionIntentResult } from "./issue.js";
import type { SuggestRoutinePayload, SuggestRoutineResult } from "../routine-suggestions.js";
import type { ProposeResponsibilityBarPayload, ProposeResponsibilityBarResult } from "../responsibility-bars.js";
import type { ProposeAutomationPayload, ProposeAutomationResult } from "../responsibility-automation.js";
import type { ProposeDashboardChangesPayload, ProposeDashboardChangesResult } from "../responsibility-dashboard.js";

export type CompanyIssueThreadInteraction = IssueThreadInteraction & {
  issueIdentifier: string | null;
};

export interface CompanyIssueThreadInteractionPage {
  items: CompanyIssueThreadInteraction[];
  nextCursor: string | null;
}


export type IssueThreadInteractionPayload =
  | SuggestTasksPayload
  | AskUserQuestionsPayload
  | RequestConfirmationPayload
  | RequestCheckboxConfirmationPayload
  | RequestItemVerdictsPayload
  | ConnectionIntentPayload
  | SuggestRoutinePayload
  | ProposeResponsibilityBarPayload
  | ProposeAutomationPayload
  | ProposeDashboardChangesPayload;

export type IssueThreadInteractionResult =
  | SuggestTasksResult
  | AskUserQuestionsResult
  | RequestConfirmationResult
  | RequestCheckboxConfirmationResult
  | RequestItemVerdictsResult
  | ConnectionIntentResult
  | SuggestRoutineResult
  | ProposeResponsibilityBarResult
  | ProposeAutomationResult
  | ProposeDashboardChangesResult;
