# Secret wire security checklist

Scope: #1003 sealed upload, staging reconciliation, atomic send, metadata-only
public routes, invalidations and delivered message blocks. CLI execution and
composer UX are qualified by their own slices. Agents intentionally retrieve
raw values through the CLI; that output can enter their tool transcripts.

**Scoped score: 100/100.** Each row is 10 points. The wire-3.36 rebase passed
270 targeted secret tests, 69 API contracts, three HTTP manifest tests and 52
subscription tests with no failures or ignored tests. SQL publication ownership,
all five harness goldens, 370 targeted SPA tests and 19 HTTP coverage tests are
verified. The original reversible negative controls failed 18 assertions before
byte-exact restoration. The added audit migration and denial-isolation regressions
also failed before their fixes, covering both CLI column orders and lifecycle
facts surviving the denial cap and retention cleanup.

| # | Control | Targeted evidence |
|---|---|---|
| 1 | Public uploads and thread secret binding require an authenticated device-user opening. HTTP and WebRTC share admission. The task-only agent exception accepts staged references on create, comment and body append through a live, verified Coding or Project MCP session. Each stage must belong to that caller, project, generation, draft and target. | Device-user and thread coverage in `app::secret_wire` and `secret_posts`. Task-agent checks in the A3 and A4 sections below. |
| 2 | Upload uses existing sealed boxes, explicit domain/version and fixed 32 KiB padding; all context including grant is compared; requests cap at 64 KiB. | `secrets::upload`, JS sealing interoperability and tamper tests. |
| 3 | Plaintext/ciphertext envelopes never enter history, generic write persistence, cache or push. Public DTO is allowlisted. | staging SQL fault tests, API fixtures and metadata allowlist assertions. |
| 4 | Same request/exact sealed bytes reconciles after timeout/restart; changed content conflicts; upload/decrypt shares four-job bound. | `secrets::lifecycle::staging`, request-ID lookup tests. |
| 5 | Blob publication precedes metadata commit; failed SQL leaves inaccessible encrypted orphan; startup removes it. | staging persistence-boundary injection, existing vault crash tests. |
| 6 | Send commits complete set, message, descriptor and receipt atomically with FULL durability. Replay preserves original acceptance and TTL. | `secret_atomic`, `post_secret_claim`, failed binding rollback. |
| 7 | Existing/final provisional recipient is fenced by canonical project, owner, agent, conversation and generation. Immutable AAD stays intact. | `secret_post`, generation-race and provisional release tests. |
| 8 | Metadata and audit reads are bounded scoped snapshots; cursor scope changes are refused; tombstones and TTL remain authoritative. | `store::secrets::metadata`, malformed query/authorization tests; `environment_membership_revalidated_per_read`, archived release/create denial with metadata/safety-revoke availability and the sibling list/audit negatives. |
| 9 | Invalidation contains only IDs/revision/scope; project routing survives originating conversation retirement; lost/reordered hints reconcile without uploads. | `changes::secrets_tests`, including environment/all subscription routing, SPA `secretsWire` tests. |
| 10 | Delivery exact revision block includes scope and no values, wrapped/pinned for all five harnesses; the environment feature remains unadvertised until S2.4 (the existing 3.36 features retain their advertisements). | `agent_message::secret_tests`, API contract + withheld capability tests. |

Run only targeted gates under `nice -n 10`, with scratch CARGO_TARGET_DIR and
TMPDIR. The final task comment records exit codes, test counts, scanner results,
frozen head and merge overlap with the CLI slice. No installed bridge is run.

## S2.1 — environment grant extension (#1095)

The scoped score remains **100/100**. `secrets_contract_includes_environment_scope`
checks additive grant/selectors, strict fields, unchanged wire 3.39.0 and the
withheld environment capability. `environment_secret_upload_validates_current_stage_project_in_writer`
and `environment_secret_upload_rechecks_membership_after_opening` cover foreign
environments, archive and a membership change between opening and publication.
`environment_secret_creation_never_widens_project_grant` keeps request replay
from widening or copying an existing project grant. Create retains StageContext;
list/revoke/audit accept the environment selector. No standalone creation lifetime
is introduced. Both accepted-secret and environment-secret leak sweeps cover
values, sealed markers, live DB/WAL, metadata, pushes, harness prompts and Git,
with the existing negative controls. The frozen schema-26 fixture preserves all
old secret state through schema 27 and a second open; config repopulates the
membership projection behind the dedicated config-membership dirty fence.

