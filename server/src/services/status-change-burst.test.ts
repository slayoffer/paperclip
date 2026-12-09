import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { activityLog, companies, createDb, issues } from "@paperclipai/db";
import {
  STATUS_BURST_HARD_LIMIT,
  STATUS_BURST_LOG_LIMIT,
  statusBurstVerdict,
  statusChangesInWindow,
} from "./status-change-burst.js";
import {
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "../__tests__/helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();

// SYNA-5911: 42 status changes by the shared board owner in 13 minutes went
// unflagged. The count must see the actor's status changes inside the window
// only — not other actions, other actors, or older rows.
describe.skipIf(!support.supported)("status change burst", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-status-burst-");
    db = createDb(tempDb.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterAll(async () => {
    await db?.$client.end();
    await tempDb?.cleanup();
  });

  it("counts only this actor's status changes inside the window", async () => {
    const [company] = await db.insert(companies).values({ name: "Burst", issuePrefix: "BST" }).returning();
    const [issue] = await db.insert(issues).values({ companyId: company.id, title: "t", status: "todo" }).returning();
    const now = new Date("2026-12-09T04:00:00Z");
    const row = (overrides: Record<string, unknown>) => ({
      companyId: company.id,
      actorType: "user",
      actorId: "board-owner",
      action: "issue.updated",
      entityType: "issue",
      entityId: issue.id,
      details: { changes: { status: { from: "in_progress", to: "todo" } } },
      createdAt: new Date(now.getTime() - 5 * 60_000),
      ...overrides,
    });
    await db.insert(activityLog).values([
      row({}),
      row({ createdAt: new Date(now.getTime() - 2 * 60_000) }),
      row({ createdAt: new Date(now.getTime() - 30 * 60_000) }), // outside the window
      row({ actorId: "someone-else" }),                          // another actor
      row({ details: { changes: { title: { from: "a", to: "b" } } } }), // not a status change
      row({ action: "issue.read_marked" }),                      // not an update
    ]);
    expect(await statusChangesInWindow(db, company.id, "user", "board-owner", 10, now)).toBe(2);
    expect(await statusChangesInWindow(db, company.id, "user", "board-owner", 60, now)).toBe(3);
    expect(await statusChangesInWindow(db, company.id, "user", "someone-else", 10, now)).toBe(1);
  });

  it("counts a comment-driven reopen, which carries its status at the top level", async () => {
    const [company] = await db.insert(companies).values({ name: "Reopen", issuePrefix: "RPN" }).returning();
    const [issue] = await db.insert(issues).values({ companyId: company.id, title: "r", status: "todo" }).returning();
    const now = new Date("2026-12-09T05:00:00Z");
    const row = (details: Record<string, unknown>) => ({
      companyId: company.id,
      actorType: "user",
      actorId: "board-owner",
      action: "issue.updated",
      entityType: "issue",
      entityId: issue.id,
      details,
      createdAt: new Date(now.getTime() - 60_000),
    });
    await db.insert(activityLog).values([
      // The measured bypass (SYNA-1866): a comment on a done issue reopens it with top-level status.
      row({ source: "comment", status: "todo", reopened: true, reopenedFrom: "done" }),
      // A comment update that changes no status must still not count.
      row({ source: "comment", identifier: "RPN-1" }),
    ]);
    expect(await statusChangesInWindow(db, company.id, "user", "board-owner", 10, now)).toBe(1);
  });

  it("gives both handlers one verdict for the same window", async () => {
    const [company] = await db.insert(companies).values({ name: "Verdict", issuePrefix: "VRD" }).returning();
    const [issue] = await db.insert(issues).values({ companyId: company.id, title: "v", status: "done" }).returning();
    const now = new Date();
    const row = () => ({
      companyId: company.id,
      actorType: "user",
      actorId: "board-owner",
      action: "issue.updated",
      entityType: "issue",
      entityId: issue.id,
      details: { status: "todo", reopened: true, source: "comment" },
      createdAt: new Date(now.getTime() - 60_000),
    });
    // Below the log limit: no marker, no refusal.
    await db.insert(activityLog).values([row()]);
    expect(await statusBurstVerdict(db, { companyId: company.id, actorType: "user", actorId: "board-owner", allow: false })).toEqual({});
    // At the hard ceiling: refused unless the caller declares the burst; the refusal names the way out.
    await db.insert(activityLog).values(Array.from({ length: STATUS_BURST_HARD_LIMIT - 1 }, () => row()));
    const refused = await statusBurstVerdict(db, { companyId: company.id, actorType: "user", actorId: "board-owner", allow: false });
    expect(refused.refuse).toContain("allowStatusBurst: true");
    const allowed = await statusBurstVerdict(db, { companyId: company.id, actorType: "user", actorId: "board-owner", allow: true });
    expect(allowed.refuse).toBeUndefined();
    expect(allowed.marker?.windowMinutes).toBe(10);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("logs before it refuses", () => {
    expect(STATUS_BURST_LOG_LIMIT).toBeLessThan(STATUS_BURST_HARD_LIMIT);
    // The measured burst (42 in 13 min) crossed the log line, not the hard ceiling:
    // a deliberate restore of that size is not refused, only recorded.
    expect(STATUS_BURST_LOG_LIMIT).toBeLessThan(42);
  });
});
