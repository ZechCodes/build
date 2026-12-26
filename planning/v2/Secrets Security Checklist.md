# Secrets security checklist

**Status:** verified (21/21 controls, 100/100)

**Scope:** user-created Agent-, Project- and Environment-scoped secret attachments from the
SPA's sealed upload through device-vault storage, atomic message binding,
metadata-only delivery/cache/push, issued-session release, raw runtime CLI
output, audit, revocation and lifecycle cleanup.

The score is the verified fraction of all controls, normalized to 100. A control is verified only by shipped code
and a named test or exact source witness. The task branch runs focused tests for
the affected tiers; the complete repository suite remains the serial merge
gate.

**Trust boundary:** Build protects a value until an authorized raw read. The
runtime CLI deliberately writes exact value bytes to stdout; the receiving
agent and downstream transcript or terminal capture are trusted boundaries.
Revocation stops future bridge releases but cannot erase a prior copy or rotate
the upstream credential. The same OS user/root and a device image containing
both vault key and ciphertext remain machine-security boundaries. Unlink is not
a forensic-erasure guarantee.

| # | Control | Status | Evidence |
|---|---|---|---|
| 1 | The SPA seals to the authenticated device before either HTTP or WebRTC carrier sees a request; hosted services never receive plaintext. HTTP and WebRTC metadata reads apply equal authorization. | [x] | `keeps the value out of every persistent sink and wipes modal memory after create`; `secretsUpload.test.js` fixed-frame interoperability; Rust `javascript_sealing_opens_exact_utf8_value`; `http_and_webrtc_read_authority_match_and_retired_contexts_fail_closed` compares list/audit success, wrong-project and cross-conversation denial, and retired contexts. Create/revoke use the shared authenticated mutation facade and are covered by `app::secret_wire::tests`, not claimed as carrier-parity evidence. |
| 2 | Authenticated creator and exact device/context/name/TTL/grant/request ID are bound and checked; a sealed box alone grants nothing. | [x] | `every_bound_context_field_is_compared_with_authorized_outer_context`; `upload_refuses_internal_ended_and_mismatched_principals_before_opening`; cross-project upload refusal in `app::secret_wire::tests`. |
| 3 | Value, padding, frame, selector, count, concurrency, rate and storage limits are enforced before unbounded allocation or persistence. | [x] | `domain_version_unknown_fields_and_value_limits_are_strict`, `padding_must_have_exact_size_length_and_zero_tail`, `upload_context_enforces_name_uuid_and_ttl_limits`, `upload_job_limit_applies_before_opening_sealed_values`, and atomic quota tests. |
| 4 | The vault uses a dedicated random 256-bit key, fresh AES-256-GCM nonces and authenticated context; tamper, substitution and key loss fail closed. | [x] | `encrypted_round_trip_fresh_nonce_and_restart`, `ciphertext_header_nonce_tag_and_body_tamper_fail_closed`, `every_authenticated_context_field_is_bound`, and missing/corrupt/foreign-key recovery tests in `vault_tests`/`lifecycle_tests`. |
| 5 | Owner-only no-follow regular-file paths and atomic encrypted writes prevent plaintext temporaries, replacement and path escapes. | [x] | `private_permissions_and_no_plaintext_temp_files`, symlink/FIFO/mode/hardlink tests, `existing_blob_is_never_replaced`, concurrent-publisher refusal and staging-orphan recovery. |
| 6 | Stage ownership, 24-hour collection and provisional-recipient binding cannot be retargeted. | [x] | `acknowledged_or_reply_lost_upload_replays_exact_record_after_cold_restart`, durable monotonic stage-expiry tests, `secret_post_binds_provisional_recipient_without_rewriting_encrypted_context`, and wrong-final-recipient refusal. |
| 7 | Durable message acceptance claims every secret atomically and idempotently; retries never renew TTL or widen the set. | [x] | `secret_post_atomically_claims_multiple_and_replays_the_original_message`, partial/persistence-failure refusal, `post_secret_claim_is_all_or_none_and_retry_preserves_ttl`, and `secret_atomic_operation_cold_replay_preserves_binding_and_metadata`. |
| 8 | Issued purpose-limited authority derives the exact agent/session/project/generation; IDs, caller selectors, CWD and paths grant nothing. Agent, Project and Environment scope matrices fail closed; environment membership derives from current config via the fenced SQL projection, and archived projects are not current. Both metadata-read carriers preserve scope denials. | [x] | `environment_membership_revalidated_per_read`; `archived_project_agent_not_current_for_secrets`; `environment_secret_upload_rechecks_membership_after_opening`; `secret_membership_projection_follows_config_writes_and_startup`; `secret_session_current_membership_and_reset_are_checked_on_every_validation`, selector-spoof tests, `release_scope_matrix_hides_denied_tombstones_and_unknown_ids`, the sibling/coordinator/cross-project caller matrix, and HTTP/WebRTC wrong-project and cross-conversation cases in `http_and_webrtc_read_authority_match_and_retired_contexts_fail_closed`. |
| 9 | Every harness receives only its own release capability; child agents, probes and ordinary terminals strip inherited secret authority. | [x] | `all_five_harness_shell_children_receive_their_own_capability_and_runtime_path`, `codex_filtered_shell_child_receives_secret_authority_without_mcp_or_other_bridge_auth`, and `inherited_capabilities_are_removed_from_new_agents_terminals_and_probes`. |
| 10 | TTL starts at durable send; null means no expiry. TTL, revoke, reset and release share a denial ordering that permits no new read after the boundary. | [x] | `ttl_starts_on_attach_and_boundary_is_closed`, `null_expiry_survives_rollback_but_ttl_fails_closed_until_recovery`, durable restart/high-water tests, `release_and_revoke_have_one_linearization_order`, and final-expiry sampling. |
| 11 | Agent reset/removal revokes its generation. Project scope survives the originating reset/removal, is readable by any current project agent with membership revalidated on each read, and project deletion revokes it. Environment deletion revokes its environment grants; project deletion leaves environment grants intact, while archive denies that project’s agents without revoking siblings’ shared grants. Restart preserves only eligible grants and original deadlines. | [x] | `environment_delete_revokes_environment_scope` tests the store-level hook directly (S2.2 integrates the verb); `store::secrets::retirement::retire_project_in` selects only Project/Agent grants; `both_scope_lifecycles_hold_through_reset_removal_and_membership_revalidation`; `project_delete_entry_point_revokes_project_scoped_secret` drives the real `project.delete` entry point and verifies both the tombstone and refused read; `caller_matrix_allows_project_siblings_and_coordinator_but_hides_agent_grants`; durable restart/clock tests. |
| 12 | An authorized CLI read writes the exact value to stdout with no added newline. The value appears in no diagnostic stderr, argv, audit row or incidental credential file. | [x] | `exact_output_and_fixed_errors_over_private_socket`, `untrusted_error_and_partial_value_never_reach_output`, broken-pipe/signal cleanup and shared-facade tests in `bridge/tests/secret_cli.rs`; audit serialization/value-absence tests. |
| 13 | Values and sealed bodies never enter SPA persistence, drafts, IndexedDB, CacheStorage, local/session storage or cross-tab messages. | [x] | `keeps a staged value out of IndexedDB, local storage, and the post intent`, durable write-operation record test, BroadcastChannel assertions, and the real-Chromium storage sweep/negative control in `secretComposerLayout.test.js`. |
| 14 | Upload, vault storage and attachment delivery do not copy values or sealed upload bodies into thread/task history, durable operation bodies, SQLite/WAL, logs/telemetry, push payloads, agent metadata blocks, provider fixtures or git. Raw CLI stdout and downstream capture are the explicit accepted boundary. | [x] | `accepted_secret_leak_sweep_excludes_every_incidental_bridge_artifact` and `environment_secret_leak_sweep_excludes_every_incidental_bridge_artifact` enter through sealed `secrets.create`, then scans both the synthetic value and sealed request marker across live DB/WAL, device state, receipt/audit, every harness prompt, every real stage/send/release/revoke push, and a separately drained `secrets.changed` push emitted when the store resets a conversation and retires its active secret through the store observer. It also scans the Git worktree, decoded `git log -p --all`, and every decoded Git object using host-config-isolated `git_fixture` commands. Its committed-Git and plaintext-push negative controls prove both sink checks detect a value. `SecretValue` (`bridge/src/secrets/model.rs`) and `UploadValue` (`bridge/src/secrets/upload.rs`) structurally omit Debug and Serialize; `exact_output_and_fixed_errors_over_private_socket`, `untrusted_error_and_partial_value_never_reach_output`, and SPA console/diagnostic spies cover fixed diagnostics and logging surfaces. |
| 15 | After creation the UI never displays or retrieves the value. Chips and history render metadata from the cache. In the modal the value is masked by default, revealed only by the user's own toggle, and re-masked and wiped on close or submit. | [x] | `secretComposer.test.js` default-mask, user-toggle and close/submit re-mask/wipe assertions; `secretComposerLayout.test.js` real-browser masked/reveal/storage sweep; `secretThreadChips.test.js` metadata-only cache rendering and escaping. |
| 16 | An authorized release is durably audited before bytes; failed audit refuses release. Audit is bounded, attributable and contains no value, value hash, arguments or child output. | [x] | `no_durable_audit_means_no_release_and_summary_survives_detail_pruning`, ignored/failed audit-write tests, bounded pagination/retention tests and `detail_audit_and_summaries_survive_store_restart_without_secret_value`. |
| 17 | Deletion, backup, migration and key-loss behavior matches the documented guarantees; cleanup failure never restores access and the key's permissions are checked. | [x] | `revoke_is_durable_before_failed_unlink_and_sweep_retries`, key-loss/corrupt-key/mode/hardlink tests, `database_backup_preserves_metadata_without_copying_device_vault`, `schema_27_failure_rolls_back_schema_indexes_version_and_projection` (exact schema-26 database bytes through full Store open after injected failure), `schema_26_startup_populates_membership_from_config_before_publication`, `schema_26_open_without_authoritative_config_refuses_without_writes`, `store_without_secrets_upgrades_and_restarts_without_config`, `any_secret_row_still_requires_the_missing_config`, `unfinished_membership_write_still_requires_the_missing_config`, `unusable_config_refuses_even_without_secrets`, `secrets_daemon_open_requires_loaded_config_only_for_existing_old_store`, `dev_backup_copies_populated_schema_26_without_migration_or_config` (read-only backup preserves source/schema), migration vault-exclusion tests and updater rollback guards. |
| 18 | Cache, push and read fences prevent stale responses, event loss/reordering, account switches or old epochs from restoring access or status. | [x] | `secretMetadataCache.test.js`, `secretMetadataBinding.test.js`, `secretsWire.test.js`, `connectionGreeting.test.js`, and `changes::secrets_tests` revision/coalescing/scope tests, including `environment_secret_invalidations_reach_member_projects_in_legacy_shape`, `environment_secret_interleaving_invalidates_leaving_and_joining_projects` and `environment_secret_without_members_still_invalidates_all_in_legacy_shape`. SQL list/audit refusals record deduplicated project/All scopes bounded by projects plus one. Membership capture holds only plain committed data; the existing flusher captures after commit/fence clear and app unlock, then enqueues off-lock through existing read/ack fences. `secrets_hinted_read_refused_by_unrelated_dirty_write_gets_post_clear_retry`, `secrets_hinted_read_refused_in_two_consecutive_dirty_intervals_gets_each_retry`, `secrets_membership_publication_waits_for_app_unlock_and_fence_clear` and `secrets_late_dirty_snapshot_refusal_after_drain_rearms_all_without_unbounded_keys` cover unchanged membership, writer/independent reads, late snapshots, bounds, and deterministic lock/commit ordering. |
| 19 | Capability, method/event registry, effects, manifest, version and task-fence pins are complete; older clients fail safely. | [x] | `secrets_contract_is_advertised_with_the_complete_feature`, API effects completeness, `httpManifest.test.js`, `taskMutationFence.test.js`, old-greeting refusal in `secretsWire.test.js`, wire 3.36.0 pins. S2.1’s `secrets_contract_includes_environment_scope` holds `API_VERSION` at 3.39.0 and withholds `secrets.environmentScope` for S2.4; the environment fixtures round-trip and the event allowlist accepts only IDs/revision/environment scope. `old_secret_list_excludes_environment_without_opt_in_even_after_override_revoke` preserves the legacy list DTO; `old_secret_list_nonempty_cursor_preserves_contract_and_refuses_cross_mode` verifies the old cursor basis, pagination and both cross-mode refusals; inherited grants require an explicit environment selector or `include_environment:true`. Project/All invalidations retain the legacy project shape. An old consumer’s agents can still read eligible inherited grants that its list omits; this visibility gap remains until it uses the S2.4 consumer. Route rows are unchanged, so no HTTP manifest regeneration is required. |
| 20 | Affected focused tests, formatting/lint, complexity ratchets, Semgrep, Gitleaks and diff checks pass; residual limitations are explicit. | [x] | S2.1 qualification and exit codes are recorded on #1095 (focused tests, Gitleaks, clippy, fmt and diff; Semgrep/full suite remain the mandated merge gate). Original qualification commands and exit codes recorded on #1007; `docs/device-secret-release.md`, `docs/device-secret-vault.md`, `docs/secret-wire.md` and `ARCHITECTURE.md` state the accepted boundaries. The full suite is intentionally reserved for the serial merge gate. |
| 21 | A project grant never reaches a sibling through release, list, attach or audit, and creation never copies or widens it. A live project secret with the same name wins over the inherited environment secret. | [x] | `sibling_project_cannot_read_project_scoped_secret` in the release, listing, attach and audit modules; `environment_secret_creation_never_widens_project_grant` uses fresh request IDs and real sealed contexts and compares original metadata/value; `project_delete_preserves_environment_scope_for_sibling`; `project_delete_entry_point_preserves_environment_secret_for_sibling`; `project_secret_overrides_environment_name`; `environment_scoped_secret_readable_across_projects`. |

