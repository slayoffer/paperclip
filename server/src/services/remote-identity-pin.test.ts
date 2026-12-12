import { describe, expect, it } from "vitest";
import {
  hostKeyFingerprints,
  readRemoteIdentityPin,
  verifyRemoteIdentityPin,
  type RemoteIdentityPin,
} from "./remote-identity-pin.js";

const PIN: RemoteIdentityPin = {
  version: 1, host: "192.0.2.10", port: 22, username: "paperclip",
  hostKeySha256s: ["SHA256:pinnedKey"], machineId: "machine-a",
  cwdResolved: "/srv/workspaces/run-1", cwdInode: "4242", at: "2026-12-12T00:00:00Z",
};

describe("remote identity pin (SYNA-6309 rev 5)", () => {
  it("accepts only a complete pin", () => {
    expect(readRemoteIdentityPin({ remoteIdentityPin: PIN })).toEqual(PIN);
    expect(readRemoteIdentityPin({ remoteIdentityPin: { ...PIN, machineId: "" } })).toBeNull();
    expect(readRemoteIdentityPin({ remoteIdentityPin: { ...PIN, cwdResolved: "relative" } })).toBeNull();
    expect(readRemoteIdentityPin(null)).toBeNull();
  });

  it("reads a legacy single-fingerprint pin as a one-entry set", () => {
    const { hostKeySha256s: _set, ...rest } = PIN;
    const legacy = { ...rest, hostKeySha256: "SHA256:pinnedKey" };
    expect(readRemoteIdentityPin({ remoteIdentityPin: legacy })).toMatchObject({
      hostKeySha256s: ["SHA256:pinnedKey"], machineId: "machine-a",
    });
  });

  it("counts a wildcard known-hosts entry as part of the endpoint's trusted set", () => {
    const wildcard = `*.example.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIWildcardKeyBlob000000000000000`;
    expect(hostKeyFingerprints(wildcard, "host.example.com", 22)).toHaveLength(1);
    expect(hostKeyFingerprints(wildcard, "other.net", 22)).toHaveLength(0);
    // OpenSSH semantics: a negated pattern excludes the host, so an excluded line contributes no key.
    const negated = `!bad.example.com,*.example.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIWildcardKeyBlob000000000000000`;
    expect(hostKeyFingerprints(negated, "bad.example.com", 22)).toHaveLength(0);
    expect(hostKeyFingerprints(negated, "good.example.com", 22)).toHaveLength(1);
  });

  it("keeps inclusion semantics for a legacy pin", () => {
    const { hostKeySha256s: _set, ...rest } = PIN;
    const legacy = readRemoteIdentityPin({ remoteIdentityPin: { ...rest, hostKeySha256: "SHA256:pinnedKey" } });
    const observed = { machineId: PIN.machineId, cwdResolved: PIN.cwdResolved, cwdInode: PIN.cwdInode };
    expect(verifyRemoteIdentityPin(legacy, observed, ["SHA256:otherKey", "SHA256:pinnedKey"])).toBe("ok");
    expect(verifyRemoteIdentityPin(legacy, observed, ["SHA256:otherKey"])).toBe("host_key_mismatch");
  });

  it("reads the fingerprint of the known-hosts entry for the endpoint", () => {
    // A real ed25519 public key blob, base64.
    const blob = "AAAAC3NzaC1lZDI1NTE5AAAAIExampleKeyBlobForTests000000000000000";
    const knownHosts = `192.0.2.10 ${"ssh-ed25519"} ${blob}\n[192.0.2.10]:2200 ssh-ed25519 ${blob}\n`;
    expect(hostKeyFingerprints(knownHosts, "192.0.2.10", 2200)).toHaveLength(1);
    expect(hostKeyFingerprints(knownHosts, "192.0.2.10", 22)).toHaveLength(1);
    expect(hostKeyFingerprints(knownHosts, "198.51.100.1", 22)).toHaveLength(0);
    expect(hostKeyFingerprints(null, "192.0.2.10", 22)).toHaveLength(0);
  });

  it("refuses a replaced host whose updated key no longer matches the pin", () => {
    // Hole A (review round 4): the operator replaces the machine and updates its trusted key, so
    // the live endpoint verifies against the NEW key. The pin still holds the OLD one.
    const observed = { machineId: "machine-b", cwdResolved: PIN.cwdResolved, cwdInode: PIN.cwdInode };
    expect(verifyRemoteIdentityPin(PIN, observed, ["SHA256:replacementKey"])).toBe("host_key_mismatch");
    // A list that GAINS a trusted key no longer describes the pinned endpoint either.
    expect(verifyRemoteIdentityPin(PIN, observed, ["SHA256:pinnedKey", "SHA256:addedKey"])).toBe("host_key_mismatch");
  });

  it("refuses a workspace symlink retargeted between acquisition and probe", () => {
    // Hole B (review round 4): the alias now resolves elsewhere, and a new inode backs it.
    const observed = { machineId: PIN.machineId, cwdResolved: "/srv/workspaces/run-2", cwdInode: "9001" };
    expect(verifyRemoteIdentityPin(PIN, observed, PIN.hostKeySha256s)).toBe("workspace_mismatch");
    const samePath = { machineId: PIN.machineId, cwdResolved: PIN.cwdResolved, cwdInode: "9001" };
    expect(verifyRemoteIdentityPin(PIN, samePath, PIN.hostKeySha256s)).toBe("workspace_mismatch");
  });

  it("refuses a different machine and a missing pin or observation", () => {
    const observed = { machineId: "machine-b", cwdResolved: PIN.cwdResolved, cwdInode: PIN.cwdInode };
    expect(verifyRemoteIdentityPin(PIN, observed, PIN.hostKeySha256s)).toBe("machine_mismatch");
    expect(verifyRemoteIdentityPin(null, observed, PIN.hostKeySha256s)).toBe("missing_pin");
    expect(verifyRemoteIdentityPin(PIN, null, PIN.hostKeySha256s)).toBe("workspace_mismatch");
    expect(verifyRemoteIdentityPin(PIN, observed, PIN.hostKeySha256s)).not.toBe("ok");
  });

  it("passes only when every pin matches", () => {
    const observed = { machineId: PIN.machineId, cwdResolved: PIN.cwdResolved, cwdInode: PIN.cwdInode };
    expect(verifyRemoteIdentityPin(PIN, observed, PIN.hostKeySha256s)).toBe("ok");
  });
});
