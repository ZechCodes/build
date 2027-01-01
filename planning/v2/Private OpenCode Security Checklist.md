# Private OpenCode transport security checklist (#2061)

| Control | Score | Evidence |
| --- | --- | --- |
| Loopback authentication uses a fresh random password passed in the environment. The startup line is bounded and parsed as a loopback socket address. The transport refuses a server that answers an anonymous request. Requests use one fixed origin and disable proxies and redirects. OpenCode diagnostics and raw output are discarded. | 20/20 | `startup_accepts_only_a_stdio_loopback_address`, `startup_rejects_a_fifo_without_waiting_for_a_writer`, `late_validation_cannot_spawn_a_supervisor` and `live_permission_and_scoped_mcp_round_trip`. |
| Authority is specific to the existing Build owner, channel, surface and protected Unix socket. OpenCode receives no Build MCP token. An owned session ID is required on every forwarded tool call, and startup refuses configured servers with a conflicting namespace. | 20/20 | `forwards_only_the_owned_call_to_the_same_mcp_child`, `detects_names_that_collide_after_normalization`, `live_permission_and_scoped_mcp_round_trip` and `live_refuses_a_disabled_configured_build_mcp`. |
| Native deny rules run first. Build uses a one-time reply on the exact session endpoint. Permission polling is scoped to owned sessions, reports unexpected forms separately and stops on interrupt. | 20/20 | `live_permission_and_scoped_mcp_round_trip` exercises the default ask, owned read, pending ordinary session and explicit project denial. |
| Server and MCP lifetimes follow their Build owner. Startup failure and close drop the lease. On Linux the supervisor reaps descendants even if they changed process group. The Build MCP child has its own parent-death signal. | 20/20 | `shutdown_after_repeated_failed_health_checks_keeps_exit_status`, `an_expired_readiness_budget_closes_the_lease`, `live_bridge_death_before_gate_release`, `live_delayed_gate_release_starts_one_server`, `live_abrupt_owner_death_closes_server_and_mcp` and `live_four_servers_share_storage_with_ordinary_opencode`. |
| The private catalog passes only validated display metadata, IDs and variants. Empty, timed-out and failed discovery remain distinct. A missing saved ID remains unresolved during provider discovery. Only sanitized snapshots reach the picker. | 20/20 | `catalog_admits_only_display_metadata_and_keeps_absent_models_unresolved`, `discovery_distinguishes_settled_empty_failed_and_unsettled` and `live_slow_catalog_preserves_saved_id_across_refresh`. |

**Total 100/100 for the private Linux slice.**

Run the real-binary fixtures from `bridge/` with `BUILD_TEST_OPENCODE` set to
the native 2.6.7 executable and `BUILD_TEST_BRIDGE_BIN` set to the compiled
bridge from this checkout. Use the documented Cargo gate.

```text
cargo test --lib harness::opencode
cargo test --lib harness::opencode -- --ignored --nocapture --test-threads=1
```

The fixtures create temporary homes, start only loopback fake providers and
use a synthetic Build socket. Sharing session storage is exercised in these
homes. The signed-in provider checks belong to #2064 and #2069.

## Session adapter (#2062)

| Control | Score | Evidence |
| --- | --- | --- |
| Resume admits the exact native ID and verifies the Build scope, root-session status and canonical checkout before adding MCP authority. The public model list and greeting remain withheld. | 20/20 | `live_restart_rejects_foreign_ids_and_preserves_one_mcp_call`, `saved_opencode_selection_roundtrips_without_a_public_offer`, `dynamic_catalog_has_an_additive_wire_shape_and_a_reserved_capability`. |
| Delivery IDs remain separate from the native session ID. Inbox acknowledgments and repeated events leave receipt state unchanged until the exact persisted message appears. The coordinator periodically rechecks history, records uncertainty on unconfirmed exit, and preserves the receipt of a consumed prompt if its outcome remains unresolved. A Stop cancels only work admitted before it. | 20/20 | `inbox_receipt_survives_lost_events_and_identical_followups`, `steering_delivers_only_the_replacement_queued_after_stop`, and `seen_input_gets_fresh_grace_after_execution_resumes`. |
| A current compaction must complete durably before Build clears prior context or settles its success receipt. | 20/20 | `failed_current_compaction_preserves_context_despite_prior_success` and `restart_recovers_completed_compaction_once_without_replaying_tools`. |
| The event stream has bounded frames and a bounded connection handshake. Parent events are accepted only for the bound session. Bounded native session reads verify a same-directory parent chain to that session before a child can be displayed, granted one-time native permission, or interrupted. Children have no Build MCP grant. Tool details and provider error text stay out of diagnostics. | 20/20 | Parent filtering and frame limits in `opencode/worker.rs` and `opencode/events.rs`, ancestry verification in `opencode/children.rs`, `cancelled_reads_do_not_extend_the_stream_deadline`, `distinguishes_auth_and_quota_without_repeating_provider_diagnostics`, `native_subagents_settle_and_stop_independently_after_the_parent_turn`, and `native_subagent_history_keeps_more_than_sixteen_and_reopens_a_nested_child`. |
| Each private server and scoped MCP process ends with its Build agent. Temporary fixture homes contain synthetic provider and Build credentials. The full app fixture uses the ordinary frame handler, task store and scoped MCP socket. | 20/20 | `privately_registered_opencode_handles_build_chat` and the transport lifetime fixtures above. |