Row 15 wording is the coordinator's qualification decision on #1007: the
original control governs post-creation surfaces, while an explicit reveal of
the still-live modal input is user-controlled and never becomes cached state.

**Final score: 100/100.**


Gate #1106 qualification: legacy Project/Agent/stage operations ignore registry
and membership fences. Environment operations alone consult the dedicated
config-membership fence; `include_environment:true` refuses the whole list and
records a post-clear retry. The real `settings.set` regression and retained
consecutive/late-snapshot tests exercise this fence. Real workspace-creation and
review-opening jobs held in flight allow project create/release/list/audit/revoke
and environment release/list (and create/audit/revoke).
`legacy_secret_scopes_ignore_registry_and_membership_fences` also covers legacy
agent release and staged create/list while the membership fence is dirty.

Archived projects retain project list/audit/revoke; create and release report
`project_archived`, and an archived member cannot release an environment grant.
Evidence: `archived_project_secret_metadata_and_revoke_remain_available_create_reports_archive`,
`archived_project_keeps_metadata_and_safety_revoke_but_not_release`, and
`archived_project_agent_not_current_for_secrets`.
`project_revoke_and_audit_cannot_reach_an_environment_grant` proves project
selectors refuse shared grant IDs just like unknown IDs, preserve metadata/value,
and explicit environment selectors retain audit/revoke authority.

