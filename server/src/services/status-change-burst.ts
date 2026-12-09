/**
 * SYNA-5911: one actor changing many issue statuses in a short window is a burst.
 * The measured case: 42 `in_progress -> todo` writes in 13 minutes, all as the
 * shared board owner, with nothing that would have stopped or flagged them.
 *
 * The board route logs every burst and refuses above a hard ceiling unless the
 * caller declares the move (`allowStatusBurst`). The query reads the same
 * activity rows the board already writes; `details->'changes'->'status'` is how
 * an issue update records a status change.
 */
import { and, eq, gt, sql } from "drizzle-orm";
import { activityLog, type Db } from "@paperclipai/db";

export const STATUS_BURST_WINDOW_MINUTES = 10;
/** From here the write is recorded with a statusBurst marker. */
export const STATUS_BURST_LOG_LIMIT = 20;
/** From here the route refuses unless the caller sets allowStatusBurst. */
export const STATUS_BURST_HARD_LIMIT = 60;

export type StatusBurstVerdict = {
  /** Set when the actor is at the hard ceiling and did not declare the burst. */
  refuse?: string;
  /** Set from the log limit up, so the caller records the marker on its activity row. */
  marker?: { count: number; windowMinutes: number };
};

/**
 * The one verdict both handlers share (SYNA-1866): the PATCH route and the comments route each
 * move an issue to `todo` through a different path, so the ceiling must be asked once, with the
 * EFFECTIVE planned status, from whichever handler is about to write.
 */
export async function statusBurstVerdict(
  db: Db,
  opts: {
    companyId: string;
    actorType: string;
    actorId: string;
    allow: boolean;
    windowMinutes?: number;
  },
): Promise<StatusBurstVerdict> {
  const windowMinutes = opts.windowMinutes ?? STATUS_BURST_WINDOW_MINUTES;
  const prior =
    (await statusChangesInWindow(db, opts.companyId, opts.actorType, opts.actorId, windowMinutes)) + 1;
  if (prior >= STATUS_BURST_HARD_LIMIT && !opts.allow) {
    return {
      refuse:
        `Status burst: ${prior} status changes by this actor in ` +
        `${windowMinutes} minutes. Resend with allowStatusBurst: true ` +
        `when this is deliberate.`,
    };
  }
  if (prior >= STATUS_BURST_LOG_LIMIT) {
    return { marker: { count: prior, windowMinutes } };
  }
  return {};
}

export async function statusChangesInWindow(
  db: Db,
  companyId: string,
  actorType: string,
  actorId: string,
  windowMinutes = STATUS_BURST_WINDOW_MINUTES,
  now = new Date(),
): Promise<number> {
  const since = new Date(now.getTime() - windowMinutes * 60_000);
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(activityLog)
    .where(
      and(
        eq(activityLog.companyId, companyId),
        eq(activityLog.actorType, actorType as never),
        eq(activityLog.actorId, actorId),
        eq(activityLog.action, "issue.updated"),
        gt(activityLog.createdAt, since),
        // A comment that lands on a done issue reopens it with the status at the TOP level of the
        // details (`{source:"comment", status:"todo", reopened:true}`), not under `changes` — that
        // shape bypassed this guard (SYNA-1866, measured 2026-12-09: a post-then-delete comment
        // reopened the key minutes after it was closed). Both shapes are status changes.
        sql`(${activityLog.details}->'changes'->'status' is not null
             or (${activityLog.details}->>'reopened' = 'true' and ${activityLog.details}->>'status' is not null))`,
      ),
    );
  return row?.count ?? 0;
}
