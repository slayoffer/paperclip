import type { Db } from "@paperclipai/db";
import { runSshCommand, shellQuote, type SshConnectionConfig } from "@paperclipai/adapter-utils/ssh";
import { resolveEnvironmentDriverConfigForRuntime } from "./environment-config.js";
import { environmentService } from "./environments.js";

/** The liveness of a remote command the local client no longer watches (SYNA-6309, c3).
 * `stopped` is the only passing result; `host_absent` is distinct from `unreadable` (a host
 * that merely stopped answering is NOT absent). See docs/design/remote-execution-stop-proof.md. */
export type SshRemoteLiveness = "stopped" | "alive" | "unreadable" | "host_absent";

export type SshRemoteLivenessProbe = { result: SshRemoteLiveness; resolved: string | null };

export const SSH_REMOTE_LIVENESS_ALIVE = "PAPERCLIP_REMOTE_ALIVE";
export const SSH_REMOTE_LIVENESS_ABSENT = "PAPERCLIP_REMOTE_ABSENT";
export const SSH_REMOTE_LIVENESS_UNREADABLE = "PAPERCLIP_REMOTE_UNREADABLE";
export const SSH_REMOTE_LIVENESS_RESOLVED = "PAPERCLIP_REMOTE_RESOLVED=";

/** One remote process-table scan keyed by the run's workspace directory. Only processes of the
 * login user's own UID are relevant to the workspace, and a same-UID process whose cwd cannot be
 * read makes the whole scan unreadable, so a partial read can never certify `stopped`. The
 * recorded path and its resolution are compared (an acquisition can record a symlink), and a
 * resolution that changed since the lease first recorded it is unreadable, never stopped. Every
 * unusable tool or empty scan is UNREADABLE: an empty result is evidence only when the scan
 * itself worked. */
export function remoteLivenessCommand(remoteCwd: string, recordedResolution = ""): string {
  const cwd = shellQuote(remoteCwd);
  const recorded = shellQuote(recordedResolution);
  return [
    `if [ ! -d /proc/self ]; then echo ${SSH_REMOTE_LIVENESS_UNREADABLE}; exit 0; fi`,
    `if ! command -v readlink >/dev/null 2>&1; then echo ${SSH_REMOTE_LIVENESS_UNREADABLE}; exit 0; fi`,
    `cwd=${cwd}`,
    'resolved=$(readlink -f -- "$cwd" 2>/dev/null) || { echo ' + SSH_REMOTE_LIVENESS_UNREADABLE + '; exit 0; }',
    `echo "${SSH_REMOTE_LIVENESS_RESOLVED}$resolved"`,
    `recorded=${recorded}`,
    `if [ -n "$recorded" ] && [ "$resolved" != "$recorded" ]; then echo ${SSH_REMOTE_LIVENESS_UNREADABLE}; exit 0; fi`,
    'uid=$(id -u 2>/dev/null) || { echo ' + SSH_REMOTE_LIVENESS_UNREADABLE + '; exit 0; }',
    "seen=0",
    'for p in /proc/[0-9]*; do own=$(stat -c %u "$p" 2>/dev/null) || continue; [ "$own" = "$uid" ] || continue',
    // A kernel thread of the same UID has no cwd and an empty cmdline: it is skipped, not read as
    // a failure. Any user-space process with an unreadable cwd makes the scan unreadable.
    'c=$(readlink "$p/cwd" 2>/dev/null) || { if [ -s "$p/cmdline" ]; then echo ' + SSH_REMOTE_LIVENESS_UNREADABLE + '; exit 0; fi; continue; }; seen=$((seen+1))',
    `case "$c" in "$cwd"|"$cwd"/*|"$resolved"|"$resolved"/*) echo ${SSH_REMOTE_LIVENESS_ALIVE}; exit 0;; esac`,
    "done",
    `if [ "$seen" -eq 0 ]; then echo ${SSH_REMOTE_LIVENESS_UNREADABLE}; exit 0; fi`,
    `echo ${SSH_REMOTE_LIVENESS_ABSENT}`,
  ].join("; ");
}

