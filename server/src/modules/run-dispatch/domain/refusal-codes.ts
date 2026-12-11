// The pre-dispatch refusal family, shared by the dispatch gates that produce
// these codes and the stop proof that consumes them. The maps are exhaustive
// Records of the two gate unions in policy.ts, so adding a code to either union
// fails the type check until it is listed here (SYNA-5938: the stop proof
// skipped only one of these codes, so the rest parked an agent's stop forever).
import type { QueuedRunStalenessErrorCode, ScheduledRetryGateErrorCode } from "./policy.js";

const SCHEDULED_RETRY_GATE_CODES: Record<ScheduledRetryGateErrorCode, true> = {
  agent_not_invokable: true,
  heartbeat_wake_on_demand_disabled: true,
  budget_blocked: true,
  issue_not_found: true,
  issue_reassigned: true,
  issue_cancelled: true,
  issue_terminal_status: true,
  issue_not_in_progress: true,
  issue_execution_lock_changed: true,
  issue_blocked: true,
  issue_review_participant_changed: true,
  issue_paused: true,
  issue_dependencies_blocked: true,
  issue_disposition_repair_superseded: true,
  issue_waiting_for_response: true,
};
const QUEUED_RUN_STALENESS_CODES: Record<QueuedRunStalenessErrorCode, true> = {
  issue_waiting_for_response: true,
  execution_reconciliation_required: true,
  issue_dependencies_blocked: true,
  issue_not_found: true,
  issue_assignee_changed: true,
  issue_terminal_status: true,
  issue_not_in_progress: true,
  issue_execution_lock_changed: true,
  issue_blocked: true,
  issue_review_participant_changed: true,
  issue_continuation_waiting_on_review: true,
  issue_in_backlog: true,
};

export type RunDispatchRefusalCode = ScheduledRetryGateErrorCode | QueuedRunStalenessErrorCode;
const RUN_DISPATCH_REFUSAL_CODES: ReadonlySet<string> = new Set([
  ...Object.keys(SCHEDULED_RETRY_GATE_CODES),
  ...Object.keys(QUEUED_RUN_STALENESS_CODES),
]);

/** True when this error code is one of the two policy gates' pre-dispatch refusals. */
export function isRunDispatchRefusalCode(code: unknown): code is RunDispatchRefusalCode {
  return typeof code === "string" && RUN_DISPATCH_REFUSAL_CODES.has(code);
}
