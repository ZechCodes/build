# Device secret vault foundation security checklist

Scope: #1001's unadvertised bridge storage/lifetime foundation. This does not
qualify sealed uploads, session release authority/audit, raw CLI retrieval,
wire admission or SPA delivery; those remain separate reviewed slices.

**Scoped score: 100/100.** Foundation controls re-verified after the interrupted
key-initialization revision; historical gate results below identify prior runs.

| # | Control | Evidence |
|---|---|---|
| 1 | Dedicated random device-local key; no identity/transport/MCP key reuse; narrow value/key buffers do not implement ordinary Debug or serialization. | `secrets/model.rs`, `secrets/vault.rs`; value bounds and round-trip tests. Buffers zeroize on drop where supported; no blanket secure-memory promise. |
| 2 | Private owner-only directory/files, no-follow/nonblocking regular-file access, no symlink/FIFO/hardlink intake or caller leaf paths. | `private_permissions_and_no_plaintext_temp_files`, `key_and_blob_symlinks_and_fifos_are_refused_without_blocking`, directory/mode/hardlink and pinned-directory tests. |
| 3 | AES-256-GCM binds every context field, fresh nonce and version/key identifier; tamper/mismatch fails closed. | `encrypted_round_trip_fresh_nonce_and_restart`, `ciphertext_header_nonce_tag_and_body_tamper_fail_closed`, `every_authenticated_context_field_is_bound`, `canonical_project_id_is_authenticated`. |
| 4 | Ciphertext-only temporary writes are fsynced and published atomically without replacing an accepted blob; only confirmed key absence permits durable `key_lost` retirement and new-key creation. FULL pending-key intent precedes publication; an exact pending match resumes interrupted registration after fsync. Present corrupt or foreign keys preserve keys/blobs/grants unchanged. | `existing_blob_is_never_replaced`, `concurrent_publishers_cannot_replace_each_others_blob`, missing/corrupt/wrong/live-key tests; retirement barriers, interrupted publication, failed/ignored SQL reservation and registration, post-rename fsync failure, pending-without-key and cold-restart tests. |
| 5 | Dedicated migrated SQLite metadata contains no value or sealed upload body; loaded expiry metadata is consistent; admission claims are atomic with their operation. | Migration/restart, corrupt-deadline, all-or-nothing attachment and shared-transaction rollback tests; `attach_in` refuses non-FULL outer transactions. |
| 6 | Values are at most 16 KiB and contain no NUL; quotas are 100 staged per creator/device, 1,000 retained blobs per device and four upload/read jobs, without eviction. | Value-limit, quota/preflight and `four_jobs_are_admitted_without_eviction` tests. Metadata preflight precedes encryption and final insertion rechecks quotas atomically. |
| 7 | TTL begins on attach; null means no expiry. Every read checks absolute/monotonic deadlines and persisted clock highwater; observed expiry survives restart and rollback recovery. | TTL-boundary/null/restart tests; external attach phase-change clock tests; frozen-UTC and rollback monotonic-expiry regressions. |
| 8 | Durable denial precedes unlink; cleanup failure never reopens access. Startup/periodic cleanup uses no app lock and removes orphans, expired stages and retired blobs. | `revoke_is_durable_before_failed_unlink_and_sweep_retries`, startup orphan/stage cleanup and `periodic_sweep_needs_no_app_lock_or_client`. |
| 9 | Agent grants retire with reset/removal; Project grants survive their originating conversation and retire on project deletion. Changed device identity cannot reopen old grants. | Reset/removal/owner/project lifetime tests and device-change test; project retirement FULL-commits before external config removal. Release membership checks belong to slice B. |
| 10 | Build backup/export/migration and updater rollback do not carry vault/key files; new overlapping sources are refused, and persisted layout overlaps disable only secret access. Foundation remains unadvertised. | Database backup, 107 targeted migration tests, config/source/updater isolation tests; unchanged RPC/version/capability surface; final Clippy/fmt/Semgrep/Gitleaks checks. |

The focused regressions were observed failing before implementation. Final
integrated commands, exit codes and frozen head are recorded on #1001 with
attached logs. The full suite is reserved for the coordinator's serial merge
gate as instructed.

