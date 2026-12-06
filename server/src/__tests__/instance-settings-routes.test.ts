import { DEFAULT_JSON_BODY_LIMIT } from "../http/body-limits.js";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hoistModuleGraph } from "./helpers/hoist-module-graph.js";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.js";

const mockAssertAgentsReadyForEnvironmentChange = vi.hoisted(() => vi.fn(async () => {}));
const mockInstanceSettingsService = vi.hoisted(() => ({
  get: vi.fn(),
  getGeneral: vi.fn(),
  getExperimental: vi.fn(),
  update: vi.fn(),
  updateGeneral: vi.fn(),
  updateExperimental: vi.fn(),
  listCompanyIds: vi.fn(),
}));
const mockHeartbeatService = vi.hoisted(() => ({
  computeTaskDrain: vi.fn(),
  applyTaskDrain: vi.fn(),
  stopTaskDrain: vi.fn(),
  getTaskDrainStatus: vi.fn(),
  prepareIdleWarmNativeSessionsForSleep: vi.fn(),
  readUpgradeReadiness: vi.fn(),
  resumeQueuedRunsAfterDrain: vi.fn(),
  // The route reads process-local idle state through this method.
  getLocalTaskDrainStatus: vi.fn(),
}));
const mockTaskDrain = vi.hoisted(() => ({ acquire: vi.fn(), release: vi.fn() }));
const mockEnvironmentService = vi.hoisted(() => ({
  getById: vi.fn(),
  findManagedSandboxEnvironment: vi.fn(),
  update: vi.fn(),
}));
const mockCompanyService = vi.hoisted(() => ({
  getById: vi.fn(),
  update: vi.fn(),
}));
const mockLogActivity = vi.hoisted(() => vi.fn());
const mockPublishActivity = vi.hoisted(() => vi.fn());
const mockReadIdleSleepSafety = vi.hoisted(() => vi.fn());

function registerModuleMocks() {
  vi.doMock("../services/idle-sleep-safety.js", () => ({ readIdleSleepSafety: mockReadIdleSleepSafety }));
  vi.doMock("../services/task-drain.js", () => ({ taskDrainService: () => mockTaskDrain }));
  vi.doMock("../services/index.js", () => ({
    companyService: () => mockCompanyService,
    heartbeatService: () => mockHeartbeatService,
    instanceSettingsService: () => mockInstanceSettingsService,
    logActivity: mockLogActivity,
    publishActivity: mockPublishActivity,
  }));
  vi.doMock("../services/environments.js", () => ({
    environmentService: () => mockEnvironmentService,
  }));
  vi.doMock("../services/plugin-environment-driver.js", async (importOriginal) => ({
    ...await importOriginal<typeof import("../services/plugin-environment-driver.js")>(),
    assertAgentsReadyForEnvironmentChange: mockAssertAgentsReadyForEnvironmentChange,
  }));
}

// Identity object the mocked db.transaction hands to writers; tests assert
// both the marker clear and the settings update receive THIS same tx.
const TX_SENTINEL = { __tx: true };
// Runs the callback with a sentinel tx and propagates throws, so a failing
// write inside rejects the whole request exactly like a real transaction
// rollback. This is the default mockDb.transaction implementation; a test
// that installs its own mockImplementation loses this default, so
// beforeEach below reinstalls it before every test.
function defaultTransactionImplementation(fn: (tx: unknown) => Promise<unknown>) {
  return fn(TX_SENTINEL);
}
// Module-scoped (not rebuilt per createApp call) so a test can assert how
// many times a request opened a transaction — the task-drain audit writes
// for every company must share ONE transaction, not one each.
// Rows the lifecycle read-back's plain `db.select().from(companies)` sees;
// tests assign per case.
let mockCompanyRows: Array<{ id: string; status: string }> = [];
const mockDb = {
  transaction: vi.fn(defaultTransactionImplementation),
  select: vi.fn(() => ({ from: () => Promise.resolve(mockCompanyRows) })),
};

function localAdminActor() {
  return {
    type: "board",
    userId: "local-board",
    source: "local_implicit",
    isInstanceAdmin: true,
  };
}