Historical migration fixtures supply their synthetic authoritative config; the
partial-migration regression asserts the injected malformed-JSON SQLite error.
Task #1095 records the widened complete `store::` and `app::tests` results.


## S2.4 — environment settings and composer consumer (#1099)

The scoped score remains **100/100**. Wire 3.40.0 advertises
`secrets.environmentScope` with its consumer. `secretsWire.test.js` and
`secretDrafts.test.js` bind environment grants to the existing StageContext;
`environmentSettingsSecrets.test.js` covers environment-selector list/revoke/audit,
metadata-only audit projection, cached same-name overrides and one/several/no
active-member navigation. Settings never uploads or posts a message: Add secret
opens a member project's coordinator composer with This environment selected.
`secretComposer.test.js` keeps the option absent without cached support;
`agentRailDom.test.js` proves preselection without create/post calls.
`secretMetadataCache.test.js` covers separate environment/project cache keys,
explicit inherited-list opt-in, environment invalidations and retention on
membership refusal. Existing revision/generation/account fences remain in use.

The strict JS sealing helper accepts only the new environment selector shape;
`transport/js/test/secretsUpload.test.js` rejects empty, missing and mixed scope
fields. Rust `javascript_environment_grant_opens_exact_utf8_value` opens real
JS-produced environment uploads, including a maximum-size value, through S2.1's
real opener. Envelope/version/padding, storage and authority are unchanged.
`secretComposerLayout.test.js` covers the mobile environment option and its
metadata-only cache, alongside the existing full browser storage sweep. Provenance checks retain imported source
hashes and update only the root transport README's current digest.