### Review #1104 qualification

Old-shaped `secrets.list` requests omit environment grants, including after an
override is revoked. Only an explicit environment selector or
`include_environment:true` opts into the new DTO kind. Existing project and All
subscriptions receive project-shaped invalidations for every member project;
explicit environment subscriptions receive the environment hint. The old client's
list therefore remains parseable, while a real visibility gap remains for its
agents' readable inherited grants until that client adopts the new consumer.

`old_secret_list_excludes_environment_without_opt_in_even_after_override_revoke`
and `environment_secret_invalidations_reach_member_projects_in_legacy_shape`
verify those contracts. Fresh cryptographically sealed contexts and fresh request
IDs in `environment_secret_creation_never_widens_project_grant` demonstrate that
creating a separate environment value leaves the original project's grant and
value unchanged; a foreign grant attempt is refused without touching either.

Re-review regressions cover a non-empty legacy cursor and refusal in both
cross-mode directions (`old_secret_list_nonempty_cursor_preserves_contract_and_refuses_cross_mode`).
Membership reconciliation captures plain committed changes for every joining or
leaving project after the durable read fence clears; the off-lock flusher captures
after app unlock and enqueues truncated project hints. All subscribers receive
those hints and a legacy device refresh for an environment event with no members.
`environment_secret_interleaving_invalidates_leaving_and_joining_projects` and
`environment_secret_without_members_still_invalidates_all_in_legacy_shape` cover
the delayed-notification interleavings. Notes perform no SQL or transport work;
existing off-lock read/ack-fenced delivery and descriptor revision checks remain.

The final membership-fencing revision records actual SQL list/audit fence
refusals as bounded project/All scopes. Reconciliation captures plain committed
data only; the existing flusher captures after SQL clear and app unlock, then
enqueues off-lock. Named `device_lifecycle_tests::secrets_*` regressions cover
the exact queued-hint/unrelated-write/refused-read ordering, consecutive dirty
intervals, deterministic lock/commit ordering, independent late snapshots and
scope bounds. Subscription read/ack fencing and all wire shapes are unchanged.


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

## Live MCP capability gate (#1296, slice A0)

**Scoped score 100/100.** Each row earns 20 points. A test-only action sets a
fixture agent's topic so refusals can assert that dispatch made no change.

| # | Control | Targeted evidence |
|---|---|---|
| 1 | Discovery authenticates the issued token, generation and current project. Coding and Project discover and invoke on the real stdio/socket path with test policy open. Router, rotated credentials and a stale issuer with matching token bytes are refused. | `task_secret_mcp_stdio_discovers_and_invokes_on_both_working_surfaces`, `task_secret_mcp_router_denied_on_discovery_and_raw_call`, `task_secret_mcp_rotated_token_cannot_use_discovery_or_raw_call`, `task_secret_mcp_rejects_stale_issued_generation_even_when_token_matches` |
| 2 | Older or closed peers and failed negotiation preserve ordinary calls and each surface's schemas. The pinned base includes `cancel_review_opening`, giving Coding and Project 26 shared tracker tools. Router retains six tools. A legacy adapter's action passes on a capable daemon without discovery. | `every_surface_advertises_its_exact_tool_inventory`, `task_secret_mcp_stdio_legacy_and_failed_discovery_preserve_ordinary_calls`, `task_secret_mcp_stdio_router_keeps_legacy_tools_without_a_probe`, `task_secret_mcp_capable_daemon_accepts_legacy_action_without_discovery` |
| 3 | The stdio adapter rechecks each protected invocation. A downgrade after `tools/list` refuses the cached call locally and preserves the following ordinary call. | `task_secret_mcp_stdio_rechecks_cached_discovery_after_downgrade` |
| 4 | A downgrade after invocation discovery still fails at the receiving daemon before dispatch. A raw action with a forged capability receives the same fixed refusal while the switch is closed. | `task_secret_mcp_daemon_rechecks_when_downgrade_follows_invocation_discovery`, `task_secret_mcp_closed_daemon_rejects_forged_capability_before_dispatch` |
| 5 | Shipping discovery withholds the feature. Unknown queries and mixed frames cannot dispatch actions, including reads routed to the independent lane. | `task_secret_mcp_closed_daemon_advertises_no_capability`, `task_secret_mcp_unknown_discovery_cannot_select_an_action_or_a_capability`, `task_secret_mcp_mixed_discovery_frame_never_applies_an_action` |

