import { stageSshEnvironment } from "./ssh-environment.js";
import { randomUUID } from "node:crypto";
import { SshTransportError, sshConnectTimeoutSec, withSshTransportRetry } from "./ssh-transport.js";
import { trackSshWriterCommand } from "./ssh-writer-termination.js";
import { execFile, spawn } from "node:child_process";
import { constants as fsConstants, promises as fs } from "node:fs";
import type { CommandManagedRuntimeRunner } from "./command-managed-runtime.js";
import type { RunProcessResult } from "./server-utils.js";
import { MAX_SANDBOX_SYNC_TIMEOUT_MS, type SandboxSyncOperation, type SandboxSyncResult } from "./sandbox-managed-runtime.js";
import { createSshAuthArgs } from "./ssh-auth.js";
import { streamLocalFileToSsh, streamSshToLocalFile } from "./ssh-transfer-progress.js";
import {
  type SshConnectionConfig,
  type SshCommandResult,
  type SshRemoteExecutionSpec,
  shellQuote,
  isValidShellEnvKey,
} from "./ssh-config.js";

export { createSshAuthArgs } from "./ssh-auth.js";

const SSH_STDIN_COMMAND = "IFS= read -r paperclip_ssh_command_b64 || exit 125; paperclip_ssh_command=$(printf '%s' \"$paperclip_ssh_command_b64\" | base64 -d) || exit 125; unset paperclip_ssh_command_b64; eval \"$paperclip_ssh_command\"";

// Login-profile sourcing shared by runSshCommand and buildSshSpawnTarget.
// `command .` removes the POSIX special-builtin behavior of `.`: under dash
// (/bin/sh on Debian and Ubuntu), a bash-only line in a profile such as
// `export -a` would otherwise exit the whole shell before `|| true` runs. With
// `command .`, the profile stops at the failing line, the exports made before
// it stay in effect, and the wrapper goes on to run the command.
const LOGIN_PROFILE_SOURCE_LINES = [
  'if [ -f /etc/profile ]; then command . /etc/profile >/dev/null 2>&1 || true; fi',
  'if [ -f "$HOME/.profile" ]; then command . "$HOME/.profile" >/dev/null 2>&1 || true; fi',
  'if [ -f "$HOME/.bash_profile" ]; then command . "$HOME/.bash_profile" >/dev/null 2>&1 || true; elif [ -f "$HOME/.bashrc" ]; then command . "$HOME/.bashrc" >/dev/null 2>&1 || true; fi',
  'if [ -f "$HOME/.zprofile" ]; then command . "$HOME/.zprofile" >/dev/null 2>&1 || true; fi',
];

async function transferSshWorkspaceFiles(spec: SshRemoteExecutionSpec, direction: "in" | "out",
  operations: SandboxSyncOperation[], minimumTimeoutMs = 300_000): Promise<SandboxSyncResult> {
  if (!Number.isFinite(minimumTimeoutMs) || minimumTimeoutMs <= 0) throw new Error("Invalid SSH transfer timeout");
  const timeoutMs = Math.min(MAX_SANDBOX_SYNC_TIMEOUT_MS, Math.max(300_000, minimumTimeoutMs));
  for (const operation of operations) {
    if (operation.postUploadCommands?.length || operation.files.some(file =>
      file.kind !== "file" && !(direction === "out" && file.kind === "directory" && file.followSymlinks !== true))) {
      throw new Error("SSH workspace transport supports archive files only");
    }
  }
  const results: SandboxSyncResult["operations"] = [];
  for (const operation of operations) {
    let bytesTransferred = 0;
    for (const file of operation.files) {
      if (direction === "in") {
        const source = await fs.lstat(file.sourcePath);
        if (!source.isFile()) throw new Error("SSH archive source must be a regular file");
        const temporary = `${file.targetPath}.upload-${randomUUID()}`;
        await streamLocalFileToSsh({ spec, localFile: file.sourcePath, timeoutMs,
          remoteScript: `umask 077; trap ${shellQuote(`rm -f ${shellQuote(temporary)}`)} EXIT; cat > ${shellQuote(temporary)} && mv -f ${shellQuote(temporary)} ${shellQuote(file.targetPath)}` });
        bytesTransferred += source.size;
      } else if (file.kind === "directory") {
        const { syncDirectoryFromSsh } = await import("./ssh-sync.js");
        const preserveSourceEntries = file.preserveSourceEntries === true;
        await syncDirectoryFromSsh({
          spec,
          remoteDir: file.sourcePath,
          localDir: file.targetPath,
          timeoutMs,
          ...(preserveSourceEntries
            ? { literalExclude: file.exclude ?? [], preserveSourceEntries: true }
            : { exclude: file.exclude ?? [] }),
        });
      } else {
        await streamSshToLocalFile({ spec, localFile: file.targetPath, timeoutMs, exclusive: true,
          remoteScript: `test -f ${shellQuote(file.sourcePath)} && test ! -L ${shellQuote(file.sourcePath)} && cat ${shellQuote(file.sourcePath)}` });
        bytesTransferred += (await fs.stat(file.targetPath)).size;
      }
    }
    results.push({ operationId: operation.operationId, filesTransferred: operation.files.length, bytesTransferred });
  }
  return { operations: results };
}

