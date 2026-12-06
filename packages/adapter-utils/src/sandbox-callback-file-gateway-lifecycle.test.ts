import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  createFileSystemSandboxCallbackBridgeQueueClient,
  getSandboxCallbackBridgeServerSource,
  sandboxCallbackBridgeDirectories,
  startSandboxCallbackBridgeWorker,
} from "./sandbox-callback-bridge.js";

const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function startGateway(env: Record<string, string>) {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-lifecycle-"));
  roots.push(root);
  const entrypoint = path.join(root, "paperclip-bridge-server.mjs");
  await writeFile(entrypoint, getSandboxCallbackBridgeServerSource(), "utf8");
  const queueDir = path.join(root, "queue");
  await mkdir(queueDir, { recursive: true });
  const child = spawn(process.execPath, [entrypoint], {
    env: {
      PATH: process.env.PATH ?? "",
      PAPERCLIP_API_BRIDGE_MODE: "queue_v1",
      PAPERCLIP_BRIDGE_QUEUE_DIR: queueDir,
      PAPERCLIP_BRIDGE_TOKEN: "test-token",
      PAPERCLIP_BRIDGE_HOST: "127.0.0.1",
      PAPERCLIP_BRIDGE_PORT: "0",
      ...env,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr?.on("data", (chunk) => { stderr += String(chunk); });
  const exits = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
  const readyPath = path.join(queueDir, "ready.json");
  const deadline = Date.now() + 10_000;
  let ready: { port: number } | null = null;
  while (Date.now() < deadline) {
    ready = await readFile(readyPath, "utf8").then((body) => JSON.parse(body) as { port: number }, () => null);
    if (ready) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (!ready) {
    child.kill("SIGKILL");
    throw new Error(`gateway did not become ready; stderr: ${stderr}`);
  }
  return { child, exits, stderr: () => stderr, port: ready.port, queueDir };
}

async function expectRefused(port: number) {
  await expect(new Promise<void>((resolve, reject) => {
    const socket = net.connect({ host: "127.0.0.1", port }, () => {
      socket.destroy();
      reject(new Error("connection was accepted after exit"));
    });
    socket.on("error", () => resolve());
  })).resolves.toBeUndefined();
}

describe("sandbox bridge lifetime", () => {
  it("exits when the run heartbeat goes stale and accepts no further requests", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "bridge-heartbeat-"));
    roots.push(root);
    const heartbeatFile = path.join(root, "host.heartbeat");
    await writeFile(heartbeatFile, String(Date.now()), "utf8");
    const gateway = await startGateway({
      PAPERCLIP_BRIDGE_HEARTBEAT_FILE: heartbeatFile,
      PAPERCLIP_BRIDGE_HEARTBEAT_TIMEOUT_MS: "500",
      PAPERCLIP_BRIDGE_MAX_LIFETIME_MS: "0",
    });
    // No one refreshes the heartbeat: the run owner is gone.
    const code = await gateway.exits;
    expect(code).toBe(0);
    expect(gateway.stderr()).toContain("run heartbeat stale");
    await expectRefused(gateway.port);
  });

  it("exits at the lifetime cap even while the heartbeat stays fresh", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "bridge-lifetime-"));
    roots.push(root);
    const heartbeatFile = path.join(root, "host.heartbeat");
    await writeFile(heartbeatFile, String(Date.now()), "utf8");
    const refresher = setInterval(() => {
      void writeFile(heartbeatFile, String(Date.now()), "utf8").catch(() => undefined);
    }, 100);
    try {
      const gateway = await startGateway({
        PAPERCLIP_BRIDGE_HEARTBEAT_FILE: heartbeatFile,
        PAPERCLIP_BRIDGE_HEARTBEAT_TIMEOUT_MS: "5000",
        PAPERCLIP_BRIDGE_MAX_LIFETIME_MS: "900",
      });
      const code = await gateway.exits;
      expect(code).toBe(0);
      expect(gateway.stderr()).toContain("lifetime cap reached");
    } finally {
      clearInterval(refresher);
    }
  }, 20_000);
});

describe("bridge host worker heartbeat", () => {
  it("keeps the heartbeat fresh while a long request is in flight", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "bridge-worker-heartbeat-"));
    roots.push(root);
    const queueDir = path.join(root, "queue");
    const directories = sandboxCallbackBridgeDirectories(queueDir);
    await mkdir(directories.requestsDir, { recursive: true });
    const worker = await startSandboxCallbackBridgeWorker({
      client: createFileSystemSandboxCallbackBridgeQueueClient(),
      queueDir,
      pollIntervalMs: 50,
      heartbeatIntervalMs: 300,
      handleRequest: async () => {
        // Longer than the heartbeat interval: the refresh must happen DURING
        // the request, independently of the poll loop.
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        return { status: 200, body: "{}" };
      },
    });
    try {
      const heartbeatFile = path.join(directories.rootDir, "host.heartbeat");
      await writeFile(
        path.join(directories.requestsDir, "slow.json"),
        JSON.stringify({
          id: "slow", method: "GET", path: "/api/agents/me", query: "",
          headers: { authorization: "Bearer test-token" }, body: "",
          createdAt: new Date().toISOString(),
        }),
        "utf8",
      );
      await new Promise((resolve) => setTimeout(resolve, 200));
      const first = (await stat(heartbeatFile)).mtimeMs;
      await new Promise((resolve) => setTimeout(resolve, 700));
      const second = (await stat(heartbeatFile)).mtimeMs;
      expect(second).toBeGreaterThan(first);
    } finally {
      await worker.stop();
    }
  }, 20_000);
});
