import { describe, expect, it } from "vitest";
import {
  classifyRemoteLivenessError,
  parseRemoteLivenessOutput,
  remoteLivenessCommand,
} from "./remote-liveness-probe.js";

const IDENTITY = "PAPERCLIP_REMOTE_MACHINE=machine-a\nPAPERCLIP_REMOTE_RESOLVED=/srv/ws\nPAPERCLIP_REMOTE_INODE=42\n";

describe("remote liveness probe classification", () => {
  it("reads only the exact markers as evidence", () => {
    expect(parseRemoteLivenessOutput(`${IDENTITY}PAPERCLIP_REMOTE_ALIVE\n`))
      .toMatchObject({ result: "alive", resolved: "/srv/ws", observed: { machineId: "machine-a", cwdInode: "42" } });
    expect(parseRemoteLivenessOutput(`${IDENTITY}PAPERCLIP_REMOTE_ABSENT\n`))
      .toMatchObject({ result: "stopped", resolved: "/srv/ws" });
    expect(parseRemoteLivenessOutput("PAPERCLIP_REMOTE_UNREADABLE\n").result).toBe("unreadable");
    // Any unexpected line means the output is not the script's own: never a pass.
    expect(parseRemoteLivenessOutput(`${IDENTITY}PAPERCLIP_REMOTE_ABSENT\nnoise\n`).result).toBe("unreadable");
    expect(parseRemoteLivenessOutput("").result).toBe("unreadable");
    expect(parseRemoteLivenessOutput("garbage\n").result).toBe("unreadable");
  });

  it("keeps a temporary resolver failure out of the absent class", () => {
    // Absence is never asserted: ssh exit 255 is indistinguishable from a remote command that
    // exited 255, so every SSH failure is unreadable.
    const dns = Object.assign(new Error("Command failed"), { code: 255, stderr: "ssh: Could not resolve hostname gone: Name or service not known" });
    expect(classifyRemoteLivenessError(dns)).toBe("unreadable");
    const route = Object.assign(new Error("Command failed"), { code: 255, stderr: "ssh: connect to host 10.0.0.9 port 22: No route to host" });
    expect(classifyRemoteLivenessError(route)).toBe("unreadable");
    const transient = Object.assign(new Error("Command failed"),
      { stderr: "ssh: Could not resolve hostname box: Temporary failure in name resolution" });
    expect(classifyRemoteLivenessError(transient)).toBe("unreadable");
    const auth = Object.assign(new Error("Command failed"), { stderr: "user@host: Permission denied (publickey)." });
    expect(classifyRemoteLivenessError(auth)).toBe("unreadable");
    const timeout = Object.assign(new Error("Command failed"), { killed: true });
    expect(classifyRemoteLivenessError(timeout)).toBe("unreadable");
    expect(classifyRemoteLivenessError(new Error("boom"))).toBe("unreadable");
  });

  it("takes its paths from the environment and refuses every unusable scan", () => {
    const command = remoteLivenessCommand();
    expect(command).toContain("[ ! -d /proc/self ]");
    expect(command).toContain("PAPERCLIP_REMOTE_UNREADABLE");
    expect(command).toContain("PAPERCLIP_REMOTE_MACHINE=");
    expect(command).toContain("PAPERCLIP_REMOTE_RESOLVED=");
    expect(command).toContain("PAPERCLIP_REMOTE_INODE=");
    // The pinned path never appears in the shell command line (the scan cannot match itself) and
    // every process carrying the probe marker is skipped.
    expect(command).toContain('$PIN_CWD');
    expect(command).not.toContain("/srv/");
    expect(command).toContain('grep -aq "$PIN_PROBE_ID"');
    // NUL-record matching: an argument must equal the pinned path or contain the child prefix,
    // and a failed copy of the cmdline is unreadable.
    expect(command).toContain('grep -zFxq -- "$PIN_CWD"');
    expect(command).toContain('grep -zFq -- "$PIN_CWD_SUB"');
    expect(command).toContain('/bin/cat "$p/cmdline" > "$argf"');
    expect(command).toContain('case "$c" in "$PIN_CWD"|"$PIN_CWD"/*|"$resolved"|"$resolved"/*)');
    // An empty scan is unreadable, never absent; a kernel thread's empty cmdline is read as
    // CONTENT (proc files always report size 0, so a size test is blind).
    expect(command).toContain('if [ "$seen" -eq 0 ]');
    expect(command).toContain('stat -c %u "$p"');
    expect(command).toContain('tr -d "\\000" < "$p/cmdline"');
    // Absolute binaries: no PATH the SSH account can shape.
    expect(command).toContain("/usr/bin/readlink");
    expect(command).toContain("/bin/cat");
  });
});
