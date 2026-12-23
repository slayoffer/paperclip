import { outboxBackoff } from "./outbox-backoff.js";
import type { heartbeatService } from "./heartbeat.js";
import { and, asc, eq, sql, notInArray, isNull, lte, or } from "drizzle-orm";
import { agentWakeupRequests, interactionResolutionOutbox, issueThreadInteractions, type Db } from "@paperclipai/db";
import type { IssueThreadInteraction } from "@paperclipai/shared";
import type { IssueAssignmentWakeupDeps } from "./issue-assignment-wakeup.js";
import { logger } from "../middleware/logger.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "./delivery-work-notifications.js";
import { isRecoveryIssueTokenBudgetBlocked } from "./recovery/issue-token-budget.js";
import { readObject, readSecretProposalContinuationContext } from "../routes/interaction-continuation-context.js";

import { resumeAcceptedBinding } from "./interaction-binding-execution.js";

import type { AuthorizationActor } from "./authorization.js";

type Wakes = typeof interactionResolutionOutbox.$inferInsert.wakes;

/** Capture intents in the answer transaction. Do not dispatch before its commit. */
export async function persistInteractionResolutionWakes(
  db: Db,
  interaction: IssueThreadInteraction,
  collect: (heartbeat: IssueAssignmentWakeupDeps) => Promise<void>,
  authorizationContext?: AuthorizationActor,
) {
  const wakes: Wakes = [];
  await collect({ wakeup: async (agentId, options) => {
    wakes.push({ agentId, options: {
      ...options,
      // All deliveries use the existing durable interaction deduplication namespace.
      idempotencyKey: options.idempotencyKey ?? `interaction:${interaction.id}:assignment:${options.payload?.issueId}`,
    } });
  } });
  if (wakes.length || (interaction.status === "accepted" && readObject(interaction.payload).secretProposal)) {
    await db.insert(interactionResolutionOutbox).values({
      interactionId: interaction.id, companyId: interaction.companyId, issueId: interaction.issueId, wakes,
      authorizationContext: authorizationContext ? structuredClone(authorizationContext) : null,
    });
    // The question delivery worker also sweeps this outbox. Wake it after the answer commits.
    await notifyDeliveryWork(db, DELIVERY_QUEUES.question);
  }
}