export function createSshCommandManagedRuntimeRunner(input: {
  spec: SshRemoteExecutionSpec;
  defaultCwd?: string | null;
  maxBufferBytes?: number | null;
  fileSync?: boolean;
}): CommandManagedRuntimeRunner {
  const defaultCwd = input.defaultCwd?.trim() || input.spec.remoteCwd;
  const maxBufferBytes =
    typeof input.maxBufferBytes === "number" && Number.isFinite(input.maxBufferBytes) && input.maxBufferBytes > 0
      ? Math.trunc(input.maxBufferBytes)
      : 1024 * 1024;

  return {
    ...(input.fileSync ? {
      syncIn: (operations, options) => transferSshWorkspaceFiles(input.spec, "in", operations, options?.minimumTimeoutMs),
      syncOut: (operations, options) => transferSshWorkspaceFiles(input.spec, "out", operations, options?.minimumTimeoutMs),
    } satisfies Pick<CommandManagedRuntimeRunner, "syncIn" | "syncOut"> : {}),
    execute: async (commandInput): Promise<RunProcessResult> => {
      const startedAt = new Date().toISOString();
      const command = commandInput.command.trim();
      const args = commandInput.args ?? [];
      const cwd = commandInput.cwd?.trim() || defaultCwd;
      const envEntries = Object.entries(commandInput.env ?? {})
        .filter((entry): entry is [string, string] => typeof entry[1] === "string");
      for (const [key] of envEntries) {
        if (!isValidShellEnvKey(key)) {
          throw new Error(`Invalid SSH environment variable key: ${key}`);
        }
      }
      const commandScript = `exec ${[shellQuote(command), ...args.map((arg) => shellQuote(arg))].join(" ")}`;
      const remoteCommand = `cd ${shellQuote(cwd)} && ${commandScript}`;

      try {
        const result = await runSshCommand(input.spec, remoteCommand, {
          env: commandInput.env,
          stdin: commandInput.stdin,
          timeoutMs: commandInput.timeoutMs,
          maxBuffer: maxBufferBytes,
        });
        if (result.stdout) await commandInput.onLog?.("stdout", result.stdout);
        if (result.stderr) await commandInput.onLog?.("stderr", result.stderr);
        return {
          exitCode: 0,
          signal: null,
          timedOut: false,
          stdout: result.stdout,
          stderr: result.stderr,
          pid: null,
          startedAt,
        };
      } catch (error) {
        if (error instanceof SshTransportError) throw error;
        const failure = error as {
          stdout?: unknown;
          stderr?: unknown;
          code?: unknown;
          signal?: unknown;
          killed?: unknown;
        };
        const stdout = typeof failure.stdout === "string" ? failure.stdout : "";
        const stderr = typeof failure.stderr === "string"
          ? failure.stderr
          : error instanceof Error
            ? error.message
            : String(error);
        if (stdout) await commandInput.onLog?.("stdout", stdout);
        if (stderr) await commandInput.onLog?.("stderr", stderr);
        return {
          exitCode: typeof failure.code === "number" ? failure.code : null,
          signal: typeof failure.signal === "string" ? failure.signal : null,
          timedOut: failure.killed === true,
          stdout,
          stderr,
          pid: null,
          startedAt,
        };
      }
    },
  };
}

