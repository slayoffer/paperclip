/**
 * Statuses in which a heartbeat run can make no further progress.
 *
 * Kept out of `issues.ts` so dependency-readiness checks can share the same set
 * without importing the largest service module in the server (SYNA-5897).
 */
export const TERMINAL_HEARTBEAT_RUN_STATUSES = new Set([
  "succeeded",
  "interrupted",
  "failed",
  "cancelled",
  "timed_out",
]);
