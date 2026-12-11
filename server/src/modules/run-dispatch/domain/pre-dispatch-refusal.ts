// The pre-dispatch refusal marker, written by the dispatch gates themselves in the same
// transaction as the cancellation that refuses a run before any adapter is invoked.
//
// Five review rounds on the stop proof showed that no reader of the run row can infer
// "pre-dispatch" (SYNA-5938): budgetDispatch.handedOffAt can be absent before the gate writes
// it, and an ownership rollback can leave the admission record on a run whose adapter already
// ran. The gates therefore assert the fact where they know it, and the stop proof only reads
// this marker (plus the original legacy_disposition_repair_suppressed code for rows written
// before the marker existed).

export const PRE_DISPATCH_REFUSAL_VERSION = 1;

export type PreDispatchRefusalGate = "queued_staleness" | "scheduled_retry";

export type PreDispatchRefusal = {
  version: typeof PRE_DISPATCH_REFUSAL_VERSION;
  code: string;
  gate: PreDispatchRefusalGate;
  at: string;
};

/** The resultJson fragment a cancelling gate merges into the run row in its own transaction. */
export function preDispatchRefusalMarker(input: {
  code: string;
  gate: PreDispatchRefusalGate;
  at: Date;
}): { preDispatchRefusal: PreDispatchRefusal } {
  return {
    preDispatchRefusal: {
      version: PRE_DISPATCH_REFUSAL_VERSION,
      code: input.code,
      gate: input.gate,
      at: input.at.toISOString(),
    },
  };
}

/** Read the marker from a run's resultJson. A malformed marker is treated as absent. */
export function readPreDispatchRefusal(resultJson: unknown): PreDispatchRefusal | null {
  const record = (resultJson as Record<string, unknown> | null | undefined)?.preDispatchRefusal;
  if (!record || typeof record !== "object") return null;
  const marker = record as Record<string, unknown>;
  if (marker.version !== PRE_DISPATCH_REFUSAL_VERSION || typeof marker.code !== "string") return null;
  return marker as unknown as PreDispatchRefusal;
}
