import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { activityLog, agents, applyPendingMigrations, closeRegisteredClients, companies, createDb, environmentLeases, heartbeatRuns, type Db } from "@paperclipai/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "../__tests__/helpers/external-test-database.js";
import { resetAgentWorkspaceLeases } from "./agent-lease-reset.js";
import { remoteTerminationReceipt } from "./remote-execution-termination.js";

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_AGENT_LIFECYCLE_TEST_DATABASE_URL");
const support = external ? { supported: true } : await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("agent lease reset (SYNA-6309 rev 5)", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: Db;
  beforeAll(async () => {
    if (external) { await applyPendingMigrations(external); db = createDb(external); }
    else { database = await startEmbeddedPostgresTestDatabase("paperclip-lease-reset-"); db = createDb(database.connectionString); }
  }, 90_000);
  afterAll(async () => { if (external) await closeRegisteredClients(external); else await database?.cleanup(); });

  async function fixture(runStatus = "cancelled") {
    const id = randomUUID();
    const [company] = await db.insert(companies).values({ name: "Lease reset", issuePrefix: `R${id.slice(0, 7)}` }).returning();
    const [agent] = await db.insert(agents).values({ companyId: company.id, name: "Reset agent",
      adapterType: "paperclip_runner", status: "idle", lifecycleState: "ready" }).returning();
    const [run] = await db.insert(heartbeatRuns).values({ companyId: company.id, agentId: agent.id,
      status: runStatus, invocationSource: "on_demand", startedAt: new Date("2000-01-01T00:00:00Z"),
      finishedAt: new Date("2000-01-01T00:00:01Z") }).returning();
    return { agent, run };
  }

  async function lease(run: { id: string; companyId: string }, overrides: Record<string, unknown> = {}) {
    const [row] = await db.insert(environmentLeases).values({ companyId: run.companyId, heartbeatRunId: run.id,
      provider: "ssh", providerLeaseId: `workspace-${randomUUID()}`, status: "released", releasedAt: new Date(0),
      metadata: { driver: "ssh", workspaceRealization: {}, host: "gone.example", port: 22, remoteCwd: "/srv/ws" },
      ...overrides }).returning();
    return row!;
  }

  it("fails without a reason and clears nothing", async () => {
    const { agent, run } = await fixture();
    const created = await lease(run);
    const outcome = await resetAgentWorkspaceLeases(db, { agentId: agent.id, reason: "   ", actor: "operator" });
    expect(outcome).toEqual({ ok: false, code: "reason_required" });
    expect(await db.select().from(environmentLeases).where(eq(environmentLeases.id, created.id))).toHaveLength(1);
  });

  it("fails without an actor", async () => {
    const { agent } = await fixture();
    const outcome = await resetAgentWorkspaceLeases(db, { agentId: agent.id, reason: "host gone", actor: "" });
    expect(outcome).toEqual({ ok: false, code: "actor_required" });
  });

  it("fails whole when a candidate is an execution lease, touching nothing", async () => {
    const { agent, run } = await fixture();
    const workspace = await lease(run);
    const execution = await lease(run, { metadata: { driver: "sandbox" } });
    const outcome = await resetAgentWorkspaceLeases(db, { agentId: agent.id, reason: "host gone", actor: "operator" });
    expect(outcome).toMatchObject({ ok: false, code: "execution_lease",
      detail: { leaseIds: expect.arrayContaining([workspace.id, execution.id]), runIds: [run.id],
        executionLeaseIds: [execution.id] } });
    const remaining = await db.select({ id: environmentLeases.id }).from(environmentLeases)
      .where(eq(environmentLeases.heartbeatRunId, run.id));
    expect(remaining.map(row => row.id).sort()).toEqual([workspace.id, execution.id].sort());
  });

  it("fails on a live workspace lease", async () => {
    const { agent, run } = await fixture();
    await lease(run, { status: "active", releasedAt: null });
    const outcome = await resetAgentWorkspaceLeases(db, { agentId: agent.id, reason: "host gone", actor: "operator" });
    expect(outcome).toMatchObject({ ok: false, code: "live_lease" });
  });

  it("writes the audit record first and clears exactly the unprovable workspace leases", async () => {
    const { agent, run } = await fixture();
    const first = await lease(run);
    const second = await lease(run);
    // A lease that already carries its bound receipt is not part of the stop-blocking set.
    const settled = await lease(run, { metadata: { driver: "ssh", workspaceRealization: {}, host: "alive.example", port: 22 } });
    const receipt = remoteTerminationReceipt(settled, { providerLeaseId: settled.providerLeaseId, state: "stopped" });
    await db.update(environmentLeases).set({ metadata: { ...settled.metadata, remoteExecutionTermination: receipt } })
      .where(eq(environmentLeases.id, settled.id));
    const outcome = await resetAgentWorkspaceLeases(db, { agentId: agent.id, reason: "hosts are gone, evidence on the issue", actor: "operator" });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.clearedLeaseIds.sort()).toEqual([first.id, second.id].sort());
    const [audit] = await db.select().from(activityLog).where(eq(activityLog.id, outcome.auditId));
    expect(audit).toMatchObject({ action: "environment_lease_reset", agentId: agent.id, actorId: "operator" });
    expect(audit!.details).toMatchObject({ reason: "hosts are gone, evidence on the issue" });
    const remaining = await db.select({ id: environmentLeases.id }).from(environmentLeases).where(eq(environmentLeases.heartbeatRunId, run.id));
    expect(remaining.map(row => row.id)).toEqual([settled.id]);
  });

  it("refuses a mid-setup SSH lease whole: provisioning may still be running there", async () => {
    // The SSH driver acquires the workspace lease before workspaceRealization is attached, so a
    // released lease with no realization cannot be proven idle; it fails the reset by name.
    const { agent, run } = await fixture();
    const early = await lease(run, { metadata: { driver: "ssh", host: "gone.example", port: 22 } });
    const settled = await lease(run);
    const outcome = await resetAgentWorkspaceLeases(db, { agentId: agent.id, reason: "host gone", actor: "operator" });
    expect(outcome).toMatchObject({ ok: false, code: "setup_lease_unproven",
      detail: { leaseIds: expect.arrayContaining([early.id, settled.id]), runIds: [run.id], setupLeaseIds: [early.id] } });
    expect(await db.select().from(environmentLeases).where(eq(environmentLeases.heartbeatRunId, run.id))).toHaveLength(2);
  });

  it("retries the whole transaction on a deadlock abort", async () => {
    const { agent, run } = await fixture();
    const created = await lease(run);
    let aborts = 2;
    const flaky = { transaction: async (fn: (tx: Db) => Promise<unknown>) => {
      // Drizzle keeps the SQLSTATE in error.cause.code, exactly as a real deadlock arrives.
      if (aborts > 0) { aborts -= 1; throw Object.assign(new Error("deadlock detected"), { cause: { code: "40P01" } }); }
      return await (db as unknown as { transaction: (cb: (tx: Db) => Promise<unknown>) => Promise<unknown> }).transaction(fn);
    } };
    const outcome = await resetAgentWorkspaceLeases(flaky as unknown as Db,
      { agentId: agent.id, reason: "host gone", actor: "operator" });
    expect(outcome.ok).toBe(true);
    if (outcome.ok) expect(outcome.clearedLeaseIds).toEqual([created.id]);
    expect(aborts).toBe(0);
  });

  it("reports no_leases for an agent that exists without run history", async () => {
    const id = randomUUID();
    const [company] = await db.insert(companies).values({ name: "Lease reset", issuePrefix: `N${id.slice(0, 7)}` }).returning();
    const [fresh] = await db.insert(agents).values({ companyId: company.id, name: "Fresh agent",
      adapterType: "paperclip_runner", status: "idle", lifecycleState: "ready" }).returning();
    const outcome = await resetAgentWorkspaceLeases(db, { agentId: fresh!.id, reason: "host gone", actor: "operator" });
    expect(outcome).toEqual({ ok: false, code: "no_leases", detail: { leaseIds: [], runIds: [] } });
  });

  it("reports no_leases when nothing is provably blocked", async () => {
    const { agent } = await fixture();
    const outcome = await resetAgentWorkspaceLeases(db, { agentId: agent.id, reason: "host gone", actor: "operator" });
    expect(outcome).toEqual({ ok: false, code: "no_leases", detail: { leaseIds: [], runIds: [] } });
  });
});