export function parseRemoteLivenessOutput(stdout: string): SshRemoteLivenessProbe {
  const lines = stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const resolvedLine = lines.find(line => line.startsWith(SSH_REMOTE_LIVENESS_RESOLVED));
  const resolved = resolvedLine ? resolvedLine.slice(SSH_REMOTE_LIVENESS_RESOLVED.length) || null : null;
  const known = new Set<string>([
    SSH_REMOTE_LIVENESS_ALIVE, SSH_REMOTE_LIVENESS_ABSENT, SSH_REMOTE_LIVENESS_UNREADABLE,
  ]);
  const markers = lines.filter(line => line.startsWith("PAPERCLIP_REMOTE_") && !line.startsWith(SSH_REMOTE_LIVENESS_RESOLVED));
  // Any unexpected line means the output is not the script's own: it is never readable evidence.
  if (lines.some(line => !line.startsWith(SSH_REMOTE_LIVENESS_RESOLVED) && !known.has(line))) {
    return { result: "unreadable", resolved };
  }
  if (markers.includes(SSH_REMOTE_LIVENESS_ALIVE)) return { result: "alive", resolved };
  if (markers.includes(SSH_REMOTE_LIVENESS_UNREADABLE)) return { result: "unreadable", resolved };
  if (markers.length === 1 && markers[0] === SSH_REMOTE_LIVENESS_ABSENT) return { result: "stopped", resolved };
  return { result: "unreadable", resolved };
}

export function classifyRemoteLivenessOutput(stdout: string): SshRemoteLiveness {
  return parseRemoteLivenessOutput(stdout).result;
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
  config: SshConnectionConfig, remoteCwd: string, recordedResolution = "", timeoutMs = 10_000,
): Promise<SshRemoteLivenessProbe> {
  try {
    const result = await runSshCommand(config, remoteLivenessCommand(remoteCwd, recordedResolution), { timeoutMs, maxBuffer: 64 * 1024 });
    return parseRemoteLivenessOutput(result.stdout);
  } catch (error) {
    return { result: classifyRemoteLivenessError(error), resolved: null };
  }
}

/** Probe the liveness of the remote command of a released workspace lease. The probe proves
 * something only when the environment still resolves to the exact endpoint the lease recorded:
 * an operator who moves the environment to another host makes the probe unreadable, never stopped,
 * and an SSH target whose host identity the client cannot verify is unreadable as well. Any
 * resolution failure (an offline Tailscale peer, a deleted environment) is unreadable too. */
export async function probeLeaseRemoteLiveness(
  db: Db,
  lease: { environmentId: string | null; companyId: string; metadata: Record<string, unknown> | null },
  timeoutMs = 10_000,
): Promise<SshRemoteLivenessProbe> {
  try {
    const remoteCwd = typeof lease.metadata?.remoteCwd === "string" ? lease.metadata.remoteCwd.trim() : "";
    if (!remoteCwd || !lease.environmentId) return { result: "unreadable", resolved: null };
    const environment = await environmentService(db).getById(lease.environmentId);
    if (!environment) return { result: "unreadable", resolved: null };
    const parsed = await resolveEnvironmentDriverConfigForRuntime(db, lease.companyId, environment, {});
    if (parsed.driver !== "ssh") return { result: "unreadable", resolved: null };
    if (parsed.config.host !== lease.metadata?.host || parsed.config.port !== lease.metadata?.port ||
        parsed.config.username !== lease.metadata?.username) return { result: "unreadable", resolved: null };
    // Verified host identity only: with strict checking off the SSH helper ignores any known-hosts
    // file and uses /dev/null, so an unverified endpoint could supply the verdict.
    if (parsed.config.strictHostKeyChecking !== true) return { result: "unreadable", resolved: null };
    const liveness = lease.metadata?.remoteLiveness as Record<string, unknown> | undefined;
    const recordedResolved = typeof lease.metadata?.remoteCwdResolved === "string" ? lease.metadata.remoteCwdResolved : "";
    const recorded = typeof liveness?.resolved === "string" ? liveness.resolved : recordedResolved;
    return await probeSshRemoteExecution(parsed.config, remoteCwd, recorded, timeoutMs);
  } catch {
    return { result: "unreadable", resolved: null };
  }
}