**Total 100/100 for the private Linux session adapter.**

Run the full-app fixture using the native binary and the documented Cargo gate.

```text
cargo test --test opencode_sessions -- --ignored --nocapture
```

## Isolated app picker (#2098)

| Control | Score | Evidence |
| --- | --- | --- |
| The Linux `testing` feature, dev channel and explicit opt-in must agree. Build state and OpenCode's home and configuration paths are scoped to scratch. The session-only fixture withholds the picker. | 20/20 | `isolated_picker_discovers_the_native_catalog`, `privately_registered_opencode_handles_build_chat` and the HTTPS qualification controls. |
| Discovery uses an authenticated supervised native server and publishes only sanitized catalog observations. No Build MCP binding is installed for discovery. Native auto-update and external model catalog fetching are disabled in the isolated path. | 20/20 | `isolated_picker_discovers_the_native_catalog` and the private transport lifecycle tests above. |
| Completeness and omitted row counts are independent. Only a complete ready offer with no omissions can confirm removal. Older HTTP and MCP consumers only see the legacy field. | 20/20 | `dynamic_catalog_partial_offer_keeps_saved_choices_unresolved_until_a_complete_read`, `mounted_models_resource_honors_only_the_explicit_dynamic_catalog_accept_value` and the guarded MCP catalog test. |
| The SPA withdraws both offer fields on downgrade and retains explicit IDs. A listed choice remains usable while the native registry adds a second provider. | 20/20 | `modelCatalogAuthority.test.js`, `isolated_picker_discovers_the_native_catalog` and `live_slow_catalog_preserves_saved_id_across_refresh`. |
| An explicit variant is confirmed on its exact model. Clearing the variant keeps that ID. Clearing both overrides resolves the native default and confirms the resulting session model. Provider traffic stays inside the network namespace in qualification. | 20/20 | `isolated_picker_discovers_the_native_catalog` and the loopback HTTPS and Chromium qualification. |

**Total 100/100 for the isolated picker.**

## Installed Linux production and dev (#2065, #984)

| Control | Score | Evidence |
| --- | --- | --- |
| Discover installed executables off the bridge thread on both channels. Probe the resolved native file with an empty home and cleared environment. Require stable 2.x from 2.6.7. Verify authentication, server version and required APIs on launch. | 25/25 | `stable_version_gate_starts_at_the_verified_release`, `dev_offer_launches_without_private_route_flags`, `production_discovers_opencode_and_resumes_chat`. |
| Never run a shell wrapper or manager shim. Check the npm package and native bin. An invalid override never falls through to another installation. Failed qualification gives a typed unavailable row without creation authority. | 25/25 | `opencode_npm_requires_its_own_manifest_and_declared_bin`, `dev_discovery_uses_the_native_install_without_running_the_wrapper`, path and hard-link tests. |
| Preserve completeness across RPC, HTTPS and MCP. Authorize each creation request using the session and current device admission. Confirm the exact selection, interrupt a held request and resume the same chat with its history. | 25/25 | `mounted_models_resource_honors_only_the_explicit_dynamic_catalog_accept_value`, `mcp_roles_follow_confirmed_open_code_models_on_refresh`, production fake-provider fixture and MCP creation matrix. |
| Keep independent overrides and disabled saved agents. An absent setting restores discovery. An explicit `off` withdraws the offer and refuses delivery. The isolated test picker remains Dev-only. | 25/25 | Same-SHA buildctl rollback and configuration tests, `release_install_preserves_harness_overrides`, `production_unit_keeps_auto_discovery_and_explicit_overrides` and `isolated_picker_discovers_the_native_catalog`. |

**Total 100/100 for Linux production and dev.**

Set `BUILD_TEST_OPENCODE` to the native 2.6.7 executable. Run ignored
`opencode_sessions` tests serially under the documented Cargo gate in a
loopback-only network namespace. The production-channel case discovers the
installed package with a short PATH. Every conversation uses its own home,
state and local fake provider. Never supply a signed-in home.

