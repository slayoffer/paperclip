import type { Db } from "@paperclipai/db";
import { runSshCommandIsolated, type SshConnectionConfig } from "@paperclipai/adapter-utils/ssh";
import { resolveEnvironmentDriverConfigForRuntime } from "./environment-config.js";
import { environmentService } from "./environments.js";
import {
  hostKeyFingerprints, readRemoteIdentityPin, verifyRemoteIdentityPin,
  type ObservedRemoteIdentity, type RemoteIdentityPin,
} from "./remote-identity-pin.js";

/** The liveness of a remote command the local client no longer watches (SYNA-6309).
 * `stopped` is the only passing result, and it requires the pin to verify; `host_absent` is
 * distinct from `unreadable` (a host that merely stopped answering is NOT absent).
 * See docs/design/remote-execution-stop-proof.md (rev 5). */
export type SshRemoteLiveness = "stopped" | "alive" | "unreadable" | "host_absent";

export type SshRemoteLivenessProbe = { result: SshRemoteLiveness; resolved: string | null };

export const SSH_REMOTE_LIVENESS_ALIVE = "PAPERCLIP_REMOTE_ALIVE";
export const SSH_REMOTE_LIVENESS_ABSENT = "PAPERCLIP_REMOTE_ABSENT";
export const SSH_REMOTE_LIVENESS_UNREADABLE = "PAPERCLIP_REMOTE_UNREADABLE";
export const SSH_REMOTE_LIVENESS_MACHINE = "PAPERCLIP_REMOTE_MACHINE=";
export const SSH_REMOTE_LIVENESS_RESOLVED = "PAPERCLIP_REMOTE_RESOLVED=";
export const SSH_REMOTE_LIVENESS_INODE = "PAPERCLIP_REMOTE_INODE=";

/** One isolated remote call that observes the identity (machine id, resolution, inode) AND scans
 * the login UID's processes for the pinned workspace. The probe runs through
 * `runSshCommandIsolated` (no profile sourcing, reset environment), so nothing the SSH account
 * can write supplies its own evidence. Paths arrive in the environment (`PIN_CWD`,
 * `PIN_PROBE_ID`), never in the shell command line, so the scan cannot match the probe itself:
 * every process carrying this probe's marker is skipped, and a process whose cmdline CONTAINS
 * the pinned path is alive even after a chdir. Only the login UID is scanned; a user-space
 * process whose cwd cannot be read makes the whole scan unreadable (a kernel thread reads an
 * empty cmdline as CONTENT — proc files always report size 0). */
