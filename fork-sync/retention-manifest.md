# Paperclip fork sync — retention manifest (SYNA-5676, replay onto v2026.1202.0)

Status: DRAFT, revision 6. Per-change rows are filled as the replay proceeds; the five families and their
anchor commits are fixed here. Revision 1 adds the migration-ledger answer ("Migration ledger answer (T1)"). Review branch: `replay/paperclip-1202` (never numeric; cannot trigger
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

## Migration ledger answer (T1): five upstream entries would be skipped

Live read 2026-12-06T16:04:09Z (2026-12-07 02:04 VLAT) on slayobot's `paperclip-db`:

- Ledger: 459 rows, 459 unique hashes, max id 468, max `created_at` 1794299700672 (fork
  `0383_hot_enchantress`, 2026-11-10 08:35Z).
- Ledger = 450 upstream-1202 hashes + 9 fork-only hashes (0375–0383). 0 unexplained; no
  same-filename-different-content pair.
- Mechanics (drizzle-orm 0.45.2): migrate runs only entries with `folderMillis > last applied created_at`.
  The hash is stored but never used to skip. Snapshots are not read at migrate time; journal idx does not
  participate in the decision.
- Result: of 498 upstream entries, 43 (0457–0499) will apply with 0 re-applies, and FIVE would never run on
  an upgrade because their `when` sits below the watermark. All five effects are absent from the live
  database; the fork tree contains none of the five files; all target tables and columns exist.

| Upstream idx | Tag | when (UTC) | sha256 | Live effect at read time | Re-stamped `when` |
| --- | --- | --- | --- | --- | --- |
| 452 | `0452_secret_proposal_secret_cascade` | 2026-11-09 06:26Z | `931c74bd4c507124375f31d6fdba9343f143506838804154be899096bb9ab209` | constraint `company_secret_proposals_secret_id_company_secrets_id_fk` exists but `ON DELETE SET NULL`; CASCADE absent | 1794299700673 |
| 453 | `0453_curious_ben_parker` | 2026-11-09 21:37Z | `5173ef6dd9b2d67e9a0377e5e7558c7982bbae648f3aee4cdc9eb783b515f70e` | index `heartbeat_runs_company_native_workspace_idx` absent | 1794299700674 |
| 454 | `0454_lumpy_ronan` | 2026-11-09 23:17Z | `c1d927c19b41cea4b7eb5fd91a8dedc29036a9a8693840ceee648398b37a65a4` | index `heartbeat_run_events_retry_exhausted_idx` absent | 1794299700675 |
| 455 | `0455_pending_budget_cancellation_index` | 2026-11-09 23:48Z | `9365a69561ea64bd8e6e14fd31e4d1f848590d007171f524b1b16eaad2fb6bdf` | index `heartbeat_runs_pending_budget_cancellation_idx` absent | 1794299700676 |
| 456 | `0456_chat_review_lookup_indexes` | 2026-11-10 00:20Z | `897fe7567b1e78622ae8e5dfb4675bb18e2b2e117890a5bc5156f089908f4fe8` | 4 indexes absent (`chat_deliveries_github_automatic_delivery_idx`, `chat_message_links_company_comment_idx`, `chat_message_links_delivery_idx`, `heartbeat_runs_company_wake_comment_idx`) | 1794299700677 |

### Order of operations — production-shaped upgrade

1. Snapshot: `pg_dump`/restore the production database to an isolated scratch Postgres.
2. Baseline check on the copy: ledger 459 rows / max id 468 / max `created_at` 1794299700672. If it moved,
   stop and redo the mapping before any re-stamp.
3. Re-stamp all five journal entries to the `when` values in the table (SQL bytes unchanged, so the hashes
   above stay valid). Do all five or none: a partial re-stamp leaves the rest silently skipped.
4. Run the candidate migrator against the copy.
5. Verify counts: ledger 459 + 48 = 507 rows; exactly 48 new ids; a second migrator run adds 0.
6. Verify effects: `pg_get_constraintdef` on the 0452 constraint shows `ON DELETE CASCADE`; all seven
   indexes from 0453–0456 exist; no duplicate-object errors.
7. 0452 behaviour note: the FK changes from `SET NULL` to `CASCADE` (deleting a secret now deletes its
   proposals). Record proposal counts on the copy and confirm the new semantics are intended for this
   release.

### Fresh-install equivalent

An empty database runs the full candidate journal in `when` order: the five entries apply once with no
re-stamp needed. Expected ledger: 507 = 498 upstream + 9 fork entries. The schema dump of the fresh install
must equal the upgraded copy (index order and ownership aside).

### Snapshot maintenance risk

After the merge the `meta/` snapshot chain must be regenerated once, from the candidate journal, with
`drizzle-kit generate` — never hand-merged. Any `generate` run recomputes journal `when` values; re-assert
the five re-stamps afterwards and re-run the trial. The re-stamp is journal metadata only and is invisible
to future file-level upstream sync.

### Per-row verification recipe (every row above)

Ledger counts (`count(*)`, `max(created_at)`), constraint definition for 0452, index list for 0453–0456,
and the schema diff between the upgraded copy and a clean fresh install.



## Replay build gate (T1)

The replay tree is green on the compile gate at `f483aaeac` + `5be16be35` (2026-12-07):
`server` `run-tsc`, `ui` `typecheck`, `paperclip-runner` `build:typescript`. Two checks of the full
`pnpm build` are not runnable in this environment and both fail identically on pristine upstream
`1ffe1fecb`: the UI production build (`paperclip-sw-build-id` closeBundle does not see the copied
public assets) and `check:capability-inventory` (needs the external `paperclip-evals` corpus via
`PAPERCLIP_EVALS_ROOT`). CI on the replay branch runs them where the corpus exists.

Replay reconciliation notes worth the reviewer's attention:
- The fork's split SSH modules received upstream 1202's transport features: `useHostAuth`,
  `tailscaleSocket`/`tailscaleIdentity` (ProxyCommand), the `stdinPrefix` spawn target (remote
  script travels on stdin) and `fileSync` syncIn/syncOut over the fork's stream helpers.
- `getDependencyReadiness` now REFUSES `lockSources`: the fork readiness module takes no row locks,
  so a request for locks throws by name instead of being accepted without effect. The one caller
  (`status-decision-committer`) passes no locks and proceeds on the fork's read paths. The missing
  row locks are a recorded limitation (SYNA-5676 follow-up), not a silent acceptance.
- `nativeTelegramConfirmation` takes upstream's `nativeChatConfirmation` name (identical
  implementation).
