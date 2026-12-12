import { describe, expect, it } from "vitest";
import {
  classifyRemoteLivenessError,
  classifyRemoteLivenessOutput,
  parseRemoteLivenessOutput,
  remoteLivenessCommand,
} from "./remote-liveness-probe.js";

describe("remote liveness probe classification", () => {
  it("reads only the exact markers as evidence", () => {
    expect(classifyRemoteLivenessOutput("PAPERCLIP_REMOTE_ALIVE\n")).toBe("alive");
    expect(classifyRemoteLivenessOutput("PAPERCLIP_REMOTE_ABSENT\n")).toBe("stopped");
    expect(classifyRemoteLivenessOutput("PAPERCLIP_REMOTE_UNREADABLE\n")).toBe("unreadable");
    // Mixed or unexpected output is never a pass.
    expect(classifyRemoteLivenessOutput("PAPERCLIP_REMOTE_ABSENT\nnoise\n")).toBe("unreadable");
    expect(classifyRemoteLivenessOutput("")).toBe("unreadable");
    expect(classifyRemoteLivenessOutput("garbage\n")).toBe("unreadable");
  });

  it("separates a vanished host from a host that stopped answering", () => {
    const dns = Object.assign(new Error("Command failed"), { stderr: "ssh: Could not resolve hostname gone: Name or service not known" });
    expect(classifyRemoteLivenessError(dns)).toBe("host_absent");
    const route = Object.assign(new Error("Command failed"), { stderr: "ssh: connect to host 10.0.0.9 port 22: No route to host" });
    expect(classifyRemoteLivenessError(route)).toBe("host_absent");
    const auth = Object.assign(new Error("Command failed"), { stderr: "user@host: Permission denied (publickey)." });
    expect(classifyRemoteLivenessError(auth)).toBe("unreadable");
    const timeout = Object.assign(new Error("Command failed"), { killed: true });
    expect(classifyRemoteLivenessError(timeout)).toBe("unreadable");
    expect(classifyRemoteLivenessError(new Error("boom"))).toBe("unreadable");
  });

  it("quotes the workspace path and refuses every unusable scan", () => {
    const command = remoteLivenessCommand("/home/user/it's a workspace", "/srv/ws");
    expect(command).toContain("[ ! -d /proc/self ]");
    expect(command).toContain("command -v readlink");
    expect(command).toContain("PAPERCLIP_REMOTE_UNREADABLE");
    expect(command).toContain("cwd='/home/user/it'\"'\"'s a workspace'");
    expect(command).toContain('resolved=$(readlink -f -- "$cwd"');
    expect(command).toContain('case "$c" in "$cwd"|"$cwd"/*|"$resolved"|"$resolved"/*)');
    // An empty or partially readable same-UID scan is unreadable, never absent, and a changed
    // resolution refuses.
    expect(command).toContain('if [ "$seen" -eq 0 ]');
    expect(command).toContain('stat -c %u "$p"');
    // A kernel thread (empty cmdline, no cwd) is skipped, not read as a failure.
    expect(command).toContain('[ -s "$p/cmdline" ]');
    expect(command).toContain('"$resolved" != "$recorded"');
  });

  it("separates the resolved path from the verdict", () => {
    expect(parseRemoteLivenessOutput("PAPERCLIP_REMOTE_RESOLVED=/srv/ws\nPAPERCLIP_REMOTE_ABSENT\n"))
      .toEqual({ result: "stopped", resolved: "/srv/ws" });
    expect(parseRemoteLivenessOutput("PAPERCLIP_REMOTE_RESOLVED=/srv/ws\nPAPERCLIP_REMOTE_ALIVE\n"))
      .toEqual({ result: "alive", resolved: "/srv/ws" });
    expect(parseRemoteLivenessOutput("PAPERCLIP_REMOTE_ABSENT\nnoise\n"))
      .toEqual({ result: "unreadable", resolved: null });
  });

  it("keeps a temporary resolver failure out of the absent class", () => {
    const transient = Object.assign(new Error("Command failed"),
      { stderr: "ssh: Could not resolve hostname box: Temporary failure in name resolution" });
    expect(classifyRemoteLivenessError(transient)).toBe("unreadable");
  });
});