The tests-only revision `3fbb7e859` reproduced two regressions on the pinned
base. A discovery request got the legacy invalid-action reply, and a mixed
discovery and action frame executed its action.

## Agent task create and comment (#1293, slice A3)

**Scoped score 100/100.** The focused `task_secret` run passed 55 tests with
exit code 0. The exact legacy inventory test also passed.

The live MCP gate extends the existing `create_task` and `comment_task`
schemas with three reference fields. The pinned base has 26 tracker names
on each working surface, including `cancel_review_opening`. The shipping
switch withholds the fields and refuses their typed actions.

| Control | Targeted evidence |
|---|---|
| Only Coding and Project can use the typed actions, which map to the two existing tool names. Legacy inventories and calls still work, including after a downgrade. | `every_surface_advertises_its_exact_tool_inventory`, `task_secret_mcp_create_comment_contract`, `task_secret_mcp_actions_pin_names_surfaces_and_strict_arguments`, `task_secret_mcp_stdio_discovers_and_invokes_on_both_working_surfaces`, `task_secret_mcp_router_denied_on_discovery_and_raw_call`, `task_secret_mcp_stdio_rechecks_cached_discovery_after_downgrade`, `task_secret_comment_mcp_rejects_markers_before_legacy_dispatch`. |
| The MCP session and committed membership determine authority. Create and comment accept only stages for the caller and exact draft and destination. Deferred comment settlement checks the captured session and saved generation again. | `task_secret_mcp_receipts_isolate_coordinator_and_worker_and_refuse_foreign_drafts`, `task_secret_mcp_deferred_comment_rechecks_mcp_rotation_and_saved_generation`. |
| An accepted binding, tracker row, attacher audit and receipt land together. Replay returns the original IDs and descriptors and an operation UUID is private to its creator namespace. Notices identify the comment without carrying credential data. | `task_secret_mcp_create_comment_replay_uses_original_ids_and_authentic_audit` exercises the closed gate, real stdio/socket and receipt rollback. The coordinator and worker test verifies separate receipts and inspects the emitted notice. |

## Agent task body append (#1294, slice A4)

**Scoped score 100/100.** The tests-only `task_secret_mcp_attach` run against
`aca589553` failed all five new unit tests at discovery or parsing. With the
implementation, the focused `task_secret` run passed 78 tests, and the
`task_secret_mcp` and `task_secret_receipts` integration targets passed both
tests. The production-mode adapter test checks the same live capability gate
that protects ordinary builds.

| Control | Targeted evidence |
|---|---|
| An authenticated, capable Coding or Project session can discover and invoke `attach_task_secrets`. The 26 legacy task tools and 27 capable tools are pinned. Router and downgraded sessions receive a fixed refusal, including on a raw daemon call. | `task_secret_mcp_attach_contract`, `every_surface_advertises_its_exact_tool_inventory`, `task_secret_mcp_router_denied_on_discovery_and_raw_call`, the cached and per-call downgrade tests, and `task_secret_mcp_attach_production_adapter_requires_live_capability`. |
| All five fields are required. The additions list is nonempty and reference-only. The parser and raw daemon action reject caller selectors, body fields and removal fields. | `task_secret_mcp_attach_action_and_parser`, `task_secret_mcp_attach_refuses_stale_refs_foreign_tasks_and_forged_actions_atomically`. |
| The FULL writer compares the observed order, preserves all existing descriptors and the saved body, and advances the task revision. A failed receipt rolls back the append and audit. Exact replay returns the frozen result, including after a later edit or append. | `task_secret_mcp_attach_preserves_concurrent_text_and_replays_frozen_acceptance`, `task_secret_mcp_attach_refuses_stale_refs_foreign_tasks_and_forged_actions_atomically`. |