describe("instance settings routes", () => {
  const routeModules = hoistModuleGraph(registerModuleMocks, async () => {
    const [{ errorHandler }, { instanceSettingsRoutes }, { cloudControlMiddleware }, controlIdentity] = await Promise.all([
      vi.importActual<typeof import("../middleware/index.js")>("../middleware/index.js"),
      vi.importActual<typeof import("../routes/instance-settings.js")>("../routes/instance-settings.js"),
      vi.importActual<typeof import("../middleware/cloud-control.js")>("../middleware/cloud-control.js"),
      vi.importActual<typeof import("../services/cloud-runtime-identity.js")>("../services/cloud-runtime-identity.js"),
    ]);
    return { errorHandler, instanceSettingsRoutes, cloudControlMiddleware, controlIdentity };
  });

  function createApp(actor: any, pluginWorkers?: PluginWorkerManager, prepareBackup?: () => Promise<boolean>, verifyControl = false) {
    const { errorHandler, instanceSettingsRoutes, cloudControlMiddleware } = routeModules.value;
    const app = express();
    app.use(express.json({ limit: DEFAULT_JSON_BODY_LIMIT, verify: (req, _res, raw) => { Reflect.set(req, "rawBody", raw); } }));
    app.use((req, _res, next) => {
      req.actor = actor;
      next();
    });
    if (verifyControl) app.use(cloudControlMiddleware());
    app.use("/api", instanceSettingsRoutes(mockDb as any, pluginWorkers, prepareBackup));
    app.use(errorHandler);
    return app;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockReadIdleSleepSafety.mockReset();
    // vi.clearAllMocks() clears recorded calls only; it does not remove a
    // mockImplementation a prior test installed. Reinstall the default here
    // so a stateful implementation from one test can never leak into the
    // next one.
    mockDb.transaction.mockReset();
    mockDb.transaction.mockImplementation(defaultTransactionImplementation);
    mockInstanceSettingsService.get.mockReset();
    mockInstanceSettingsService.getGeneral.mockReset();
    mockInstanceSettingsService.getExperimental.mockReset();
    mockInstanceSettingsService.update.mockReset();
    mockInstanceSettingsService.updateGeneral.mockReset();
    mockInstanceSettingsService.updateExperimental.mockReset();
    mockInstanceSettingsService.listCompanyIds.mockReset();
    mockHeartbeatService.computeTaskDrain.mockReset();
    mockHeartbeatService.applyTaskDrain.mockReset();
    mockHeartbeatService.stopTaskDrain.mockReset();
    mockHeartbeatService.getTaskDrainStatus.mockReset();
    mockHeartbeatService.readUpgradeReadiness.mockReset();
    mockHeartbeatService.resumeQueuedRunsAfterDrain.mockReset();
    mockHeartbeatService.resumeQueuedRunsAfterDrain.mockResolvedValue(undefined);
    mockHeartbeatService.getLocalTaskDrainStatus.mockReset();
    mockEnvironmentService.getById.mockReset();
    mockEnvironmentService.findManagedSandboxEnvironment.mockReset();
    mockEnvironmentService.findManagedSandboxEnvironment.mockResolvedValue(null);
    mockEnvironmentService.update.mockReset();
    mockPublishActivity.mockReset();
    mockLogActivity.mockReset();
    // Mirrors the real logActivity: push a publication for the transaction
    // to publish once it commits, so route-level tests can prove publish
    // happens only after every company's write in the same request lands.
    mockLogActivity.mockImplementation((_db: unknown, input: { companyId: string }, postCommitPublications?: unknown[]) => {
      postCommitPublications?.push({ companyId: input.companyId, payload: input, pluginEvent: null });
      return Promise.resolve({ id: `activity-${input.companyId}` });
    });
    mockInstanceSettingsService.get.mockResolvedValue({
      id: "instance-settings-1",
      defaultEnvironmentId: null,
      general: {
        censorUsernameInLogs: false,
        feedbackDataSharingPreference: "prompt",
      },
      experimental: {
        enableEnvironments: false,
        enableIsolatedWorkspaces: false,
        enableIssuePlanDecompositions: false,
        enableExperimentalFileViewer: false,
        enableExternalObjects: false,
        enableBuiltInAgents: false,
        enableBetaSkills: false,
        enableGoalsSidebarLink: false,
        enableServerInfoDebugView: false,
        autoRestartDevServerWhenIdle: false,
        enableWorkspaceBranchReconcileForward: true,
        enableWorkspaceDirtyQuarantineRepair: true,
        enableWorktreeRunExecution: false,
        worktreeRunExecutionActivatedAt: null,
        worktreeRunExecutionActivationInstanceId: null,
      },
      createdAt: "2026-06-20T00:00:00.000Z",
      updatedAt: "2026-06-20T00:00:00.000Z",
    });
    mockInstanceSettingsService.getGeneral.mockResolvedValue({
      censorUsernameInLogs: false,
      feedbackDataSharingPreference: "prompt",
    });
    mockInstanceSettingsService.getExperimental.mockResolvedValue({
      enableEnvironments: false,
      enableIsolatedWorkspaces: false,
      enableIssuePlanDecompositions: false,
      enableExperimentalFileViewer: false,
      enableExternalObjects: false,
      enableBuiltInAgents: false,
      enableBetaSkills: false,
      enableGoalsSidebarLink: false,
      enableServerInfoDebugView: false,
      autoRestartDevServerWhenIdle: false,
      enableWorkspaceBranchReconcileForward: true,
      enableWorkspaceDirtyQuarantineRepair: true,
      enableWorktreeRunExecution: false,
      worktreeRunExecutionActivatedAt: null,
      worktreeRunExecutionActivationInstanceId: null,
    });
    mockInstanceSettingsService.update.mockResolvedValue({
      id: "instance-settings-1",
      defaultEnvironmentId: "env-1",
      general: {
        censorUsernameInLogs: false,
        feedbackDataSharingPreference: "prompt",
      },
      experimental: {
        enableEnvironments: true,
        enableIsolatedWorkspaces: true,
        enableIssuePlanDecompositions: true,
        enableExperimentalFileViewer: true,
        enableExternalObjects: false,
        enableBuiltInAgents: false,
        enableBetaSkills: false,
        enableGoalsSidebarLink: false,
        enableServerInfoDebugView: false,
        autoRestartDevServerWhenIdle: false,
        enableWorkspaceBranchReconcileForward: true,
        enableWorkspaceDirtyQuarantineRepair: true,
        enableWorktreeRunExecution: false,
        worktreeRunExecutionActivatedAt: null,
        worktreeRunExecutionActivationInstanceId: null,
      },
      createdAt: "2026-06-20T00:00:00.000Z",
      updatedAt: "2026-06-20T01:00:00.000Z",
    });
    mockInstanceSettingsService.updateGeneral.mockResolvedValue({
      id: "instance-settings-1",
      general: {
        censorUsernameInLogs: true,
        feedbackDataSharingPreference: "allowed",
      },
    });
    mockInstanceSettingsService.updateExperimental.mockResolvedValue({
      id: "instance-settings-1",
      experimental: {
        enableEnvironments: true,
        enableIsolatedWorkspaces: true,
        enableIssuePlanDecompositions: true,
        enableExperimentalFileViewer: true,
        enableExternalObjects: false,
        enableBuiltInAgents: true,
        enableGoalsSidebarLink: false,
        enableServerInfoDebugView: true,
        autoRestartDevServerWhenIdle: false,
        enableWorkspaceBranchReconcileForward: true,
        enableWorkspaceDirtyQuarantineRepair: true,
        enableWorktreeRunExecution: false,
        worktreeRunExecutionActivatedAt: null,
        worktreeRunExecutionActivationInstanceId: null,
      },
    });
    mockInstanceSettingsService.listCompanyIds.mockResolvedValue(["company-1", "company-2"]);
    mockEnvironmentService.getById.mockResolvedValue({
      id: "env-1",
      driver: "local",
      status: "active",
      config: {},
    });
  });

  it("allows local board users to read and update experimental settings", async () => {
    const app = await createApp(localAdminActor());

    const getRes = await request(app).get("/api/instance/settings/experimental");
    expect(getRes.status).toBe(200);
    expect(getRes.body).toEqual({
      enableEnvironments: false,
      enableIsolatedWorkspaces: false,
      enableIssuePlanDecompositions: false,
      enableExperimentalFileViewer: false,
      enableExternalObjects: false,
      enableBuiltInAgents: false,
      enableBetaSkills: false,
      enableGoalsSidebarLink: false,
      enableServerInfoDebugView: false,
      autoRestartDevServerWhenIdle: false,
      enableWorkspaceBranchReconcileForward: true,
      enableWorkspaceDirtyQuarantineRepair: true,
      enableWorktreeRunExecution: false,
      worktreeRunExecutionActivatedAt: null,
      worktreeRunExecutionActivationInstanceId: null,
    });

    const patchRes = await request(app)
      .patch("/api/instance/settings/experimental")
      .send({ enableIsolatedWorkspaces: true });

    expect(patchRes.status).toBe(200);
    expect(mockInstanceSettingsService.updateExperimental).toHaveBeenCalledWith({
      enableIsolatedWorkspaces: true,
    });
    expect(mockLogActivity).toHaveBeenCalledTimes(2);
  }, 10_000);

  it("does not expose the retired liveness auto-recovery endpoints", async () => {
    const app = await createApp(localAdminActor());

    await request(app)
      .post("/api/instance/settings/experimental/issue-graph-liveness-auto-recovery/preview")
      .send({ lookbackHours: 24 })
      .expect(404);
    await request(app)
      .post("/api/instance/settings/experimental/issue-graph-liveness-auto-recovery/run")
      .send({ lookbackHours: 24 })
      .expect(404);
  });

  it.each([true, false])("allows only instance admins to change chat connector visibility (%s)", async (isInstanceAdmin) => {
    const app = createApp({ type: "board", userId: "user-1", source: "session", isInstanceAdmin, companyIds: ["company-1"] });
    const response = await request(app).patch("/api/instance/settings/experimental").send({ enableChatConnectors: true });
    expect(response.status).toBe(isInstanceAdmin ? 200 : 403);
    if (isInstanceAdmin) {
      expect(mockInstanceSettingsService.updateExperimental).toHaveBeenCalledWith({ enableChatConnectors: true });
      expect(mockLogActivity).toHaveBeenCalled();
    } else {
      expect(mockInstanceSettingsService.updateExperimental).not.toHaveBeenCalled();
    }
  });

  it("accepts the instance-wide Streamlined UI preference", async () => {
    const app = await createApp(localAdminActor());

    await request(app)
      .patch("/api/instance/settings/experimental")
      .send({ enableStreamlinedUi: false })
      .expect(200);

    expect(mockInstanceSettingsService.updateExperimental).toHaveBeenCalledWith({
      enableStreamlinedUi: false,
    });
  });

  it("strips server-managed worktree run execution fields before updating experimental settings", async () => {
    const app = await createApp(localAdminActor());

    await request(app)
      .patch("/api/instance/settings/experimental")
      .send({
        enableWorktreeRunExecution: true,
        worktreeRunExecutionActivatedAt: "2026-07-10T12:00:00.000Z",
        worktreeRunExecutionActivationInstanceId: "copied-instance",
      })
      .expect(200);

    expect(mockInstanceSettingsService.updateExperimental).toHaveBeenCalledWith({
      enableWorktreeRunExecution: true,
    });
  });

  it("allows local board users to read and update the instance default environment", async () => {
    const app = await createApp(localAdminActor());

    const getRes = await request(app).get("/api/instance/settings");
    expect(getRes.status).toBe(200);
    expect(getRes.body.defaultEnvironmentId).toBeNull();

    const patchRes = await request(app)
      .patch("/api/instance/settings")
      .send({ defaultEnvironmentId: "11111111-1111-4111-8111-111111111111" });

    expect(patchRes.status).toBe(200);
    expect(mockInstanceSettingsService.update).toHaveBeenCalledWith({
      defaultEnvironmentId: "11111111-1111-4111-8111-111111111111",
    });
    expect(mockLogActivity).toHaveBeenCalledTimes(2);
  });

  it("refuses an instance default that gives inheriting agents an unprepared plugin", async () => {
    const app = await createApp(localAdminActor());
    const { conflict } = await import("../errors.js");
    mockAssertAgentsReadyForEnvironmentChange.mockRejectedValueOnce(conflict("need setup first"));
    const res = await request(app)
      .patch("/api/instance/settings")
      .send({ defaultEnvironmentId: "11111111-1111-4111-8111-111111111111" });
    expect(res.status).toBe(409);
    expect(mockAssertAgentsReadyForEnvironmentChange.mock.lastCall?.at(3)).toEqual({ inheritsDefault: true });
    expect(mockInstanceSettingsService.update).not.toHaveBeenCalled();
  });

  it("writes an explicit default as a plain set value, touching no environment row", async () => {
    // Boot only fills an unset, local or dangling default, so an admin's
    // choice needs no marker and no sibling write to stay theirs.
    const app = await createApp(localAdminActor());

    const patchRes = await request(app)
      .patch("/api/instance/settings")
      .send({ defaultEnvironmentId: "11111111-1111-4111-8111-111111111111" });

    expect(patchRes.status).toBe(200);
    expect(mockInstanceSettingsService.update).toHaveBeenCalledWith({
      defaultEnvironmentId: "11111111-1111-4111-8111-111111111111",
    });
    expect(mockEnvironmentService.update).not.toHaveBeenCalled();
  });

  it("rejects unknown defaultEnvironmentId values with 422", async () => {
    mockEnvironmentService.getById.mockResolvedValue(null);
    const app = await createApp(localAdminActor());

    const res = await request(app)
      .patch("/api/instance/settings")
      .send({ defaultEnvironmentId: "11111111-1111-4111-8111-111111111111" });

    expect(res.status).toBe(422);
    expect(res.body.error).toContain("Environment not found");
    expect(mockInstanceSettingsService.update).not.toHaveBeenCalled();
  });

  it("allows local board users to update guarded dev-server auto-restart", async () => {
    const app = await createApp(localAdminActor());

    await request(app)
      .patch("/api/instance/settings/experimental")
      .send({ autoRestartDevServerWhenIdle: true })
      .expect(200);

    expect(
      mockInstanceSettingsService.updateExperimental.mock.calls.some(
        ([patch]) => patch?.autoRestartDevServerWhenIdle === true,
      ),
    ).toBe(true);
  });

  it("allows local board users to update external object detection", async () => {
    const app = await createApp(localAdminActor());

    await request(app)
      .patch("/api/instance/settings/experimental")
      .send({ enableExternalObjects: true })
      .expect(200);

    expect(mockInstanceSettingsService.updateExperimental).toHaveBeenCalledWith({
      enableExternalObjects: true,
    });
  });

  it("allows local board users to update built-in agents", async () => {
    const app = await createApp(localAdminActor());

    await request(app)
      .patch("/api/instance/settings/experimental")
      .send({ enableBuiltInAgents: true })
      .expect(200);

    expect(mockInstanceSettingsService.updateExperimental).toHaveBeenCalledWith({
      enableBuiltInAgents: true,
    });
  });

  it("allows local board users to update the goals sidebar link", async () => {
    const app = await createApp(localAdminActor());

    await request(app)
      .patch("/api/instance/settings/experimental")
      .send({ enableGoalsSidebarLink: true })
      .expect(200);

    expect(mockInstanceSettingsService.updateExperimental).toHaveBeenCalledWith({
      enableGoalsSidebarLink: true,
    });
  });

  it("allows local board users to update the server info debug view", async () => {
    const app = await createApp(localAdminActor());

    await request(app)
      .patch("/api/instance/settings/experimental")
      .send({ enableServerInfoDebugView: true })
      .expect(200);

    expect(mockInstanceSettingsService.updateExperimental).toHaveBeenCalledWith({
      enableServerInfoDebugView: true,
    });
  });

  it("allows local board users to update environment controls", async () => {
    const app = await createApp(localAdminActor());

    await request(app)
      .patch("/api/instance/settings/experimental")
      .send({ enableEnvironments: true })
      .expect(200);

    expect(mockInstanceSettingsService.updateExperimental).toHaveBeenCalledWith({
      enableEnvironments: true,
    });
  });

  it("allows non-admin board users with company access to read but not update experimental settings", async () => {
    const app = await createApp({
      type: "board",
      userId: "user-1",
      source: "session",
      isInstanceAdmin: false,
      companyIds: ["company-1"],
    });

    await request(app).get("/api/instance/settings/experimental").expect(200);

    await request(app)
      .patch("/api/instance/settings/experimental")
      .send({ enableEnvironments: true })
      .expect(403);

    expect(mockInstanceSettingsService.updateExperimental).not.toHaveBeenCalled();
  });

  describe("Cloud stack admin experimental settings access", () => {
    afterEach(() => vi.unstubAllEnvs());

    const stackAdmin = {
      type: "board",
      userId: "stack-admin-1",
      source: "cloud_tenant",
      companyIds: ["company-1"],
      isInstanceAdmin: false,
      canManageExperimentalSettings: true,
    };

    it("allows a Cloud stack admin to enable fast responses and audits the change", async () => {
      const app = createApp(stackAdmin);
      await request(app).patch("/api/instance/settings/experimental")
        .send({ enableFastResponses: true }).expect(200);
      expect(mockInstanceSettingsService.updateExperimental).toHaveBeenCalledWith({ enableFastResponses: true });
      expect(mockLogActivity).toHaveBeenCalledWith(mockDb, expect.objectContaining({
        actorId: "stack-admin-1",
        action: "instance.settings.experimental_updated",
        details: expect.objectContaining({ changedKeys: ["enableFastResponses"] }),
      }));
    });

    it.each([
      ["patch", "/api/instance/settings", { defaultEnvironmentId: null }],
      ["patch", "/api/instance/settings/general", { censorUsernameInLogs: true }],
      ["post", "/api/instance/task-drain", {}],
    ] as const)("keeps %s %s restricted to instance admins", async (method, path, body) => {
      const app = createApp(stackAdmin);
      await request(app)[method](path).send(body).expect(403);
    });

    it.each([
      { ...stackAdmin, source: "session" },
      { ...stackAdmin, source: "mcp_oauth" },
      { ...stackAdmin, type: "agent" },
      { ...stackAdmin, canManageExperimentalSettings: false },
    ])("rejects actors without trusted Cloud experimental authority (%j)", async (actor) => {
      const app = createApp(actor);
      await request(app).patch("/api/instance/settings/experimental")
        .send({ enableFastResponses: true }).expect(403);
      expect(mockInstanceSettingsService.updateExperimental).not.toHaveBeenCalled();
    });

    it("keeps operator-hidden experimental settings locked for stack admins", async () => {
      vi.stubEnv("PAPERCLIP_HIDDEN_SETTINGS", "instance.experimental.enableFastResponses");
      const app = createApp(stackAdmin);
      await request(app).patch("/api/instance/settings/experimental")
        .send({ enableFastResponses: true }).expect(403);
      expect(mockInstanceSettingsService.updateExperimental).not.toHaveBeenCalled();
    });
  });

  it("allows local board users to read and update general settings", async () => {
    const app = await createApp(localAdminActor());

    const getRes = await request(app).get("/api/instance/settings/general");
    expect(getRes.status).toBe(200);
    expect(getRes.body).toEqual({
      censorUsernameInLogs: false,
      feedbackDataSharingPreference: "prompt",
    });

    const patchRes = await request(app)
      .patch("/api/instance/settings/general")
      .send({
        censorUsernameInLogs: true,
        feedbackDataSharingPreference: "allowed",
      });

    expect(patchRes.status).toBe(200);
    expect(mockInstanceSettingsService.updateGeneral).toHaveBeenCalledWith({
      censorUsernameInLogs: true,
      feedbackDataSharingPreference: "allowed",
    });
    expect(mockLogActivity).toHaveBeenCalledTimes(2);
  });

  it("allows non-admin board users to read general settings", async () => {
    const app = await createApp({
      type: "board",
      userId: "user-1",
      source: "session",
      isInstanceAdmin: false,
      companyIds: ["company-1"],
    });

    const res = await request(app).get("/api/instance/settings/general");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      censorUsernameInLogs: false,
      feedbackDataSharingPreference: "prompt",
    });
  });

  it("rejects signed-in users without company access from reading general settings", async () => {
    const app = await createApp({
      type: "board",
      userId: "user-2",
      source: "session",
      isInstanceAdmin: false,
      companyIds: [],
      memberships: [],
    });

    const res = await request(app).get("/api/instance/settings/general");

    expect(res.status).toBe(403);
    expect(mockInstanceSettingsService.getGeneral).not.toHaveBeenCalled();
  });

  it("rejects non-admin board users from updating general settings", async () => {
    const app = await createApp({
      type: "board",
      userId: "user-1",
      source: "session",
      isInstanceAdmin: false,
      companyIds: ["company-1"],
    });

    const res = await request(app)
      .patch("/api/instance/settings/general")
      .send({ censorUsernameInLogs: true });

    expect(res.status).toBe(403);
    expect(mockInstanceSettingsService.updateGeneral).not.toHaveBeenCalled();
  });

  it("rejects agent callers", async () => {
    const app = await createApp({
      type: "agent",
      agentId: "agent-1",
      companyId: "company-1",
      source: "agent_key",
    });

    const res = await request(app)
      .patch("/api/instance/settings/general")
      .send({ feedbackDataSharingPreference: "not_allowed" });

    expect(res.status).toBe(403);
    expect(mockInstanceSettingsService.updateGeneral).not.toHaveBeenCalled();
  });

  describe("executionMode floor on cloud-managed instances", () => {
    const adminActor = {
      type: "board",
      userId: "owner-1",
      source: "cloud_tenant",
      isInstanceAdmin: true,
      companyIds: ["company-1"],
    };

    beforeEach(() => {
      process.env.PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN = "test-server-token";
    });
    afterEach(() => {
      delete process.env.PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN;
    });

    it("rejects a write that changes executionMode", async () => {
      mockInstanceSettingsService.getGeneral.mockResolvedValue({
        censorUsernameInLogs: false,
        feedbackDataSharingPreference: "prompt",
        executionMode: "kubernetes",
      });
      const app = await createApp(adminActor);

      const res = await request(app)
        .patch("/api/instance/settings/general")
        .send({ executionMode: "any" });

      expect(res.status).toBe(403);
      expect(res.body.details).toMatchObject({ code: "execution_mode_platform_managed" });
      expect(mockInstanceSettingsService.updateGeneral).not.toHaveBeenCalled();
    });

    it("rejects pinning executionMode when the platform left it unrestricted", async () => {
      const app = await createApp(adminActor);

      const res = await request(app)
        .patch("/api/instance/settings/general")
        .send({ executionMode: "kubernetes" });

      expect(res.status).toBe(403);
      expect(mockInstanceSettingsService.updateGeneral).not.toHaveBeenCalled();
    });

    it("allows a same-value executionMode echo so full-object settings forms keep working", async () => {
      mockInstanceSettingsService.getGeneral.mockResolvedValue({
        censorUsernameInLogs: false,
        feedbackDataSharingPreference: "prompt",
        executionMode: "kubernetes",
      });
      const app = await createApp(adminActor);

      const res = await request(app)
        .patch("/api/instance/settings/general")
        .send({ executionMode: "kubernetes", censorUsernameInLogs: true });

      expect(res.status).toBe(200);
      expect(mockInstanceSettingsService.updateGeneral).toHaveBeenCalledWith({
        executionMode: "kubernetes",
        censorUsernameInLogs: true,
      });
    });

    it("allows general-settings writes that do not touch executionMode", async () => {
      const app = await createApp(adminActor);

      const res = await request(app)
        .patch("/api/instance/settings/general")
        .send({ censorUsernameInLogs: true });

      expect(res.status).toBe(200);
      expect(mockInstanceSettingsService.getGeneral).not.toHaveBeenCalled();
      expect(mockInstanceSettingsService.updateGeneral).toHaveBeenCalledWith({ censorUsernameInLogs: true });
    });

    it("keeps executionMode writable on self-hosted instances", async () => {
      delete process.env.PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN;
      const app = await createApp({
        type: "board",
        userId: "admin-1",
        source: "session",
        isInstanceAdmin: true,
      });

      const res = await request(app)
        .patch("/api/instance/settings/general")
        .send({ executionMode: "kubernetes" });

      expect(res.status).toBe(200);
      expect(mockInstanceSettingsService.updateGeneral).toHaveBeenCalledWith({ executionMode: "kubernetes" });
    });
  });

  describe("operator-hidden settings floor", () => {
    const adminActor = {
      type: "board",
      userId: "admin-1",
      source: "session",
      isInstanceAdmin: true,
      companyIds: ["company-1"],
    };

    afterEach(() => {
      delete process.env.PAPERCLIP_HIDDEN_SETTINGS;
    });

    it("rejects a write that changes a hidden general field", async () => {
      process.env.PAPERCLIP_HIDDEN_SETTINGS = "instance.general.censorUsernameInLogs";
      const app = await createApp(adminActor);

      const res = await request(app)
        .patch("/api/instance/settings/general")
        .send({ censorUsernameInLogs: true });

      expect(res.status).toBe(403);
      expect(res.body.details).toMatchObject({ code: "settings_operator_managed" });
      expect(mockInstanceSettingsService.updateGeneral).not.toHaveBeenCalled();
    });

    it("allows a same-value echo of a hidden general field", async () => {
      process.env.PAPERCLIP_HIDDEN_SETTINGS = "instance.general.censorUsernameInLogs";
      const app = await createApp(adminActor);

      const res = await request(app)
        .patch("/api/instance/settings/general")
        .send({ censorUsernameInLogs: false, feedbackDataSharingPreference: "allowed" });

      expect(res.status).toBe(200);
      expect(mockInstanceSettingsService.updateGeneral).toHaveBeenCalledWith({
        censorUsernameInLogs: false,
        feedbackDataSharingPreference: "allowed",
      });
    });

    it("deep-compares hidden backupRetention echoes instead of rejecting them", async () => {
      process.env.PAPERCLIP_HIDDEN_SETTINGS = "instance.general.backupRetention";
      mockInstanceSettingsService.getGeneral.mockResolvedValue({
        censorUsernameInLogs: false,
        feedbackDataSharingPreference: "prompt",
        backupRetention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
      });
      const app = await createApp(adminActor);

      const echo = await request(app)
        .patch("/api/instance/settings/general")
        .send({ backupRetention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 } });
      expect(echo.status).toBe(200);

      const change = await request(app)
        .patch("/api/instance/settings/general")
        .send({ backupRetention: { dailyDays: 14, weeklyWeeks: 4, monthlyMonths: 1 } });
      expect(change.status).toBe(403);
      expect(change.body.details).toMatchObject({ code: "settings_operator_managed" });
    });

    it("rejects a write that changes a hidden experimental toggle", async () => {
      process.env.PAPERCLIP_HIDDEN_SETTINGS = "instance.experimental.enableEnvironments";
      const app = await createApp(adminActor);

      const res = await request(app)
        .patch("/api/instance/settings/experimental")
        .send({ enableEnvironments: true });

      expect(res.status).toBe(403);
      expect(res.body.details).toMatchObject({ code: "settings_operator_managed" });
      expect(mockInstanceSettingsService.updateExperimental).not.toHaveBeenCalled();
    });

    it("enforces a wildcard allowlist at the API and preserves hidden values", async () => {
      process.env.PAPERCLIP_HIDDEN_SETTINGS =
        "instance.experimental.*,!instance.experimental.enableIsolatedWorkspaces";
      const app = await createApp(adminActor);

      const rejected = await request(app)
        .patch("/api/instance/settings/experimental")
        .send({ enableEnvironments: true, enableIsolatedWorkspaces: true });
      expect(rejected.status).toBe(403);
      expect(rejected.body.details).toMatchObject({ code: "settings_operator_managed" });
      expect(mockInstanceSettingsService.updateExperimental).not.toHaveBeenCalled();

      // Existing full-form clients may echo hidden values without changing them.
      const allowed = await request(app)
        .patch("/api/instance/settings/experimental")
        .send({ enableEnvironments: false, enableIsolatedWorkspaces: true });
      expect(allowed.status).toBe(200);
      expect(mockInstanceSettingsService.updateExperimental).toHaveBeenCalledWith({
        enableEnvironments: false, enableIsolatedWorkspaces: true,
      });
    });

    it("does not let an allowlist exception bypass an explicit API restriction", async () => {
      process.env.PAPERCLIP_HIDDEN_SETTINGS =
        "instance.experimental.*,!instance.experimental.enableEnvironments,instance.experimental.enableEnvironments";
      const app = await createApp(adminActor);
      const res = await request(app)
        .patch("/api/instance/settings/experimental")
        .send({ enableEnvironments: true });
      expect(res.status).toBe(403);
      expect(res.body.details).toMatchObject({ code: "settings_operator_managed" });
      expect(mockInstanceSettingsService.updateExperimental).not.toHaveBeenCalled();
    });

    it("allows writes to non-hidden experimental toggles while others are hidden", async () => {
      process.env.PAPERCLIP_HIDDEN_SETTINGS =
        "instance.experimental.enableEnvironments,instance.experimental.enableServerInfoDebugView";
      const app = await createApp(adminActor);

      const res = await request(app)
        .patch("/api/instance/settings/experimental")
        .send({ enableIsolatedWorkspaces: true });

      expect(res.status).toBe(200);
      expect(mockInstanceSettingsService.updateExperimental).toHaveBeenCalledWith({
        enableIsolatedWorkspaces: true,
      });
    });

    it("floors every experimental toggle when the whole Experimental page is hidden", async () => {
      process.env.PAPERCLIP_HIDDEN_SETTINGS = "instance.experimental";
      const app = await createApp(adminActor);

      const res = await request(app)
        .patch("/api/instance/settings/experimental")
        .send({ enableIsolatedWorkspaces: true });

      expect(res.status).toBe(403);
      expect(res.body.details).toMatchObject({ code: "settings_operator_managed" });
      expect(mockInstanceSettingsService.updateExperimental).not.toHaveBeenCalled();
    });

    it("keeps every field writable when the env var is unset", async () => {
      const app = await createApp(adminActor);

      const general = await request(app)
        .patch("/api/instance/settings/general")
        .send({ censorUsernameInLogs: true });
      expect(general.status).toBe(200);

      const experimental = await request(app)
        .patch("/api/instance/settings/experimental")
        .send({ enableEnvironments: true });
      expect(experimental.status).toBe(200);
    });
  });

  describe("Cloud staging experiments", () => {
    it.each([
      ["team.staging.paperclip.app", 200],
      ["team.paperclip.app", 403],
    ] as const)(
      "keeps private Notebook operator-only under the real hidden wildcard on %s",
      async (primaryHost, visibleExperimentStatus) => {
        vi.stubEnv("PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN", "tenant-token");
        vi.stubEnv("PAPERCLIP_PRIMARY_HOST", primaryHost);
        vi.stubEnv("PAPERCLIP_HIDDEN_SETTINGS", "instance.experimental.*");
        mockInstanceSettingsService.getExperimental.mockResolvedValue({
          enablePaperclipNotebook: false, enableChatConnectors: false,
        });
        const app = createApp({
          type: "board", userId: "stack-admin-1", source: "cloud_tenant",
          companyIds: ["company-1"], isInstanceAdmin: false, canManageExperimentalSettings: true,
        });
        const denied = await request(app).patch("/api/instance/settings/experimental")
          .send({ enablePaperclipNotebook: true }).expect(403);
        expect(denied.body.details).toMatchObject({ code: "settings_operator_managed" });
        expect(mockInstanceSettingsService.updateExperimental).not.toHaveBeenCalled();
        expect(mockLogActivity).not.toHaveBeenCalled();

        await request(app).patch("/api/instance/settings/experimental")
          .send({ enableChatConnectors: true }).expect(visibleExperimentStatus);
        if (visibleExperimentStatus === 200) {
          expect(mockInstanceSettingsService.updateExperimental).toHaveBeenCalledExactlyOnceWith({ enableChatConnectors: true });
        } else {
          expect(mockInstanceSettingsService.updateExperimental).not.toHaveBeenCalled();
        }
      },
    );

    it.each(["team.staging.paperclip.app", "team.paperclip.app"])(
      "reads Cloud-enabled isolation and rejects disabling it through the real service on %s",
      async (primaryHost) => {
        const { instanceSettingsService } = await vi.importActual<typeof import("../services/instance-settings.js")>(
          "../services/instance-settings.js",
        );
        const update = vi.fn();
        const db = {
          select: () => ({ from: () => ({ where: async () => [{
            id: "settings-1",
            experimental: { enableIsolatedWorkspaces: false },
          }] }) }),
          update,
        } as unknown as Parameters<typeof instanceSettingsService>[0];
        const service = instanceSettingsService(db, { runtimeEnv: {
          PAPERCLIP_PRIMARY_HOST: primaryHost,
          PAPERCLIP_MANAGED_CONFIG: JSON.stringify({
            v: 1, mode: "cloud", catalogVersion: "test",
            features: { enableIsolatedWorkspaces: true }, plugins: { autoInstall: [] },
          }),
        } });
        mockInstanceSettingsService.getExperimental.mockImplementation(service.getExperimental);
        mockInstanceSettingsService.updateExperimental.mockImplementation(service.updateExperimental);
        const app = createApp({
          type: "board", userId: "stack-admin-1", source: "cloud_tenant",
          companyIds: ["company-1"], isInstanceAdmin: false, canManageExperimentalSettings: true,
        });
        const current = await request(app).get("/api/instance/settings/experimental").expect(200);
        expect(current.body).toMatchObject({
          enableIsolatedWorkspaces: true,
          managedKeys: { enableIsolatedWorkspaces: { managed: true } },
        });
        const denied = await request(app).patch("/api/instance/settings/experimental")
          .send({ enableIsolatedWorkspaces: false }).expect(403);
        expect(denied.body.details).toMatchObject({ code: "settings_operator_managed" });
        expect(update).not.toHaveBeenCalled();
        expect(mockLogActivity).not.toHaveBeenCalled();
      },
    );

    afterEach(() => vi.unstubAllEnvs());

    it.each(["instance.experimental", "instance.experimental.*"])(
      "keeps hidden Cloud sandbox policy protected when staging reveals %s",
      async (hidden) => {
        vi.stubEnv("PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN", "tenant-token");
        vi.stubEnv("PAPERCLIP_PRIMARY_HOST", "team.staging.paperclip.app");
        vi.stubEnv("PAPERCLIP_HIDDEN_SETTINGS", hidden);
        mockInstanceSettingsService.getExperimental.mockResolvedValue({ enableManagedSandboxOnly: true });
        const app = createApp(localAdminActor());
        await request(app).patch("/api/instance/settings/experimental")
          .send({ enableManagedSandboxOnly: false }).expect(403);
        expect(mockInstanceSettingsService.updateExperimental).not.toHaveBeenCalled();
      },
    );

    it("lets a staging admin change hidden experiments but keeps general settings locked", async () => {
      vi.stubEnv("PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN", "tenant-token");
      vi.stubEnv("PAPERCLIP_PRIMARY_HOST", "team.staging.paperclip.app");
      vi.stubEnv("PAPERCLIP_HIDDEN_SETTINGS", "instance.experimental,instance.experimental.*,instance.general.censorUsernameInLogs");
      const app = createApp({
        type: "board", userId: "admin-1", source: "cloud_tenant",
        isInstanceAdmin: false, canManageExperimentalSettings: true,
      });
      await request(app).patch("/api/instance/settings/experimental").send({ enableChatConnectors: true }).expect(200);
      expect(mockInstanceSettingsService.updateExperimental).toHaveBeenCalledWith({ enableChatConnectors: true });
      await request(app).patch("/api/instance/settings/general").send({ censorUsernameInLogs: true }).expect(403);
      expect(mockInstanceSettingsService.updateGeneral).not.toHaveBeenCalled();
    });

    it("keeps production locked even with a staging request hostname", async () => {
      vi.stubEnv("PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN", "tenant-token");
      vi.stubEnv("PAPERCLIP_PRIMARY_HOST", "team.paperclip.app");
      vi.stubEnv("PAPERCLIP_HIDDEN_SETTINGS", "instance.experimental.*");
      const app = createApp(localAdminActor());
      await request(app).patch("/api/instance/settings/experimental")
        .set("Host", "team.staging.paperclip.app").send({ enableChatConnectors: true }).expect(403);
      expect(mockInstanceSettingsService.updateExperimental).not.toHaveBeenCalled();
    });

    it("still denies ordinary board members on staging", async () => {
      vi.stubEnv("PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN", "tenant-token");
      vi.stubEnv("PAPERCLIP_PRIMARY_HOST", "team.staging.paperclip.app");
      const app = createApp({ type: "board", userId: "member-1", source: "session", isInstanceAdmin: false });
      await request(app).patch("/api/instance/settings/experimental").send({ enableChatConnectors: true }).expect(403);
      expect(mockInstanceSettingsService.updateExperimental).not.toHaveBeenCalled();
    });
  });

  describe("task drain", () => {
    const admin = { type: "board", userId: "admin-1", source: "session", isInstanceAdmin: true, companyIds: ["company-1"] };
    const lease = { leaseId: "bb8243bf-6760-443f-bd01-930d885bba4b", ownerId: "admin-1", startedAt: "2026-10-21T00:00:00.000Z", expiresAt: "2026-10-21T00:15:00.000Z" };
    // Upstream's idle-purpose drain stays process-local; these fixtures cover it.
    const adminActor = admin;
    const nonAdminActor = { ...admin, userId: "user-1", isInstanceAdmin: false };
    const idleStatus = {
      draining: false,
      startedAt: null,
      expiresAt: null,
      activeRuns: 0,
      pendingWakes: 0,
      quiescent: true,
    };

    afterEach(() => {
      // A drain the mock left active must not carry over into an unrelated
      // test, so every test starts from the idle status again.
      mockHeartbeatService.getTaskDrainStatus.mockReset().mockResolvedValue(idleStatus);
      mockHeartbeatService.readUpgradeReadiness.mockReset();
      mockHeartbeatService.getLocalTaskDrainStatus.mockReset();
      mockHeartbeatService.computeTaskDrain.mockReset();
      mockHeartbeatService.applyTaskDrain.mockReset();
      mockHeartbeatService.stopTaskDrain.mockReset();
      mockReadIdleSleepSafety.mockReset();
    });

    beforeEach(() => {
      mockHeartbeatService.getTaskDrainStatus.mockReset().mockResolvedValue(idleStatus);
      mockHeartbeatService.getLocalTaskDrainStatus.mockReset().mockReturnValue(idleStatus);
      mockTaskDrain.acquire.mockReset().mockImplementation(async (_owner, _input, audit) => {
        await audit(TX_SENTINEL, lease);
        return lease;
      });
      mockTaskDrain.release.mockReset().mockImplementation(async (_owner, _id, audit) => {
        await audit(TX_SENTINEL, { wasActive: true });
        return { wasActive: true };
      });
    });

    it("returns the idle status", async () => {
      mockHeartbeatService.getTaskDrainStatus.mockResolvedValue(idleStatus);
      const app = await createApp(nonAdminActor);

      const res = await request(app).get("/api/instance/task-drain");

      expect(res.status).toBe(200);
      expect(res.body).toEqual(idleStatus);
      expect(mockHeartbeatService.readUpgradeReadiness).not.toHaveBeenCalled();
      expect(mockReadIdleSleepSafety).not.toHaveBeenCalled();
    });

    it("restricts the on-demand upgrade report to instance operators and does not start a drain", async () => {
      mockHeartbeatService.getTaskDrainStatus.mockReturnValue(idleStatus);
      mockHeartbeatService.readUpgradeReadiness.mockResolvedValue({ version: 1, ready: true, activeRuns: 1 });
      await request(createApp(nonAdminActor)).get("/api/instance/task-drain?upgradeReadiness=1").expect(403);
      expect(mockHeartbeatService.readUpgradeReadiness).not.toHaveBeenCalled();
      const res = await request(createApp(adminActor)).get("/api/instance/task-drain?upgradeReadiness=1").expect(200);
      expect(res.body.upgradeReadiness).toEqual({ version: 1, ready: true, activeRuns: 1 });
      expect(mockHeartbeatService.computeTaskDrain).not.toHaveBeenCalled();
      expect(mockHeartbeatService.applyTaskDrain).not.toHaveBeenCalled();
    });

    it("acquires an owned bounded idle hold and forwards its owner for inspection", async () => {
      const ownerId = "d0b833f4-4098-42de-8420-1907f3aa4895";
      mockHeartbeatService.computeTaskDrain.mockReturnValue({ ownerId, startedAt: new Date(), expiresAt: new Date(Date.now() + 60_000) });
      await request(createApp(adminActor)).post("/api/instance/task-drain").send({ purpose: "idle", ttlMs: 60_000 }).expect(200);
      expect(mockHeartbeatService.computeTaskDrain).toHaveBeenCalledWith({ purpose: "idle", ttlMs: 60_000 });
      await request(createApp(adminActor)).get(`/api/instance/task-drain?idleSleepSafety=1&ownerId=${ownerId}`).expect(200);
      expect(mockReadIdleSleepSafety).toHaveBeenLastCalledWith(mockDb, expect.any(Function), Date.now, ownerId, expect.any(Function), undefined, undefined, false, false, { incomingWake: undefined, deadlineCapability: undefined, prepareLocalWork: expect.any(Function) });
    });

    it.each([{}, { ttlMs: null }, { ttlMs: 1 }, { ttlMs: 300_001 }])("rejects an unbounded or invalid idle TTL: %j", async body => {
      await request(createApp(adminActor)).post("/api/instance/task-drain").send({ ...body, purpose: "idle" }).expect(400);
      expect(mockHeartbeatService.applyTaskDrain).not.toHaveBeenCalled();
    });

    it("rejects replacement and ownerless or stale release of an idle hold", async () => {
      mockHeartbeatService.getTaskDrainStatus.mockResolvedValue({ ...idleStatus, draining: true, ownerId: "current-owner" });
      mockHeartbeatService.getLocalTaskDrainStatus.mockReturnValue({ ...idleStatus, draining: true, ownerId: "current-owner" });
      const app = createApp(adminActor);
      await request(app).post("/api/instance/task-drain").send({}).expect(409);
      expect(mockTaskDrain.acquire).not.toHaveBeenCalled();
      // Synthiq fork: a DELETE without ownerId is a lease release and needs a lease ID.
      await request(app).delete("/api/instance/task-drain").expect(400);
      expect(mockTaskDrain.release).not.toHaveBeenCalled();
      await request(app).delete("/api/instance/task-drain?ownerId=previous-owner").expect(409);
      expect(mockHeartbeatService.applyTaskDrain).not.toHaveBeenCalled();
      expect(mockHeartbeatService.stopTaskDrain).not.toHaveBeenCalled();
      await request(app).delete("/api/instance/task-drain?ownerId=current-owner").expect(200);
      expect(mockHeartbeatService.stopTaskDrain).toHaveBeenCalledOnce();
    });

    it("returns the opt-in instance-wide safety report to an instance admin", async () => {
      const persistedStatus = { ...idleStatus, persistedPendingWakes: 1, quiescent: false };
      mockHeartbeatService.getTaskDrainStatus.mockResolvedValue(persistedStatus);
      const report = { version: 1, backgroundWork: "unknown" };
      mockReadIdleSleepSafety.mockResolvedValue(report);
      const res = await request(createApp(adminActor)).get("/api/instance/task-drain?idleSleepSafety=1");
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ...idleStatus, idleSleepSafety: report });
      expect(mockReadIdleSleepSafety).toHaveBeenCalledWith(mockDb, expect.any(Function), Date.now, undefined, expect.any(Function), undefined, undefined, false, false, { incomingWake: undefined, deadlineCapability: undefined, prepareLocalWork: expect.any(Function) });
      expect(mockReadIdleSleepSafety.mock.calls[0][1]()).toEqual(idleStatus);
    });

    it.each([
      [{ closed: 1, busy: 0, failed: 0 }, "none"],
      [{ closed: 0, busy: 1, failed: 0 }, "present"],
      [{ closed: 0, busy: 0, failed: 1 }, "present"],
    ] as const)("binds native retirement to the safety owner's current-admission predicate: %j", async (result, state) => {
      const canPrepare = () => true;
      mockHeartbeatService.getTaskDrainStatus.mockReturnValue(idleStatus);
      mockHeartbeatService.prepareIdleWarmNativeSessionsForSleep.mockResolvedValue(result);
      mockReadIdleSleepSafety.mockImplementation(async (_db, _status, _now, _owner, _local, _plugins, _backup, _routines, _monitors, options) =>
        ({ version: 1, backgroundWork: await options.prepareLocalWork({ canPrepare }) }));
      const response = await request(createApp(adminActor)).get("/api/instance/task-drain?idleSleepSafety=1&ownerId=fixture-owner").expect(200);
      expect(mockHeartbeatService.prepareIdleWarmNativeSessionsForSleep).toHaveBeenCalledWith({ canRetire: canPrepare });
      expect(response.body.idleSleepSafety.backgroundWork).toBe(state);
    });

    it("collects fixed-key diagnostics only through the privileged safety report", async () => {
      mockHeartbeatService.getTaskDrainStatus.mockReturnValue(idleStatus);
      mockReadIdleSleepSafety.mockResolvedValue({ version: 1, backgroundWork: "present",
        diagnostics: { version: 1, complete: true, checks: [{ reason: "agent_api_keys", state: "present" }] } });
      await request(createApp(adminActor)).get("/api/instance/task-drain?idleSleepDiagnostics=1").expect(200);
      expect(mockReadIdleSleepSafety).not.toHaveBeenCalled();
      const response = await request(createApp(adminActor))
        .get("/api/instance/task-drain?idleSleepSafety=1&idleSleepDiagnostics=1&ownerId=fixture-owner").expect(200);
      expect(response.body.idleSleepSafety.diagnostics.checks).toEqual([{ reason: "agent_api_keys", state: "present" }]);
      expect(mockReadIdleSleepSafety).toHaveBeenCalledWith(mockDb, expect.any(Function), Date.now,
        "fixture-owner", expect.any(Function), undefined, undefined, false, false, { incomingWake: undefined, deadlineCapability: undefined, prepareLocalWork: expect.any(Function), collectDiagnostics: true });
      mockReadIdleSleepSafety.mockClear();
      for (const actor of [nonAdminActor, { type: "agent", agentId: "agent-1", companyId: "company-1", source: "api_key" }]) {
        await request(createApp(actor))
          .get("/api/instance/task-drain?idleSleepSafety=1&idleSleepDiagnostics=1&ownerId=fixture-owner").expect(403);
      }
      expect(mockReadIdleSleepSafety).not.toHaveBeenCalled();
      await request(createApp(adminActor))
        .get("/api/instance/task-drain?idleSleepSafety=1&idleSleepDiagnostics=1&scheduledWake=2&ownerId=fixture-owner").expect(403);
      expect(mockReadIdleSleepSafety).not.toHaveBeenCalled();
    });

    it.each(["1", "2"])("reserves scheduling capability %s for verified Cloud control callers", async version => {
      mockHeartbeatService.getTaskDrainStatus.mockResolvedValue(idleStatus);
      for (const source of ["session", "cloud_tenant", "local_implicit"]) {
        await request(createApp({ ...adminActor, source }))
          .get(`/api/instance/task-drain?idleSleepSafety=1&scheduledWake=${version}&ownerId=fixture-owner`).expect(403);
      }
      expect(mockReadIdleSleepSafety).not.toHaveBeenCalled();
      await request(createApp({ ...adminActor, source: "cloud_control" }))
        .get(`/api/instance/task-drain?idleSleepSafety=1&scheduledWake=${version}&ownerId=fixture-owner`).expect(200);
      expect(mockReadIdleSleepSafety).toHaveBeenCalledWith(mockDb, expect.any(Function), Date.now,
        "fixture-owner", expect.any(Function), undefined, undefined, true, version === "2", { incomingWake: undefined, deadlineCapability: undefined, prepareLocalWork: expect.any(Function) });
    });

    describe("signed incoming capability handoff", () => {
      const createControlApp = (actor: any) => createApp(actor, undefined, undefined, true);
      const keyPair = generateKeyPairSync("ed25519");
      const publicJwk = { ...keyPair.publicKey.export({ format: "jwk" }), kid: "idle-route-test", alg: "EdDSA", use: "sig" };
      const ownerId = "d0b833f4-4098-42de-8420-1907f3aa4895";
      const catalog = {
        incomingWake: { version: 1, ownerId, generation: "a".repeat(64), apiKeyProof: { version: 1, challenge: "c".repeat(64) }, routes: ["tenant-api-http-v2"] },
        deadlineCatalog: "domain_deadlines_v1",
      };
      const path = `/api/instance/task-drain?idleSleepSafety=1&ownerId=${ownerId}`;
      function assertion(claims: Record<string, unknown> = {}) {
        const identity = routeModules.value.controlIdentity;
        const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
        const iat = Math.floor(Date.now() / 1000);
        const header = encode({ alg: "EdDSA", typ: identity.CLOUD_CONTROL_JWS_TYPE, kid: publicJwk.kid });
        const payload = encode({ v: 1, iss: identity.CLOUD_RUNTIME_IDENTITY_ISSUER, aud: identity.CLOUD_CONTROL_AUDIENCE,
          sub: "stack-idle-route-test", action: "task-drain:read", requestId: randomUUID(), iat, exp: iat + 60,
          idleCapabilities: catalog, ...claims });
        return `${header}.${payload}.${sign(null, Buffer.from(`${header}.${payload}`, "ascii"), keyPair.privateKey).toString("base64url")}`;
      }
      beforeEach(() => {
        vi.stubEnv("PAPERCLIP_CLOUD_RUNTIME_IDENTITY_JWKS", JSON.stringify({ keys: [publicJwk] }));
        vi.stubEnv("PAPERCLIP_CLOUD_STACK_ID", "stack-idle-route-test");
        routeModules.value.controlIdentity.resetCloudControlReplayFenceForTests();
        mockHeartbeatService.getTaskDrainStatus.mockReturnValue(idleStatus);
        mockReadIdleSleepSafety.mockResolvedValue({ version: 3, backgroundWork: "none" });
      });
      afterEach(() => vi.unstubAllEnvs());

      it("reads the same owner and deadline scope through the real body-bound middleware and production handler", async () => {
        const raw = JSON.stringify({ idleCapabilities: catalog });
        const token = assertion({ action: "task-drain:read-body", idleCapabilities: undefined, bodySha256: createHash("sha256").update(raw).digest("hex") });
        const url = `/api/instance/task-drain/status?idleSleepSafety=1&scheduledWake=domain-deadlines-v1&ownerId=${ownerId}`;
        await request(createControlApp({ type: "none" })).post(url).set("content-type", "application/json")
          .set("x-paperclip-cloud-control", token).send(raw).expect(200);
        expect(mockReadIdleSleepSafety).toHaveBeenCalledExactlyOnceWith(mockDb, expect.any(Function), Date.now,
          ownerId, expect.any(Function), undefined, undefined, true, true,
          { incomingWake: catalog, deadlineCapability: catalog, prepareLocalWork: expect.any(Function) });
        expect(Object.isFrozen(mockReadIdleSleepSafety.mock.calls[0][9].incomingWake)).toBe(true);
        await request(createControlApp({ type: "none" })).post(url).set("content-type", "application/json")
          .set("x-paperclip-cloud-control", token).send(raw).expect(401);
      });
      it("rejects body tampering before installing capabilities or consuming the valid request", async () => {
        const raw = JSON.stringify({ idleCapabilities: catalog });
        const token = assertion({ action: "task-drain:read-body", idleCapabilities: undefined, bodySha256: createHash("sha256").update(raw).digest("hex") });
        const url = `/api/instance/task-drain/status?idleSleepSafety=1&ownerId=${ownerId}`;
        await request(createControlApp(adminActor)).post(url).set("content-type", "application/json")
          .set("x-paperclip-cloud-control", token).send(raw + " ").expect(401);
        expect(mockReadIdleSleepSafety).not.toHaveBeenCalled();
        await request(createControlApp({ type: "none" })).post(url).set("content-type", "application/json")
          .set("x-paperclip-cloud-control", token).send(raw).expect(200);
      });
      it("rejects unsigned and actor-only body authority and cross-route method replay", async () => {
        const raw = JSON.stringify({ idleCapabilities: catalog }), url = `/api/instance/task-drain/status?idleSleepSafety=1&ownerId=${ownerId}`;
        for (const source of ["session", "cloud_tenant", "local_implicit", "cloud_control"]) {
          await request(createControlApp({ ...adminActor, source, idleCapabilities: catalog })).post(url)
            .set("content-type", "application/json").send(raw).expect(403);
        }
        expect(mockReadIdleSleepSafety).not.toHaveBeenCalled();
        const token = assertion({ action: "task-drain:read-body", idleCapabilities: undefined, bodySha256: createHash("sha256").update(raw).digest("hex") });
        await request(createControlApp(adminActor)).get(url).set("x-paperclip-cloud-control", token).expect(400);
        await request(createControlApp(adminActor)).post("/api/instance/task-drain").set("content-type", "application/json")
          .set("x-paperclip-cloud-control", token).send(raw).expect(401);
        await request(createControlApp(adminActor)).delete("/api/instance/task-drain").set("x-paperclip-cloud-control", token).expect(401);
        expect(mockReadIdleSleepSafety).not.toHaveBeenCalled();
        await request(createControlApp({ type: "none" })).post(url).set("content-type", "application/json")
          .set("x-paperclip-cloud-control", token).send(raw).expect(200);
      });

      it("passes only the immutable signed catalog through real middleware and the production route", async () => {
        const token = assertion();
        const response = await request(createControlApp({ type: "none" }))
          .get(`${path}&incomingWake=${encodeURIComponent(JSON.stringify({ ...catalog.incomingWake, generation: "b".repeat(64) }))}`)
          .set("x-paperclip-cloud-control", token)
          .send({ idleCapabilities: { incomingWake: { ...catalog.incomingWake, ownerId: randomUUID() } } }).expect(200);
        expect(response.body.idleSleepSafety).toEqual({ version: 3, backgroundWork: "none" });
        expect(mockReadIdleSleepSafety).toHaveBeenCalledExactlyOnceWith(mockDb, expect.any(Function), Date.now,
          ownerId, expect.any(Function), undefined, undefined, false, false,
          { incomingWake: catalog, deadlineCapability: undefined, prepareLocalWork: expect.any(Function) });
        const options = mockReadIdleSleepSafety.mock.calls[0][9];
        expect(options.deadlineCapability).toBeUndefined();
        expect(Object.isFrozen(options.incomingWake)).toBe(true);
        expect(Object.isFrozen(options.incomingWake.incomingWake)).toBe(true);
        expect(Object.isFrozen(options.incomingWake.incomingWake.routes)).toBe(true);
        await request(createControlApp({ type: "none" })).get(path).set("x-paperclip-cloud-control", token).expect(401);
        expect(mockReadIdleSleepSafety).toHaveBeenCalledTimes(1);
      });

      it("passes the signed deadline catalog only for its explicit named query", async () => {
        await request(createControlApp({ type: "none" })).get(`${path}&scheduledWake=domain-deadlines-v1`)
          .set("x-paperclip-cloud-control", assertion()).expect(200);
        expect(mockReadIdleSleepSafety).toHaveBeenCalledExactlyOnceWith(mockDb, expect.any(Function), Date.now,
          ownerId, expect.any(Function), undefined, undefined, true, true,
          { incomingWake: catalog, deadlineCapability: catalog, prepareLocalWork: expect.any(Function) });
        const options = mockReadIdleSleepSafety.mock.calls[0][9];
        expect(options.incomingWake).toBe(options.deadlineCapability);
        expect(Object.isFrozen(options.deadlineCapability)).toBe(true);
      });

      it.each([
        ["wrong stack", () => ({ sub: "other-stack" })],
        ["wrong action", () => ({ action: "task-drain:start" })],
        ["expired", () => ({ iat: Math.floor(Date.now() / 1000) - 600, exp: Math.floor(Date.now() / 1000) - 300 })],
        ["unsupported catalog", () => ({ idleCapabilities: { incomingWake: { ...catalog.incomingWake, routes: ["unverified-path"] } } })],
      ])("rejects %s before safety inspection", async (_name, claims) => {
        await request(createControlApp(adminActor)).get(path).set("x-paperclip-cloud-control", assertion(claims())).expect(401);
        expect(mockReadIdleSleepSafety).not.toHaveBeenCalled();
      });

      it("rejects a tampered catalog signature before safety inspection", async () => {
        const [header, payload, signature] = assertion().split(".");
        const changed = JSON.parse(Buffer.from(payload!, "base64url").toString());
        changed.idleCapabilities.incomingWake.generation = "b".repeat(64);
        const tampered = `${header}.${Buffer.from(JSON.stringify(changed)).toString("base64url")}.${signature}`;
        await request(createControlApp(adminActor)).get(path).set("x-paperclip-cloud-control", tampered).expect(401);
        expect(mockReadIdleSleepSafety).not.toHaveBeenCalled();
      });

      it("leaves legacy signed reads without a catalog conservative", async () => {
        await request(createControlApp({ type: "none" })).get(path)
          .set("x-paperclip-cloud-control", assertion({ idleCapabilities: undefined })).expect(200);
        expect(mockReadIdleSleepSafety.mock.calls[0][9]).toEqual({ incomingWake: undefined, deadlineCapability: undefined, prepareLocalWork: expect.any(Function) });
      });

      it("cannot install capabilities from tenant, actor, query or body values", async () => {
        for (const source of ["session", "cloud_tenant", "local_implicit", "cloud_control"]) {
          const actor = { ...adminActor, source, idleCapabilities: catalog, incomingWake: catalog };
          await request(createControlApp(actor)).get(`${path}&incomingWake=${encodeURIComponent(JSON.stringify(catalog))}`)
            .send({ idleCapabilities: catalog }).expect(200);
          expect(mockReadIdleSleepSafety.mock.lastCall?.[9]).toEqual({ incomingWake: undefined, deadlineCapability: undefined, prepareLocalWork: expect.any(Function) });
        }
        mockReadIdleSleepSafety.mockClear();
        await request(createControlApp(nonAdminActor)).get(path).send({ idleCapabilities: catalog }).expect(403);
        expect(mockReadIdleSleepSafety).not.toHaveBeenCalled();
      });
    });

    it("uses the live worker manager for inspection and releases only the owned hold", async () => {
      const inspect = vi.fn(async () => ({ backgroundWork: "none", pluginIds: [] }));
      const release = vi.fn();
      const workers = {
        inspectIdleSleep: inspect,
        releaseIdleSleep: release,
      } as unknown as PluginWorkerManager;
      const ownerId = "fixture-idle-owner";
      const lease = { ownerId, expiresAt: Date.now() + 60_000 };
      mockHeartbeatService.getTaskDrainStatus.mockResolvedValue({ ...idleStatus, draining: true, ownerId });
      mockHeartbeatService.getLocalTaskDrainStatus.mockReturnValue({ ...idleStatus, draining: true, ownerId });
      mockReadIdleSleepSafety.mockImplementation(async (_db, _status, _now, owner, _local, inspectPlugins) => {
        expect(owner).toBe(ownerId);
        return { version: 1, backgroundWork: (await inspectPlugins(lease)).backgroundWork };
      });
      const app = createApp(adminActor, workers);
      await request(app).get(`/api/instance/task-drain?idleSleepSafety=1&ownerId=${ownerId}`).expect(200);
      expect(inspect).toHaveBeenCalledWith(lease);
      expect(inspect.mock.contexts[0]).toBe(workers);
      await request(app).delete("/api/instance/task-drain?ownerId=stale-owner").expect(409);
      expect(release).not.toHaveBeenCalled();
      await request(app).delete(`/api/instance/task-drain?ownerId=${ownerId}`).expect(200);
      expect(release).toHaveBeenCalledOnce();
    });

    it("passes the operator backup hook only through the protected safety report", async () => {
      const backup = vi.fn(async () => true);
      mockHeartbeatService.getTaskDrainStatus.mockResolvedValue(idleStatus);
      const app = createApp(adminActor, undefined, backup);
      await request(app).get("/api/instance/task-drain").expect(200);
      expect(mockReadIdleSleepSafety).not.toHaveBeenCalled();
      await request(app).get("/api/instance/task-drain?idleSleepSafety=1&ownerId=fixture-owner").expect(200);
      expect(mockReadIdleSleepSafety).toHaveBeenCalledWith(mockDb, expect.any(Function), Date.now,
        "fixture-owner", expect.any(Function), undefined, backup, false, false, { incomingWake: undefined, deadlineCapability: undefined, prepareLocalWork: expect.any(Function) });
      mockReadIdleSleepSafety.mockClear();
      await request(createApp(nonAdminActor, undefined, backup)).get("/api/instance/task-drain?idleSleepSafety=1").expect(403);
      expect(mockReadIdleSleepSafety).not.toHaveBeenCalled();
      expect(backup).not.toHaveBeenCalled();
    });

    it("reserves managed checkpoint creation for verified Cloud control actors", async () => {
      const backup = vi.fn(async () => true);
      process.env.PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN = "fixture-managed-signal";
      mockHeartbeatService.getTaskDrainStatus.mockResolvedValue(idleStatus);
      try {
        for (const source of ["session", "cloud_tenant", "local_implicit"]) {
          const tenantAdmin = createApp({ ...adminActor, source }, undefined, backup);
          await request(tenantAdmin).get("/api/instance/task-drain?idleSleepSafety=1&ownerId=fixture-owner")
            .set("x-paperclip-cloud-control", "unverified-header").expect(403);
        }
        expect(mockReadIdleSleepSafety).not.toHaveBeenCalled();
        expect(backup).not.toHaveBeenCalled();
        const control = createApp({ ...adminActor, source: "cloud_control" }, undefined, backup);
        await request(control).get("/api/instance/task-drain?idleSleepSafety=1&ownerId=fixture-owner").expect(200);
        expect(mockReadIdleSleepSafety).toHaveBeenCalledWith(mockDb, expect.any(Function), Date.now,
          "fixture-owner", expect.any(Function), undefined, backup, false, false, { incomingWake: undefined, deadlineCapability: undefined, prepareLocalWork: expect.any(Function) });
      } finally {
        delete process.env.PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN;
      }
    });

    it.each([
      ["company member", nonAdminActor],
      ["agent", { type: "agent", agentId: "agent-1", companyId: "company-1" }],
      ["anonymous caller", { type: "none" }],
    ])("does not expose the instance-wide work report to a %s", async (_name, actor) => {
      const res = await request(createApp(actor)).get("/api/instance/task-drain?idleSleepSafety=1");
      expect(res.status).toBe(403);
      expect(mockReadIdleSleepSafety).not.toHaveBeenCalled();
    });

    it("awaits stored status", async () => {
      mockHeartbeatService.getTaskDrainStatus.mockResolvedValue({ draining: true, lease, persistedRunningRuns: 2, quiescent: false });
      const result = await request(createApp(admin)).get("/api/instance/task-drain");
      expect(result.status).toBe(200);
      expect(result.body.persistedRunningRuns).toBe(2);
    });

    it("acquires for the authenticated owner and audits each company in the lease transaction", async () => {
      const result = await request(createApp(admin)).post("/api/instance/task-drain").send({ ttlMs: 1000 });
      expect(result.status).toBe(200);
      expect(result.body).toEqual(lease);
      expect(mockTaskDrain.acquire).toHaveBeenCalledWith("admin-1", { ttlMs: 1000 }, expect.any(Function));
      expect(mockLogActivity).toHaveBeenCalledTimes(2);
      for (const call of mockLogActivity.mock.calls) {
        expect(call[0]).toBe(TX_SENTINEL);
        expect(call[1]).toMatchObject({ action: "instance.task_drain.started", details: lease });
      }
      expect(mockPublishActivity).toHaveBeenCalledTimes(2);
    });

    it("releases only the supplied lease with the authenticated owner", async () => {
      const result = await request(createApp(admin)).delete("/api/instance/task-drain").send({ leaseId: lease.leaseId });
      expect(result.status).toBe(200);
      expect(mockTaskDrain.release).toHaveBeenCalledWith("admin-1", lease.leaseId, expect.any(Function));
      expect(mockLogActivity).toHaveBeenCalledTimes(2);
      expect(mockHeartbeatService.stopTaskDrain).not.toHaveBeenCalled();
    });

    it.each([null, 0, -1, 86400001])("rejects invalid finite durations: %s", async (ttlMs) => {
      expect((await request(createApp(admin)).post("/api/instance/task-drain").send({ ttlMs })).status).toBe(400);
      expect(mockTaskDrain.acquire).not.toHaveBeenCalled();
    });

    it("requires the lease ID for release", async () => {
      expect((await request(createApp(admin)).delete("/api/instance/task-drain").send({})).status).toBe(400);
      expect(mockTaskDrain.release).not.toHaveBeenCalled();
    });

    it.each([
      { ...admin, isInstanceAdmin: false },
      { type: "agent", agentId: "agent-1", source: "agent_key", companyId: "company-1" },
    ])("rejects writes without instance administrator access", async (actor) => {
      expect((await request(createApp(actor)).post("/api/instance/task-drain").send({})).status).toBe(403);
      expect((await request(createApp(actor)).delete("/api/instance/task-drain").send({ leaseId: lease.leaseId })).status).toBe(403);
      expect(mockTaskDrain.acquire).not.toHaveBeenCalled();
      expect(mockTaskDrain.release).not.toHaveBeenCalled();
    });

    it("reports persistence failures without publication", async () => {
      mockTaskDrain.acquire.mockRejectedValue(new Error("storage unavailable"));
      expect((await request(createApp(admin)).post("/api/instance/task-drain").send({})).status).toBe(500);
      expect(mockPublishActivity).not.toHaveBeenCalled();
    });

    it("keeps a committed lease when activity publication fails", async () => {
      mockPublishActivity.mockImplementation(() => { throw new Error("publication unavailable"); });
      expect((await request(createApp(admin)).post("/api/instance/task-drain").send({})).status).toBe(200);
    });
  });

  describe("cloud lifecycle read-back and unarchive", () => {
    const STACK_ID = "stack-lifecycle-routes";
    const adminActor = {
      type: "board",
      userId: "paperclip-cloud",
      source: "cloud_control",
      isInstanceAdmin: true,
      companyIds: [],
    };
    const memberActor = {
      type: "board",
      userId: "member-1",
      source: "cloud_tenant",
      isInstanceAdmin: false,
      companyIds: ["company-1"],
    };
    // The pinned primary company id the routes derive from the stack id.
    let primaryId: string;

    beforeEach(async () => {
      process.env.PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN = "test-server-token";
      process.env.PAPERCLIP_CLOUD_STACK_ID = STACK_ID;
      const { cloudTenantPrimaryCompanyId } = await vi.importActual<
        typeof import("../services/cloud-instance.js")
      >("../services/cloud-instance.js");
      primaryId = cloudTenantPrimaryCompanyId(STACK_ID);
      mockCompanyRows = [];
    });
    afterEach(() => {
      delete process.env.PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN;
      delete process.env.PAPERCLIP_CLOUD_STACK_ID;
    });

    it("reports the primary company status and how many other companies are not archived", async () => {
      mockCompanyRows = [
        { id: primaryId, status: "archived" },
        { id: "company-sibling-live", status: "active" },
        { id: "company-sibling-paused", status: "paused" },
        { id: "company-sibling-archived", status: "archived" },
      ];
      const app = await createApp(adminActor);

      const res = await request(app).get("/api/instance/lifecycle");

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        primaryCompanyId: primaryId,
        primaryCompanyStatus: "archived",
        // paused counts: any non-archived sibling keeps the stack alive.
        otherUnarchivedCompanyCount: 2,
      });
    });

    it("reports a missing primary company without failing", async () => {
      mockCompanyRows = [{ id: "company-other", status: "active" }];
      const app = await createApp(adminActor);

      const res = await request(app).get("/api/instance/lifecycle");

      expect(res.status).toBe(200);
      expect(res.body.primaryCompanyStatus).toBe("missing");
    });

    it("hides the cross-company lifecycle summary from non-admin board members", async () => {
      mockCompanyRows = [{ id: primaryId, status: "archived" }];
      const app = await createApp(memberActor);

      const res = await request(app).get("/api/instance/lifecycle");

      expect(res.status).toBe(403);
    });

    it("answers 404 when the instance is not cloud-managed", async () => {
      delete process.env.PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN;
      delete process.env.PAPERCLIP_CLOUD_STACK_ID;
      const readRes = await request(await createApp(adminActor)).get("/api/instance/lifecycle");
      expect(readRes.status).toBe(404);

      // The admin gate runs first, so prove the 404 with an admin actor.
      const unarchiveRes = await request(await createApp(adminActor))
        .post("/api/instance/lifecycle/unarchive-primary")
        .send({});
      expect(unarchiveRes.status).toBe(404);
      expect(mockCompanyService.update).not.toHaveBeenCalled();
    });

    it("unarchives an archived primary company as a system actor", async () => {
      mockCompanyService.getById.mockResolvedValue({ id: "", status: "archived" });
      mockCompanyService.update.mockImplementation(async (id: string) => ({ id, status: "active" }));
      const app = await createApp(adminActor);

      const res = await request(app)
        .post("/api/instance/lifecycle/unarchive-primary")
        .send({});

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ status: "active", changed: true });
      expect(mockCompanyService.update).toHaveBeenCalledWith(
        primaryId,
        { status: "active" },
        { actorType: "system", actorId: "paperclip-cloud", agentId: null, runId: null },
      );
    });

    it("attributes a human admin's unarchive to that admin, not to Cloud", async () => {
      mockCompanyService.getById.mockResolvedValue({ id: "", status: "archived" });
      mockCompanyService.update.mockImplementation(async (id: string) => ({ id, status: "active" }));
      const humanAdmin = {
        type: "board",
        userId: "human-admin",
        source: "session",
        isInstanceAdmin: true,
        companyIds: ["company-1"],
      };
      const app = await createApp(humanAdmin);

      const res = await request(app)
        .post("/api/instance/lifecycle/unarchive-primary")
        .send({});

      expect(res.status).toBe(200);
      expect(mockCompanyService.update).toHaveBeenCalledWith(
        primaryId,
        { status: "active" },
        expect.objectContaining({ actorType: "user", actorId: "human-admin" }),
      );
    });

    it("is idempotent: an unarchived primary company reports changed:false", async () => {
      mockCompanyService.getById.mockResolvedValue({ id: "", status: "active" });
      const app = await createApp(adminActor);

      const res = await request(app)
        .post("/api/instance/lifecycle/unarchive-primary")
        .send({});

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ status: "active", changed: false });
      expect(mockCompanyService.update).not.toHaveBeenCalled();
    });

    it("requires instance admin rights to unarchive", async () => {
      const app = await createApp(memberActor);

      const res = await request(app)
        .post("/api/instance/lifecycle/unarchive-primary")
        .send({});

      expect(res.status).toBe(403);
      expect(mockCompanyService.update).not.toHaveBeenCalled();
    });
  });
});
