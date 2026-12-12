import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { agents, applyPendingMigrations, closeRegisteredClients, companies, createDb, environmentLeases, heartbeatRunEvents, heartbeatRuns, type Db } from "@paperclipai/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../../__tests__/helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "../../../__tests__/helpers/external-test-database.js";
import { agentExecutionsHaveStopped, agentExecutionStopBlocker } from "../../../services/agent-execution-stop.js";
import { recordObservedRemoteExitForRun } from "../../../services/remote-execution-termination.js";
import { legacyControllerBootId } from "../../../services/legacy-controller-lease.js";

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_AGENT_LIFECYCLE_TEST_DATABASE_URL");
const support = external ? { supported: true } : await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("remote stop proof: receipts and the liveness probe (SYNA-6309)", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: Db;
  beforeAll(async () => {
    if (external) { await applyPendingMigrations(external); db = createDb(external); }
    else { database = await startEmbeddedPostgresTestDatabase("paperclip-remote-liveness-stop-"); db = createDb(database.connectionString); }
  }, 90_000);
  afterAll(async () => { if (external) await closeRegisteredClients(external); else await database?.cleanup(); });

  async function fixture() {
    const id = randomUUID();
    const [company] = await db.insert(companies).values({ name: "Remote liveness", issuePrefix: `L${id.slice(0, 7)}` }).returning();
    const [agent] = await db.insert(agents).values({ companyId: company.id, name: "Remote agent",
      adapterType: "paperclip_runner", status: "idle", lifecycleState: "ready" }).returning();
    const [run] = await db.insert(heartbeatRuns).values({ companyId: company.id, agentId: agent.id,
      status: "cancelled", invocationSource: "on_demand", errorCode: "workspace_busy", runtimeMode: "legacy",
      executionStage: "preparing", startedAt: new Date("2000-01-01T00:00:00Z"),
      finishedAt: new Date("2000-01-01T00:00:01Z"), controllerBootId: legacyControllerBootId,
      controllerLeaseExpiresAt: new Date("2000-01-01T00:01:00Z"),
      resultJson: { executionRecovery: { kind: "workspace_wait", providerWorkStarted: false } },
    }).returning();
    return { agent, run };
  }

  async function workspaceLeaseRun(metadata: Record<string, unknown> = { driver: "ssh", workspaceRealization: {} }) {
    const { agent, run } = await fixture();
    const [lease] = await db.insert(environmentLeases).values({ companyId: run.companyId, heartbeatRunId: run.id,
      provider: "ssh", providerLeaseId: `workspace-${run.id}`, status: "released", releasedAt: new Date(0),
      metadata }).returning();
    await db.insert(heartbeatRunEvents).values({ companyId: run.companyId, agentId: agent.id, runId: run.id,
      seq: 1, eventType: "adapter.invoke" });
    return { agent, run, lease: lease! };
  }

  it("stops a run on an observed remote exit and records its receipt", async () => {
    // Part 1: the adapter saw the remote command exit (any code), so every workspace lease of
    // the run gets the bound stop receipt.
    const { agent, run, lease } = await workspaceLeaseRun();
    expect(await recordObservedRemoteExitForRun(db, run.id, 0)).toBe(1);
    // Exit 255 is the SSH client's own transport failure, never the remote command's exit.
    expect(await recordObservedRemoteExitForRun(db, run.id, 255)).toBe(0);
    const [changed] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, lease.id));
    expect(changed!.metadata?.remoteExecutionTermination).toMatchObject({ source: "observed-exit", state: "stopped" });
    expect(await agentExecutionsHaveStopped(db, [agent.id])).toBe(true);
  });

  it("stops a run when the liveness probe finds no remote process, then skips the probe", async () => {
    // Part 2: a released workspace lease with execution evidence is settled by the provider, not
    // by the journal; a passing probe writes the receipt.
    const { agent } = await workspaceLeaseRun();
    const calls: string[] = [];
    expect(await agentExecutionsHaveStopped(db, [agent.id], {
      probeRemote: async lease => { calls.push(lease.id); return { result: "stopped", resolved: "/srv/ws" }; },
    })).toBe(true);
    expect(calls).toHaveLength(1);
    // Self-healing: the receipt from the first check means the second one never probes.
    expect(await agentExecutionsHaveStopped(db, [agent.id], {
      probeRemote: async () => { throw new Error("must not probe again"); },
    })).toBe(true);
  });

  it.each(["alive", "unreadable"] as const)("keeps the stop pending when the probe reports %s", async liveness => {
    const { agent } = await workspaceLeaseRun();
    expect(await agentExecutionStopBlocker(db, [agent.id], { probeRemote: async () => ({ result: liveness, resolved: null }) }))
      .toBe("remote_stop_unconfirmed");
  });

  it("distinguishes an absent host and releases it only with a signed acceptance", async () => {
    const { agent, run, lease } = await workspaceLeaseRun({ driver: "ssh", workspaceRealization: {}, host: "gone.example", port: 22 });
    const probe = { probeRemote: async () => ({ result: "host_absent" as const, resolved: null }) };
    expect(await agentExecutionStopBlocker(db, [agent.id], probe)).toBe("remote_stop_unconfirmed:host_absent");
    const acceptance = { version: 1, leaseId: lease.id, runId: run.id, host: "gone.example",
      port: 22, evidence: "ENOTFOUND gone.example; last seen 2026-12-01", date: "2026-12-12",
      operator: "coordinator message #1" };
    // Re-read the row: the first check persisted its host_absent outcome on the lease, and the
    // acceptance is added beside that evidence, never over it.
    const [fresh] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, lease.id));
    expect(fresh!.metadata?.remoteLiveness).toMatchObject({ result: "host_absent", host: "gone.example" });
    await db.update(environmentLeases).set({ metadata: { ...fresh!.metadata, remoteStopHostAbsentAcceptance: acceptance } })
      .where(eq(environmentLeases.id, lease.id));
    // The recorded absence plus the signed acceptance settles the row with no second probe.
    expect(await agentExecutionsHaveStopped(db, [agent.id], {
      probeRemote: async () => { throw new Error("accepted row must not probe again"); },
    })).toBe(true);
  });

  it("refuses after the probe budget is spent", async () => {
    // Six runs in the class on one agent: five probes run, the sixth is refused, never passed.
    const { agent, run } = await workspaceLeaseRun();
    for (let i = 1; i < 6; i += 1) {
      const [next] = await db.insert(heartbeatRuns).values({ ...run, id: randomUUID() }).returning();
      await db.insert(environmentLeases).values({ companyId: next!.companyId, heartbeatRunId: next!.id,
        provider: "ssh", providerLeaseId: `workspace-${next!.id}`, status: "released", releasedAt: new Date(0),
        metadata: { driver: "ssh", workspaceRealization: {} } });
      await db.insert(heartbeatRunEvents).values({ companyId: next!.companyId, agentId: agent.id, runId: next!.id,
        seq: 1, eventType: "adapter.invoke" });
    }
    let probes = 0;
    expect(await agentExecutionStopBlocker(db, [agent.id], {
      probeRemote: async () => { probes += 1; return { result: "stopped", resolved: null }; },
    })).toBe("remote_stop_unconfirmed");
    expect(probes).toBe(5);
  });
});