## Device-user task-stage admission (#1280, slice 4a)

**Scoped score 100/100.** Each row earns 10 points. Evidence covers the
closed write boundary and the internal browser stage writer.

| # | Control | Targeted evidence |
|---|---|---|
| 1 | Authenticated HTTP preserves the task scope and each reference marker. The fixed refusal echoes the request ID and leaves workers, tracker rows, receipts, audit and vault blobs untouched. | `task_secret_guard_refuses_http_before_side_effects`, `task_secret_guard_keeps_individual_markers_in_http_normalization` |
| 2 | Encrypted WebRTC gives the same refusal before worker admission. An explicit empty set is protected and a request field cannot open the compiled switch. | `task_secret_guard_refuses_web_rtc_before_side_effects` |
| 3 | Ordinary create, edit, comment and thread uploads work through both carriers. Independent ingress can read the same compiled policy. The greeting withholds the capability. | Both carrier tests and `task_secret_guard_policy_is_shared_and_unadvertised` |
| 4 | Internal staging requires a live device-user context and authenticates the device and creator. A session that ends while the upload opens cannot stage it. | `task_stage_user_upload_refuses_wrong_principal_scope_draft_and_seal`, `task_stage_user_upload_refuses_session_ended_while_opening`, `task_secret_guard_typed_handlers_require_device_opening_and_refuse_secret_writes` |
| 5 | All three exact task targets open from a sealed envelope. The Project grant and canonical draft UUID are required. Changed authenticated draft and target fields fail. | Sealed-target round trips, user upload refusal matrix and Rust/JS task-stage vectors |
| 6 | The committed registry, active project and saved task must agree. Archive, registry retirement and task deletion during upload opening veto acceptance in the FULL writer. | `task_stage_user_upload_rechecks_registry_and_destination_in_full_writer` |
| 7 | Exact sealed request replay returns the same staged ID after a vault service reopen. Changed envelope bytes conflict. The legacy selector omits task stages. | `task_stage_user_upload_round_trips_each_sealed_target_and_replays_exactly` |
| 8 | Project and draft equality cannot substitute thread and task stages. Both directions fail at the vault and claim boundaries. | `task_stage_vault_binds_every_authenticated_field`, `task_stage_vault_rejects_thread_ciphertext_with_matching_common_context`, `task_stage_and_thread_post_claims_reject_same_project_same_draft_substitution` |
| 9 | The encrypted blob precedes the FULL metadata and lifecycle audit commit. A failed audit rolls back the stage and leaves an encrypted orphan that the sweeper can remove. | `task_stage_user_upload_publishes_project_hint_only_after_atomic_metadata_and_audit` |
| 10 | The result and project hint carry allowlisted metadata. The ID and revision publish once after commit. The value and sealed envelope are absent from DB/WAL. | Sealed-target round trips and the post-commit project hint regression |

On code revision `b8ac299d1be4b694269ab5611eee4c8cf6a4422d`, the targeted
Rust lane passed 54 tests with zero failures or ignored tests. This covers
five guard tests, 16 stage tests, 11 receipt tests, 17 legacy secret-wire
tests, the SQL publication guard, three API contract tests and the complexity
ratchet. Eight JS sealed-upload tests and 23 HTTP coverage tests passed.
The HTTP manifest check verified all 172 routes. The tests-only revision on
the original base produced the expected two carrier failures and the internal
sealed-stage failure before the guard and stage writer were implemented.

## Atomic task creation (#1282, slice 5)

**Scoped score 100/100.** Each control earns 20 points.

