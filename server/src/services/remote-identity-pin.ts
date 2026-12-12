import { createHash } from "node:crypto";
import { runSshCommandIsolated, type SshConnectionConfig } from "@paperclipai/adapter-utils/ssh";

/** The identity a workspace lease was acquired against (SYNA-6309 rev 5, probe-only proof).
 * The probe proves a stop only when the machine, the host key and the workspace directory it
 * scans are exactly the ones the launch used; anything unpinned or mismatched is unreadable. */
export type RemoteIdentityPin = {
  version: 1;
  host: string;
  port: number;
  username: string;
  hostKeySha256s: string[];
  /** A pin written by a pre-set head with one stored fingerprint (inclusion semantics). */
  legacy?: boolean;
  machineId: string;
  cwdResolved: string;
  cwdInode: string;
  at: string;
};

export type ObservedRemoteIdentity = {
  machineId: string;
  cwdResolved: string;
  cwdInode: string;
};

export type RemoteIdentityVerdict = "ok" | "missing_pin" | "host_key_mismatch" | "machine_mismatch" | "workspace_mismatch";

export function readRemoteIdentityPin(metadata: Record<string, unknown> | null | undefined): RemoteIdentityPin | null {
  const raw = metadata?.remoteIdentityPin as Record<string, unknown> | undefined;
  if (!raw || raw.version !== 1) return null;
  // Legacy v1 heads stored a single fingerprint; read it as a one-entry set.
  const legacy = !Array.isArray(raw.hostKeySha256s) && typeof raw.hostKeySha256 === "string";
  const pin = { ...raw, ...(legacy ? { legacy: true } : {}), hostKeySha256s: Array.isArray(raw.hostKeySha256s)
    ? raw.hostKeySha256s : typeof raw.hostKeySha256 === "string" ? [raw.hostKeySha256] : undefined } as Partial<RemoteIdentityPin>;
  const complete = typeof pin.host === "string" && pin.host.length > 0 &&
    typeof pin.port === "number" && Number.isInteger(pin.port) &&
    typeof pin.username === "string" && pin.username.length > 0 &&
    Array.isArray(pin.hostKeySha256s) && pin.hostKeySha256s.length > 0 &&
    pin.hostKeySha256s.every(entry => typeof entry === "string" && entry.length > 0) &&
    typeof pin.machineId === "string" && pin.machineId.length > 0 &&
    typeof pin.cwdResolved === "string" && pin.cwdResolved.startsWith("/") &&
    typeof pin.cwdInode === "string" && pin.cwdInode.length > 0 &&
    typeof pin.at === "string";
  return complete ? pin as RemoteIdentityPin : null;
}

/** The fingerprints of the host-key lines a known-hosts text provides for this endpoint. */
export function hostKeyFingerprints(knownHosts: string | null, host: string, port: number): string[] {
  if (!knownHosts) return [];
  // OpenSSH matches a bare name entry only for the default port; any other port needs [host]:port.
  const names = new Set<string>([`[${host}]:${port}`, ...(port === 22 ? [host] : [])]);
  // OpenSSH also accepts wildcard patterns, so their keys are part of what the endpoint may
  // authenticate with and must be pinned too.
  const singlePattern = (pattern: string): boolean => {
    if (!/[*?]/.test(pattern)) return names.has(pattern);
    let regex: RegExp;
    try {
      regex = new RegExp("^" + pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&")
        .replace(/\*/g, ".*").replace(/\?/g, ".") + "$");
    } catch {
      return false;
    }
    return [...names].some(name => regex.test(name));
  };
  // OpenSSH semantics: a line applies when ANY positive pattern matches and NO negated
  // (`!pattern`) pattern matches, so an excluded line never contributes its key.
  const entryMatches = (entry: string): boolean => {
    const patterns = entry.split(",").filter(Boolean);
    const positive = patterns.filter(pattern => !pattern.startsWith("!"));
    const negative = patterns.filter(pattern => pattern.startsWith("!")).map(pattern => pattern.slice(1));
    return positive.some(singlePattern) && !negative.some(singlePattern);
  };
  const out: string[] = [];
  for (const line of knownHosts.split(/\r?\n/)) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 3) continue;
    const [entry, , blob] = fields;
    if (!entry || !blob || entry.startsWith("#")) continue;
    if (!entryMatches(entry)) continue;
    try {
      const digest = createHash("sha256").update(Buffer.from(blob, "base64")).digest("base64").replace(/=+$/, "");
      out.push(`SHA256:${digest}`);
    } catch {
      // An unreadable key line contributes no fingerprint.
    }
  }
  return out;
}