export async function execFileText(
  file: string,
  args: string[],
  options: {
    timeout?: number;
    maxBuffer?: number;
  } = {},
): Promise<SshCommandResult> {
  return await new Promise<SshCommandResult>((resolve, reject) => {
    execFile(
      file,
      args,
      {
        timeout: options.timeout ?? 15_000,
        maxBuffer: options.maxBuffer ?? 1024 * 128,
        ...(file === "ssh" ? { killSignal: "SIGKILL" as const } : {}),
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(Object.assign(error, { stdout: stdout ?? "", stderr: stderr ?? "" }));
          return;
        }
        resolve({
          stdout: stdout ?? "",
          stderr: stderr ?? "",
        });
      },
    );
  });
}

async function spawnText(
  file: string,
  args: string[],
  options: {
    stdin?: string;
    timeout?: number;
    maxBuffer?: number;
  } = {},
): Promise<SshCommandResult> {
  return await new Promise<SshCommandResult>((resolve, reject) => {
    const child = spawn(file, args, {
      stdio: [options.stdin != null ? "pipe" : "ignore", "pipe", "pipe"],
    });

    const maxBuffer = options.maxBuffer ?? 1024 * 128;
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    let stdinError: Error | null = null;

    const finishReject = (error: Error & { stdout?: string; stderr?: string; code?: number | null; killed?: boolean }) => {
      if (settled) return;
      settled = true;
      error.stdout = stdout;
      error.stderr = stderr;
      error.killed = timedOut;
      reject(error);
    };

    const append = (
      streamName: "stdout" | "stderr",
      chunk: unknown,
    ) => {
      const text = String(chunk);
      if (streamName === "stdout") {
        stdout += text;
      } else {
        stderr += text;
      }
      if (Buffer.byteLength(stdout, "utf8") > maxBuffer || Buffer.byteLength(stderr, "utf8") > maxBuffer) {
        child.kill("SIGTERM");
        finishReject(Object.assign(new Error(`Process output exceeded maxBuffer of ${maxBuffer} bytes.`), {
          code: null,
        }));
      }
    };

    let killEscalation: NodeJS.Timeout | null = null;
    const timeout = options.timeout && options.timeout > 0
      ? setTimeout(() => {
          timedOut = true;
          child.kill("SIGTERM");
          // Escalate to SIGKILL after a 5s grace window so a hung remote
          // command that ignores SIGTERM cannot keep the child alive
          // indefinitely.
          killEscalation = setTimeout(() => {
            try {
              child.kill("SIGKILL");
            } catch {
              // child may have already exited between the SIGTERM and the
              // escalation — that's fine.
            }
          }, 5_000);
          killEscalation.unref?.();
        }, options.timeout)
      : null;

    const clearTimers = () => {
      if (timeout) clearTimeout(timeout);
      if (killEscalation) clearTimeout(killEscalation);
    };

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => {
      append("stdout", chunk);
    });
    child.stderr?.on("data", (chunk) => {
      append("stderr", chunk);
    });

    child.on("error", (error) => {
      clearTimers();
      finishReject(Object.assign(error, { code: null }));
    });

    child.on("close", (code, signal) => {
      clearTimers();
      if (settled) return;
      settled = true;
      if (code === 0) {
        if (stdinError) {
          reject(Object.assign(stdinError, { stdout, stderr, signal, killed: timedOut }));
          return;
        }
        resolve({ stdout, stderr });
        return;
      }
      reject(Object.assign(new Error(stderr.trim() || stdout.trim() || `Process exited with code ${code ?? -1}`), {
        stdout,
        stderr,
        code,
        signal,
        killed: timedOut,
      }));
    });

    if (options.stdin != null && child.stdin) {
      // Wait for close before rejecting so remote cleanup cannot race the upload.
      child.stdin.on("error", (error) => { stdinError = error; });
      child.stdin.end(options.stdin);
    }
  });
}

export async function runLocalGit(
  localDir: string,
  args: string[],
  options: {
    timeout?: number;
    maxBuffer?: number;
  } = {},
): Promise<SshCommandResult> {
  return await execFileText("git", ["-C", localDir, ...args], options);
}

