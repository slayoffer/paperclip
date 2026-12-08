import { randomUUID } from "node:crypto";
import request from "supertest";
import { expect, it } from "vitest";
import { issues } from "@paperclipai/db";
import { issueRoutes } from "../routes/issues.js";
import {
  describeEmbeddedPostgres,
  resetCompanyIssueFixtures,
  routeApp,
  seedCompanyWithBoardAccess,
  useEmbeddedPostgres,
} from "./helpers/route-test-harness.js";

describeEmbeddedPostgres("issue count filters", () => {
  const ctx = useEmbeddedPostgres("paperclip-issue-count-filters-", {
    resetEach: resetCompanyIssueFixtures,
  });

  async function seed() {
    const company = await seedCompanyWithBoardAccess(ctx.db, "Count filters");
    const { companyId } = company;
    await ctx.db.insert(issues).values([
      { id: randomUUID(), companyId, title: "Todo one", status: "todo", priority: "medium" },
      { id: randomUUID(), companyId, title: "Todo two", status: "todo", priority: "medium" },
      { id: randomUUID(), companyId, title: "Blocked", status: "blocked", priority: "medium" },
      { id: randomUUID(), companyId, title: "Done", status: "done", priority: "medium" },
    ]);
    return company;
  }

  type Seeded = Awaited<ReturnType<typeof seed>>;

  function count(seeded: Seeded, query: Record<string, string>) {
    return request(routeApp(ctx.db, seeded.actor, issueRoutes))
      .get(`/api/companies/${seeded.companyId}/issues/count`)
      .query(query);
  }

  it("counts the whole company without an attention filter", async () => {
    const seeded = await seed();
    const res = await count(seeded, {}).expect(200);
    expect(res.body).toEqual({ count: 4 });
  });

  it("counts one status without an attention filter", async () => {
    const seeded = await seed();
    const res = await count(seeded, { status: "todo" }).expect(200);
    expect(res.body).toEqual({ count: 2 });
  });

  it("counts a displayStatus subset without an attention filter", async () => {
    const seeded = await seed();
    const res = await count(seeded, { displayStatus: "todo" }).expect(200);
    expect(res.body).toEqual({ count: 2 });
  });

  it("rejects an attention value other than blocked", async () => {
    const seeded = await seed();
    const res = await count(seeded, { attention: "all" }).expect(400);
    expect(res.body).toEqual({ error: "attention must be 'blocked' when provided" });
  });

  it("keeps the blocked attention count working", async () => {
    const seeded = await seed();
    const res = await count(seeded, { attention: "blocked" }).expect(200);
    expect(res.body).toEqual({ count: 1 });
  });
});