/** One SSH call that observes the remote identity: machine id, workspace resolution and inode. */
export async function observeRemoteIdentity(
  config: SshConnectionConfig, remoteCwd: string, timeoutMs = 10_000,
): Promise<ObservedRemoteIdentity | null> {
  const script = [
    'machine=$(/bin/cat /etc/machine-id 2>/dev/null || /bin/cat /var/lib/dbus/machine-id 2>/dev/null)',
    'resolved=$(/usr/bin/readlink -f -- "$PIN_CWD" 2>/dev/null) || exit 3',
    'inode=$(/usr/bin/stat -c %i -- "$resolved" 2>/dev/null) || exit 4',
    'printf "%s\\n%s\\n%s\\n" "$machine" "$resolved" "$inode"',
  ].join("; ");
  try {
    const result = await runSshCommandIsolated(config, script, { timeoutMs, maxBuffer: 8 * 1024, env: { PIN_CWD: remoteCwd } });
    const [machineId, cwdResolved, cwdInode] = result.stdout.split(/\r?\n/).map(line => line.trim());
    if (!machineId || !cwdResolved || !cwdInode) return null;
    return { machineId, cwdResolved, cwdInode };
  } catch {
    return null;
  }
}

/** Capture the pin in the same call that records the lease. Absent anything the pin needs, the
 * returned pin is null and the lease can never be proven stopped (refusal, never a pass). */
export async function captureRemoteIdentityPin(
  config: SshConnectionConfig, remoteCwd: string, timeoutMs = 10_000,
): Promise<RemoteIdentityPin | null> {
  if (config.strictHostKeyChecking !== true) return null;
  const fingerprints = hostKeyFingerprints(config.knownHosts, config.host, config.port);
  const observed = await observeRemoteIdentity(config, remoteCwd, timeoutMs);
  if (!observed || fingerprints.length === 0) return null;
  return {
    version: 1,
    host: config.host,
    port: config.port,
    username: config.username,
    hostKeySha256s: [...fingerprints].sort(),
    machineId: observed.machineId,
    cwdResolved: observed.cwdResolved,
    cwdInode: observed.cwdInode,
    at: new Date().toISOString(),
  };
}

/** The probe may report a stop only for the exact pinned machine and workspace. A pin captured
 * over the current configuration's host key that no longer matches the current known-hosts
 * entry (an operator replaced the host and updated its key) is a mismatch too. */
export function verifyRemoteIdentityPin(
  pin: RemoteIdentityPin | null,
  observed: ObservedRemoteIdentity | null,
  currentHostKeyFingerprints: string[],
): RemoteIdentityVerdict {
  if (!pin) return "missing_pin";
  // Exact set equality: a list that gains or loses a trusted key no longer describes the same
  // endpoint (a replacement host with an added key must never pass).
  const current = [...currentHostKeyFingerprints].sort();
  if (pin.legacy) {
    // A pre-set head stored only the first fingerprint; the same configuration may hold several
    // keys, so a legacy pin asks only that its fingerprint is still among them.
    if (!pin.hostKeySha256s.every(entry => current.includes(entry))) return "host_key_mismatch";
  } else if (current.length !== pin.hostKeySha256s.length ||
      current.some((entry, index) => entry !== pin.hostKeySha256s[index])) {
    return "host_key_mismatch";
  }
  if (!observed) return "workspace_mismatch";
  if (observed.machineId !== pin.machineId) return "machine_mismatch";
  if (observed.cwdResolved !== pin.cwdResolved || observed.cwdInode !== pin.cwdInode) return "workspace_mismatch";
  return "ok";
}