Database restore intentionally does not restore values/key. Startup remains available. Only confirmed absence retires grants as
`key_lost`; a fresh key can then serve new IDs after that barrier. Present
corrupt keys and every non-NotFound fault preserve all grants/files unchanged,
with secret reads unavailable until repair. Tests cover database-only restore,
short/same-length corruption, modes/ownership/hardlinks, EIO, repair, startup
sweep failures, independent source fences, redacted Debug and expiry reasons.
Unlink is logical deletion, not guaranteed SSD/snapshot erasure, and does not
rotate an upstream credential. Later authorized raw reads intentionally expose
exact values to trusted agents and may enter their tool output/transcripts.

## Earlier foundation validation — 2026-11-04

All gates ran under `nice -n 10`, with task scratch, `CARGO_TARGET_DIR` and
`TMPDIR` outside the checkout. Process exits, not output summaries, determined
success:

| Gate | Result | Exit |
|---|---|---|
| `cargo test --lib secrets` | 65 passed, no failures or ignores | 0 |
| Cargo-built lib test binary, `config::vault_tests` | 4 passed, no ignores | 0 |
| Cargo-built lib test binary, `update::installer::tests::vault_paths` | 2 passed, no ignores | 0 |
| `cargo test --test dev_channel` | 24 passed, no ignores | 0 |
| Targeted migration Python modules | 107 passed, no skips | 0 |
| Ruff on changed Python files | No findings | 0 |
| `cargo clippy --all-targets -- -D warnings` | No warnings, no new ratchet annotations | 0 |
| `cargo fmt --check` | Clean | 0 |
| Semgrep `--config auto --error` on changed files | 50 files, 293 rules, no findings | 0 |
| Gitleaks task commit range | No leaks; repeated before final push | 0 |
| Diff whitespace check | Clean | 0 |

The recovery regression was first observed failing against the actual built
bridge library: a real database backup restored into a new AppState refused
startup. The revised implementation passes that case and both short and
same-length corrupt-key cases. SQL-trigger failures at retirement and key-ID
clearing leave the existing key untouched and secret access unavailable. The
standalone filesystem tests also reject unsafe recovery paths and prove failed
cleanup cannot replace a key. Final head and complete changed-file list are on
#1001; the full suite remains the serial merge gate's responsibility.

## Review follow-up — rollback exclusion

The quick review found that rollback could move a newly created target vault
into a `.retired-*` artifact or restore a vault-bearing backup. Both trees are
now refused before rollback traversal, and the guard repeats at restore
admission before any shared-remote edits or directory renames.

Sixteen new tests failed before the fix (16 failed, 9 passed; exit 1). They
cover target and backup directories, regular files, FIFOs, broken symlinks and
entries inserted after preflight. They verify unchanged trees, manifests and
synthetic remotes, no traversal and no retired artifact. The final five targeted
migration/Git/CLI modules pass all 107 tests with no skips (exit 0); changed
Python Ruff and diff checks pass (exit 0). Rust source is unchanged from the
previous frozen review head, retaining its 95 passing targeted tests and clean
Clippy/format checks. Final Semgrep/Gitleaks are repeated for the revised head.

## Gating review follow-up — seven findings

This revision narrows recovery to independently confirmed key absence. Corrupt
present keys and all other errors preserve the complete key/blob/grant state.
Layout conflicts and startup sweep failures disable only secrets; new-source
admission retains its fence even without a service. Metadata Debug redacts names
and arbitrary nested strings, and expiry uses its own durable `expired` reason.
The actual diagnostic emitter is pinned to a count-only format. The migration
README now gives a forward-fix/fresh-state operator path after first startup
makes rollback unavailable, without moving or deleting the vault.

Each behavior regression was observed failing before implementation. The soft
startup change additionally exposed a workspace-copy bypass: a persisted
ancestor source could copy its vault into a disjoint workspace. The real built
library reproduced that copy before the fix. Captured independent source policy
now guards creation, directory additions, saved retries/deferred claims and
immediate filesystem materialization; six targeted tests cover the blocked and
safe cases.

Final revision checks (all `nice -n 10`, actual exits):