- `restore_invalid_metadata` and its classifier branch were ported into the fork's
  `workspace-directory-lock.ts`; the replayed test and server consumers require it.
- `issue_owner_parked` is exempt from the readiness staleness map like its peer codes.

### SSH transport campaign item (condition of sign-off)

The replayed SSH transport has a named test set in `packages/adapter-utils`:
`src/ssh-auth.test.ts` (useHostAuth through parse and session identity),
`src/ssh-tailscale.test.ts` (tailscaleSocket/tailscaleIdentity through parse and
`buildSshSpawnTarget`, including the ProxyCommand shape and path/host validation),
`src/ssh-command-managed.test.ts` (the `fileSync` runner option) and
`src/ssh-fixture.test.ts` (the `stdinPrefix` spawn target end-to-end). Same inputs must
produce the same transport choice; the ProxyCommand and stdin assertions are the oracle.

## T2 convergence (scratch Postgres, 2026-12-07)

GATE HELD (revision 5): with `0509` in the journal, fresh install, pristine
upgrade and the one-migration-behind copy reach the same catalog comparison
with ZERO differing objects (fresh-missing 0 both ways; every upgraded-only
object is pre-existing production). Ledger endpoints: 508 rows in all three;
applied counts 508 / 49 / 50 (one-behind re-runs `0508` and `0509`).

Watermark fact for the next reader: the newest applied entry by time is row
id 466 (`0508_hot_enchantress`, hash 7e1d0898, when 1794299700672). Row id 468
is NOT the newest — it is `0501_simple_sleeper` with an older when. Never use
max(id) as the watermark.

PERMANENT CONSTRAINT (both directions of a merge): a fork migration may not
rely on `IF NOT EXISTS` over any object that can pre-exist in production. A
silent no-op is the same failure as a silent pass. `0506` is the worked
example; `0509` is the forward repair (DROP INDEX IF EXISTS + CREATE INDEX
CONCURRENTLY, and it must be in the migrator's top-level-statements set or the
transaction wrapper refuses CONCURRENTLY).


Production schema + the real 459-row ledger restored into scratch Postgres 17;
migrator = `pnpm --filter @paperclipai/db run migrate` from the replay tree.

- Fresh install: 507 migrations applied; the five re-stamped effects present
  (FK `ON DELETE CASCADE`, all seven indexes).
- Pristine upgrade: 48 applied (0457-0499 + the five); ledger 459 -> 507.
- One-migration-behind: row `0508` (id 466, hash 7e1d0898) and its effects removed;
  49 applied (the re-run + 48); ledger 507.
