# Paperclip fork sync — retention manifest (SYNA-5676, replay onto v2026.1202.0)

Status: DRAFT, revision 0. Per-change rows are filled as the replay proceeds; the five families and their
anchor commits are fixed here. Review branch: `replay/paperclip-1202` (never numeric; cannot trigger
`synthiq-image`, cannot be selected by the release watcher).

## Source baseline (T0, measured 2026-12-07)

| Fact | Value |
| --- | --- |
| Running image | `registry.synthiq.ru/paperclip@sha256:10ab13863a6adcef3d9df071c308a219d30f7a8884b3d0c0ec6a9973218ddbdc` |
| Tag | `2026.1106.0-synthiq.135` |
| Source revision (OCI label and `/api/health`) | `76b7081f9c425010e453d921c2a2ba5c0afa7c64` |
| Publication receipt | synthiq-image run `47564857223` (success, 2026-12-05T20:20:47Z); receipt artifact `publication-47564857223-1` (`publication.json`, retention 30 days): VERSION `2026.1106.0-synthiq.135`, REVISION `76b7081f9c…`, IMAGE_ID (config digest) `sha256:43026ae128a556c2fbf8540a5574a27cd4de4ee722347c320eef7fdf4b09e6b7` |
| Compose | `/opt/paperclip2/compose.yml` on slayobot (project `paperclip2`) |
| Mounts | volume `paperclip2_paperclip-data` → `/paperclip`; DB volume; `DATABASE_URL` → `10.253.251.10:5432` (WG) |
| Migration ledger | `drizzle.__drizzle_migrations`: 459 rows, max id 468, newest `7e1d0898…` @ 1794299700672 ms |
| Upstream target | `v2026.1202.0` peeled = `1ffe1fecb0d2dab06987d89069fe502842f75d9b` |
| Fork base | `d69631b0` = `v2026.1106.0` tag tip |

## Families and anchors to account for

Each row: anchor commits inspected; behavior that must be preserved. A per-change row is added for every
net fork-specific change, with: path, upstream equivalent or replayed SHA, dependencies, drop reason, gate.

1. **Guild admission, queue and recovery** — `b4efe80c92`, `93f9067d94`, `b125d1c05e`, `a08e8ed3a9`,
   `8e2aeaae3f`, `f67b608fe3`, `5afa188eb0`; earlier 1117 replay `04e46be2fb`, `9e118ff4cc`. Preserve
   configured wake rules, limits and exemptions, owned/deferred wake drain, no duplicate pickup or
   orphaned eligible work.
2. **Heartbeat, SSH restart and workspace** — `a453a1f565`, `61f9f8991d`, `e30c18fcfc`, `f07c604fed`,
   `f07baa932b`, `f1ee156359`, `ad23e7ee51` + its five commits; inspect `202da6bf8c`, prior replay
   `9a6ce93f0e`. Preserve timer driver issue, bounded retry, verified stop before continuation, one resume,
   workspace/SSH isolation and foreign-root reuse rules, heartbeat snapshot write/lock semantics.
3. **Admin lifecycle stop** — `e2ae2fb819` (#130), `ee443d7e20` (#131), predecessors `17734338a5`,
   `2414681a1c`. Stop proof before completion; keep the lightweight stop behavior in this release.
   Entry points: `agentExecutionsHaveStopped`, `stopInvocationsForAgents`.
4. **Authority, receipts, output safety and integrations** — `6e7d229429`, `836cef70e1`, `6b4282bff2`,
   `cb476c83aa`, `dc957a11ad`, `3eb8a2513c`, `c08e0fe9b3`, `e83da5f2cc`, `b356197ab9`, `d66f053710`
   + implementation; scope-check `17e1b9d856`, `255c975526` and #126–#127/#129/#132–#134/#138–#139 as later
   overlays. Keep the deployed card and callback contract, completed authorization on retry, scoped reads,
   runtime manifests, redacted persisted output, replay-safe receipts. Later overlays need deployment proof
   or explicit release scope.
5. **Image and verification** — `50f1cb4182`, `669dd507f1`, `7b0d8ea40c`, `d3768c0143` (audit merge
   result), `88874cb665` (#136); compare `5a604c3e55`. Keep fork checks, source/image identity, registry
   publication and receipt verification, trusted runner event boundary.

## Deleted-upstream decisions (M/D surface)

| Path | Upstream state | Decision |
| --- | --- | --- |
| `server/src/services/chat-channels/telegram/confirmation-actions.ts` | moved to `chat-channels/interactions/confirmation-actions.ts` | port the fork's two edits (`via: CHAT_RESOLUTION_VIA` import + 2 call sites) into the new path |
| `server/src/services/workspace-recovery.test.ts` | deleted, no same-path replacement | port the assertions onto upstream's `workspace-recovery-*` tests where they cover retained behavior, else drop with reason |
| `doc/SPEC.md`, `doc/SPEC-implementation.md`, `doc/execution-semantics.md` | docs restructured | drop; no runtime behavior |

## Migration policy (migration-first, per addendum 1)

1. Map the live ledger (459 rows, max id 468) and the applied fork SQL: fork snapshots 0370–0374 deleted,
   nine fork SQL 0375–0383 added.
2. Compare upstream 1202 SQL/metadata/hash/ordering against that ledger before accepting upstream metadata
   or regenerating snapshots.
3. Prove convergence both ways: a fresh install and an upgrade from an isolated production-shaped copy.
4. Hard stop if the candidate re-applies an existing change or skips a needed upstream effect. Preserve the
   production database upgrade gate at `87278d2453`.

## Conflict policy

Start each subsystem from the target upstream interfaces; port the smallest change retaining the manifest
behavior with a regression check; keep upstream security and permission restraints; an API/data/external
client contract change needs an explicit resolution with owner review. No blanket ours/theirs, no fuzzy
patches accepted on CI alone, no replay of upstream commits already in the target.

## Gates

T0 passed (2026-12-07). T1 needs the replay tree, this manifest signed off with net merge deltas and tests
for upstream equivalents, fork release checks on the exact head, and source/build/image identity proof.
T2–T6 per the build brief. Host switch stays a separate approval.
