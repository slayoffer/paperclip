import type { Db } from "@paperclipai/db";
import { runSshCommand, shellQuote, type SshConnectionConfig } from "@paperclipai/adapter-utils/ssh";
import { resolveEnvironmentDriverConfigForRuntime } from "./environment-config.js";
import { environmentService } from "./environments.js";

/** The liveness of a remote command the local client no longer watches (SYNA-6309, c3).
 * `stopped` is the only passing result; `host_absent` is distinct from `unreadable` (a host
 * that merely stopped answering is NOT absent). See docs/design/remote-execution-stop-proof.md. */
export type SshRemoteLiveness = "stopped" | "alive" | "unreadable" | "host_absent";

export const SSH_REMOTE_LIVENESS_ALIVE = "PAPERCLIP_REMOTE_ALIVE";
export const SSH_REMOTE_LIVENESS_ABSENT = "PAPERCLIP_REMOTE_ABSENT";
export const SSH_REMOTE_LIVENESS_UNREADABLE = "PAPERCLIP_REMOTE_UNREADABLE";

/** One remote process-table scan keyed by the run's workspace directory. It reads each process's
 * cwd (not its cmdline), so the probe never matches itself, and compares against both the recorded
 * path and its resolved form, because /proc/<pid>/cwd reports the resolved path while a workspace
 * acquisition can record a symlink. Every unusable tool or empty scan is UNREADABLE, never ABSENT:
 * an empty result is evidence only when the scan itself worked. */
export function remoteLivenessCommand(remoteCwd: string): string {
  const cwd = shellQuote(remoteCwd);
  return [
    `if [ ! -d /proc/self ]; then echo ${SSH_REMOTE_LIVENESS_UNREADABLE}; exit 0; fi`,
    `if ! command -v readlink >/dev/null 2>&1; then echo ${SSH_REMOTE_LIVENESS_UNREADABLE}; exit 0; fi`,
    `cwd=${cwd}`,
    'resolved=$(readlink -f -- "$cwd" 2>/dev/null) || resolved=$cwd',
    "seen=0",
    'for p in /proc/[0-9]*; do c=$(readlink "$p/cwd" 2>/dev/null) || continue; seen=$((seen+1))',
    `case "$c" in "$cwd"|"$cwd"/*|"$resolved"|"$resolved"/*) echo ${SSH_REMOTE_LIVENESS_ALIVE}; exit 0;; esac`,
    "done",
    `if [ "$seen" -eq 0 ]; then echo ${SSH_REMOTE_LIVENESS_UNREADABLE}; exit 0; fi`,
    `echo ${SSH_REMOTE_LIVENESS_ABSENT}`,
  ].join("; ");
}

export function classifyRemoteLivenessOutput(stdout: string): SshRemoteLiveness {
  const lines = stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (lines.includes(SSH_REMOTE_LIVENESS_ALIVE)) return "alive";
  if (lines.includes(SSH_REMOTE_LIVENESS_UNREADABLE)) return "unreadable";
  if (lines.length === 1 && lines[0] === SSH_REMOTE_LIVENESS_ABSENT) return "stopped";
  // Mixed or unexpected output is not readable evidence, so it is never a pass.
  return "unreadable";
}

/** A vanished route or name is `host_absent`; a resolver saying it failed temporarily is not
 * absence (`unreadable`), and neither is any other failure. */
export function classifyRemoteLivenessError(error: unknown): SshRemoteLiveness {
  const shaped = error as { killed?: unknown; stderr?: unknown; message?: unknown } | null;
  if (shaped?.killed === true) return "unreadable";
  const text = `${typeof shaped?.stderr === "string" ? shaped.stderr : ""}\n${error instanceof Error ? error.message : typeof shaped?.message === "string" ? shaped.message : ""}`;
  if (/Temporary failure in name resolution|Try again/i.test(text)) return "unreadable";
  if (/Could not resolve hostname|Name or service not known|No route to host/i.test(text)) return "host_absent";
  return "unreadable";
}

export async function probeSshRemoteExecution(
  config: SshConnectionConfig, remoteCwd: string, timeoutMs = 10_000,
): Promise<SshRemoteLiveness> {
  try {
    const result = await runSshCommand(config, remoteLivenessCommand(remoteCwd), { timeoutMs, maxBuffer: 64 * 1024 });
    return classifyRemoteLivenessOutput(result.stdout);
  } catch (error) {
    return classifyRemoteLivenessError(error);
  }
}

/** Probe the liveness of the remote command of a released workspace lease. The probe proves
 * something only when the environment still resolves to the exact endpoint the lease recorded:
 * an operator who moves the environment to another host makes the probe unreadable, never stopped.
 * Any resolution failure (an offline Tailscale peer, a deleted environment) is unreadable too. */
export async function probeLeaseRemoteLiveness(
  db: Db,
  lease: { environmentId: string | null; companyId: string; metadata: Record<string, unknown> | null },
  timeoutMs = 10_000,
): Promise<SshRemoteLiveness> {
  try {
    const remoteCwd = typeof lease.metadata?.remoteCwd === "string" ? lease.metadata.remoteCwd.trim() : "";
    if (!remoteCwd || !lease.environmentId) return "unreadable";
    const environment = await environmentService(db).getById(lease.environmentId);
    if (!environment) return "unreadable";
    const parsed = await resolveEnvironmentDriverConfigForRuntime(db, lease.companyId, environment, {});
    if (parsed.driver !== "ssh") return "unreadable";
    if (parsed.config.host !== lease.metadata?.host || parsed.config.port !== lease.metadata?.port ||
        parsed.config.username !== lease.metadata?.username) return "unreadable";
    return await probeSshRemoteExecution(parsed.config, remoteCwd, timeoutMs);
  } catch {
    return "unreadable";
  }
}
