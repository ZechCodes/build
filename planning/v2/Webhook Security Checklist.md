# Webhook security checklist

**Status:** verified (14/14 controls), with the open risks listed below

**Scope:** the integrated webhook path (#1511): hosted intake and queue
(`skriftapp/buildapp/webhook_*`), the device socket, the bridge's inbox,
runner and pinned scripts (`bridge/src/webhook_*`), and the SPA's webhook
settings. The contract is in `skriftapp/WEBHOOK_DEVICE_CONTRACT.md` and
[Webhook Socket Protocol](<Webhook Socket Protocol.md>); the lifecycle is in
ARCHITECTURE.md, "Webhook delivery". Verified for #1521 on `dev` at
`7a9b096d6` plus that task's tests. Nothing was rolled out.

## Delivery contract under test

- **202:** the hosted queue committed the sealed call.
- **`stored`:** the device committed the call locally; the hosted envelope is
  purged in the same transaction.
- **Delivered:** the script succeeded and its message to the agent is
  durable.
- **The seven-day limit** applies only to calls still waiting for the
  device's receipt.
- **Settings** show receipt, delivery, refusal, cancellation and expiry
  apart.

## Controls

Every row names its tests. Rows marked † are new in #1521 and were
seen failing under a negative control (each control was mutated on a copy
and restored).

| # | Control | Evidence |
| --- | --- | --- |
| 1 | **Plaintext stays out of hosted storage.** Calls are sealed to the device's recipient key before commit; a stored call keeps no envelope; history keeps status and code only. | `test_webhook_intake.py::test_an_accepted_call_is_sealed_to_the_device_and_acknowledged_after_commit`; `test_webhook_recovery.py` † (rows are `("stored", False)` after a receipt) |
| 2 | **Plaintext stays out of logs.** Hosted logs carry fixed messages, refusal codes and error types. Bridge logs carry no body, signature or script output. | Code read of every `logger.` call in `skriftapp/buildapp/webhook_*.py`; `webhook_end_to_end.rs::bridge_logs_carry_no_webhook_payload` † (re-executes itself with output captured; control: runner logs the body) |
| 3 | **Plaintext stays out of history and settings.** Settings never paint or cache handler text, script path, output, body or headers, even when a reply carries them. Labels are escaped text. | `spa/test/browser/webhookSettingsPrivacy.test.js` † (Chromium; controls: an unescaped label paints an `img`; a model passing `stdout` through paints it) |
| 4 | **Plaintext stays out of notifications.** A webhook post fires no push itself (`thread_post_from_webhook`). An agent's later push is sealed end to end. | Code read; [Push Content Security Checklist](<Push Content Security Checklist.md>) |
| 5 | **Secret rollover.** The old secret works for the overlap window and stops after it; an immediate rotation stops it now; a retry under the new secret is still a duplicate. | `test_webhook_intake.py::test_an_overlapping_credential_expires_at_the_end_of_its_window`, `::test_a_rotated_credential_stops_and_the_new_one_works`; `test_webhook_recovery.py::test_a_sender_retry_through_another_replica_after_rotation_is_a_duplicate` † |
| 6 | **Key rotation during a week offline.** Calls sealed to the old and new device keys are both recovered and opened just inside seven days and stay stored past them. The bridge keeps a retired key until its last call settles. | `test_webhook_recovery.py::test_a_device_offline_for_a_week_of_key_and_secret_rotations_gets_every_call` † (control: recovery reports the wrong key version); `webhook_runner/tests/keys.rs::a_call_stored_before_the_prune_keeps_its_retired_key_past_the_cutoff` |
| 7 | **Expiry boundaries.** A receipt 1 ms inside seven days is kept for good. After seven days the sweep expires the call and a late receipt is refused. | `test_webhook_recovery.py::test_a_receipt_just_inside_the_boundary_is_kept_past_it` †, `::test_a_receipt_after_the_seven_day_boundary_settles_as_expired` † (control: a late receipt allowed past expiry) |
| 8 | **Missed wakeups.** Wakes are hints: a failed wake keeps the 202, and the periodic pass delivers what a lost wake missed, across replicas. | `test_webhook_socket_session.py::test_a_missed_wake_is_covered_by_the_periodic_pass`; `test_webhook_intake.py::test_a_failing_wake_still_returns_the_committed_receipt`; `test_webhook_socket_wakeups.py::test_a_call_committed_on_one_replica_wakes_another` |
| 9 | **Server failover.** A bridge that drops mid-call is served by another replica. Two sockets for one device store a call once. A receipt the store could not commit is never acknowledged, so the bridge resends. | `test_webhook_recovery.py` † (3 tests; control: acknowledge on a storage error) |
| 10 | **Crash recovery before and after the ack.** A bridge dying mid-script reruns the script once and posts one message. A crash between settle and post posts once. A lost post reply is reconciled, never reposted. A killed unit leaves no background child. | `webhook_end_to_end.rs::a_bridge_that_dies_mid_script_reruns_it_once_and_posts_one_message` † (control: no attempt fence); `webhook_inbox/tests.rs::a_restart_between_settle_and_post_posts_once`; `webhook_runner/tests/runner.rs::a_post_whose_reply_was_lost_is_reconciled_after_restart_never_reposted`; `bridge/tests/webhook_unit_kill.rs` † (`--ignored`; control: `KillMode=process`) |
| 11 | **Duplicate sender keys.** Same key and body is a duplicate on any replica sharing the fingerprint key. Same key with another body conflicts. Keys are scoped per hook. Calls without a key are never deduplicated. A replica with another key would store a retry twice, so the key is one stable file. | `test_webhook_queue.py::test_same_sender_key_with_a_different_body_conflicts`, `::test_sender_keys_are_scoped_per_hook`, `::test_calls_without_a_sender_key_are_never_deduplicated`; `test_webhook_recovery.py` † (2 tests; control: dedupe disabled) |
| 12 | **Invalid scripts.** A missing pin, empty or invalid output, a nonzero exit and a timeout each settle `script_failed` with their code. On an unsupported platform no script runs and nothing registers, yet existing hooks stay manageable. | `webhook_end_to_end.rs::a_script_with_no_output_fails_script_output_invalid`, `::a_pinned_script_missing_from_the_store_fails_script_setup_failed`, `::a_call_on_an_unsupported_runner_fails_script_setup_failed_without_a_process` †; `webhook_controls/tests.rs::an_unsupported_platform_keeps_existing_hooks_manageable_and_registers_nothing` † |
| 13 | **Cancellation.** Delete cancels pending and stored calls, purges envelopes and refuses new ones; a receipt after cancellation is refused; expiry and cancellation never overwrite a final outcome. | `test_webhook_queue.py::test_deletion_cancels_open_calls_and_refuses_new_ones`, `::test_a_stored_receipt_after_cancellation_is_refused`, `::test_expiry_and_cancellation_never_overwrite_a_final_outcome` |
| 14 | **Project and device isolation.** Another device's hook is not found; an envelope for another device fails to open; a run moved to another project is refused; settings keep device and project scopes apart. | `test_webhook_history.py::test_another_devices_hook_is_not_found`; `webhook_crypto/tests.rs::an_envelope_for_another_device_is_wrong_device`; `webhook_end_to_end.rs::a_run_moved_to_another_project_is_refused_target_mismatch`; `spa/test/browser/webhookSettings.test.js` "keeps device and project scopes apart" |

## Tested platform matrix

| Platform | Scripts | Evidence |
| --- | --- | --- |
| Linux x86_64 | run, confined (seccomp, no-new-privileges, CPU/file/open-file limits, parent-death signal) | CI and this task |
| Linux aarch64 | run; the seccomp filter is compiled in | never run in a test |
| macOS and others | refused before any endpoint or secret | the unsupported-platform tests above; macOS CI runs `cargo check` only |

## Rollout prerequisite

`WEBHOOK_FINGERPRINT_KEY_FILE` must name a dedicated, file-mounted secret
holding a base64-encoded 32-byte key. The same key must be used on every
replica and across restarts, and it is independent of hook credentials.
Configuration, backup and recovery are in ARCHITECTURE.md ("The hosted
queue"). Provisioning it is a rollout step, outside #1521.

## Open risks

1. **Label rules differ.** Hosted labels must be `str.isprintable()`. The
   bridge refuses only `char::is_control`, so a bidi or zero-width format
   character (U+202E, U+200B) passes the bridge and fails hosted
   (`bridge/src/store/webhook_hooks/rows.rs`,
   `bridge/src/webhook_settings.rs`). Settings render labels as escaped
   text; no handler text is shown. Reported on #1511.
2. **Missing fingerprint key on the socket.** Intake and device HTTP routes
   answer 503. The delivery socket raises after accept instead
   (`webhook_socket_controller.py`), and the sweep fails each round, so
   nothing expires until the key is back. Reported on #1511.
3. **Unmanaged runs.** Outside the installed unit, a script's background
   child outlives a killed bridge (`webhook_unit_kill.rs` shows it). The
   generated unit relies on systemd's default `KillMode=control-group`
   rather than stating it; pinning it is recommended on #1511.
4. **Scripts may run twice.** A crash mid-script reruns it (up to three
   attempts); only the message is at most once.
5. **No process-count limit** (`RLIMIT_NPROC`) on scripts, and no
   allowed-root policy for script paths beyond pinning.
6. **Cleartext metadata by design.** Label, project and target agent ids,
   body size and times are visible to the hosted service. Whoever holds the
   fingerprint key could confirm a guessed body against a stored row's
   `content_mac`.
7. **Not run here:** the PostgreSQL race and advisory-lock cases (they need
   a disposable loopback database), and Linux aarch64.

## Final gate evidence

Recorded on #1511 with #1521's result.