export function interactionResolutionOutboxService(db: Db,
  heartbeat: IssueAssignmentWakeupDeps & Partial<Pick<ReturnType<typeof heartbeatService>, "wakeupForOutbox">>,
  options: { now?: () => Date } = {},
) {
  const now = options.now ?? (() => new Date());
  let cursor: string | undefined;
  let sweeping: Promise<void> | undefined;

  async function deliver(interactionId: string) {
    const [entry] = await db.select().from(interactionResolutionOutbox)
      .where(and(eq(interactionResolutionOutbox.interactionId, interactionId), isNull(interactionResolutionOutbox.deliveredAt), isNull(interactionResolutionOutbox.failedAt)));
    if (!entry || (entry.nextAttemptAt && entry.nextAttemptAt > now())) return;
    await resumeAcceptedBinding(db, entry);
    const [interaction] = await db.select().from(issueThreadInteractions).where(and(
      eq(issueThreadInteractions.id, entry.interactionId), eq(issueThreadInteractions.companyId, entry.companyId),
      eq(issueThreadInteractions.issueId, entry.issueId),
    ));
    if (!interaction) return;
    // A binding decision and its execution are separate operations. Preserve
    // the route's execution-before-continuation order for these confirmations.
    const secretProposal = readSecretProposalContinuationContext(interaction);
    if (interaction.status === "accepted" && readObject(interaction.payload).secretProposal && !secretProposal) return;
    for (const wake of entry.wakes) {
      const key = wake.options.idempotencyKey as string;
      const options = secretProposal ? { ...wake.options,
        payload: { ...readObject(wake.options.payload), secretProposal },
        contextSnapshot: { ...readObject(wake.options.contextSnapshot), secretProposal },
      } : wake.options;
      // A crash after admission can leave this outbox pending. The wake receipt
      // is authoritative. The queue's unique index also protects concurrent workers.
      const existing = () => db.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
        eq(agentWakeupRequests.companyId, entry.companyId), eq(agentWakeupRequests.agentId, wake.agentId),
        eq(agentWakeupRequests.idempotencyKey, key),
        notInArray(agentWakeupRequests.status, ["skipped", "failed", "cancelled"]),
      )).limit(1);
      if (!(await existing()).length) {
        const targetIssueId = readObject(options.payload).issueId;
        if (await isRecoveryIssueTokenBudgetBlocked(db, {
          companyId: entry.companyId,
          id: typeof targetIssueId === "string" ? targetIssueId : entry.issueId,
        })) return;
        let suppression: string | null = null;
        try {
          const opts = options as Parameters<IssueAssignmentWakeupDeps["wakeup"]>[1];
          if (heartbeat.wakeupForOutbox) {
            suppression = (await heartbeat.wakeupForOutbox(wake.agentId, opts)).suppression;
          } else await heartbeat.wakeup(wake.agentId, opts);
        } catch (error) {
          if (!(await existing()).length) throw error;
        }
        // A null return can mean suppressed admission. Keep the intent pending
        // unless the queue actually saved a durable receipt.
        if (!(await existing()).length) {
          await db.update(interactionResolutionOutbox).set({
            ...(suppression === "agent.terminated" ? { failedAt: now() } : outboxBackoff(entry.holdCount, now())),
            lastErrorCode: suppression ?? "interaction_resolution_wake_skipped",
          }).where(and(eq(interactionResolutionOutbox.interactionId, interactionId),
            isNull(interactionResolutionOutbox.deliveredAt), isNull(interactionResolutionOutbox.failedAt)));
          return;
        }
      }
    }
    await db.update(interactionResolutionOutbox).set({ deliveredAt: now(), nextAttemptAt: null })
      .where(and(eq(interactionResolutionOutbox.interactionId, interactionId), isNull(interactionResolutionOutbox.deliveredAt)));
  }

  async function sweepPage(limit: number) {
    const page = () => db.select({ interactionId: interactionResolutionOutbox.interactionId })
      .from(interactionResolutionOutbox).where(and(isNull(interactionResolutionOutbox.deliveredAt), isNull(interactionResolutionOutbox.failedAt),
        or(isNull(interactionResolutionOutbox.nextAttemptAt), lte(interactionResolutionOutbox.nextAttemptAt, now())),
        // Read the cursor timestamp inside PostgreSQL. A JavaScript Date loses
        // microseconds and can repeat the same full page forever.
        cursor ? sql`(${interactionResolutionOutbox.createdAt}, ${interactionResolutionOutbox.interactionId}) >
          (select created_at, interaction_id from interaction_resolution_outbox where interaction_id = ${cursor})` : undefined))
      .orderBy(asc(interactionResolutionOutbox.createdAt), asc(interactionResolutionOutbox.interactionId)).limit(limit);
    let entries = await page();
    if (!entries.length && cursor) { cursor = undefined; entries = await page(); }
    for (const entry of entries) {
      // Advance even when admission is suppressed or binding execution fails.
      // A later sweep wraps at the end. Pending rows retain their durable state.
      cursor = entry.interactionId;
      await deliver(entry.interactionId).catch((err) => {
        logger.warn({ err, interactionId: entry.interactionId }, "interaction continuation delivery remains pending");
      });
    }
  }
  function sweepPending(limit = 50) {
    if (!sweeping) sweeping = sweepPage(limit).finally(() => { sweeping = undefined; });
    return sweeping;
  }
  async function hasPending() {
    return (await db.select({ id: interactionResolutionOutbox.interactionId }).from(interactionResolutionOutbox)
      .where(and(isNull(interactionResolutionOutbox.deliveredAt), isNull(interactionResolutionOutbox.failedAt))).limit(1)).length > 0;
  }
  return { deliver, sweepPending, hasPending };
}