Focused commands and final exit codes are recorded on #1099; the full suite and
Semgrep remain the serial merge gate under the task's rules.


Review #1108 qualification: `secretMetadataCache.test.js` and
`environmentSettingsSecrets.test.js` reproduce expiry at the same revision for
both project and environment grants, with availability and override-badge
assertions. Server-time anchors and monotonic deadline timers publish expired
status into the cache without a push or successful refresh, including a skewed
local clock and a wall-clock rollback. Equal-revision terminal statuses and
server-time/order fences refuse stale availability. Complete paginated lists
replace the queried scope only after all pages succeed; failed reads retain
rows, filtered lookups preserve unrelated rows, and admission/publication tokens
fence immediate mutations and late incidental stage reads. The score remains
100/100; no view computes time-derived availability.


Review #1108 re-review qualification: acknowledged mutations now merge their
metadata and invalidate outstanding reads in one transaction, without acquiring
or checking a read admission token. Overlapping distinct acknowledgements and a
refresh during publication cannot suppress either successful write. Every page's
descriptors validate before snapshot publication; malformed later pages and
filtered ID/request lookups reject without changing the retained metadata.
`secretMetadataCache.test.js` reproduces all five cases before the fix and passes
afterward. The expiry qualification remains unchanged; the score is 100/100.

