import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  createFileSystemSandboxCallbackBridgeQueueClient,
  getSandboxCallbackBridgeServerSource,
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
  it("exits at the lifetime cap and accepts no further requests", async () => {
    const gateway = await startGateway({ PAPERCLIP_BRIDGE_MAX_LIFETIME_MS: "900" });
    const code = await gateway.exits;
    expect(code).toBe(0);
    expect(gateway.stderr()).toContain("lifetime cap reached");
    await expectRefused(gateway.port);
  }, 20_000);
});

describe("host worker follows the gateway", () => {
  it("stops polling once the gateway it has seen exits", async () => {
    const gateway = await startGateway({ PAPERCLIP_BRIDGE_MAX_LIFETIME_MS: "900" });
    const base = createFileSystemSandboxCallbackBridgeQueueClient();
    let polls = 0;
    const counting = {
      ...base,
      listJsonFiles: async (dir: string) => {
        polls += 1;
        return base.listJsonFiles(dir);
      },
    };
    const worker = await startSandboxCallbackBridgeWorker({
      client: counting,
      queueDir: gateway.queueDir,
      pollIntervalMs: 50,
      handleRequest: async () => ({ status: 200, body: "{}" }),
    });
    try {
      const code = await gateway.exits;
      expect(code).toBe(0);
      // Let the worker notice the missing ready file, then confirm it stopped.
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      const settledPolls = polls;
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      expect(polls).toBe(settledPolls);
    } finally {
      await worker.stop({ drainTimeoutMs: 50 });
    }
  }, 20_000);
});