export function remoteLivenessCommand(): string {
  return [
    'if [ ! -d /proc/self ]; then echo ' + SSH_REMOTE_LIVENESS_UNREADABLE + '; exit 0; fi',
    'machine=$(/bin/cat /etc/machine-id 2>/dev/null || /bin/cat /var/lib/dbus/machine-id 2>/dev/null)',
    'uid=$(/usr/bin/id -u 2>/dev/null) || { echo ' + SSH_REMOTE_LIVENESS_UNREADABLE + '; exit 0; }',
    'resolved=$(/usr/bin/readlink -f -- "$PIN_CWD" 2>/dev/null) || { echo ' + SSH_REMOTE_LIVENESS_UNREADABLE + '; exit 0; }',
    'inode=$(/usr/bin/stat -c %i -- "$resolved" 2>/dev/null) || { echo ' + SSH_REMOTE_LIVENESS_UNREADABLE + '; exit 0; }',
    `echo "${SSH_REMOTE_LIVENESS_MACHINE}$machine"`,
    `echo "${SSH_REMOTE_LIVENESS_RESOLVED}$resolved"`,
    `echo "${SSH_REMOTE_LIVENESS_INODE}$inode"`,
    "seen=0",
    'for p in /proc/[0-9]*; do [ -r "$p/environ" ] && /bin/grep -aq "$PIN_PROBE_ID" "$p/environ" 2>/dev/null && continue',
    'own=$(/usr/bin/stat -c %u "$p" 2>/dev/null) || continue; [ "$own" = "$uid" ] || continue',
    // Token-exact cmdline match: an argument must EQUAL the pinned path or be a child of it, so
    // a sibling like /srv/work-old never counts as /srv/work. The NUL delimiter is written as the
    // tr escape \000 (a literal NUL byte would be dropped by the command transport), and the
    // argument loop reads a temp file so it runs in this shell (no pipe subshell).
    'argf=$(/usr/bin/mktemp 2>/dev/null) || { echo ' + SSH_REMOTE_LIVENESS_UNREADABLE + '; exit 0; }',
    'matched=0',
    '/usr/bin/tr "\\000" "\\n" < "$p/cmdline" > "$argf" 2>/dev/null',
    'while IFS= read -r a; do case "$a" in "$PIN_CWD"|"$PIN_CWD_SUB"*) matched=1;; esac; done < "$argf"',
    '/bin/rm -f "$argf"',
    '[ "$matched" = 1 ] && { echo ' + SSH_REMOTE_LIVENESS_ALIVE + '; exit 0; }',
    'c=$(/usr/bin/readlink "$p/cwd" 2>/dev/null) || { if [ -n "$(/usr/bin/tr -d "\\000" < "$p/cmdline" 2>/dev/null)" ]; then echo ' + SSH_REMOTE_LIVENESS_UNREADABLE + '; exit 0; fi; continue; }; seen=$((seen+1))',
    'case "$c" in "$PIN_CWD"|"$PIN_CWD"/*|"$resolved"|"$resolved"/*) echo ' + SSH_REMOTE_LIVENESS_ALIVE + '; exit 0;; esac',
    "done",
    'if [ "$seen" -eq 0 ]; then echo ' + SSH_REMOTE_LIVENESS_UNREADABLE + '; exit 0; fi',
    'echo ' + SSH_REMOTE_LIVENESS_ABSENT,
  ].join("; ");
}

export type ParsedLivenessScan = {
  result: SshRemoteLiveness;
  resolved: string | null;
  observed: ObservedRemoteIdentity | null;
};

export function parseRemoteLivenessOutput(stdout: string): ParsedLivenessScan {
  const lines = stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const value = (prefix: string) => {
    const line = lines.find(entry => entry.startsWith(prefix));
    return line ? line.slice(prefix.length) || null : null;
  };
  const observed: ObservedRemoteIdentity | null = (() => {
    const machineId = value(SSH_REMOTE_LIVENESS_MACHINE);
    const cwdResolved = value(SSH_REMOTE_LIVENESS_RESOLVED);
    const cwdInode = value(SSH_REMOTE_LIVENESS_INODE);
    return machineId && cwdResolved && cwdInode ? { machineId, cwdResolved, cwdInode } : null;
  })();
  const resolved = observed?.cwdResolved ?? null;
  const identityPrefixes = [SSH_REMOTE_LIVENESS_MACHINE, SSH_REMOTE_LIVENESS_RESOLVED, SSH_REMOTE_LIVENESS_INODE];
  const known = new Set<string>([
    SSH_REMOTE_LIVENESS_ALIVE, SSH_REMOTE_LIVENESS_ABSENT, SSH_REMOTE_LIVENESS_UNREADABLE,
  ]);
  const markers = lines.filter(line => line.startsWith("PAPERCLIP_REMOTE_") && !identityPrefixes.some(prefix => line.startsWith(prefix)));
  // Any unexpected line means the output is not the script's own: it is never readable evidence.
  const hasUnexpected = lines.some(line => !identityPrefixes.some(prefix => line.startsWith(prefix)) && !known.has(line));
  if (hasUnexpected) return { result: "unreadable", resolved, observed };
  if (markers.includes(SSH_REMOTE_LIVENESS_ALIVE)) return { result: "alive", resolved, observed };
  if (markers.includes(SSH_REMOTE_LIVENESS_UNREADABLE)) return { result: "unreadable", resolved, observed };
  if (markers.length === 1 && markers[0] === SSH_REMOTE_LIVENESS_ABSENT) return { result: "stopped", resolved, observed };
  return { result: "unreadable", resolved, observed };
}

export function classifyRemoteLivenessOutput(stdout: string): SshRemoteLiveness {
  return parseRemoteLivenessOutput(stdout).result;
}

