# Installed CLI probe security checklist

**Status:** 100/100 (11/11 controls verified)
**Verified:** 2026-09-28; controls 5 and 11 re-verified 2026-10-09 (#434, #466)
**Scope:** the spawn paths and trust boundary added by #203 in
`bridge/src/harness/installed/`. The bridge now starts the agent CLIs on its
own, outside an agent session. Pi reports its version. Codex answers
`initialize` and `model/list`. Claude answers one stream-JSON `initialize`
frame in a read-only namespace and can report its version there as a fallback.
`probe/child.rs` bounds all child output. Verified model IDs reach the pickers
and the launch arguments after selection. Controls 1 and 5 also cover the
separate Codex shell policy check during agent launch (#623).

Every verification names a test in the crate. Unqualified names live in
`bridge/src/harness/installed/probe/tests.rs`; a name marked with its module
lives in that module's suite (`installed::tests`, `offer::tests`) or in
`bridge/src/app/tests/installed_models.rs` (`app::installed_models`). Run them
with the heavy-build gate and `cargo test --lib installed` from `bridge/`.
The Linux namespace smoke test `claude_sandbox_reads_a_fake_profile_and_can_only_write_disposable_state`
uses Bubblewrap and is opt-in. The standard tests need no working namespace.

| # | Control | Score | Verification |
|---|---|---:|---|
| 1 | Version and model discovery use fixed CLI arguments (`--version`, `app-server`, Claude stream-JSON flags). The Codex shell policy check passes the planned checkout’s trust setting as one TOML value after `--config`. Neither path uses a shell. | 10/10 | `the_version_flag_reads_the_cli_s_answer`, `codex_lists_every_model_on_every_page_and_its_version`. The shared trust setting is covered by `app::tests::harness_models::codex_argv_pre_trusts_the_worktree_it_will_run_in` and `harness::codex_app_server::tests::app_server_spec_reuses_codex_mcp_config_without_experimental_flags`. See the launch path below. |
| 2 | A probe that does not answer is cut off at a 3 s deadline, and its whole process group is killed and reaped, so nothing a wrapper started outlives it | 10/10 | `a_hanging_cli_is_killed_with_everything_it_started`, `a_codex_that_never_answers_is_cut_off` (both check the grandchild's pid is gone) |
| 3 | Stdout is bounded per line (1 MiB) and in total (4 MiB), and a child that says more is cut off by that bound rather than by the clock. Stderr drains concurrently into a 4 KiB last-line tail; failure logs include at most 512 sanitized characters | 10/10 | `a_cli_that_says_too_much_is_cut_off` (endless lines and one endless line; fails with the bounds lifted), `noisy_stderr_is_drained_and_its_last_line_is_bounded`, `partial_invalid_stderr_is_kept_without_control_characters`, `a_timed_out_probe_keeps_its_stderr_reason`, `probe::child::tests::a_timeout_leaves_time_for_a_delayed_stderr_collector`, `a_codex_startup_failure_keeps_the_last_stderr_line`, `a_codex_list_failure_or_empty_list_keeps_stderr` |
| 4 | A listed model reaches a picker only if its id has the shape a spawn accepts (`models::is_model_id`, the check `ModelChoice::validate` applies); labels are clipped and stripped of control characters; at most 200 models are kept; efforts are only those the harness itself can pass | 10/10 | `codex_keeps_only_what_could_be_a_model` (fails with the id check removed), `offer::tests::a_listed_model_keeps_the_catalog_s_words_where_it_has_them`, `harness::tests` `every_catalogued_model_validates_against_its_own_provider` |
| 5 | For discovery, Codex and Pi start in the home directory (the temporary directory if `HOME` is unset). Claude starts in a disposable `/tmp` inside its namespace. The Codex shell policy check runs in the agent’s checkout to read the settings that apply there. Both discovery and the policy check strip inherited agent markers, daemon identity and `BRIDGE_*` and `BUILD_*` variables. | 10/10 | `a_probe_runs_in_the_home_directory_as_nobody_s_agent`, `bridge_and_build_variables_are_withheld_from_probes`, `harness::identity_env_tests::a_cli_probe_loses_the_identity`. See `probe/child.rs::command` and `probe/codex_policy.rs::read` for the working directories and environment. |
| 6 | A failed or unreadable probe cannot replace a usable catalog or grant it fresh refusal authority. An explicit Claude sign-out, backend change, or a changed or unobservable account clears discovery. The curated version catalog is the fallback | 10/10 | `a_cli_that_cannot_answer_reads_as_knowing_nothing`, `a_missing_codex_reads_as_knowing_nothing`, `a_codex_that_cannot_list_still_says_its_version`, `offer::tests::an_unread_version_offers_the_whole_catalog`, `offer::tests::a_cli_that_listed_nothing_is_offered_the_whole_catalog`, `offer::tests::a_cli_that_listed_an_empty_list_is_offered_the_whole_catalog` and `a_codex_that_lists_nothing_usable_reads_as_listing_nothing` (an empty `data`, and a list none of whose ids could be a model: both fail with their filter removed), `installed::tests::what_the_installed_cli_runs_is_started`, `installed::tests::failed_model_refreshes_keep_the_last_good_list_without_announcements`, `installed::tests::a_failed_first_model_probe_still_offers_the_fallback`, `installed::tests::dropping_a_latest_ask_preserves_the_good_catalog_and_retries`, `installed::tests::a_failed_refresh_does_not_give_retained_data_a_fresh_refusal` |
| 7 | No RPC waits on a probe: a read answers from what is held, one background ask per CLI runs at a time. A session version schedules an ask and can supply Claude's curated fallback when no probe version is available. Failed or incomplete readings retry with exponential backoff from 15 s, capped at the TTL; repeated session hints honor that backoff, and a periodic sweep refreshes cached clients; executable changes invalidate freshness and dropped or panicking jobs release their claim. The one caller that waits on a probe is the spawn gate, off every RPC on the delivery thread, and only before refusing on an answer over 30 s old or from a replaced executable; it uses its own fresh answer and superseded background results cannot replace it. `agent.add` refuses on a fresh held answer alone | 10/10 | `installed::tests::a_stale_refusal_asks_the_cli_again_first` (fails with the re-read removed), `installed::tests::a_held_refusal_needs_a_fresh_answer`, `installed::tests::a_runnable_model_asks_nothing_before_it_starts`, `installed::tests::one_ask_at_a_time_per_cli`, `installed::tests::an_empty_answer_is_retried_after_a_short_backoff`, `installed::tests::persistent_probe_failures_back_off_exponentially_to_the_ttl`, `installed::tests::repeated_session_version_hints_respect_failed_probe_backoff`, `installed::tests::a_successful_probe_resets_the_retry_backoff`, `installed::tests::a_changed_executable_restarts_backoff_once_without_discarding_good_data`, `installed::tests::a_codex_version_without_a_model_list_is_retried_soon`, `installed::tests::a_periodic_refresh_recovers_an_empty_answer_without_a_catalog_read`, `installed::tests::replacing_an_executable_reasks_before_the_ttl`, `installed::tests::an_executable_symlink_retarget_reasks_even_with_the_same_mtime`, `installed::tests::a_changed_executable_does_not_give_its_old_answer_a_fresh_age`, `installed::tests::a_scheduler_that_drops_an_ask_does_not_wedge_the_cli`, `installed::tests::a_panicking_probe_releases_its_claim`, `installed::tests::an_old_background_ask_cannot_replace_a_newer_fresh_answer`, `installed::tests::a_background_ask_lands_and_is_announced`, `installed::tests::a_session_reporting_another_version_asks_again_at_once`, `installed::tests::a_session_reporting_the_held_version_asks_nothing` |
| 8 | A model the installed CLI cannot run is refused before anything is written or started, with a plain sentence, on both Claude carriers and against codex's full (hidden-included) list, by the gate on every spawn (`AgentSpawnPlan::probe_and_scaffold`) reading the `AppState`'s readings; the refused message is settled as failed, not uncertain; defaults (roles, project agent) fall back rather than fail | 10/10 | `app::installed_models::a_refused_model_never_spawns_and_says_why` (`agent.add` and a delivery respawn; fails with the spawn gate, the `agent.add` check, or the certain settlement removed, each alone), `installed::tests::a_model_newer_than_the_installed_claude_code_is_refused_on_both_carriers`, `installed::tests::a_model_codex_does_not_list_is_refused`, `offer::tests::a_listing_cli_starts_hidden_models_and_refuses_unlisted_ones`, `app::installed_models::a_role_passes_over_a_model_the_installed_cli_cannot_run`, `app::installed_models::a_project_agent_set_to_an_unrunnable_model_starts_on_the_harness_default` |
| 9 | The `models.changed` push carries nothing but its type, goes only to greeted sessions, and ends with the session | 10/10 | `app::installed_models::a_greeted_session_hears_when_an_installed_cli_changes` (fails with the subscription removed), `tests/api_contract.rs` `every_event_example_is_what_the_bridge_serialises`, `rpc.rs` close frame calls `unsubscribe_models_changed` |
| 10 | Tests need no installed CLI, account or network (every probe test runs fake scripts; the unit-test readings never probe), and the scanners are clean | 10/10 | `installed::tests::the_unit_test_readings_refuse_nothing`, `semgrep --config auto` over the changed files (0 blocking findings), `gitleaks git --log-opts=main..HEAD` (0 leaks) |
| 11 | A probe never installs a CLI: it runs with `MISE_OFFLINE=1`, so a mise wrapper runs what is installed or fails at once, rather than starting a download the 3 s deadline would kill halfway. Every probe also sets `PI_OFFLINE=1`, which Pi 0.86.1 documents as turning off its startup update check, package update check and install telemetry for `pi --version` (since #434). This is not a claim that a version flag makes no other startup request: the probes are otherwise as online as the CLI they run | 10/10 | `a_probe_tells_mise_to_stay_offline` (fails without it), `a_probe_tells_pi_to_stay_offline`; checked by hand with mise 2026.9.9 and the `~/.local/bin` wrappers (`mise use -g claude`, then exec), in an empty mise home (`MISE_DATA_DIR`, `MISE_CONFIG_DIR`, `MISE_CACHE_DIR`, `MISE_STATE_DIR` set to a scratch directory): online and killed at 3 s, the wrapper left `claude 2.1.284 (missing)` with a 17 MB partial download (the next plain run finished it, so mise recovers); offline, the wrapper and `the_installed_clis_answer` read nothing and installed nothing; with the real mise home, offline reads `2.1.280` and `0.155.1` as before |

**Total: 100/100.**

## Boundary notes

- **Codex shell policy at launch.** When a Codex launch requests access to
  secrets, `secret_profile::prepare_enabled` asks Codex for its effective
  `shell_environment_policy` before adding that access. In
  `probe/codex_policy.rs`, `read` resolves the launch executable and uses
  the same checkout and `trust_override` as the TUI and app-server launches.
  The bridge passes the checkout path inside a single serialized `projects`
  value, so spaces or quotes in it cannot add arguments. The probe
  sends `config/read` for that directory and opens no agent thread.
  Only `CODEX_HOME` and `PATH` are copied from the launch environment after
  filtering, so the probe receives neither the agent’s MCP token nor the
  secret capability. If the read fails, ordinary launch can continue without
  secret access. The fake CLI tests in `secret_profile::degraded_tests`
  cover success (`concurrent_codex_spawns_retain_every_secret_capability`)
  and fallback (`setup_failures_disable_secrets_and_allow_both_ordinary_codex_carriers_to_start`).
- **Discovery uses the installed CLI launcher on the bridge's `PATH`.**
  Claude's launcher is run through `/usr/bin/bwrap`. It reads the real profile
  through a read-only mount. Writes to the private `/tmp` disappear when the
  namespace exits. Missing or denied isolation launches no Claude process.
  `initialization_writes_one_control_frame_and_closes_the_prompt_stream` and
  `missing_or_denied_sandbox_never_launches_claude` cover those boundaries.
  On this machine those are mise wrapper scripts. A spawn runs them online and may install; a probe runs them offline
  (control 11). mise 2026.9.9 resolves `latest` to the newest *installed*
  version while any is installed (`mise use -g --dry-run claude` answers
  `2.1.280 already installed` with 2.1.284 released), so the install a probe
  could have started is the first one on a machine. Another version manager's
  wrapper is not told to stay offline.
- **Claude lists models for an observed, authenticated first-party account.**
  The probe checks the reported backend and authentication before using the
  list. The selected profile's credential metadata and Omarchy account
  selector fence in-flight results without copying credentials.
  `unauthenticated_initialization_does_not_publish_the_builtin_menu`,
  `sign_out_revokes_the_claude_alias_without_changing_a_pin`, and
  `claude_discards_a_delayed_old_account_reply_and_forgets_an_unknown_account`
  cover the fallback and revocation cases.
- **`min_cli` values are curated, not probed.** Each cites the Claude Code
  changelog entry it comes from. A wrong value can hide a model the CLI runs,
  or offer one it does not; it cannot run anything the user did not pick.
- **The harness inventory runs no probe of its own** (#434, revised after
  #466): it reads saved metadata only, and takes installed versions from these
  readings. Its controls are in `Harness Authentication Security Checklist.md`.