export async function commandExists(command: string): Promise<boolean> {
  return (await resolveCommandPath(command)) !== null;
}

export async function resolveCommandPath(command: string): Promise<string | null> {
  try {
    const result = await execFileText("sh", ["-c", `command -v ${shellQuote(command)}`], {
      timeout: 5_000,
      maxBuffer: 8 * 1024,
    });
    const resolved = result.stdout.trim().split("\n")[0]?.trim() ?? "";
    return resolved.length > 0 ? resolved : null;
  } catch {
    return null;
  }
}

export async function runSshScript(
  config: SshConnectionConfig,
  script: string,
  options: {
    timeoutMs?: number;
    maxBuffer?: number;
  } = {},
): Promise<SshCommandResult> {
  return await runSshCommand(
    config,
    script,
    options,
  );
}

export async function runSshCommand(
  config: SshConnectionConfig,
  remoteCommand: string,
  options: {
    env?: Record<string, string>;
    stdin?: string;
    timeoutMs?: number;
    maxBuffer?: number;
  } = {},
): Promise<SshCommandResult> {
  return withSshTransportRetry(
    timeoutMs => runSshCommandOnce(config, remoteCommand, { ...options, timeoutMs }),
    options.timeoutMs,
  );
}

/** Runs a command with NO login-profile sourcing and a reset environment (`env -i`, fixed PATH,
 * absolute interpreter). The SSH user's writable profiles and PATH cannot influence what runs:
 * the stop proof's liveness probe needs exactly that isolation, because a process with write
 * access to the account's profiles could otherwise supply the evidence about itself.
 * One bounded attempt, no transport retry: the caller owns the budget. */
export async function runSshCommandIsolated(
  config: SshConnectionConfig,
  remoteCommand: string,
  options: { env?: Record<string, string>; timeoutMs?: number; maxBuffer?: number } = {},
): Promise<SshCommandResult> {
  let cleanup: () => Promise<void> = () => Promise.resolve();
  try {
    const auth = await createSshAuthArgs(config);
    cleanup = auth.cleanup;
    const sshArgs = [...auth.args];
    const envEntries = Object.entries(options.env ?? {})
      .filter((entry): entry is [string, string] => typeof entry[1] === "string");
    for (const [key] of envEntries) {
      if (!isValidShellEnvKey(key)) {
        throw new Error("Invalid SSH environment variable key: " + key);
      }
    }
    const envArgs = envEntries.map(([key, value]) => key + "=" + shellQuote(value));
    const remoteScript = "exec /usr/bin/env -i PATH=/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin " +
      [...envArgs, "/bin/sh", "-c", shellQuote(remoteCommand)].join(" ");
    sshArgs.push(
      "-p",
      String(config.port),
      `${config.username}@${config.host}`,
      `sh -c ${shellQuote(remoteScript)}`,
    );
    return await spawnText("ssh", sshArgs, {
      timeout: options.timeoutMs ?? 15_000,
      maxBuffer: options.maxBuffer ?? 1024 * 128,
    });
  } finally {
    await cleanup();
  }
}