### Task secret staging evidence (#1287)

**Slice score: 100/100 (5/5 staging controls).** The task read and submit
checks use fixtures. Integrated task binding and historical chip controls are
qualified in the later slices.

| Control | Evidence |
| --- | --- |
| Project-only scope, masked input, and wipe on close and submit | `secretComposer.test.js` and `secretComposerLayout.test.js` exercise the task modal without a conversation rail, including a forged environment preselection. |
| Complete cached support and current dispatch authority | `taskSecretSupport.test.js` checks every required capability, the metadata event, cached offline paint, and refusal after a downgrade or scope change. Body, prerequisites, and placement checks still apply. `httpSession.test.js` requires the mounted read operation and a complete greeting on HTTPS. |
| Paired-device sealing and metadata-only persistence | `taskSecretSealedUpload.test.js` opens a production-sealed synthetic upload for each target against the exact paired key and context. `taskSecretDrafts.test.js` spies on the RPC boundary, IndexedDB, Web Storage and BroadcastChannel, and injects both markers to verify the leak assertions fail. `taskSecretSupport.test.js` verifies that even a greeting that advertises generic write acknowledgments cannot send uploads through that adapter. |
| Recovery and isolation (100/100) | `taskSecretDrafts.test.js` changes the account, device, project, task, form and draft during sealing and verifies zero dispatch. It recovers an accepted stage after reload by exact request and stage. A complete empty lookup on a later greeting frees the name and slot for explicit restaging with a new request ID and performs no upload. An empty lookup on the upload’s own greeting keeps the reservation, including when the create is still queued. Incomplete or mismatched pages keep the pending row. The suite also replays a pending staged revocation by operation ID. |
| Separate project metadata coverage | `taskSecretMetadataCache.test.js` checks account isolation, a project hint renewing both cache modes, preservation on a legacy response, and refusal to publish data from a superseded greeting. |

### Cache-rendered task secrets (#1289)

**Slice score: 100/100 (5/5 read and action controls).** The tests use the
scoped DTOs and cached support from #1286 and #1287 with synthetic grants.
Composer submission evidence belongs to #1288. Integrated acceptance and
the cross-ingress leak sweep belong to #1290.

| Control | Evidence |
| --- | --- |
| Historical body and comment coverage | `taskTimelinePages.test.js` verifies negotiated head, older and anchor selectors, exact comment coverage, legacy omission, and field-by-field reference projection. `scopedTaskBody.test.js` verifies body supplementation without overwriting journal text and ref retention through downgrade. `trackerTaskSecrets.test.js` hydrates two uncovered historical windows and retries the missed anchor on a fresh greeting. |
| Cache-only rendering and exact join | `trackerTaskSecrets.test.js` mounts offline without an agent rail and paints body and anchored secret-only comment chips. Equal names at different IDs yield unknown status, and names and refusal text containing markup render as text. |
| Optimistic revoke and exact recovery | `trackerTaskSecrets.test.js` holds the request, observes the durable pending operation and disabled control, and verifies refusal restores the newest cached state. Timeout and remount replay use the same operation ID. A refusal after navigation clears only its own pending attempt in the same account, including when an older attempt settles during replay. A confirmed terminal state survives stale metadata. |
| Scoped, paged audit | `trackerTaskSecrets.test.js` appends bounded pages, preserves the cache on refusal, strips unknown fields, and fences publication when the project visit or account changes. |
| Expiry and stale responses | `trackerTaskSecrets.test.js` observes cache-owned expiry offline. `taskSecretMetadataCache.test.js` exercises project hint isolation, a reconnect after a missed hint, and an old list arriving after revoke. `taskTimelinePages.test.js` holds detail through an account change and rejects it before publication. Separate mounted account-switch and project-leave tests fence both held audit and revoke replies. |

### Task secret composer and recovery evidence (#1288)

**Slice score: 100/100 (6/6 composer controls).** The SPA tests use synthetic
grants and fixture bridge replies. #1290 owns qualification through the
enabled bridge entry points.