| Control | Targeted evidence |
|---|---|
| The shipping switch refuses an authenticated secret-bearing filing with an assignee on both carriers. | `task_secret_guard_refuses_http_before_side_effects` and `task_secret_guard_refuses_web_rtc_before_side_effects` preserve the request ID and verify zero worker admission, task, assignment, receipt or vault changes. Both carriers still accept ordinary writes. |
| The internal create accepts only a live device-user opening and a complete secret intent. | `task_secret_guard_typed_handlers_require_device_opening_and_refuse_secret_writes` refuses an absent or ended caller and a partial request. The duplicate ID, wrong draft and wrong target regressions reject the whole filing. |
| Durable filing and assignment run in that order. | `task_secret_create_commits_two_refs_and_assigns_once_across_reopen` accepts two project descriptors with a file and user assignment. `task_secret_create_defers_assignment_once_with_prerequisites` checks one deferred intent and a conflict for a changed retry. |
| Receipt preflight stays independent of the tracker writer. | `task_secret_create_off_lock_replay_and_existing_task_preflight_bypass_writer` holds the writer during replay and existing-task preflight. Cold replay retains the task ID, number, descriptors, expiry and assignment state. |
| Failure has no partial filing, assignment or hint. The committed result and hint expose metadata only. | The injected failures cover the task row, last claim, lifecycle audit and receipt. The project hint regression checks the normal task invalidation, routing IDs and committed revision, plus a quiet exact replay. |

## Atomic body edits and removal (#1283, slice 6)

**Scoped score 100/100.** Each control earns 20 points. Acceptance runs through
the typed internal handler in an isolated vault. The carrier tests exercise the
compiled rollout gate against a task with an existing project grant.

| Control | Targeted evidence |
|---|---|
| Authenticated HTTP and encrypted WebRTC refuse an explicit clear before dispatch. The request ID, body, ordered binding, grant revision and audit stay intact. | `task_secret_body_guard_refuses_clear_of_bound_grant_on_authenticated_http`, `task_secret_body_guard_refuses_clear_of_bound_grant_on_encrypted_web_rtc` |
| Replacements require a live device-user opening, a complete typed intent, the current body hash and the ordered reference set. Older text edits keep their references. Competing edits with identical text return nonretryable `stale_secret_refs` for the losing editor. | `task_secret_body_refuses_untrusted_incomplete_and_raw_inputs`, `task_secret_body_legacy_edits_preserve_refs_and_stale_body_refuses_clear`, `task_secret_body_competing_identical_text_edits_conflict_on_refs` |
| The FULL writer retains original deadlines, stores the requested order, claims eligible additions and supports a ten-reference final body. It rejects eleven and forces a task revision for an edit with identical text and timestamp. Reordering a revoked chip preserves its tombstone. | `task_secret_body_replacement_retains_reorders_removes_and_replays`, `task_secret_body_accepts_ten_and_rejects_eleven_without_any_mutation`, `task_secret_body_same_timestamp_and_text_force_revision`, `task_secret_body_reorders_already_revoked_refs_without_resurrecting_them` |
| A failed receipt leaves the body, prior binding, staged addition, lifecycle audit, sync revision and encrypted blob intact. Successful removal publishes the existing project hint after commit. An exact cold replay returns the frozen descriptors with no extra revision or hint. | `task_secret_body_receipt_failure_rolls_back_body_claim_revocation_and_publication`, `task_secret_body_publishes_project_invalidation_after_commit_only`, `task_secret_body_replacement_retains_reorders_removes_and_replays` |
| The append operation keeps the existing text and references and refuses replacement by an agent. Device-user removal retires the agent-origin Project grant for the whole project and records the device user separately from the original attacher. A concurrent safety revoke produces one retirement fact. | `task_secret_body_user_removes_agent_origin_project_grant_with_separate_audit`, `task_secret_body_concurrent_revoke_and_clear_have_one_retirement` |

The tests-only run on `9b294d4f96386cf5945f7ba74549e8894618b1d3` passed both
carrier guards and failed all six initial internal acceptance regressions.
On code revision `1a26218cb7ef9d8e0cf6bcd90ec1520040f95ff1`, the
`task_secret_` filter passed 42 tests, including all 13 body edit tests.
The additional filters passed nine task-secret store tests and five task
precondition, placement and API error tests. The `api_contract`,
`complexity_ratchet` and `pi_extension` integration suites passed 78, two
and 26 tests respectively. Each command exited zero. Strict Clippy
(`--all-targets -- -D warnings`) passed, and Semgrep reported zero findings
across the 20 changed Rust files. The `stale_secret_refs` wire pin passed
38 SPA contract tests and 23 HTTP resource coverage tests.

