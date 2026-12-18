import { createHash } from "node:crypto";
import type { Request, Response, Router } from "express";
import { z } from "zod";
import type { issueThreadInteractionService } from "../services/issue-thread-interactions.js";

type InteractionService = ReturnType<typeof issueThreadInteractionService>;
type IssueScope = {
  id: string;
  companyId: string;
  status: string;
  executionWorkspaceId?: string | null;
};

export interface InteractionChangeToken {
  issueStatus: string;
  rows: number;
  revisions: string | null;
  workspace: Array<{ run: string; finalized: boolean }> | null;
  // A row whose body is projected at read time (tool-action result, secret-proposal
  // timestamps) can differ while its revision does not: such a page keeps the
  // body-hash middleware etag and never uses the aggregate one.
  bodyProjection: boolean;
}

// A cheap change token for one issue's interaction page: the row count, a digest
// of every row's opaque revision, the issue status (a terminal issue projects
// pending rows as expired), and the workspace-finalization state behind every
// pending acceptance blocker. Derived without hydrating any row.
export function interactionChangeEtag(token: InteractionChangeToken): string {
  const digest = createHash("sha256")
    .update(JSON.stringify(token))
    .digest("hex")
    .slice(0, 32);
  return `"${digest}"`;
}

// The same token, built from the hydrated rows a response actually contains, so
// the ETag sent with a body always describes that body (the aggregate scan can
// race a write; the rows cannot).
export function interactionTokenFromInteractions(
  interactions: Array<{
    id: string;
    kind: string;
    status: string;
    sourceRunId?: string | null;
    acceptanceBlocker?: string | null;
    payload?: unknown;
    revision?: string;
  }>,
  issueStatus: string,
  executionWorkspaceId: string | null,
): InteractionChangeToken {
  const projected = interactions.some((interaction) => {
    if (interaction.kind !== "request_confirmation") return false;
    const payload = interaction.payload as { toolAction?: unknown; secretProposal?: unknown } | null | undefined;
    return Boolean(payload?.toolAction) || Boolean(payload?.secretProposal);
  });
  if (projected) {
    // No stable token exists; do not spend the hash.
    return { issueStatus, rows: interactions.length, revisions: null, workspace: null, bodyProjection: true };
  }
  const revisions = createHash("md5")
    .update(
      [...interactions]
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .map((interaction) => `${interaction.id}:${interaction.revision ?? ""}`)
        .join(","),
    )
    .digest("hex");
  // Mirror the aggregate scan exactly: dedupe by run, and no workspace entry when
  // the issue has no execution workspace (the projection cannot apply there).
  const guardedRuns = new Map<string, boolean>();
  if (executionWorkspaceId) {
    for (const interaction of interactions) {
      if (
        interaction.status !== "pending"
        || !interaction.sourceRunId
        || (interaction.kind !== "request_confirmation"
          && interaction.kind !== "request_checkbox_confirmation")
      ) continue;
      const finalized = interaction.acceptanceBlocker !== "workspace_sync_pending";
      guardedRuns.set(interaction.sourceRunId, (guardedRuns.get(interaction.sourceRunId) ?? true) && finalized);
    }
  }
  const workspace = [...guardedRuns.entries()]
    .map(([run, finalized]) => ({ run, finalized }))
    .sort((a, b) => (a.run < b.run ? -1 : a.run > b.run ? 1 : 0));
  return {
    issueStatus,
    rows: interactions.length,
    revisions,
    workspace: workspace.length > 0 ? workspace : null,
    bodyProjection: false,
  };
}

export function matchesIfNoneMatch(
  header: string | string[] | undefined,
  etag: string,
): boolean {
  const raw = Array.isArray(header) ? header.join(",") : header;
  if (!raw) return false;
  return raw.split(",").some((candidate) => {
    const value = candidate.trim();
    return value === "*" || value === etag || value === `W/${etag}`;
  });
}

const interactionReadQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).optional(),
    status: z.string().max(64).optional(),
  })
  .strict();

/** Use the issue route's access checks before reading saved evidence. */
export function registerIssueInteractionReads<Issue extends IssueScope>(
  router: Router,
  context: {
    getIssue: (req: Request, res: Response) => Promise<Issue | null>;
    authorize: (req: Request, res: Response, issue: Issue) => Promise<boolean>;
    service: Pick<InteractionService, "listForIssue" | "getForIssue" | "changeTokenForIssue">;
  },
) {
  router.get("/issues/:id/interactions", async (req, res) => {
    const issue = await context.getIssue(req, res);
    if (!issue || !(await context.authorize(req, res, issue))) return;
    const query = interactionReadQuerySchema.safeParse(req.query);
    if (!query.success) {
      res.status(400).json({ error: "Invalid interaction filters" });
      return;
    }
    const ifNoneMatch = req.headers["if-none-match"];
    const filtered = query.data.status !== undefined || query.data.limit !== undefined;
    // Cheap conditional re-read (SYNA-5906), unfiltered only: one aggregate over
    // the issue's rows decides whether the page changed, so an unchanged re-read
    // never hydrates or serialises it. A plain read pays no extra query.
    let finalizedByRun: Map<string, boolean> | undefined;
    if (ifNoneMatch !== undefined && !filtered) {
      const token = await context.service.changeTokenForIssue({
        id: issue.id,
        companyId: issue.companyId,
        status: issue.status,
        executionWorkspaceId: issue.executionWorkspaceId ?? null,
      });
      finalizedByRun = token.workspace
        ? new Map(token.workspace.map((entry) => [entry.run, entry.finalized]))
        : undefined;
      // A body projected at read time (tool-action result, secret-proposal
      // timestamps) never uses the aggregate token (the body-hash etag stays
      // authoritative). Headers are set only when the 304 is actually sent.
      if (!token.bodyProjection && matchesIfNoneMatch(ifNoneMatch, interactionChangeEtag(token))) {
        res.setHeader("ETag", interactionChangeEtag(token));
        res.setHeader("Cache-Control", "private, no-cache");
        res.status(304).end();
        return;
      }
    }
    let interactions = finalizedByRun
      ? await context.service.listForIssue(issue.id, finalizedByRun)
      : await context.service.listForIssue(issue.id);
    interactions = interactions.filter((card) => card.companyId === issue.companyId && card.issueId === issue.id);
    if (query.data.status) {
      interactions = interactions.filter((interaction) => interaction.status === query.data.status);
    }
    if (query.data.limit) {
      interactions = interactions.slice(0, query.data.limit);
    }
    // Derive the response ETag from the rows actually returned, so the token
    // always describes this body. A page holding a read-time projection sets no
    // route ETag and keeps the middleware body-hash etag instead.
    const responseToken = interactionTokenFromInteractions(
      interactions, issue.status, issue.executionWorkspaceId ?? null,
    );
    if (!responseToken.bodyProjection) {
      res.setHeader("ETag", interactionChangeEtag(responseToken));
      res.setHeader("Cache-Control", "private, no-cache");
    }
    res.json(interactions);
  });

  router.get("/issues/:id/interactions/:interactionId", async (req, res) => {
    const issue = await context.getIssue(req, res);
    if (!issue || !(await context.authorize(req, res, issue))) return;
    res.json(await context.service.getForIssue(issue, req.params.interactionId as string));
  });
}
