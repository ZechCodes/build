# Account types and hosted tunnels — security checklist

Acceptance criteria for the [revised #1172 plan](<Account Types and Hosted Tunnels Plan.md>). Ten controls at ten points each. **Required implementation score: 100/100.** Record a shipping commit, platform, test command, exit code and redacted result for each row. Offline evidence for #1181 is in [Offline evidence](#offline-evidence-1181); rows that also need the dev pilot name the step of the #1181 live runbook that closes them.

Cloudflare terminates TLS and can read or change ordinary application traffic, bearer headers and terminal upgrades. The hostname permits probing and bounded signed discovery. Only an issuer-authorized owner bearer opens a bridge session. A connector credential permits a replica to join its tunnel. It is a separate secret from both a client bearer and the Cloudflare account management token.

| # | Control | Passing evidence |
| --- | --- | --- |
| 1 | Account policy | Migrate existing users and approve new ones with free/false defaults. Exercise all type/entitlement combinations. Verify correct issuer/UUID, idempotent operator change and audit. A suspended or foreign account cannot claim. Promotion succeeds with a paired bridge offline. |
| 2 | Resource ownership and lifecycle | Record generation, random label and recoverable protected secret before provider I/O. Simulate lost create replies, missed nudges, restart and re-pair. Prove distinct tunnel names and DNS ownership in one zone and account, and exercise the environment budget and account ceiling separately. Adopt only the exact Build-owned tunnel and DNS target. With an incomplete inventory or ambiguous ownership, preserve resources. **Dangling-CNAME test:** fail DNS deletion and assert the tunnel still exists. After retry, verify DNS absent before tunnel deletion, then neither resource remains. |
| 3 | Credentials and single use | Verify scoped account and wrapping secrets, signed claim purpose/audience, current pairing, nonce, SQL replay and transactional challenge spend across workers. Reject stale-generation and cross-account claims. Search user listings, IPC, argv/env, logs, dumps and archives for fixture credential markers. Inspect owner-only on-disk credential permissions and encrypted DB material. |
| 4 | Connector binary and local ingress | Check the compiled pin for each platform and verify managed files and overrides before use. Replace a damaged owned file only after verifying the download. Refuse unsafe paths and invalid overrides. Verify zero downloads for free or personal bridges. Exercise the pinned binary with the exact-host rule, Unix socket in a 0700 directory and final 404. Qualify the local-credentials/verified-loopback-TLS fallback if needed. Use the real pinned binary with a loopback mock edge to push replacement ingress. Verify the supervisor kills and reaps the child, reports hosted unavailable, quarantines the generation across daemon restarts, and the replacement origin receives no connections in the test. Requests can race in the window from the child applying a push to supervisor detection and process termination. Outbound confinement is a follow-up. Verify unsupported modes fail closed, one child survives normal supervision, and shutdown/crash leaves no serving orphan. Require Linux evidence; advertise macOS only with equivalent macOS evidence, otherwise release hosted bridges on Linux only. |
| 5 | Single endpoint and authenticated client | Start with a personal origin (also test invalid settings): no hosted provision or fallback. Switch to/from hosted and verify the existing predecessor CAS and family invalidation on origin, epoch or enabled change. Check paired proof, account, active membership, bearer, Opening and scope for REST/SSE/ticket issuance. DNS knowledge, preflight, discovery or a foreign bearer gives no protected data. |
| 6 | Revocation and replacement | Unpair/revoke while REST, SSE and WSS are active. New introspection refuses immediately. Reusable cached authority expires within 30 seconds and never beyond bearer expiry. Only a live Opening can continue during an [issuer outage](<Connection Outages Security Checklist.md>). Tickets redeem once within 15 seconds. Simulate a bridge missing the change. Delete DNS then the old tunnel and recreate with a new UUID/credential; the old connector cannot join. Verify a newer personal endpoint survives stale hosted cleanup. |
| 7 | RTC policy at issuer, relay and clients | With RTC disallowed, refuse ICE and gateway mint for entitled callers and refuse new device signaling sockets. Observe the existing socket sever at the next 60-second recheck with the issuer reachable. An issuer outage preserves the authenticated socket. Existing DataChannels may finish. Count **zero new RTC dials** on modern HTTPS-only clients, including terminal recovery. Exercise the single bootstrap exception with two devices at different readiness, verify it stays off after first ready and repeat with the exception disabled. Free direct/TURN still works. |
| 8 | Cache and compatibility | Cold-start offline, switch accounts, rotate origin, replay a stale pull and mount with an old preload. Device views use the current account's committed device record. Record terminal capability in cache before first render, including unknown/unsupported. Missing WSS cannot start terminal RTC on entitled HTTPS. An old issuer/bridge/client retains its documented free/manual path or gets upgrade guidance. |
| 9 | Public edge and native boundary | Verify both environment prefixes in the shared `builduser.net` zone under `*.builduser.net` and forbid per-host issuance. Verify exact Host/CORS/CSP, TLS validation, redirect refusal, bounded discovery at the local connector, cache bypass and log redaction. Observe synthetic REST/SSE/WSS content at the test TLS terminator. Issuer cookies and desktop OAuth stay at the issuer; native bridge credentials stay in main. Exercise SSE idle/reconnect and WSS under load. |
| 10 | Disclosure and operational recovery | Render corrected landing, sign-in return, PWA and Settings. Explain where tunnel TLS terminates once per promotion, persist the acknowledgement, and preserve the always-available path explanation. Demonstrate personal precedence, free-account continuity, rollback and final provider inventory on dev. Record the exact installed binary and fresh mode-appropriate evidence for the new service invocation. |

**Changes to existing checklists.** Add single-slot transitions, obsolete-host refusal and freshness tests to [Account HTTP](<bridge-http-910/Account HTTP Security Checklist.md>). Extend [Device Pairing](<Device Pairing Security Checklist.md>) and [Invite](<Invite Security Checklist.md>) for owner/entitlement checks. Re-run [Terminal WebSocket](<Terminal WebSocket Security Checklist.md>) and [Desktop](<Desktop Security Checklist.md>) through the terminator, including cache-first compatibility and WSS-only refusal. Extend [Bridge Update](<Bridge Update Security Checklist.md>) and [Installed CLI Probe](<Installed CLI Probe Security Checklist.md>) for the built-in pin, override and child lifetime. Qualify registration-key visibility in [Push Content](<Push Content Security Checklist.md>); keep sealed-value guarantees scoped to their fields in [Secret Wire](<Secret Wire Security Checklist.md>) and [Device Secret Vault](<Device Secret Vault Security Checklist.md>).

**Commercial authorization is separate from the score.** Before offering the service beyond Zech's own use, record Cloudflare's determination on Build's workload and paid entitlement. Zech also authorizes production identity, network resources, budget and rollout window separately.

**Same-site decision closed.** Reserve `builduser.net` exclusively for bridge tunnels and keep authentication origins and cookies on `getbuild.ing`. Verify the `builduser.net` Public Suffix List entry before granting tunnels to anyone beyond Zech.

## Offline evidence (#1181)

**Commit:** `c2e86e4237c6bb5a51f2b900857169c9bf8db1c0` (dev, runs on the dev bridge). **Platform:** Linux 7.2.8 x86_64. Toolchains: rustc 1.98.1, CPython 3.13.15 (uv, `--frozen` lock), Node 22.23.4, PostgreSQL 16.2 on loopback (disposable, scratch data directory). **Date:** 2026-12-01. Every run is judged by its exit code. No run reached a real Cloudflare account, credential or Build environment: provider calls go to in-process fakes, and the real connector runs against a loopback mock edge.

### Runs

| Run | Command (repo-relative directory) | Exit | Result |
| --- | --- | --- | --- |
| P1 | `skriftapp/`: `nice -n 10 uv run --frozen pytest buildapp/test_account_policy.py buildapp/test_account_policy_migration.py buildapp/test_hosted_tunnel_provisioner.py buildapp/test_hosted_tunnel_migration.py buildapp/test_hosted_tunnel_worker.py buildapp/test_hosted_tunnel_claim.py buildapp/test_device_transport.py buildapp/test_devices_heartbeat.py buildapp/test_ice_servers.py buildapp/test_rtc_controller.py buildapp/test_devices_controller_guards.py -q` | 0 | 161 passed, 1 skipped (the PostgreSQL proof, run as P2) |
| P2 | `skriftapp/`: `HOSTED_TUNNEL_TEST_POSTGRES_URL=postgresql+asyncpg://hosted_tunnel_test@127.0.0.1:<port>/hosted_tunnel_test nice -n 10 uv run --frozen pytest buildapp/test_hosted_tunnel_worker.py -q -k postgres` | 0 | 1 passed: election, migration and change notifications on real PostgreSQL |
| P3 | `skriftapp/`: `BRIDGE_HTTP_TEST_POSTGRES_URL=postgresql+asyncpg://bridge_http_test@127.0.0.1:<port>/bridge_http_test nice -n 10 uv run --frozen pytest buildapp/test_bridge_http_postgres.py -q` | 0 | 12 passed: conditional spend, unique JTI, one family per competing worker, endpoint predecessor CAS, logout/issuance serialization, nonce atomicity |
| P4 | repo root: `nice -n 10 uv run --frozen --project tools/buildctl pytest tools/buildctl/tests -q -k 'account or http or hosted or transport'` | 0 | 130 passed |
| B1 | `bridge/`: `nice -n 10 cargo test --locked --lib -- hosted connector transport http:: endpoint rtc_policy entitle origin_mode` | 0 | 319 passed, 12 ignored; all 34 non-ignored `hosted`/`connector` tests pass |
| B2 | `bridge/`: the B1 test binary, `HOSTED_CLOUDFLARED_FIXTURE=<verified cloudflared-2026.11.2-linux-amd64> … --ignored hosted_connector_real_binary_reaps_after_mock_edge_push --nocapture` inside `unshare -rn` (loopback the only interface), Python h2 4.4.1, OpenSSL 3.6.5 | 0 | See row 4. Binary digest `56f13335143ec0e22772963290683a84a04114a35ec64cbc794a4d39ff9bb8cf` matches `SHA256SUMS` of the `bridge-v0.2.14` release |
| B3 | `bridge/`: `nice -n 10 cargo test --locked --bin relay rtc_policy` | 0 | 2 passed |
| B4 | `bridge/`: `nice -n 10 cargo test --locked --test terminal_websocket_contract` | 0 | 14 passed |
| S1 | `spa/` (after `npm ci` in `transport/js` and `spa/`): `nice -n 10 npx vitest run` on `hostedTransportNotice`, `deviceTransportSelection`, `httpDeviceConnection`, `httpConnections`, `httpBrowserRecovery`, `deviceRecovery`, `httpDiscovery`, `settingsDownloadsDom`, `httpRoutes`, `deviceListCache`, `connectionOffline`, `terminalTransportCache`, `deviceNotice`, `deviceSettingsDom` | 0 | 14 files, 274 passed |
| D1 | `desktop/`: `nice -n 10 node --test test/bridge-http*.test.mjs test/main-bridge-http.test.mjs` | 0 | 179 passed, 14 skipped (the real-bridge qualification suite, which needs `BUILD_HTTP_QUALIFICATION_FIXTURE`; not run because it starts a bridge outside cargo) |
| L1 | `landing/`: `nice -n 10 npm test` | 0 | 262 passed; the generated page carries the Cloudflare readability sentence |

### Per-row result

| # | Offline | Evidence | Pending live (runbook step) |
| --- | --- | --- | --- |
| 1 | 10/10 | P1 `test_account_policy_migration_upgrade_constraints_and_downgrade` (existing users become free/false; constraints; reversible), `…_independent_updates_revision_audit_and_offline_pairing` (all type/entitlement combinations, audit actor, promotion revision, promotion with the paired bridge offline), `…_dry_run_and_default_noop_do_not_persist`, `…_concurrent_independent_updates_are_both_kept`, `…_refuses_wrong_environment_before_connecting`, `…_refuses_unknown_and_suspended_promotions`; claim refusals `test_cross_account_assignment_and_stale_owner_are_refused`, `test_suspended_account_cannot_claim_or_keep_resources`; P4 CLI parsing and environment guard. | Already applied on dev at 15:00 UTC (`promotion_revision` 1); R0 dry run reported `changed: false` at 15:07. R8/R10 exercise off and on again. |
| 2 | 10/10 | P1 provisioner: `test_uncertain_create_survives_restart_and_adopts_exact_resources[TUNNELS,DNS]` (row with generation, label and encrypted secret written before the provider POST; lost reply; fresh worker adopts exactly one tunnel and one CNAME), `test_missed_nudge_and_signed_report_requirement`, `test_recreated_device_cannot_claim_previous_pairings_assignment` (re-pair), `test_different_zones_have_distinct_resource_names_and_comments`, `test_shared_zone_scopes_capacity_and_cleanup`, `test_quota_counts_existing_environment_tunnels` (environment budget), `test_account_limit_counts_unrelated_tunnels_and_requires_complete_inventory` (account ceiling), `test_exact_tunnel_name_without_prior_create_is_an_ownership_collision`, `test_ambiguous_ownership_leaves_colliding_dns_and_tunnel`, `test_incomplete_inventory_or_desired_read_preserves_orphans`, **`test_dangling_cname_holds_tunnel_deletion`**, `test_acknowledged_dns_delete_must_be_confirmed_by_inventory`, `test_late_dns_orphan_only_removed_with_exact_ownership`, `test_provider_does_not_follow_redirects`, `test_rate_limits_and_server_errors_back_off_with_bounded_jitter`; P2 PostgreSQL election and notifications. **Transient provider failures** (dev logged seven `Hosted tunnel reconcile deferred: Cloudflare transport failure` lines between 12:27 and 13:36 UTC): an httpx error or 15 s timeout is `ProviderError("transport failure", retryable=True)`; the pass stops and retries after jittered doubling (0.5–1 s up to 30–60 s), not at the next 30 s sweep, and success resets the backoff. A failure before any write changes nothing; a lost create is adopted next pass; a failed DNS delete leaves the tunnel in place. | R3 (first real allocation), R8 (audit log shows DNS delete before tunnel delete), R12 (inventory). |
| 3 | 10/10 | P1 claim: `test_replay_expiry_and_wrong_audience_or_purpose_are_refused`, `test_fresh_proof_cannot_spend_an_expired_challenge`, `test_separate_workers_cannot_spend_one_challenge_with_distinct_proofs`, `test_stale_generation_and_rotation_during_materialization_never_release`, `test_cross_account_assignment_and_stale_owner_are_refused`, `test_suspension_and_newer_personal_mode_fence_outstanding_challenges`, `test_claim_http_cache_bounds_and_secret_redaction`, `test_signed_fixture_has_expected_proof_fields`; provisioner `test_at_rest_credentials_and_redacted_errors` (token, tunnel secret and wrapping key absent from row reprs, provider, worker, errors and logs; secret encrypted at rest), `test_assignment_ciphertext_cannot_be_replayed_with_different_binding`; P3 conditional spend and nonce atomicity on real PostgreSQL; B1 `hosted_claim_proofs_match_issuer_fixture`, `hosted_claim_rejects_cross_generation_and_unexpected_assignments`, `hosted_connector_private_files_and_exact_host_rule` (0700 directory, 0600 files), `hosted_connector_shutdown_reaps_child_and_clears_environment` (child gets a cleared environment; argv names only the credentials file). **#1235 / #1238 B1 amendment:** bridge soft core limit `min(1, hard)` and connector hard+soft `min(1, current hard)`; the default limit 1 aborts file/piped kernel cores, with hard-zero and socket-mode exceptions below. Filter zero remains the second layer. Ordinary PTY/pipe/Git children restore launch settings, clamped to a subsequently lowered hard limit. **10/10 per #1238/c/tc-01M8S5TEBQ82Z8QF191P92CFJ5 with B1 implemented.** See [evidence and the four residuals](#core-dump-amendment-1235). | R3: inspect `hosted-runtime` modes on the live bridge. |
| 4 | 10/10 | B1 `hosted_connector_rejects_wrong_platform_and_tampered_payload` (platform name, digest, tampered bytes), `hosted_connector_is_never_installed_for_free_or_personal_claims` (zero downloads), `hosted_connector_private_files_and_exact_host_rule`, `hosted_connector_kills_and_reaps_on_edge_config_change`, `hosted_connector_drains_partial_config_record_when_exit_wins`, `hosted_session_persists_fatal_quarantine_before_withdrawal`, `hosted_session_restart_withdraws_quarantined_generation_without_starting_child` (quarantine across daemon restart), `hosted_connector_shutdown_reaps_child_and_clears_environment`, `hosted_connector_bridge_crash_ends_child` (`PR_SET_PDEATHSIG` SIGKILL; no serving orphan). **B2 with the real pinned binary:** REST reaches the TLS origin with exact Host and SNI; SSE flushes the first event before the second is produced; WebSocket upgrade and bidirectional bytes reach the origin; an unrelated hostname hits the final 404; *the production monitor closed the edge transport 4.3 ms after the test push*; *the replacement origin received zero connections*. The fallback in use is verified loopback TLS with local credentials. For current pin and override evidence see [Shared connector](#shared-connector-1005). Hosted code is `cfg(target_os = "linux")`; other platforms report "hosted HTTPS requires a supported bridge platform", so hosted bridges release on Linux only. Outbound confinement remains the stated follow-up. | R3: one `cloudflared-2026.11.2-linux-amd64` child of the new bridge pid. The live edge push in R7 was declined by the coordinator; B2 is the kill evidence. |
| 5 | 10/10 | B1 `http::settings::hosted_settings_tests::a_present_personal_origin_wins_even_with_invalid_listener_settings`, `…::absence_of_a_personal_origin_requests_hosted_setup`, `hosted_endpoint_preserves_old_tcp_records_and_latches_only_on_enabled_ack`, `registration_predecessor_conflict_is_classified_after_authenticated_challenge`, `only_a_complete_hosted_binding_can_mint_a_grant`, `invalid_bearers_are_refused_before_any_request`, `discovery_policy_checks_authority_and_origin_without_account_authentication`; P1 `test_personal_switch_withdraws_hosted_authority_and_survives_stale_cleanup`, `test_hosted_labels_cannot_be_personal_endpoints`, `test_device_transport_entitlement_does_not_grant_membership`; P3 `test_postgres_endpoint_predecessor_cas_rejects_the_losing_registration`, `…_competing_discovery_workers_mint_only_one_family`; D1 hosted origin discovery, issuer binding and refusals. | R1 (personal precedence: done by the coordinator at 15:07, `personal-ready`, generation `None`), R3 (to hosted), R4 (unauthenticated probes), R11 (back to personal). |
| 6 | 10/10 | B1 `revalidation_refused_by_hosted_revokes_grants_from_that_token`, `revalidation_asks_hosted_again_and_moves_the_deadline`, `independent_monotonic_deadline_fences_long_lived_tokens_and_old_cache_entries`, `response_delay_does_not_extend_freshness`, `hung_network_is_bounded_and_cached_grants_keep_their_original_deadline`, `terminal_ticket_expires_at_fixture_deadline`, `terminal_ticket_observed_revocation_fences_pending_and_live`, `terminal_ticket_default_gate_and_shutdown_refuse_old_tickets`; P1 `test_obsolete_hosted_authority_refuses_all_paths`, `test_membership_loss_withdraws_exact_origin_and_preserves_personal_endpoint`, `test_repair_and_rotation_replace_credentials_and_preserve_current_first_ready`, `test_stale_generation_and_rotation_during_materialization_never_release`; B4 terminal WSS contract. | R7 rotation (new UUID and credential; the old connector cannot join), which waits on Zech's yes for the `kubectl exec`; R11 (the newer personal endpoint survives stale hosted cleanup). |
| 7 | 10/10 | B3 `rtc_policy_controls_new_device_admission`, `rtc_policy_recheck_keeps_the_socket_on_outage_then_severs_on_denial`; P1 `test_device_transport_rtc_policy_is_shared_by_listing_relay_and_mints`, `test_device_transport_rtc_mints_keep_the_legacy_unscoped_free_path`, `test_rtc_bootstrap_distinguishes_hosted_from_personal`, `test_device_transport_readiness_survives_https_reregistration`, `test_device_transport_readiness_resets_when_device_is_paired_again`; B1 `hosted_rtc_bootstraps_until_ready_and_stops_redialling`, `hosted_history_restores_rtc_fence_only_for_the_same_acknowledged_pairing`, `hosted_session_keeps_rtc_until_enabled_registration_acknowledgement`; #1372 B1 `issuer_denial_blocks_rtc_until_an_authoritative_allow`, `rtc_permission_header_distinguishes_legacy_and_rejects_ambiguity`, `http_supervisor_panic_releases_initial_rtc_gate`; P1 `test_claim_http_cache_bounds_and_secret_redaction` (asserts `X-Build-RTC-Allowed` on successful claims and its absence on a refused replay); S1 `deviceTransportSelection` (no RTC terminal fallback on hosted or personal HTTPS; bootstrap permission honored and then held). | R5/R6 (no RTCPeerConnection on the hosted address), R9 (free direct and TURN, by selected candidate pair). |
| 8 | 10/10 | S1 `deviceListCache` (policy and rows committed together; replayed and older pulls rejected; account switch), `httpConnections` (restores terminal compatibility offline for the current account and endpoint only; old desktop preload and missing facade get upgrade guidance), `terminalTransportCache` (projected terminal compatibility painted on a cold offline mount for null, `wss` and `update_required`), `connectionOffline`, `deviceTransportSelection` (obsolete origin not used after withdrawal or rotation); D1 renderer-reset acknowledgement and hosted origin binding. | — |
| 9 | 10/10 | B2 (synthetic REST, SSE and WSS observed at the test TLS terminator; exact Host and SNI; final 404); B1 `tls_malformed_upgrades_and_wrong_host_never_reach_admission`, `redirect_never_forwards_a_token_or_assertion`, `registration_rejects_redirect_and_oversized_body_without_forwarding`, `origins_are_https_and_canonical_without_url_aliases`, `hosted_claim_accepts_only_supported_host_prefixes`, terminal origin-vector tests; P1 `test_bridge_zone_requires_a_short_lowercase_host_prefix`, `test_provider_requires_an_explicit_host_prefix`; D1 native credentials stay in main (`IPC rejects subframes, other windows and nonhosted frames before requests`; the hosted origin binds the exact credential issuer). | R4 (`*.builduser.net` wildcard SAN, no per-host certificate, unauthenticated refusal), R5/R6 (SSE idle and reconnect, WSS on the hosted address). Only the dev `bd-` prefix exists until #1182 adds production `b-`. |
| 10 | 10/10 | S1 `hostedTransportNotice` (acknowledged once per account and promotion; survives sign-out wipe and remount; cleared when access is withdrawn; Electron acknowledgement restored before paint), `settingsDownloadsDom` (all three path explanations, even before pairing); D1 `hosted acknowledgement survives a renderer reset and belongs to one signed-in account`; L1 landing copy; P1 `test_device_listing_discloses_promotion_even_without_any_paired_devices`. | R2 (notice in browser and desktop), R10 (shown once more at `promotion_revision` 2), R1/R11 (personal precedence), R9 (free continuity), R8 (rollback), R12 (final inventory; with the chosen end state, exactly one tunnel and one CNAME), R3 (installed binary and fresh `hosted-ready` evidence for the new invocation). |

**Offline score: 100/100.** Row 3 moves from 9/10 to 10/10 under #1238's gating assessment with B1 implemented. This does not close the separate dev pilot/live runbook or grant production authorization.


## REST admission hardening (#993)

The affected rows retain the **100/100** offline checklist score.

| Row | Offline | Targeted witness |
| --- | ---: | --- |
| 5 | 10/10 | Discovery bounds pre-body requests and partitions its 128 signing slots by IPv6 /32 and IPv4 /24. Each signing source, IPv6 /48 and wide prefix can spend up to four attempts per rolling minute, so those slots can spend at most 512 against the 600-attempt device cap. The three-round regression verifies that one /48 rotating /64s uses one slot and a fresh IPv4 prefix can still sign. New wide prefixes need a free slot. Replay entries survive across budget windows. |
| 6 | 10/10 | Mounted TLS tests verify connector-only client attribution, direct-listener socket attribution, and fresh verification for a known digest after evidence expiry while its exact binding has a live Opening. Two detached renewal jobs consume their Opening's allowance and leave capacity for another Opening. Binding checks, revocation and SSE handle regressions remain covered. |
| 9 | 10/10 | HTTP policy tests cover canonical configured allowlist origins, exact Origin matching on requests and preflights, invalid origin configuration and the terminal-ticket Origin vectors. |

## Production prep (#1462)

**Offline score: 100/100.** The rows below retain 10/10 on Linux x86_64 with
the #1181 and #1235 evidence above and these production-prep checks. The app
policy changes are in `d2703864f` and the manifests are in `7fd768374`. The
[production rollout](../../deploy/README.md#production-hosted-tunnels) records
the live checks under #1182, including production database identity, scoped
Cloudflare access, the signed release, REST/SSE/WSS and cleanup.

| # | Offline | Production-prep evidence |
| --- | --- | --- |
| 1 | 10/10 | P5/P6 exercise exact Kubernetes context and matching UUID, refusal before initiating subprocesses, production issuer/URL checks before connecting, effective identity refusal before reading account data, dry-run preview, idempotence and a single audited promotion with the bridge offline. The production connection is simulated. |
| 2 | 10/10 | P5 checks the `b` worker config and `10`/`50` defaults. P7 verifies capacity, ownership and cleanup controls. The operator fills the account and zone IDs with approved values. |
| 3 | 10/10 | P5 inspects the worker's two file mounts and the issuer's wrapping-key-only mount. P5/P6 verify that lookup uses stdin and returns only the UUID and account state over the exec output, with no new files, audit rows or log output. |
| 4 | 10/10 | The release workflow builds the bridge from the approved tag and signs the two unchanged Linux connector pins. The existing connector qualification applies to those pins. The operator verifies the fresh manifest and device version at rollout. |
| 6 | 10/10 | The rollback procedure withdraws entitlement with the issuer and worker running, checks DNS deletion before tunnel deletion, and restores the prior account type. P7 covers scoped provider operations. |
| 9 | 10/10 | P5 checks that only the `b` prefix is configured for the production issuer and worker and that the dev configuration still uses `bd`. The operator verifies the wildcard TLS and hosted origin at rollout. |
| 10 | 10/10 | The runbook captures prior app and relay revisions and uses explicit image rollback targets. It records managed bridge rollback and the matching-store requirement. The rollout calls for a fresh desktop build for native HTTPS/WSS. |

| Run | Targeted check from the repository root | Exit | Result |
| --- | --- | --- | --- |
| P5 | `nice -n 10 uv run --frozen --project skriftapp pytest -q` on `test_account_policy.py`, `test_account_policy_migration.py` and `test_dev_deploy.py`, with `-k 'account_policy or hosted_tunnel_workloads or production_tunnel_operator_config or renderer_'` | 0 | 43 passed. |
| P6 | `nice -n 10 uv run --frozen --project tools/buildctl pytest -q` on `test_account_cli.py`, `test_cli_registry.py` and `test_runtime.py` | 0 | 43 passed with fake subprocess runners and temporary homes. |
| P7 | `nice -n 10 uv run --frozen --project skriftapp pytest -q` on `test_hosted_tunnel_provisioner.py`, `test_hosted_tunnel_worker.py` and `test_hosted_tunnel_claim.py`, with `-k 'scope or ownership or capacity or limit or credential or prefix or environment'` | 0 | 22 passed with synthetic provider inputs. |

## Core-dump amendment (#1235)

Implementation commit: `dbb0fca0b634ffa7b99027b88e0c51aec5a268fa`. Evidence platform: Linux
x86_64; macOS/Windows were inspected in code, not executed. This file starts
from `origin/task/1181-tunnel-acceptance` at
`1b062b8b6e54a03aed55f41ab081910c791df9d2`; other rows retain that evidence.
The gating review is #1238/c/tc-01M8S5TEBQ82Z8QF191P92CFJ5. Its B1 correction
uses the kernel's limit-1 recursion sentinel and assigns row 3 **10/10** once
that correction is implemented. The original zero-limit implementation did
not close notes emitted to collectors that ignore the soft limit.

Before runtime threads or credential reads, `bridge/src/main.rs` installs
`core_dump.rs`'s Linux policy: soft `RLIMIT_CORE=min(1, hard)`, hard limit and
dumpability unchanged, filter zero. Deploy verification and self-update can
still open/hash `/proc/<pid>/exe`. Hard zero cannot be raised unprivileged:
startup therefore retains soft zero and emits a fixed warning that a collector
ignoring `%c` may retain notes. Other setup failures fail closed.

Ordinary Linux bridge-owned commands normally spawn the restore shim, which
restores the launch limits and filter in a fresh address space before execing
the target. Both restored limits are clamped to the current hard limit. The
source guard (`bridge/tests/core_dump_command_guard.rs`) rejects new raw
constructors outside the protected factory in production sources. The connector
constructs its Tokio command from the factory's explicit fork path. That path
also serves callers that need direct exec errors or their own pre-exec hooks.

For an ordinary full fork, including portable-pty and libgit2 forks that reach
`pthread_atfork`, the atfork hook opens its proc filter before clearing child
dumpability with `0 as libc::c_ulong`. It reads the current hard limit with
raw `getrlimit` and clamps both restored limits. Captured startup limits and
filter remain immutable. The hook writes the original filter through the
descriptor and closes it. Const native TLS, the immutable snapshot pointer,
and raw `open/prctl/getrlimit/setrlimit/write/close/_exit` keep the hook free of
allocation, locks, and logging. An ordinary child remains non-dumpable while
it holds inherited daemon memory, including when it never execs.

A scoped const-TLS marker keeps connector forks on the bridge policy until
connector pre-exec sets **hard and soft `RLIMIT_CORE=min(1, current hard)`,
filter zero**. Neither normal nor hard-zero launches fail because of a limit
increase. The hard cap cannot be raised by the unprivileged connector. Marker
cleanup runs after successful/failed spawns and is local to the spawning thread.

**Kernel/collector boundary:** exactly 1 is Linux's recursion sentinel, which
aborts a piped core before writing any ELF bytes. For a file core, 1 is below
the ELF minimum and writes nothing. The kernel otherwise ignores the limit
for pipes and passes it to the collector as `%c`; **systemd-coredump honours
the soft limit**. It does not ignore zero. Filter zero remains the second layer
excluding normal memory mappings. #1238 records the running-kernel sentinel
string and a throwaway file-core test (soft 1: no file; unlimited control: file).
This revision tests policy settings/inheritance, without changing or crashing
a live collector.

**Residuals accepted in #1238's 10/10 assessment:**

1. Same-user ptrace, `gcore` or `/proc/<pid>/mem` against the still-dumpable
   bridge; access depends on Yama policy.
2. Root or operator capture.
3. A launch hard limit of zero, where soft can only be zero: a collector
   ignoring `%c` may receive ELF notes containing register-held credential bytes.
4. Kernel socket-mode collectors (`core_pattern=@…`), where the limit-1 abort
   is unconfirmed. systemd-coredump still honours the soft limit; filter zero
   still excludes normal memory mappings.

**Build archive boundary:** `hosted_credential_marker_is_absent_from_backup_and_retired_runtime`
places a known synthetic marker in a real connector credential file, checks
that the fixture contains it, runs the actual `Store::backup_to`, and checks
that the SQLite backup and every remaining retired-runtime file exclude it.
The backup is a SQLite snapshot, not a state-directory archive. Self-update's
rollback copies are the installed/running executables and install marker
(`bridge/src/update/installer.rs`), not hosted-runtime inputs. This is not a
claim about arbitrary operator/system backups of a live runtime directory.

**Platform boundary:** [the capability expression at hosted.rs:33](../../bridge/src/http/hosted.rs#L33)
is true only for Linux x86_64/aarch64. `Services::run` puts that value in the
signed claim report, and `claim.rs::Reply::validate` refuses assigned replies
when `hosted_capable=false` (covered by
`hosted_claim_rejects_cross_generation_and_unexpected_assignments`). macOS and
Windows have no legitimate hosted assignment or connector path today, so no
process-wide macOS core limit or Windows WER policy is introduced. Shipping
hosted capability there requires equivalent platform-specific protection and
child-inheritance evidence first.

Passing build/test checks use `CARGO_TARGET_DIR=$HOME/Projects/.agent-scratch/1235/target`,
`TMPDIR=$HOME/Projects/.agent-scratch/1235/tmp`, and `XDG_RUNTIME_DIR=$TMPDIR`.
Commands are from `bridge/` unless noted. Only targeted tests run here; the full
suite stays in the merge gate.

| Command | Exit | Result |
| --- | --- | --- |
| `nice -n 10 cargo test --offline --locked --lib core_policy -- --nocapture` (before B1 implementation) | 101 | Connector expected 1/1 but observed 0/0. |
| Cargo-built `build_bridge-b9063b1f5028be75 hosted_core_dump_policy --nocapture`, under `nice -n 10` (before implementation) | 101 | Three bridge regressions failed on soft 0 instead of 1 or the missing hard-zero warning. |
| `nice -n 10 cargo test --offline --locked --test core_dump_command_guard -- --nocapture` (before migration) | 101 | Guard identified the connector and five inline test constructors bypassing the protected factory. |
| `nice -n 10 cargo test --offline --locked --lib hosted_ -- --nocapture` | 0 | 40 passed, 1 existing real-cloudflared exercise ignored. Includes normal/hard-zero bridge and connector launches, warning, hard-limit reductions, inheritance, executable hashing and backup marker. |
| `nice -n 10 cargo test --offline --locked --test core_dump_command_guard -- --nocapture` | 0 | 2 passed: source inventory and qualified/whitespace-split constructor recognition. |
| `nice -n 10 cargo clippy --offline --locked --all-targets -- -D warnings` | 0 | Clean; no new dependencies or complexity suppressions. |
| `nice -n 10 cargo fmt --manifest-path bridge/Cargo.toml --check` (repository root) | 0 | Clean. |

The supplementary offline Semgrep constructor audit scanned 869 Rust targets
under `bridge/src` with one local rule: exit 0, no findings. The committed
constructor guard is the durable enforcement; the local audit rule and its
exclusions are attached to #1235. No remote rules were fetched.


`hosted_core_dump_policy_preserves_ordinary_children_and_proc_access` runs an
isolated actor with launch limits 131072/262144 and custom filter `0x13`. It
checks bridge soft 1/hard unchanged/filter zero and preserved dumpability;
repeats installation; checks exact restoration for direct, Git, pipe-agent/
terminal and actual PTY agent/terminal children; hashes the actor's executable
from another process through `/proc/<pid>/exe`; and verifies normal fork-without-
exec exit with restored limits and non-dumpability.

`hosted_core_dump_policy_clamps_children_to_a_lowered_hard_limit` lowers the hard
limit after startup to 65536 and, separately, zero. Ordinary children start and
receive the captured soft/hard limits clamped to the new hard cap, with the
original filter. `hosted_core_dump_policy_accepts_zero_launch_hard_limit_and_warns`
checks successful hard-zero startup/child spawn and the startup warning.

The connector actor checks exact hard/soft 1/1 and filter zero after exec,
refuses a limit increase, and compares ordinary-child settings before startup
and after successful/failed connector spawns. A separate hard-zero launch case
starts the connector with 0/0 and filter zero. The marker test and capability
refusal remain as described above. The constructor guard was observed failing
on six bypasses before they were routed through the factory; its scanner also
detects qualified and whitespace-split constructors.

## Disabled accounts on the WebRTC path (#1929)

Disabling an account, removing its membership and revoking a device all take the
same authority away. The affected rows retain the **100/100** offline score.
Server tests are in `skriftapp/buildapp/test_disabled_account_access.py` and
`test_alpha_membership.py`.

| Row | Offline | Targeted witness |
| --- | ---: | --- |
| 1 | 10/10 | Only an active account is a member, administrators included: `test_a_disabled_account_is_not_a_member_until_it_is_enabled`. Its browser and desktop sessions are refused the device list, ICE servers and gateway tokens (`test_a_disabled_account_is_refused_what_a_webrtc_connection_needs`). |
| 6 | 10/10 | The relay is told the account's device is not approved, and a live gateway token no longer resolves, for a disabled account and a removed membership (`test_the_relay_is_told_the_accounts_device_is_not_authorized`, `test_the_relay_cannot_admit_the_accounts_live_gateway_token`). The token endpoint refuses both grants of a disabled account with `invalid_grant` before spending them; a failed account lookup is a server error, never a refused grant, so an outage signs nobody out. The guard matches the resolved handler, not the URL, and every shipped `app*.yaml` carries it (`test_every_deployment_guards_the_token_endpoint`). |
| 6 | 10/10 | The device's heartbeat is refused with one pinned text, `bridge/tests/fixtures/heartbeat_refusal.txt`, for a disabled account, a removed membership and a revoked device. No other heartbeat 401 uses that text (`test_no_other_heartbeat_refusal_reads_as_lost_authority`). |
| 6 | 10/10 | That refusal ends every WebRTC connection on the bridge, whatever the page does, and refuses offers until a heartbeat is accepted (`a_device_the_api_refuses_ends_the_peer_it_already_has` in `bridge/tests/rtc_peer.rs`). An offer or ICE restart already waiting connects nothing (`bridge/src/rtc/unauthorized_tests.rs`). The bridge keeps asking while it holds a connection, without the relay (`a_bridge_holding_a_peer_beats_without_the_relay`). |
| 7 | 10/10 | Without an accepted heartbeat, connections last at most an hour, timed from the first one not accepted, across replaced heartbeats and `Retry-After` (`an_outage_is_timed_across_replaced_beats`, `an_outage_ends_every_peer_only_once_the_limit_is_up`). A shorter outage, or any other 401, ends nothing (`only_the_pinned_refusal_withdraws_the_devices_authority`). |

Out of scope: a disabled administrator's access to `/admin`, tracked separately.

## Shared connector (#1005)

Row 4 uses the platform SHA-256 compiled into the running bridge. Its trust
comes from that bridge. The installer always checks the tarball checksum
but skips Sigstore without cosign. The updater always checks the signature.
Rechecking a signed manifest can detect a misbuilt pin. A compromised bridge
could bypass that check. Keep the signed entries for older bridges and check
both official Linux downloads against the compiled file on pin changes.

**Row 4 retains 10/10 and the offline score remains 100/100.** On Linux
x86_64, implementation `5e33f9416` with base `02da99bbe` passed both commands
in `bridge/` (exit 0). `cargo test --locked --lib -- hosted connector update::`
passed 209 tests with pinned cosign enabled for the updater tests. The three
ignored cases are two child fixtures exercised by their parent tests and B2.
`cargo test --locked --test dev_updates --test dev_channel` passed 33 tests.

The connector tests require exactly one valid entry per supported Linux architecture at
`VERSION`, allow only the official Cloudflare URL on first install, and
reuse the same inode offline across bridge upgrades. They exercise a failed
download, a wrong replacement digest, successful atomic repair, link count,
permissions, a symlink, and valid and invalid overrides. Session tests check
that unsafe directories and bad overrides fail before child launch and
that the supervisor receives the failed step. A failed repair leaves the
tunnel down for the normal retry. B2 also passed separately (exit 0) in a
loopback-only network namespace with the verified amd64 binary. REST, SSE,
WebSocket and exact-host checks passed. The monitor closed the transport
4.5 ms after the edge push and the replacement received zero connections.

Both official 2026.11.2 downloads passed `sha256sum -c` against
`bridge/cloudflared.SHA256SUMS` in a temporary directory (exit 0). Download
`cloudflared-linux-<arch>` from the exact Cloudflare GitHub release over
HTTPS and save each under the versioned name in the checksum file.

| Linux | Bytes | SHA-256 |
| --- | ---: | --- |
| amd64 | 40,334,417 | `56f13335143ec0e22772963290683a84a04114a35ec64cbc794a4d39ff9bb8cf` |
| arm64 | 37,820,665 | `04a7b7f08bce85d56b26ffe1fdbfbb21a074495a363d16f0783c40e25b5c5281` |