## Task metadata selectors (#1281, slice 4b)

**Scoped score 100/100.** Each row earns 10 points. The public carrier
regressions exercise the closed rollout policy. Internal reads and revocation
use synthetic grants under the same production query and writer paths.

| # | Control | Targeted evidence |
|---|---|---|
| 1 | Authenticated HTTP preserves the task selector on all three verbs. List and audit return the fixed refusal before SQL. Revoke returns the same refusal with its request ID and leaves the staged row, audit and receipts intact. | `task_secret_guard_refuses_metadata_on_authenticated_http` |
| 2 | Encrypted WebRTC applies the same guard before direct SQL admission and before revocation work. Legacy list still reaches the SQL lane on both carriers. | `task_secret_guard_refuses_metadata_on_encrypted_web_rtc` and the HTTP regression |
| 3 | Every supported write marker alone triggers refusal through HTTP and the typed task handlers, including an empty expected set on update. | `task_secret_guard_refuses_each_lone_write_marker_on_http`, `task_secret_guard_refuses_each_lone_write_marker_on_typed_handlers` |
| 4 | Project and device bind each task query. The task and legacy scopes exclude each other, and sibling projects cannot list, audit or revoke the grant. | `task_metadata_paginates_only_task_origin_in_the_canonical_project`, `task_metadata_audits_departed_agent_after_archive`, `task_metadata_revokes_departed_agent_grant_after_archive` |
| 5 | Browser request-ID recovery uses the original creator and exact project, draft, target and task ID. Recovery works after reopening the vault service without resending the ciphertext. | `task_metadata_recovers_lost_browser_upload_by_exact_stage_and_request` |
| 6 | ID filters and page size are bounded. List cursors refuse a change of project or selector mode. Audit cursors bind the task selector and secret. | `task_metadata_reads_use_a_scoped_sql_snapshot_and_bound_filters`, task list and audit pagination tests |
| 7 | A departed agent’s grant remains visible to the device user. Archived projects retain audit and safety revoke. Agent creation and attachment retain their original attribution alongside a separate named user revocation. | `task_metadata_reads_use_a_scoped_sql_snapshot_and_bound_filters`, `task_metadata_audits_departed_agent_after_archive`, `task_metadata_revokes_departed_agent_grant_after_archive` |
| 8 | An exact revoke replay freezes its metadata response. Retargeting the operation UUID conflicts. Shared receipt limits and retention keep the journal bounded. | Task revoke replay, `revoke_operation_replays_exact_response_and_refuses_retargeting`, `revoke_receipts_are_bounded_without_blocking_revocation_and_pruned_on_sweep` |
| 9 | Receipt failure rolls back the tombstone and audit and preserves the encrypted blob. A committed transition unlinks and publishes one existing project hint carrying only the routing ID, revision and secret ID. | `task_metadata_revoke_commits_receipt_and_audit_before_unlink_and_hint` |
| 10 | Legacy list and audit fixtures retain their existing DTOs and cursor shapes. Task reads return only allowlisted metadata and lifecycle facts from a bounded snapshot. | `secret_contract_fixtures_round_trip`, `store::secrets::metadata::tests`, task SQL snapshot and audit tests |

On the pinned base, both carrier regressions and all three initial internal
selector tests failed before implementation. The first implementation exposed
the direct WebRTC SQL path. Moving fast reads through common admission fixed
that refusal while preserving the dedicated SQL and observation lanes.

The focused Rust runs passed 49 tests with zero failures or ignored tests.
The HTTP manifest check verified all 172 routes. The Rust Semgrep scan
reported zero findings.

## Atomic task comments (#1284, slice 7)

**Scoped score 100/100.** Each control earns 20 points.