async function runSshCommandOnce(
  config: SshConnectionConfig,
  remoteCommand: string,
  options: { env?: Record<string, string>; stdin?: string; timeoutMs: number; maxBuffer?: number },
): Promise<SshCommandResult> {
  const deadline = Date.now() + options.timeoutMs;
  const remaining = () => Math.max(1, deadline - Date.now());
  let cleanup: () => Promise<void> = () => Promise.resolve();
  try {
    const auth = await createSshAuthArgs(config);
    cleanup = auth.cleanup;
    const sshArgs = [...auth.args];
    const environment = await stageSshEnvironment(options.env ?? {}, (command, stdin) =>
      runSshCommandOnce(config, command, { stdin, timeoutMs: remaining() }));
    cleanup = async () => { try { await environment.cleanup(); } finally { await auth.cleanup(); } };
    // Read login profiles before applying explicit environment overrides.
    const remoteScript = [
      ...LOGIN_PROFILE_SOURCE_LINES,
      environment.wrap(`exec sh -c ${shellQuote(remoteCommand)}`),
    ].join(" && ");

    const marker = `paperclip-ssh-exit-${randomUUID()}:`;
    const startMarker = `\x1e${marker}started\x1f`;
    const framedScript = `printf '%s' ${shellQuote(startMarker)} >&2; ( ${remoteScript} ); paperclip_status=$?; printf '\\036${marker}%s\\037' "$paperclip_status" >&2; exit "$paperclip_status"`;
    sshArgs.push(
      "-p",
      String(config.port),
      `${config.username}@${config.host}`,
      `sh -c ${shellQuote(SSH_STDIN_COMMAND)}`,
    );

    try {
      const result = await spawnText("ssh", sshArgs, {
        stdin: Buffer.from(framedScript).toString("base64") + "\n" + (options.stdin ?? ""),
        timeout: remaining(),
        maxBuffer: options.maxBuffer ?? 1024 * 128,
      });
      result.stderr = result.stderr.replace(startMarker, "").replace(new RegExp(`\\x1e${marker}\\d+\\x1f`), "");
      return result;
    } catch (error) {
      const failure = error as Error & {
        stderr?: string; code?: string | number; killed?: boolean;
        remoteCommandExited?: boolean; remoteCommandStarted?: boolean;
      };
      const frame = new RegExp(`\\x1e${marker}\\d+\\x1f`);
      const started = failure.stderr?.includes(startMarker) ?? false;
      failure.remoteCommandStarted = started;
      if (!started && failure.killed) failure.code = "ETIMEDOUT";
      if (typeof failure.stderr === "string" && frame.test(failure.stderr)) {
        failure.remoteCommandExited = true;
        failure.stderr = failure.stderr.replace(frame, "");
      }
      failure.stderr = failure.stderr?.replace(startMarker, "");
      throw error;
    }
  } finally {
    await cleanup();
  }
}

export async function buildSshSpawnTarget(input: {
  spec: SshRemoteExecutionSpec;
  command: string;
  args: string[];
  env: Record<string, string>;
}): Promise<{
  command: string;
  args: string[];
  stdinPrefix: string;
  cleanup: () => Promise<void>;
}> {
  for (const key of Object.keys(input.env)) {
    if (!isValidShellEnvKey(key)) {
      throw new Error(`Invalid SSH environment variable key: ${key}`);
    }
  }
  const auth = await createSshAuthArgs(input.spec);
  const sshArgs = [...auth.args];
  let environment;
  try {
    environment = await stageSshEnvironment(input.env, (command, stdin) =>
      runSshCommand(input.spec, command, { stdin }));
  } catch (error) {
    await auth.cleanup();
    throw error;
  }
  try {
    const remoteCommandParts = [shellQuote(input.command), ...input.args.map((arg) => shellQuote(arg))].join(" ");
    // Read login profiles before applying explicit environment overrides.
    const remoteScript = [
      ...LOGIN_PROFILE_SOURCE_LINES,
      `cd ${shellQuote(input.spec.remoteCwd)}`,
      trackSshWriterCommand(
        environment.wrap(`exec ${remoteCommandParts}`),
        input.spec.remoteWorkspacePath,
        input.env.PAPERCLIP_RUN_ID,
      ),
    ].join(" && ");

    sshArgs.push(
      "-p",
      String(input.spec.port),
      `${input.spec.username}@${input.spec.host}`,
      `sh -c ${shellQuote(SSH_STDIN_COMMAND)}`,
    );

    return {
      command: "ssh",
      args: sshArgs,
      stdinPrefix: Buffer.from(remoteScript).toString("base64") + "\n",
      cleanup: async () => { try { await environment.cleanup(); } finally { await auth.cleanup(); } },
    };
  } catch (error) {
    await environment.cleanup();
    await auth.cleanup();
    throw error;
  }
}

export async function ensureSshWorkspaceReady(
  config: SshConnectionConfig,
  options: { timeoutMs?: number } = {},
): Promise<{ remoteCwd: string }> {
  const result = await runSshCommand(
    config,
    `mkdir -p ${shellQuote(config.remoteWorkspacePath)} && cd ${shellQuote(config.remoteWorkspacePath)} && pwd`,
    options,
  );
  return {
    remoteCwd: result.stdout.trim(),
  };
}

export async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath, fsConstants.F_OK);
    return true;
  } catch {
    return false;
  }
}