/** A vanished route or name is `host_absent`; a resolver saying it failed temporarily is not
 * absence (`unreadable`), and neither is any other failure. */
export function classifyRemoteLivenessError(error: unknown): SshRemoteLiveness {
  const shaped = error as { killed?: unknown; code?: unknown; stderr?: unknown; message?: unknown } | null;
  if (shaped?.killed === true) return "unreadable";
  const text = `${typeof shaped?.stderr === "string" ? shaped.stderr : ""}\n${error instanceof Error ? error.message : typeof shaped?.message === "string" ? shaped.message : ""}`;
  if (/Temporary failure in name resolution|Try again/i.test(text)) return "unreadable";
  // host_absent needs BOTH the SSH client's own exit code (255: no command ever ran) and the
  // client's anchored diagnosis: any remote command's stderr could carry the same words.
  const clientFailure = shaped?.code === 255;
  if (clientFailure && /^ssh: Could not resolve hostname .*: Name or service not known/m.test(text)) return "host_absent";
  if (clientFailure && /^ssh: connect to host .*: No route to host/m.test(text)) return "host_absent";
  return "unreadable";
}

export function newProbeMarker(): string {
  return Math.random().toString(36).slice(2) + Date.now().toString(36);
}

export async function probeSshRemoteExecution(
  config: SshConnectionConfig, remoteCwd: string, timeoutMs = 10_000,
): Promise<SshRemoteLivenessProbe & { observed: ObservedRemoteIdentity | null }> {
  try {
    const result = await runSshCommandIsolated(config, remoteLivenessCommand(), {
      timeoutMs, maxBuffer: 64 * 1024,
      env: { PIN_CWD: remoteCwd, PIN_CWD_SUB: `${remoteCwd.replace(/\/+$/, "")}/`, PIN_PROBE_ID: newProbeMarker() },
    });
    return parseRemoteLivenessOutput(result.stdout);
  } catch (error) {
    return { result: classifyRemoteLivenessError(error), resolved: null, observed: null };
  }
}

/** Probe the liveness of the remote command of a released workspace lease against the identity
 * pinned at acquisition. The probe proves something only when the environment still resolves to
 * the lease's exact endpoint, the host-key set still equals the pin, and the observed machine id,
 * workspace resolution and inode all equal the pin; anything else is `unreadable`, never stopped.
 * A host that is genuinely GONE returns `host_absent` before identity verification (there is no
 * identity left to observe); that is the only path that can ever carry an acceptance. */
export async function probeLeaseRemoteLiveness(
  db: Db,
  lease: { environmentId: string | null; companyId: string; metadata: Record<string, unknown> | null },
  timeoutMs = 10_000,
): Promise<SshRemoteLivenessProbe> {
  try {
    const pin: RemoteIdentityPin | null = readRemoteIdentityPin(lease.metadata);
    if (!pin) return { result: "unreadable", resolved: null };
    if (!lease.environmentId) return { result: "unreadable", resolved: null };
    const environment = await environmentService(db).getById(lease.environmentId);
    if (!environment) return { result: "unreadable", resolved: null };
    const parsed = await resolveEnvironmentDriverConfigForRuntime(db, lease.companyId, environment, {});
    if (parsed.driver !== "ssh") return { result: "unreadable", resolved: null };
    if (parsed.config.host !== lease.metadata?.host || parsed.config.port !== lease.metadata?.port ||
        parsed.config.username !== lease.metadata?.username) return { result: "unreadable", resolved: null };
    if (parsed.config.strictHostKeyChecking !== true) return { result: "unreadable", resolved: null };
    const fingerprints = hostKeyFingerprints(parsed.config.knownHosts, parsed.config.host, parsed.config.port);
    // ONE round trip: the scan command also reports the identity, and the verdict counts only
    // when everything equals the pin.
    const scan = await probeSshRemoteExecution(parsed.config, pin.cwdResolved, timeoutMs);
    if (scan.result === "host_absent") return { result: "host_absent", resolved: null };
    if (verifyRemoteIdentityPin(pin, scan.observed, fingerprints) !== "ok") return { result: "unreadable", resolved: null };
    return { result: scan.result, resolved: scan.resolved };
  } catch {
    return { result: "unreadable", resolved: null };
  }
}
