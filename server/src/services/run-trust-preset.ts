import { and, eq, sql } from "drizzle-orm";
import { canonicalJson } from "./canonical-json.js";
import { heartbeatRuns, type Db } from "@paperclipai/db";
import { conflict } from "../errors.js";
import { withHumanDirectedWork } from "./human-directed-work.js";
import {
  resolveCoreTrustPreset,
  type ResolveCoreTrustPresetInput,
} from "./trust-preset-resolver.js";

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** Retain dispatch's effective boundary before exposing any execution capability. */
export async function resolveAndRetainRunTrustPreset(
  db: Db,
  input: Omit<ResolveCoreTrustPresetInput, "run"> & {
    agentId: string;
    runId: string;
  },
) {
  return db.transaction(async (tx) => {
    const scope = and(
      eq(heartbeatRuns.id, input.runId),
      eq(heartbeatRuns.companyId, input.companyId),
      eq(heartbeatRuns.agentId, input.agentId),
      eq(heartbeatRuns.status, "running"),
    );
    const [run] = await tx
      .select({ contextSnapshot: heartbeatRuns.contextSnapshot })
      .from(heartbeatRuns)
      .where(scope)
      .for("update");
    if (!run) throw conflict("Cannot retain policy for an inactive execution");

    // Use the durable run policy, not a caller's possibly stale launch snapshot.
    // Resuming or editing a live policy may tighten this boundary, never erase it.
    const existingPolicy = run.contextSnapshot?.executionPolicy;
    const trustPreset = resolveCoreTrustPreset({
      ...input,
      run: { companyId: input.companyId, executionPolicy: existingPolicy },
    });
    if (trustPreset.kind !== "low_trust_review") {
      return { trustPreset, executionPolicy: existingPolicy };
    }

    const executionPolicy = {
      ...asRecord(existingPolicy),
      trustPreset: trustPreset.preset,
      authorizationPolicy: {
        ...asRecord(asRecord(existingPolicy).authorizationPolicy),
        trustPreset: trustPreset.preset,
        trustBoundary: trustPreset.boundary,
      },
    };
    // SYNA-5712: rewriting the whole snapshot (and its expression indexes) is only justified by a real change.
    // The retained policy is usually identical to the stored one, so compare first and skip the write.
    // Order-independent comparison: jsonb ignores key order, and a driver-parsed value and a constructed one can
    // differ in prototype, so neither JSON.stringify nor isDeepStrictEqual answers "same value" reliably.
    if (canonicalJson(existingPolicy) !== canonicalJson(executionPolicy)) {
      await tx
        .update(heartbeatRuns)
        .set({
          contextSnapshot: sql`jsonb_set(coalesce(${heartbeatRuns.contextSnapshot}, '{}'::jsonb), '{executionPolicy}', ${JSON.stringify(executionPolicy)}::jsonb, true)`,
          updatedAt: new Date(),
        })
        .where(scope);
    }
    return { trustPreset: await withHumanDirectedWork(tx, trustPreset, {
      companyId: input.companyId, agentId: input.agentId,
      runId: input.runId,
    }), executionPolicy };
  });
}