| Gate | Result | Exit |
|---|---|---|
| `cargo test --lib secrets` | 92 passed, 0 ignored | 0 |
| Cargo-built lib binary: config isolation | 4 passed | 0 |
| Cargo-built lib binary: updater vault paths | 2 passed | 0 |
| `cargo test --test dev_channel` | 24 passed, 0 ignored | 0 |
| `cargo clippy --all-targets -- -D warnings` | Clean, no new ratchets | 0 |
| `cargo fmt --check` | Clean | 0 |
| Semgrep across changed files | 59 files, 293 rules, no findings | 0 |
| Gitleaks before push and diff check | Clean | 0 |

The previously passing 107 Python migration/Git/CLI tests and Ruff result are
retained: this revision changes their README only, with no Python code changes.
The full suite remains reserved for the serial merge gate. Frozen head, exact
commands, complete path list, fault-injection details and logs are on #1001.

## Review follow-up — interrupted key registration

New-key initialization now FULL-commits a pending identifier before publishing
the key. The retirement barrier still precedes any candidate key. Startup
recognizes only an exact pending match, retries key-file and directory fsync,
then FULL-promotes pending to active. A failed or ignored SQL write cannot admit
the service. A missing pending key retries from retirement; a foreign, corrupt
or malformed present key remains untouched and unavailable. Existing schema-24
databases gain the pending column without changing active identity or grants.

The interruption regression failed against the previous implementation in both
a linked production-source harness and the normal Cargo test binary (exit 101).
Tests cover publication-before-registration, failed registration during first
creation and missing-key recovery, a real rename followed by injected EIO,
pending intent without a file, ignored SQL writes, and cold restart preserving
the published key and `key_lost` tombstones before allowing fresh secret reads.
The README gives the operator action for a foreign/unregistered key without
instructing deletion or replacement to force startup. Exact final validation
and frozen-head evidence are attached to #1001.

The final targeted `cargo test --lib secrets` passes 104 tests with no failures
or ignores (exit 0), including AppState and workspace fences. Clippy all-targets
with `-D warnings`, formatting and Semgrep (59 files, 293 rules, no findings)
pass (exit 0), with no new ratchet annotations. The required pre-push Gitleaks
result and complete changed-path inventory are recorded with the final head on
#1001. Previously passing config/updater/dev-channel and Python migration gates
remain recorded above; the full suite is reserved for the serial gate.

## Task-stage authenticated context (#1279, slice 3b)

**Scoped score: 100/100.** These controls qualify the sealed-upload and
vault context codecs. Registry resolution, schema 29 and carrier admission
have their own slice evidence.

| Control | Passing evidence |
|---|---|
| The legacy vault AAD is byte-identical. | `task_stage_vault_legacy_aad_bytes_and_decryption` compares the complete domain, header and ordered thread JSON to the v1 bytes, then reads a blob encrypted with those frozen bytes. |
| All three task targets survive sealing and storage at the codec boundary. | The JavaScript task upload vectors check the 32 KiB frame, zero padding and exact 16 KiB value for `new_body`, `body` and `comment`. `task_stage_javascript_vectors_open_in_rust` opens real JavaScript seals in Rust, and `task_stage_vault_round_trips_each_target` pins the task AAD bytes and reads each encrypted blob. |
| Stage shape and grant are strict. | JavaScript and `task_stage_upload_rejects_malformed_mixed_and_nonmatching_contexts` reject mixed fields, an invalid draft UUID, a missing or unexpected task ID, and any grant other than the exact project. |
| The sealed upload authenticates each outer field. | `task_stage_upload_compares_every_authenticated_outer_field` refuses each valid changed field, including a different project and grant together, a changed target or task ID, and stage substitution in both directions. |
| The vault binds every immutable task context field. | `task_stage_vault_binds_every_authenticated_field` changes individually valid metadata against the same encrypted blob, including changing the project and grant together and copying the blob to a different secret ID. Substituting a valid thread stage also fails authentication. |

The JavaScript red run exited 1 and the Rust red run exited 101 on valid task
stage vectors before codec support. `cargo test --lib secrets::` and the
targeted JavaScript transport tests passed after implementation (exit 0).
The reviewed head and remaining gate exits are recorded on #1279.

## Task-stage storage and migration (#1278, slice 3a)

**Scoped score 100/100.** These controls cover schema 29 and the store
transaction helpers. The later slices qualify admission, tracker integration,
release, retirement and the private staging service.