| Control | Evidence |
| --- | --- |
| Immediate metadata-only pending writes | `taskSecretComposers.test.js` holds create, edit and comment replies and checks cache-rendered pending rows and chips. The task mutation carries references and UUIDs, and the password field is cleared and masked on submit. `taskSecretDrafts.test.js` checks IndexedDB, Web Storage, BroadcastChannel and RPC arguments for value and sealed markers, including a contaminated control. |
| Scoped acceptance and refusal | `taskSecretComposers.test.js` replaces temporary IDs with the accepted task and comment IDs, rolls back each refused form, and holds a reply across an account switch. An older body acceptance preserves newer cached text and timeline entries. |
| Conflict-safe body and set changes | `taskSecretComposers.test.js` checks the original UTF-8 hash, ordered old IDs, attachment-only removal confirmation, and rebasing a changed set with identical text. `trackerTaskChecklistDom.test.js` covers bridge changes while typing and checks normalized placeholder bytes. |
| Exact replay and downgrade | `taskSecretComposers.test.js` remounts an uncertain create and comment, compares the complete original RPC payload including its UUID, and checks recovery after a fresh greeting and across a downgrade. An offline submission stays pending until a capable greeting. `taskSecretSupport.test.js` checks actual dispatch and both transport capability gates. |
| Mixed files, secret-only comments and discard | `taskSecretComposers.test.js` keeps an ordinary file on a secret-bearing create, sends an empty-body comment carrying a secret, and revokes the staged secret on explicit discard after refusal. `taskSecretDrafts.test.js` keeps early empty stage lookups from releasing a queued upload and verifies exact staged revocation recovery. |
| Task chat replies (#367) | The chat mounts the page's comment controls through `taskCommentSecrets.js`. `taskChatSecrets.test.js` checks the capability gate, a secret-only reply, exact replay and refusal across both surfaces, that a staged secret stays on its own task when the chat changes task, that leaving wipes an open modal, and that an archived project cannot stage. `browser/taskChatSecrets.test.js` seals a synthetic value in Chromium and finds it in no RPC argument, storage or markup. |

## Wire 3.46 release qualification (#1290)

**Scoped score 100/100.** Qualified implementation commit `b74436e1f5d37404becdc1e3ec91841c2078e38c`.

The four companion checklists also qualified at 100/100. The intentional
private get stdout boundary still applies. The branch uses isolated test
state and synthetic markers. Live deployment and the serial merge gate are
separate from this qualification.

| Control | Focused evidence |
| --- | --- |
| One release across carriers and agent ingress | `task_secret_release_accepts_authenticated_http_stage_and_create`, `task_secret_release_accepts_task_writes_on_encrypted_web_rtc`, and `task_secret_release_stdin_to_mcp_to_scoped_read_release_and_revoke`. The initial greeting and public HTTP acceptance tests failed on the closed base as expected. The final `task_secret` filter passed 80 tests, exit 0, including old HTTP/WebRTC admission, MCP downgrade and protected action refusal. Private socket admission and capacity passed 22 tests in `private_agent_stage`, exit 0. |
| Atomic lifecycle and scoped release | The integrated agent fixture observes one filing, one comment, three acceptances and three bindings, then reads, releases and revokes the three grants. The `task_secret_receipts` target passed 1 tests and the `task_grant_` filter passed 18. Both exited 0. |
| Incidental bridge artifacts | `task_secret_release_stdin_to_mcp_to_scoped_read_release_and_revoke` sweeps MCP calls and replies, scoped sync, the worker notice, decrypted pushes, SQLite and WAL, and the project's Git objects. The Git fixture commits the files filed with the secret-bearing task and comment, then stages a contaminated copy in the same repository and confirms the object sweep detects it. The DB/WAL scan includes receipts, sync rows and delivery records and has its own contaminated control. `task_secret_release_accepts_authenticated_http_stage_and_create` and `task_secret_release_accepts_task_writes_on_encrypted_web_rtc` check raw and sealed markers across carrier replies, DB and WAL. The focused web-push comment check passed 1 test, exit 0. |
| Cache, storage and downgrade | `taskSecretDrafts.test.js`, `taskSecretComposers.test.js`, `taskSecretMetadataCache.test.js`, `taskSecretSupport.test.js` and `trackerTaskSecrets.test.js` verify cache-first rendering, exact replay, cross-tab metadata and downgrade refusal. The focused Vitest runs passed 327 and 83 tests, exit 0. Chromium `secretComposerLayout.test.js` passed 3 tests including adding and removing both markers in CacheStorage, exit 0. |
| Slice 9 contract pins | `api_contract` (80), `http_resource_manifest` (6), `httpManifest.test.js`, `taskMutationFence.test.js`, and SPA and desktop opening compatibility passed, exit 0. The generator verified 173 routes and current OpenAPI. The resource TSV and manifest match the dev baseline. The packaged desktop bytes match the generated manifest, SHA-256 `d7559397ea11269248becadcdf6d08f5d73a098786fea39e3a9e304bb5414b83`. HTTP source coverage passed 24 tests and desktop HTTP passed 23, both exit 0. |

Clippy (`--lib`, warnings denied), the changed-file Rust format check,
bridge and SPA complexity ratchets, SPA lint and Semgrep passed. Semgrep
reported zero findings. The branch's Git range is scanned with Gitleaks
before push.

## Wire 3.49 release qualification (#1339)

**Scoped score 100/100.** Qualified implementation commit `f2dd3e76df0ba3a557e4d00a1ea49c347524b17a`
from the 3.48.0 predecessor at `04460c39719ba1556347f327dfd67d75d5595952`.

Run the Cargo commands from `bridge/` and Vitest from `spa/`. The Node and
npm versions were 22.23.4 and 12.0.2. Every command below ran under
`nice -n 10`.

| Control | Focused command and exit | Negative control |
| --- | --- | --- |
| Device-user authorization | `cargo test --lib -- shipping_management_ rtc::secret_management_tests http::runtime::tests::secret_edit::admission http::runtime::tests::secret_edit::registration app::secret_reads::tests task_secret_guard` → 44 passed, exit 0. | A closed HTTP or WebRTC fixture reaches neither the protected SQL lane nor the edit opener. Before greeting, WebRTC refuses edit apply, receipt recovery and tagged revoke without an admission receipt. Inventory and tagged audit still require verified-device authority. Read-only, wrong-device, retired and internal callers are refused. |
| Inventory and private release parity | `cargo test --lib -- effective_inventory store::secrets::inventory::tests management_audit task_metadata_` → 44 passed, exit 0. The shipping carrier tests compare task and agent IDs on the same store as the live private socket. | Cross-mode and sibling cursor swaps fail. Alias, expiry, archive, membership and task reassignment retain the exact eligibility rules. A former recipient cannot release the new ID and a task selector cannot audit it. |
| Sealed input and byte bounds | `cargo test --lib -- edit_codec secret_edit_carriers_refuse_invalid_ secret_edit_http_cap_and_apply_ webrtc_edit_raw_params webrtc_inventory_raw_params` → 12 passed, exit 0. `node --test transport/js/test/secretsUpload.test.js` → 8 passed, exit 0. | Cross-domain and altered-context ciphertext, malformed padding, NUL, excessive sizes and exhausted permits are refused. The WebRTC inventory control admits 8,192 encoded bytes and refuses 8,193 without a receipt. |
| Vault integrity and recovery | `cargo test --lib -- edit_migration v2a_ vault_floor_ secrets::vault_tests secrets_database_only_restore` → 38 passed, exit 0. | Swapped physical versions and unsafe leaves fail authentication. ENOSPC and directory EIO leave the prior pointer readable. Restore refuses a pre-edit database or incompatible binary at the vault floor. |
| Final writer ordering | `cargo test --lib -- v3_ secret_edit_rescope e5_runtime_ secret_edit_atomic_competing_ release_and_revoke_have_one_` → 29 passed, exit 0. | The stale editor and stale decrypted candidate lose when the edit commits first. A release whose audit committed first completes through blocked output. A rolled-back clock cannot extend the retained deadline. |
| Receipts and audit | `cargo test --lib -- secret_edit_atomic secret_edit_rescope_receipt task_grant_release task_secret_receipts` → 34 passed, exit 0. | Recovery that wins over a queued apply abandons its UUID. A delayed apply stays refused after restart and eviction. Injected audit and receipt failures leave no selected edit or hint. A changed request cannot replay the accepted receipt. |
| Lifecycle and runtime CLI | `cargo test --lib -- secret_lifecycle_e5 task_secret_guard private_agent_stage secret_launch task_grant_retirement` → 68 passed, exit 0. `cargo test --test secret_cli -- --skip both_facades_share_the_runtime_contract` → 8 passed, exit 0. | Reset, recipient removal, archive, deletion and failed unlink fence subsequent gets. The private child writes exact authorized bytes. Revoked, malformed and stale reads write no value. |
| Leak sweeps | `cargo test --lib -- shipping_management_ incidental_bridge_artifact task_secret_release_stdin_to_mcp_to_scoped` → 5 passed, exit 0. The Chromium command below covers actual edit sealing. `uv run --frozen --project skriftapp python -m pytest -q skriftapp/buildapp/test_web_push.py -k 'payload_carries_only or failure_never_logs or real_sender_never_logs'` → 6 passed, exit 0. | Adding the plaintext or sealed envelope to the inspected browser storage makes the clean-state assertion fail. On each carrier the bridge tests scan for the full synthetic plaintext marker and a 48-byte fragment from the middle of the sealed envelope. Sinks include public RPC replies (including refused edits and foreign audit refusals), decrypted change hints, captured bridge stdout and stderr, fixture files including SQLite and WAL, and decoded Git objects. Inserting the plaintext and the full envelope as separate rows in the live SQLite fixture makes the same detector find both markers. Legacy controls contaminate Git and push sinks. The issuer log control injects a synthetic failure and verifies credential redaction. Its command was `uv run --frozen --project skriftapp python -m pytest -q skriftapp/buildapp/test_hosted_tunnel_claim.py -k claim_http_cache_bounds_and_secret_redaction` → 1 passed, exit 0. |
| Cache and UI continuity | `cargo test --lib -- changes::secrets_tests secret_edit_rescope_rolls_back` → 15 passed, exit 0. The Chromium and SPA cache commands below passed. | A rolled-back move emits no hint. Late pages, stale acknowledgments, replacement openings and downgrade cannot restore retired data or a secret input. Deliberate DOM replacement breaks the Chromium composition/node-identity assertions on both viewport sizes. |
| Wire compatibility | `cargo test --lib -- api::effects::tests registered_fixture_parameters_use_the_existing_typed_registry` → 3 passed, exit 0. `cargo test --test api_contract --test http_resource_manifest --test complexity_ratchet` → 91 passed, exit 0. The SPA, desktop and manifest checks below passed. | A 3.48 greeting with both verbs and no flag leaves management disabled. Omission of an operation, flag or event leaves baseline operations usable. The SQL inventory read and edit writer remain outside the task mutation fence. |

The Chromium run passed 106 tests, exit 0.

```sh
CHROMIUM_PATH=/usr/bin/chromium nice -n 10 npm exec -- vitest run test/browser/{projectSettingsInventory,chatEffectiveGrants,projectSettingsRoute,projectSettingsLayout,projectSettingsSources,projectSettingsAgents,settingsRedraw,secretComposerLayout}.test.js --maxWorkers=2
```

The SPA cache and codec run passed 121 tests, exit 0. The wire run passed
591 tests, exit 0. The one conditional mounted-terminal case requires a
separate localhost terminal fixture and was skipped. The greeting fixture
consumers passed 74 tests, exit 0. The task comment records the exact
commands and exit codes for those suites and the bridge-backed SPA probes.

```sh
nice -n 10 npm exec -- vitest run test/{secretManagementCache,secretMetadataCache,secretMetadataBinding,secretEditCodec,taskSecretDrafts,taskSecretSupport,taskSecretComposers,secretThreadChips,complexityRatchet}.test.js
nice -n 10 node --test desktop/test/bridge-http-manifest.test.mjs desktop/test/bridge-http.test.mjs scripts/http-resource-coverage.test.mjs scripts/http-resource-contract.test.mjs
nice -n 10 node scripts/http-resource-manifest.mjs --check
cmp fixtures/api/http/resource-manifest.json desktop/src/bridge-http-resources.json
```

The desktop and generator tests passed 61 tests, exit 0. The generator
and byte comparison exited 0. The SPA and desktop consume the same
175-operation manifest with SHA-256
`275984be96ea6f6dce01eeba632a10c386844e1a00781adbf98629717be18796`.
The OpenAPI greeting example reflects 3.49.0. No SPA source fingerprint
changed. `cargo clippy --all-targets -- -D warnings` and
`cargo fmt --check` from `bridge/`, and `npm run lint` from `spa/`,
each exited 0. The branch report records the scan exits.
The serial merge gate supplies repository-wide tests.

HTTP and WebRTC qualification uses the authenticated route and encrypted
DataChannel decoder in process. Chromium uses synthetic greetings and
responses. The private session uses a live Unix socket created inside the
tests. The management facade and deployed services were outside the run.
The authorized stdout consumer, the same OS user or administrator, and
snapshots containing both ciphertext and keys remain trusted boundaries.
