# Remote execution stop proof: probe-only, with the launch identity pinned (SYNA-6309, rev 5)

Status: rev 5, 2026-12-12. Supersedes rev 4 and PR #170's Part 1. Owner of the build: synthiq-devops-bot.

## Why this is probe-only

Four review rounds removed every adapter-side source of a remote stop receipt:

1. The paperclip journal records nothing of a detached remote provider (PR #168).
2. The adapter's semantic `exitCode` is synthetic (`turnSucceeded ? 0 : 1`), even when the remote
   runtime close failed (round 1-2 of #170).
3. The process-session terminal evidence is remote-writable telemetry: `execution-target.ts`
   states that an `exit`/`error` event under the session directory "is never treated as proof of
   shutdown, because any process running under the sandbox can write one" (round 4 of #170).

A receipt therefore cannot be built from anything the remote side can write. The only
provider-side fact available is a LIVE PROBE — and the probe itself proves something only when it
knows it is asking the same machine, the same directory, that the launch used. That identity is
pinned at acquisition.

## The pin

Captured in the SAME SSH call that records the lease (`createSshEnvironmentDriver.acquireRunLease`):

- `host`, `port`, `username` — the endpoint the environment resolved;
- `hostKeySha256` — sha256 fingerprint of the host-key line the client verifies against
  (from the environment's known-hosts configuration);
- `machineId` — `/etc/machine-id` (fallback `/var/lib/dbus/machine-id`) on the remote;
- `cwdResolved` and `cwdInode` — `readlink -f` of the workspace path and its inode.

Stored as lease metadata `remoteIdentityPin: { version: 1, ..., at }`. A call or field that fails
leaves the field out; a lease without a complete pin can never be proven stopped.

## Rules

- **Nothing unpinned, mismatched or unreadable is ever stopped.** The only passing outcome is a
  probe that verified every pin and found no matching process. Refusal is the only outcome for any
  mismatch, a missing pin, an unreachable host, or a failed read.
- **The same identity is used at launch.** Before the run's remote command executes
  (`environment-execution-target.ts` SSH path), the launch verifies the live machine-id against
  the pin; a mismatch fails the run with the named refusal `remote_identity_mismatch`. So the
  process the stop proof later reasons about is known to run on the pinned machine.
- **The probe** (one SSH round trip, hard 10 s timeout, at most 5 probes per stop check, over
  budget = refusal):
  1. reads the host-key fingerprint, machine-id, and the workspace resolution and inode;
  2. refuses (`unreadable`) unless all three match the pin exactly;
  3. scans the login UID's processes' cwds (raw, pinned-resolved), skipping kernel threads only
     (empty cmdline read as content, never as size);
  4. `stopped` writes the bound receipt (`source: "probe"`, the pin digest included) so later
     checks read it and never probe again; `alive` refuses; every SSH failure (`unreadable`)
     refuses. There is NO `host_absent` result: ssh exit 255 is also a remote command's own
     exit status, so the probe can never establish that a host is gone — a vanished host is
     `unreadable`, and its row is the operator reset's business.

A pinned lease also records the EXACT sorted host-key set for the endpoint, matched the way
OpenSSH matches it: the bare hostname on port 22, `[host]:port` otherwise, `*`/`?` patterns
counted, and `!pattern` negations honored. A single-fingerprint record is not a pin (a lease
carrying one reads as unpinned: refusal).

## Historical rows

Leases recorded before the pin existed have no identity. They stay refused: the 35 rows measured
on the two parked agents (2026-12-12) were checked against the coordinator's per-row evidence rule
and NONE qualified — every host is alive or merely unroutable (10.253.251.1 ECONNREFUSED,
192.168.1.87 EHOSTUNREACH from the gateway, 10.8.0.6 open). The two agents cannot be drained
through those rows; that is recorded, not worked around.

## Operator lease reset (one explicit decision, never a proof)

For rows that can never be proven (no pin, host gone), the only route is ONE explicit
operator-lease reset per agent — a decision recorded, not evidence:

- a named operation (CLI or API) takes an agent id plus a reason text;
- it writes the audit record FIRST: actor, time, the exact lease rows it will clear, and the
  reason; no row is touched before that record exists;
- it clears only workspace leases with no execution evidence — never an execution lease, never
  a live (unreleased) lease;
- it is never called by code automatically, and no stop-proof path reads it as evidence: the
  reset itself is the operator's decision, and the audit row is what Anton can read;
- one call per agent.

Red-first tests: a reset that would touch an execution lease must fail; a reset without a
reason must fail. Build order: after this design's probe chain merges.

## Residual, named

A pin captures the lease endpoint at acquisition. A machine that is re-imaged with a new
machine-id, or a workspace whose directory is replaced with a new inode, refuses forever — by
design: the proof has no honest way to certify what it did not see. Such a row is the operator
lease reset's business; the stop proof never reads a per-row marker as evidence.

Two residuals stay open, both documented rather than worked around:

- The launch verifies the pinned BASE directory; the Codex adapter's per-run staging directory
  under it is not re-pinned, so a swap inside the pinned subtree is not observable.
- OpenSSH runs the account's login shell before the isolated command starts. A run that can
  write the account's shell startup files could therefore influence the probe. Closing it needs
  a probe run as a different (non-account) user, which the environment configuration does not
  define today; until then this is a named account-trust boundary, not a claim of isolation.