| Control | Passing evidence |
|---|---|
| Upgrade and reopen preserve authenticated context and ciphertext. | `task_stage_storage_upgrades_legacy_grants_and_reopens` opens the frozen schema-27 vault tables with schema-27 and schema-28 tracker fixtures. It verifies the full legacy context, decrypts the original blob after each open, compares ciphertext bytes, and checks the thread owner, expiry, digest, clock and audit sequence. |
| Migration and replay survive interruption and restart. | `task_stage_storage_schema_29_failure_rolls_back` injects a failure at schema publication and then retries. `task_secret_receipts_frozen_schema_28_replays` replays the original frozen acceptance after migration and again on cold reopen. |
| Claim keys are isolated and owner reads are indexed. | `task_stage_storage_claim_namespaces_and_audit_survive_reopen_and_backup` uses the same operation UUID for a legacy thread, a task device user and a task agent. Replay preserves expiry. `task_stage_storage_enforces_comment_owner_and_rolls_back_failed_claim` rejects a foreign-task comment, duplicate secret ownership and cross-project moves. A key change within the canonical project succeeds. The test verifies index use for owner reads and deletion. |
| Origin, digest and lifecycle attribution retain their meaning. | `task_stage_storage_checks_origin_and_stage_shape` rejects invalid origin/digest pairs, missing agent incarnation, mixed stage columns, and a changed draft. The reopen and backup test decrypts both staged origins and verifies the stored browser digest, null private digest, distinct staging and attaching incarnations, separate user revoker, and the first audit sequence after the legacy high-water. |
| Backup and restore preserve metadata and keep values on the original device. | Both upgrade and claim tests restore SQLite backups. They verify retained metadata and audit facts with the vault directory absent from the backup. |

The initial targeted integration run failed all three migration and constraint
regressions on schema 28 (exit 101). The final `task_stage_storage` and
`task_secret_receipts` integration run passed all six tests (exit 0).

## Atomic task creation (#1282, slice 5)

**Scoped score 100/100.** Each control earns 20 points.

| Control | Targeted evidence |
|---|---|
| The FULL tracker writer claims only stages for the authenticated device, creator, canonical project and exact new-body draft. | `task_secret_create_common_claim_checks_creator_and_attributes_the_live_incarnation` refuses a missing or substituted creator and checks the live agent's audit attribution. `task_secret_create_rejects_duplicate_names_and_wrong_task_target` and `task_secret_create_rejects_duplicate_ids_and_reused_or_wrong_draft_stages` refuse mismatched stages and duplicate refs. |
| Each staged ID is usable for one owner. The final set has at most ten distinct IDs and names. | The create refusal tests exercise duplicates and an attempted second filing with the same stages. The task-stage storage tests exercise the ten-slot boundary and exact owner replay. |
| Binding starts the original TTL and freezes the descriptor. Expired stages and clock rollback refuse a claim. | `task_secret_create_commits_two_refs_and_assigns_once_across_reopen` compares each bound descriptor and its expiry to the cold replay. `task_secret_create_common_claim_rejects_stage_deadline_and_clock_rollback` checks both clock refusals. |
| Tracker rows, bindings, lifecycle audit and the receipt roll back as one unit. | `task_secret_create_rolls_back_row_last_claim_audit_and_receipt_failures` injects four SQL failures and checks tracker, vault and task sync state, plus the absence of assignment and hints. |
| Only the durable fresh claim emits project metadata. | `task_secret_create_emits_scoped_metadata_and_task_hints_after_commit_once` checks persisted bindings and audit attribution before inspecting the hint, and verifies project scope, committed revision and a quiet replay. |

## Private agent task stages (#1291, slice A1)

**Scoped score 100/100.** These controls cover the private stage writer and
its 24-hour lifecycle.

