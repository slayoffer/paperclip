# Remote execution stop proof: driver receipts + provider-liveness probe (c3)

Status: proposed 2026-12-12 (SYNA-6309). Owner of the build: synthiq-devops-bot.
Supersedes the journal-evidence approach of PR #168 (stopped at review round 3).

## Why the previous approach stopped

Two measured facts make a journal-only rule unsound in both directions:

1. The SSH driver releases the lease row and never contacts the remote host
   (`createSshEnvironmentDriver.releaseRunLease`, `server/src/services/environment-runtime.ts`).
   It writes no termination receipt on any path.
2. Managed SSH ACP can detach a remote provider during transport setup BEFORE any
   `adapter.invoke`, process identity or session event is journaled. A dropped local ssh
   client leaves that remote command running while the lease can still be marked released.

So a released workspace lease plus an empty journal does not prove the remote command ended
(case 1), and a run whose ssh exited 0 before completion has `adapter.invoke` on record and is
refused forever (case 2). Only a provider-side fact can settle either case.

## Part 1 — a receipt for every observed remote exit

Writer: the SSH execution path that owns the exit observation (the managed-runtime spawn close
or the duplex channel `onExit` with a real exit code, not `transportClosed`).

Rule: when the local client observes the remote command's exit, write the bound receipt
`remoteTerminationReceipt(lease, { providerLeaseId, state: "stopped" })` into the lease
metadata (`remoteExecutionTermination`, `source: "observed-exit"`). Any exit code counts: the
remote command ended. No exit observed means no receipt.

Effect: every future run whose exit is observed — normal completion, cancellation after the ssh
exit, stop after exit 0 — passes the existing `hasRemoteTerminationReceipt` clause. Case 2
closes by construction.

## Part 2 — provider-liveness probe for unobserved exits (c3)

Scope (named): only runs whose stop proof would refuse under the lease clause because a released
non-local WORKSPACE lease carries no receipt AND the run has execution-start evidence. Nothing
else:
- never on the normal path (a run with a receipt never probes);
- never for execution leases (they have their own receipt writers);
- never for local runs;
- never for runs with no execution-start event (nothing can run remotely — PR #168's rule was
  right for that class; it is kept as the fast path).

Where it runs: the paperclip server, inside the stop-proof decision
(`agentExecutionStopBlocker`, `server/src/services/agent-execution-stop.ts`), through a new
`probeSshRemoteExecution(db, lease)` in `server/src/services/environment-probe.ts`. It reuses
`resolveEnvironmentDriverConfigForRuntime` for the SSH config (host, port, username, key,
known hosts) that the lease's environment already resolves.

Probe: one SSH round trip per run per check. Read the remote process table filtered to the
run's `remoteCwd` (plus provider binaries). Any match = the remote command is alive -> refusal
(`remote_stop_unconfirmed`). No match = stopped -> write the bound receipt
(`remoteExecutionTermination`, `source: "probe"`, timestamp) and pass. The persisted receipt
makes every later check read the receipt and skip the probe (self-healing).

Cost and its bound: one SSH handshake with a hard 10 s timeout, only while the outcome is
unknown. A check probes at most 5 runs; over budget = refusal for the rest, never a pass.
Measured class size at filing: 35 leases on the two parked agents (566 cancelled-run workspace
leases without receipts fleet-wide, hosts 10.253.251.1, 192.168.1.87, 10.8.0.6,
104.152.50.91).

Fail-safe: unreachable host, auth failure, timeout, non-zero exit of the probe itself, or
unparsable output = refusal, never a pass. A probe result counts only when it is fully
readable; partial output is treated as unreadable. This follows the same positive-evidence
rule as the marker work in SYNA-5938.

Probe result codes (distinct, so a reader never conflates them):

- `stopped` — the probe ran and found no matching remote process. The only passing result.
- `alive` — the probe ran and found a matching remote process. Refusal.
- `unreadable` — the host answered but the probe could not be completed: auth failure,
  connection refused, timeout, non-zero probe exit, partial output. Refusal
  (`remote_stop_unconfirmed`).
- `host_absent` — the host itself went away: the name no longer resolves, or the route to the
  address is gone (`ENOTFOUND`, `NXDOMAIN`, `EHOSTUNREACH`, no route). Refusal
  (`remote_stop_unconfirmed:host_absent`) — DISTINCT from `unreadable`.

## Residual, named

A historical row whose host is `host_absent` can never be probed. Its only release route is a
per-row, coordinator-signed acceptance marker; a host that merely stopped answering
(`unreadable`) is NOT absent and gets no marker.

Marker shape (lease metadata `remoteStopHostAbsentAcceptance`, written only after the
coordinator sees the evidence):

- `version: 1`, `leaseId`, `runId`, `host`, `port`;
- `evidence`: route/DNS result (the exact error or lookup output) plus last-seen time;
- `date`: the acceptance date;
- `operator`: the coordinator word that signed it (message id and text).

The stop proof reads the marker only when the probe result is `host_absent`, and only for that
exact lease and host. Any other marker, any other result code: refusal.

## Build order (one chain)

1. Part 1: receipt on observed exit (driver side), with a test that a cancelled run whose ssh
   exited 0 stops.
2. Part 2: probe + fail-safe + receipt-on-pass, with tests for alive / absent / unreachable.
3. Drain proof: the two parked agents' attempts before/after, on the image that carries the
   chain.
