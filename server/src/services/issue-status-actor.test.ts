import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { activityLog, agents, companies, createDb, issues } from "@paperclipai/db";
import { issueService } from "./issues.js";
import {
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS, getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase,
} from "../__tests__/helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();

// SYNA-5929: a status change was attributable only through a second
// /activity call. A 41-key burst cost a forensic pass because the issue
// object carried no actor. The issue must name who last changed it.
describe.skipIf(!support.supported)("issue status attribution", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-issue-status-actor-");
    db = createDb(tempDb.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterAll(async () => {
    await db?.$client.end();
    await tempDb?.cleanup();
  });

  it("names the actor of the last change on the issue object itself", async () => {
    const [company] = await db.insert(companies).values({ name: "Attribution", issuePrefix: "ATR" }).returning();
    const [issue] = await db.insert(issues).values({
      companyId: company.id,
      title: "Judge the status move",
      status: "todo",
    }).returning();
    const service = issueService(db as never);

    // No move yet: no actor is claimed.
    const untouched = await service.getById(issue.id);
    expect(untouched?.updatedBy ?? null).toBeNull();
    expect(untouched?.lastActor ?? null).toBeNull();

    // The status path writes one activity row; the issue must expose it.
    await db.insert(activityLog).values({
      companyId: company.id,
      actorType: "user",
      actorId: "user-42",
      action: "issue.status_changed",
      entityType: "issue",
      entityId: issue.id,
      details: { changes: { status: { from: "todo", to: "in_progress" } } },
    });

    const read = await service.getById(issue.id);
    expect(read?.updatedBy).toBe("user-42");
    expect(read?.lastActor).toMatchObject({ actorType: "user", actorId: "user-42" });

    // A later move by an agent wins, and its run id rides along.
    const [agent] = await db.insert(agents).values({ companyId: company.id, name: "Mover" }).returning();
    await db.insert(activityLog).values({
      companyId: company.id,
      actorType: "agent",
      actorId: agent.id,
      agentId: agent.id,
      action: "issue.status_changed",
      entityType: "issue",
      entityId: issue.id,
      details: { changes: { status: { from: "in_progress", to: "done" } } },
    });
    // A person marking the issue read is not a change: attribution stays (codex P2).
    const [reader] = await db.insert(agents).values({ companyId: company.id, name: "Reader" }).returning();
    await db.insert(activityLog).values({
      companyId: company.id,
      actorType: "agent",
      actorId: reader.id,
      action: "issue.read_marked",
      entityType: "issue",
      entityId: issue.id,
    });
    const afterRead = await service.getById(issue.id);
    expect(afterRead?.updatedBy).toBe(agent.id);

    const again = await service.getById(issue.id);
    expect(again?.updatedBy).toBe(agent.id);
    expect(again?.lastActor).toMatchObject({ actorType: "agent", agentId: agent.id });
  });
});