| Control | Passing evidence |
|---|---|
| Private origin is attributable and persists no plaintext, envelope or value digest. | `private_agent_stage_race_preserves_winning_bytes_metadata_and_single_audit_fact` decrypts through the vault, checks the null digest and typed actor fact, and scans the DB, WAL and audit for the synthetic marker. |
| Quota checks serialize allocations and preserve device-user capacity. | `private_agent_stage_live_quota_races_across_generations` races the 100th live slot across generations. `private_agent_stage_retained_quota_counts_attached_and_leaves_thread_headroom` races the 800th private slot with attached and revoked rows counted and then stages and releases a device-user thread secret. |
| Reconciliation preserves the accepted ID, value, deadline and audit. | The race gets one fresh `staged` and one `already_staged` for different byte frames. The replay and rotation test checks the saved metadata through status and rejects a changed draft. |
| Expiry and interrupted writes leave durable denial. | `private_agent_stage_status_and_sweep_use_existing_24_hour_lifetime` checks the expiry boundary, tombstone and blob removal. `private_agent_stage_failed_metadata_allocation_leaves_only_sweepable_ciphertext` forces the metadata insert to roll back, then checks cleanup and scans for the marker. |

The closed-socket regression failed on the pinned base because the stage
listener was absent. The final targeted `app::secret_release` run passed
32 tests. The focused launch, session-authority, browser task-stage and task
store filters passed 27 more tests.

## Task binding retirement (#1285, slice 8)

Slice qualification is **100/100**.

| Control | Evidence |
| --- | --- |
| Owner-scoped FULL retirement (25/25) | `task_grant_retirement_comment_scope_is_full_and_keeps_body_and_sibling` and `task_grant_retirement_task_scope_keeps_other_tasks_in_the_project` preserve grants outside the deleted owner. `task_grant_retirement_store_refuses_cross_project_transfer` also proves a path change within the same canonical project succeeds. |
| Project deletion and isolation (25/25) | The real project-delete tests exercise both history modes and preserve grants from a sibling project. `task_grant_retirement_project_delete_retries_rolled_back_history` proves that a previously authorized worker cannot release a bound grant without a TTL after a failed history checkpoint. The grant record and ciphertext survive the refusal and retire on retry. `task_grant_release_prepared_project_deletion_fences_callers_after_restart` proves that a recovered deletion journal denies callers while the project is still configured. The environment-deletion integration tests preserve shared environment grants. |
| Commit precedes unlink (25/25) | The comment-scope test checks ciphertext after the FULL commit and before post-commit cleanup. `task_grant_retirement_failed_unlink_remains_denied_and_retries_on_restart` preserves a tombstone at the durable clock floor after hard deletion, denies release even when the original ciphertext is restored and retries cleanup on restart with one retirement audit fact. |
| Sweep covers task grants (25/25) | The sweep test expires an unbound browser stage and a bound private grant, checks the terminal reason and removes both blobs. The existing private stage expiry and orphan regressions remain green. |

Reproduce with `cargo test --lib task_grant_`, `cargo test --lib private_agent_stage`
and `cargo test --lib environment_secret_deletion`.

## Wire 3.46 release qualification (#1290)

**Scoped score 100/100.** Qualified implementation commit `b74436e1f5d37404becdc1e3ec91841c2078e38c`.

- `task_stage_javascript_vectors_open_in_rust`,
  `task_stage_vault_legacy_aad_bytes_and_decryption` and both authenticated
  context tamper regressions passed in the `secrets::` filter
  (204 passed, exit 0). The JS upload-vector file passed 8 tests, exit 0.
- `task_stage_storage` passed 5 tests,
  exit 0, covering migration, backup, immutable actor data and FULL rollback.
  `task_stage_user_upload` passed 5 tests, exit 0, covering all
  three sealed targets, replay and live device-user rechecks.
- `private_agent_stage` passed 22 tests, exit 0. It verifies independent
  authority, replay without persisted input digests, generation-spanning
  quota, release capacity and encrypted orphan cleanup.
- `task_secret_create_rolls_back_row_last_claim_audit_and_receipt_failures`
  passed in `task_secret` (80 passed, exit 0).
  `task_grant_retirement_failed_unlink_remains_denied_and_retries_on_restart`
  passed in `task_grant_` (18 passed, exit 0).

## Wire 3.49 release qualification (#1339)

Qualified implementation commit `f2dd3e76df0ba3a557e4d00a1ea49c347524b17a`.

Controls 1–10 were rechecked for the management release. The vault and
writer runs cover authenticated physical selections, failed file and
directory fsync, prior-schema migration, quota and unlink recovery, and
database-only rollback refusal. The synthetic ENOSPC and EIO results leave
the old selection readable.

[Commands, exits and negative controls](<Secrets Security Checklist.md#wire-349-release-qualification-1339>).