| Control | Targeted evidence |
|---|---|
| Both carrier openings refuse protected comments before worker admission. | `task_secret_guard_refuses_http_before_side_effects` and `task_secret_guard_refuses_web_rtc_before_side_effects` verify the fixed refusal and request ID, zero comment, event, binding, audit or receipt changes, and a successful ordinary comment. |
| A comment requires the initiating device-user opening and an exact project, task, draft and creator claim. | `task_secret_comment_refuses_unauthenticated_or_partial_mutations` and `task_secret_comment_deferred_settlement_refuses_stale_anchor_or_creator` cover absent and ended openings, incomplete and raw payloads, a foreign creator and an anchor removed during Git validation. Every refusal preserves comment, audit and receipt state. |
| The comment, watch event, binding, attacher audit and receipt share a FULL transaction. | `task_secret_comment_audit_or_receipt_failure_rolls_back_everything` injects failures at all four row, binding, audit and receipt boundaries. It verifies a metadata-only project hint after commit, a quiet replay, and absence of synthetic value and upload bytes from SQLite and its WAL. |
| A valid secret-only comment retains its frozen descriptor and deadline on replay. | `task_secret_comment_commits_blank_body_and_replays_original_expiry` checks one comment, one attached lifecycle fact, the authenticated attacher, the original expiry after reopening the store, and conflict for a changed retry. `task_secret_comment_deferred_commit_replays_even_after_anchor_removal` checks both an in-flight duplicate and a later retry after the first accepted Git-anchored comment. |
| Reply ownership, files and rejecting-opinion validation still apply. Legacy MCP requests fail before a text-only mutation can run. | `task_secret_comment_preserves_files_and_reply_ownership` and `task_secret_comment_rejects_blank_rejecting_opinion` cover the ordinary validations. `task_secret_comment_mcp_rejects_markers_before_legacy_dispatch` checks the authenticated daemon and invalid-token refusal. `real_mcp_stdio_refuses_task_secret_mutations_before_forwarding` drives the cargo-built MCP adapter. |

The pinned base failed all eight new comment and daemon regressions. In the
raw MCP negative control, the legacy decoder discarded the attachment marker
and wrote the text-only comment.

The standalone HTTP resource contract passed all 23 tests, including the check
of the generated 172-route artifacts. Semgrep reported zero findings across
the 18 changed Rust files.

The focused bridge runs passed 168 tests. They covered task-secret admission,
claims and receipts, ordinary Git-anchor handling, the API and HTTP contracts,
the complexity ratchet, and the Pi and dev-channel MCP integration tests.
Clippy with warnings denied and the bridge formatting check both passed.

## Bounded task detail and agent discovery (#1286, slice 9)

**Scoped score 100/100.** Each control earns 10 points. The evidence covers frozen descriptors on the
authorized read surfaces and the pre-consumer wire release.

| # | Control | Targeted evidence |
|---|---|---|
| 1 | An authenticated opening can read the same task detail on HTTP and WebRTC. The ordinary context-less dispatch refuses it. | `task_secret_detail_routes_keep_legacy_get_path_only_and_page_on_both_carriers`, `task_secret_detail_mcp_sql_and_fallback_share_only_the_callers_project` |
| 2 | The projection matches exact project, task and comment ownership. Both MCP adapters deny a foreign caller before descriptor hydration. | `task_secret_detail_mcp_sql_and_fallback_share_only_the_callers_project` |
| 3 | Body and comment owners carry only the frozen descriptor fields. An empty array records coverage on an owner with no bindings. Events carry their ordinary timeline shape. | Carrier detail regression, `tasks.secretDetail.json`, both API contract suites |
| 4 | Page size is bounded and before and anchor are mutually exclusive. An older anchor returns its binding, and an invalid cursor or anchor yields a refusal. | Carrier detail regression and existing task-timeline cursor regressions |
| 5 | An indexed batch seeks only the body and selected comment candidates. Unique ordinals limit each owner to ten rows. Each descriptor is capped at 1 KiB. Added bytes consume the 256 KiB page budget, and the serialized detail is capped at 1 MiB. | `task_secret_detail_batches_bounded_seeks_and_charges_descriptors_to_page_bytes` |
| 6 | Legacy detail and task lists and sync projections omit descriptor coverage. Task notices and web push keep their existing payload format. | MCP scoped read regression, `a_comment_notice_names_the_comment_and_carries_none_of_it`, `a_comment_pushes_the_task_title_and_the_first_line_said` |
| 7 | Authenticated MCP reads expose frozen IDs in the writer-backed fallback and the independent SQL lane. The SQL lane answers with the mutation turns held. Value release stays on the private runtime command. | MCP scoped read regression, `pi_extension` and `dev_channel` |
| 8 | Legacy GET permits only path selectors. The named POST checks path/body agreement, caps its HTTP request at 8 KiB and accepts page selectors in the body. Both generated and desktop manifests have 173 operations. | Carrier detail regression, manifest generator check, both manifest suites and HTTP coverage |
| 9 | The 3.44 opening retains its baseline inventory. The 3.45 greeting adds the read method. Task attachment writes retain their separate feature gate. SPA and desktop each admit older openings and reject a missing baseline operation. | `task_secret_detail_is_an_additive_read_without_the_write_capability`, SPA API and opening tests, native desktop opening tests |
| 10 | Detail uses read authority and SQL credits. Its dispatch and settlement leave the SPA task mutation epoch and pending count unchanged. | API effect registry, `sessionSqlReads.test.js`, `taskMutationFence.test.js` |