For the app, use the HTTPS qualification launcher attached to #2098 from the
reviewed checkout. Build the SPA for `dev` with the launcher's loopback relay
URL and build `build-bridge` with `--features testing`. Keep that executable
stable for the whole run. The launcher starts a disposable issuer, bridge and
synthetic model server under `unshare -Urn`. Run `picker`, `session-only` and
`off` with separate homes. The test bridge requires `HOME` and
`OPENCODE_TEST_HOME` to resolve to the same temporary directory under `/tmp`
or `/var/tmp`, with Build state and any XDG overrides under that directory.
Its environment sets `OPENCODE_DISABLE_MODELS_FETCH=1`,
`BUILD_TEST_ENABLE_OPENCODE=1`, `BUILD_TEST_OPENCODE` and, only in `picker`
mode, `BUILD_TEST_ENABLE_OPENCODE_PICKER=1`.

## Agent creation through MCP (#2114)

| Control | Score | Evidence |
|---|---:|---|
| Discovery uses the existing session token, project binding and surface checks. Disabled devices and older peers get the ordinary inventory. The schema is stable across catalog startup, and private Pi RPC discovery stays on its existing route. | 20/20 | `open_code_creation_schema_survives_late_discovery_and_rollback`, `private_pi_rpc_changes_only_the_agent_creation_harness_choices`, and the MCP discovery compatibility tests. |
| The daemon checks the exact model and its variant using the OpenCode catalog. A ready partial catalog admits listed models and treats an absent model as unconfirmed. Legacy harnesses enforce their own efforts. | 20/20 | `open_code_creation_admits_both_scopes_before_writing` and the dynamic catalog tests. |
| Rejected choices leave the saved runs, agent roster, settings and delivery queue intact. The current device configuration governs a call sent from a stale schema after rollback. | 20/20 | Both creation tools in the authenticated daemon socket tests, plus the existing dispatch guards. |
| A role keeps the user's model when the caller names a variant. The project coordinator uses its separately configured choice even when the worker is the first reason to create the conversation. | 20/20 | `open_code_creation_keeps_the_role_model_when_only_a_variant_is_named` and `open_code_creation_preserves_the_cold_project_coordinator_default`. |
| The native OpenCode coordinator can create both kinds of worker and each worker replies in its own Build conversation. The fixture uses a temporary home and loopback providers. | 20/20 | `project_coordinator_creates_open_code_workers_and_the_workers_reply_in_scope`. |

**Total 100/100 for MCP agent creation.**

## macOS production and dev (#985)

On 1 January 2027 the user accepted the Mac account as the trust boundary.
Build does not keep programs running as the same user out. OpenCode uses
an authenticated loopback connection. The separate Pi socket uses a private
0700 directory, mode 0600 and a matching UID from `getpeereid`.

| Control | Score | Evidence |
| --- | --- | --- |
| Accept only a native Mach-O executable for this architecture. Check version and installation files without evaluating a launcher. | 20/20 | `requires_a_native_executable`, `validates_the_native_slice_inside_each_universal_format`, `launchd_fallback_covers_both_homebrew_prefixes` and `opencode_npm_requires_its_own_manifest_and_declared_bin`. |
| Require the private loopback server, fresh password and verified API. Keep the scoped token in Build. Authenticate and forward only an owned session's tools. | 20/20 | `live_permission_and_scoped_mcp_round_trip` and `live_refuses_a_disabled_configured_build_mcp`. |
| Stop the server, supervisor, listener and MCP process after either bridge or server SIGKILL. | 20/20 | `live_abrupt_owner_death_closes_server_and_mcp` and `live_abrupt_server_death_closes_listener_and_mcp`. |
| End the group while the leader PID is reserved. Recheck the identity and start time of each observed descendant before signalling it. | 20/20 | `changed_start_time_leaves_process_alone`, `killed_agent_stops_its_group_with_bridge_still_alive` and `closed_lease_with_unread_input_stops_child_in_another_group`. |
| Discover the installation from a short service PATH. Confirm scoped worker creation and replies, model change, stop and resume of the same chat with history. | 20/20 | `production_discovers_opencode_and_resumes_chat` with OpenCode 2.6.7 and a loopback provider. |

**Total 100/100 for the agreed Mac controls.** As with Claude Code and Codex,
a detached child that lost its parent before the supervisor saw it can
survive. Linux retains its stronger child subreaper.

Use a short private `TMPDIR` under `/private/tmp` for the ignored tests.
Set `BUILD_TEST_OPENCODE` and `BUILD_TEST_BRIDGE_BIN` to disposable
test copies and run the live fixtures serially.