- Convergence: catalog comparison (information_schema.columns, pg_constraint,
  pg_indexes, pg_trigger, pg_proc md5; `\pset format unaligned` + comm on sorted
  output) shows zero migration-created objects missing from the fresh install;
  every upgraded-only object is pre-existing production. ONE divergence:
  `heartbeat_runs_company_issue_coalesce_idx` and
  `heartbeat_runs_company_recovery_action_idx` keep the older
  `created_at DESC` on an upgrade because fork migration `0506` uses
  `CREATE INDEX IF NOT EXISTS` over pre-existing indexes -> STOP item.
  Fix: forward migration `0509` (DROP INDEX IF EXISTS + CREATE INDEX
  CONCURRENTLY) and a rule that later migrations must not rely on IF NOT EXISTS
  over pre-existing objects.

## Reproduce T2 from scratch (exact sequence)

```sh
# 1. Scratch Postgres (any box with docker)
docker run -d --name pc-t2-pg --network host \
  -e POSTGRES_USER=paperclip -e POSTGRES_PASSWORD=<pw> postgres:17-alpine -p 15432

# 2. Production schema + the real ledger (no row data needed)
ssh <paperclip-host> 'docker exec paperclip-db pg_dump -U paperclip -d paperclip \
  --schema-only --no-owner --no-privileges' > prod-schema.sql
ssh <paperclip-host> 'docker exec paperclip-db pg_dump -U paperclip -d paperclip \
  --data-only --no-owner --no-privileges -t drizzle.__drizzle_migrations' > ledger.sql

# 3. Three databases
for db in fresh prodshape behind; do
  docker exec pc-t2-pg psql -U paperclip -p 15432 -d postgres -c "create database $db"
done
for db in prodshape behind; do
  docker exec -i pc-t2-pg psql -U paperclip -p 15432 -d $db < prod-schema.sql
  docker exec -i pc-t2-pg psql -U paperclip -p 15432 -d $db < ledger.sql
done

# 4. behind = one migration behind: revert the newest effects and drop its row
docker exec -i pc-t2-pg psql -U paperclip -p 15432 -d behind -q <<'SQL'
DROP TRIGGER IF EXISTS issue_thread_interactions_preserve_resolved_via ON issue_thread_interactions;
DROP FUNCTION IF EXISTS preserve_interaction_resolved_via();
ALTER TABLE issue_thread_interactions DROP CONSTRAINT IF EXISTS issue_thread_interactions_resolved_via_timestamp_check;
ALTER TABLE issue_thread_interactions DROP CONSTRAINT IF EXISTS issue_thread_interactions_resolved_via_key_check;
ALTER TABLE issue_thread_interactions DROP CONSTRAINT IF EXISTS issue_thread_interactions_resolved_via_check;
ALTER TABLE issue_thread_interactions DROP COLUMN IF EXISTS resolved_via;
ALTER TABLE issue_thread_interactions DROP COLUMN IF EXISTS resolved_via_key_id;
DELETE FROM drizzle.__drizzle_migrations WHERE id = 466;  -- 0508 by TIME; max(id)=468 is 0501
SQL

# 5. Apply from the replay tree (node 24 container with the repo mounted)
for db in fresh prodshape behind; do
  docker run --rm --network host -v "$PWD:/repo" -w /repo -e DATABASE_URL=postgres://paperclip:<pw>@127.0.0.1:15432/$db \
    node:24.22.1-bookworm bash -lc 'corepack enable; pnpm --filter @paperclipai/db run migrate'
done

# 6. Catalog comparison: columns, constraints, indexes, triggers, function bodies
for db in fresh prodshape behind; do
  docker exec -i pc-t2-pg psql -U paperclip -p 15432 -d $db -q -f - < catalog.sql > cat-$db.txt
done   # catalog.sql = \pset format unaligned / tuples_only / fieldsep '|' + selects from
       # information_schema.columns, pg_constraint, pg_indexes, pg_trigger, pg_proc (md5)
sort cat-fresh.txt > f.s; sort cat-prodshape.txt > p.s; sort cat-behind.txt > b.s
comm -23 f.s p.s | wc -l   # must be 0 (fresh-missing from upgraded)
comm -23 f.s b.s | wc -l   # must be 0 (fresh-missing from one-behind)
```

Expected: fresh 508 applied; prodshape 49; behind 50; all three at ledger 508.

## Conflict policy

Start each subsystem from the target upstream interfaces; port the smallest change retaining the manifest
behavior with a regression check; keep upstream security and permission restraints; an API/data/external
client contract change needs an explicit resolution with owner review. No blanket ours/theirs, no fuzzy
patches accepted on CI alone, no replay of upstream commits already in the target.

## Gates

T0 passed (2026-12-07). T1 needs the replay tree, this manifest signed off with net merge deltas and tests
for upstream equivalents, fork release checks on the exact head, and source/build/image identity proof.
T2–T6 per the build brief. Host switch stays a separate approval.