The generated and packaged resource manifest SHA-256 is
`d7559397ea11269248becadcdf6d08f5d73a098786fea39e3a9e304bb5414b83`.


Verification on the branch rebased onto `ac1c275f` finished with exit code 0
for each recorded run. The three new detail tests passed. The focused bridge
regressions passed 89 tests with three scheduled timing cases ignored. The
integration runs passed 79 API contracts, six HTTP manifest contracts, two
complexity ratchets, 26 `pi_extension` cases and 25 `dev_channel` cases.
The Pi runs exercised the Cargo-built MCP stdio adapter. Clippy and Rust
formatting passed.

The focused SPA runs passed 331 tests, including the landed task-secret
dispatch gate. Desktop and HTTP coverage passed 56 tests. The HTTP generator
reported 173 current routes, and the desktop artifact matched byte for byte.
The pinned Pi JavaScript fixtures passed 46 cases and type checking. The
changed-source ESLint, Semgrep and Gitleaks checks passed.

## Wire 3.46 release qualification (#1290)

**Scoped score 100/100.** Qualified implementation commit `b74436e1f5d37404becdc1e3ec91841c2078e38c`.

- `task_secret_release_accepts_authenticated_http_stage_and_create` and
  `task_secret_release_accepts_task_writes_on_encrypted_web_rtc` stage
  real sealed uploads, file, edit and comment, then list, audit and revoke.
  The prior admission fixture refuses the same protected variants before
  dispatch. `task_secret` passed 80 tests, exit 0. `task_metadata_`
  passed 8 tests, exit 0.
- `task_secret_mcp_stdio_rechecks_cached_discovery_after_downgrade` and
  `task_secret_mcp_daemon_rechecks_when_downgrade_follows_invocation_discovery`
  exercise create, comment, append and the protected probe. Coding and Project
  keep their legacy contracts on older peers. Router and stale sessions
  remain denied. The `task_secret_mcp` integration target passed
  1 tests, exit 0.
- `task_secret_attachments_are_advertised_in_the_feature_minor` and
  `task_secret_detail_retains_its_read_only_release` passed in
  `api_contract` (80 passed, exit 0).
  `http_resource_manifest` passed 6
  tests, exit 0. The 3.45 inventory comes from dev at `e22876d9`. The
  [integrated release evidence](Secrets%20Security%20Checklist.md#wire-346-release-qualification-1290)
  records the route and cache pins.

## Wire 3.49 release qualification (#1339)

Qualified implementation commit `f2dd3e76df0ba3a557e4d00a1ea49c347524b17a`.

Controls 1–10 carry forward to the management release. The shipping
greetings advertise the scoped flag, and the 3.48 predecessor withholds it
while listing both registered methods. Both public carriers exercise sealed
apply, receipt recovery, a scope move and metadata-only audit and revoke.
The closed and ungreeted cases refuse protected work.

[Commands, exits and negative controls](<Secrets Security Checklist.md#wire-349-release-qualification-1339>).
