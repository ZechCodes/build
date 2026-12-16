# Webhook security checklist

**Status:** verified (14/14 controls), with the open risks listed below

**Scope:** the integrated webhook path (#1511): hosted intake and queue
(`skriftapp/buildapp/webhook_*`), the device socket, the bridge's inbox,
runner and pinned scripts (`bridge/src/webhook_*`), and the SPA's webhook
settings. The contract is in `skriftapp/WEBHOOK_DEVICE_CONTRACT.md` and
[Webhook Socket Protocol](<Webhook Socket Protocol.md>); the lifecycle is in
ARCHITECTURE.md, "Webhook delivery". Verified for #1521 on `dev` at
`7a9b096d6` plus that task's tests. Nothing was rolled out.

**Changed by #32:** control 11 and the section "Fingerprint key" (formerly
"Rollout prerequisite") were reworded. They used to require a dedicated,
file-mounted fingerprint key. The app now makes and keeps the key itself.
Control 11 now states which conditions stop queue work and which do not; it
no longer says that every lost or altered row does. Whether control 11
still counts toward 14/14 on that wording is for the review of #35 to
confirm, and #32 merges only on that confirmation; until then read control
11 as pending. What the change costs is listed under "Fingerprint key".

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
| 11 | **Duplicate sender keys.** Same key and body is a duplicate on any replica sharing the fingerprint key. Same key with another body conflicts. Keys are scoped per hook. Calls without a key are never deduplicated. A replica with another key would store a retry twice, so there is one key: the app makes it on first use, keeps it wrapped under the app secret in its own database, and every replica and restart reads that row. **These stop the work that needs the queue** (intake, listing hooks, registering a hook and call history answer 503, a new delivery socket closes 1013, no key is made; rotating or deleting a hook's credential and the recipient-key routes use no queue and keep working): a marker without a wrap or a wrap without its marker; a wrap made under a configured app secret that fails authentication, is malformed or opens to another key than its sibling; an app secret that made none of the stored wraps; both rows gone while the queue still holds a call or the running process has already opened a key, unless the original key file is mounted (a process that has opened no key imports a valid mounted file as it is and cannot check that it is the original; one that has opened a key imports only that key); for a process that is already running, a stored key other than the one it opened; a rotation that would displace a newer wrap; and, on the replica that sees it, a mounted key file that is invalid, oversized or differs from the stored key (that refusal says what the rows record and never which key to keep). **These do not:** both rows absent is first use, and gets a new key, when the process has opened no key, the queue holds no call and no key file is mounted; a wrap that no configured app secret made is not checked, so losing or altering it leaves the key usable; a process that has just started has no earlier key to compare, so it accepts any complete, consistent marker and wraps that pass the checks above, even ones that belong to another receipt history (a restart cannot verify history; a process already running refuses a different pair); a delivery socket that is already connected keeps its queue until it reconnects. **During a rotation of the app secret** a replica needs no webhook call to give `SECRET_KEY` its wrap: while the rotation secret is set it checks the stored key at startup and every minute after, writes the wrap when a key is stored, and logs each time that none is; the previous secret is removed only on that logged result, never on silence. What each of these costs is under "Fingerprint key". (Reworded by #32; it read "so the key is one stable file".) | `test_webhook_queue.py::test_same_sender_key_with_a_different_body_conflicts`, `::test_sender_keys_are_scoped_per_hook`, `::test_calls_without_a_sender_key_are_never_deduplicated`; `test_webhook_recovery.py` † (2 tests; control: dedupe disabled). #32: `test_webhook_fingerprint_key.py::test_two_replicas_starting_together_end_with_the_one_committed_key`, `::test_a_damaged_store_closes_and_never_makes_a_second_key`, `::test_a_rival_committing_between_a_replicas_reads_is_not_a_missing_marker`, `::test_a_running_replica_whose_key_rows_vanish_makes_no_second_key`, `::test_a_running_replica_refuses_a_key_put_in_place_of_its_own`, `::test_a_used_queue_without_its_key_rows_gets_no_new_key`, `::test_a_used_queue_adopts_the_original_key_when_it_is_mounted`, `::test_an_app_secret_unlike_the_restored_rows_fails_closed_and_makes_no_key`, `::test_a_mounted_key_that_differs_from_the_stored_key_stops_and_picks_neither`, `::test_a_differing_mount_is_told_what_the_rows_record_and_never_which_key_matches`, `::test_a_mount_refused_as_different_is_never_adopted_when_the_key_rows_are_lost`, `::test_a_restart_accepts_the_key_the_database_now_holds`, `::test_replicas_rotating_to_different_secrets_never_evict_each_other`, `::test_a_key_first_made_during_a_rotation_opens_for_both_replicas_and_after_a_rollback`, `::test_the_wrap_of_an_abandoned_secret_that_is_lost_goes_only_by_hand_and_the_key_stays`; `test_webhook_device_controller.py::test_a_lost_key_refuses_hook_management_and_is_never_replaced`, `::test_a_lost_key_leaves_credential_rotation_and_deletion_working`; `test_webhook_key_migration.py::test_downgrade_refuses_to_drop_the_key_of_a_queue_that_still_holds_calls`; `test_webhook_intake.py::test_first_use_needs_no_mounted_key_and_every_replica_agrees`, `::test_a_lost_key_closes_intake_only_and_is_never_replaced`; `test_webhook_queue_provider.py::test_a_key_an_old_replica_makes_after_a_rotating_replica_started_is_wrapped_with_no_call`, `::test_each_check_during_a_rotation_says_that_no_key_is_stored_and_makes_none`, `::test_with_one_app_secret_an_empty_store_is_not_mentioned`; `test_webhook_socket_controller.py::test_startup_during_a_rotation_keeps_checking_the_key_and_shutdown_stops_it`, `::test_startup_with_one_app_secret_schedules_no_key_check`; `test_webhook_fingerprint_key_postgres.py` (opt-in, run for #32; controls: the rotation check not scheduled, scheduled with one app secret, run once only, silent when no key is stored, heard with one app secret, or made to generate a key; a lost race not read back, a missing wrap or marker not refused, the queue's use not read, the remembered key not compared, a newer wrap displaced, a first key wrapped under `SECRET_KEY` alone, the stored key not remembered before the mount is compared, times compared at different precisions) |
| 12 | **Invalid scripts.** A missing pin, empty or invalid output, a nonzero exit and a timeout each settle `script_failed` with their code. On an unsupported platform no script runs and nothing registers, yet existing hooks stay manageable. | `webhook_end_to_end.rs::a_script_with_no_output_fails_script_output_invalid`, `::a_pinned_script_missing_from_the_store_fails_script_setup_failed`, `::a_call_on_an_unsupported_runner_fails_script_setup_failed_without_a_process` †; `webhook_controls/tests.rs::an_unsupported_platform_keeps_existing_hooks_manageable_and_registers_nothing` † |
| 13 | **Cancellation.** Delete cancels pending and stored calls, purges envelopes and refuses new ones; a receipt after cancellation is refused; expiry and cancellation never overwrite a final outcome. | `test_webhook_queue.py::test_deletion_cancels_open_calls_and_refuses_new_ones`, `::test_a_stored_receipt_after_cancellation_is_refused`, `::test_expiry_and_cancellation_never_overwrite_a_final_outcome` |
| 14 | **Project and device isolation.** Another device's hook is not found; an envelope for another device fails to open; a run moved to another project is refused; settings keep device and project scopes apart. | `test_webhook_history.py::test_another_devices_hook_is_not_found`; `webhook_crypto/tests.rs::an_envelope_for_another_device_is_wrong_device`; `webhook_end_to_end.rs::a_run_moved_to_another_project_is_refused_target_mismatch`; `spa/test/browser/webhookSettings.test.js` "keeps device and project scopes apart" |

## Tested platform matrix

| Platform | Scripts | Evidence |
| --- | --- | --- |
| Linux x86_64 | run, confined (seccomp, no-new-privileges, CPU/file/open-file limits, parent-death signal) | CI and this task |
| Linux aarch64 | run; the seccomp filter is compiled in | never run in a test |
| macOS and others | refused before any endpoint or secret | the unsupported-platform tests above; macOS CI runs `cargo check` only |

## Fingerprint key

Reworded by #32. Before it, this section was "Rollout prerequisite" and
required `WEBHOOK_FINGERPRINT_KEY_FILE` to name a dedicated, file-mounted
secret, provisioned by an operator.

The hosted app owns the key (`webhook_fingerprint_key.py`). There is no
rollout step.

- **First use.** Empty key tables alone are not first use. The app generates
  32 random bytes, and commits them with an "initialised" marker in one
  transaction, only when all three hold: this process has opened no key, the
  queue holds no call, and no key file is mounted. Unique constraints settle
  replicas that start together: one commit wins and the others read its row.
  The marker, the wraps and whether the queue holds a call are read in one
  statement, so a commit between two reads cannot look like a missing row.
- **Stored wrapped.** AES-256-GCM under a key derived from the app secret
  (`SECRET_KEY`) by HKDF-SHA-256 with a versioned label, a random nonce per
  wrap, and the build channel, queue, key id and wrap version as
  authenticated data.
- **Never a second key while the first is in use.** The calls the queue
  holds carry fingerprints made under its key, and they are purged 30 days
  after they close, so a queue that holds a call has a key some retry can
  still match. While it does, missing key rows are a lost key, never first
  use: the app refuses until the rows are restored or the original key file
  is mounted. A running process also remembers the stored key from the
  moment it opens it, whether or not it went on to serve with it: if the
  rows vanish it makes no other and imports no other file, and if another
  key's rows take their place it refuses them. A process that has just
  started remembers nothing; see cost 10.
- **What stops queue work.** Each case in control 11's first list closes
  the routes that need the queue (intake, listing hooks, registering a hook
  and call history) with 503 and a new delivery socket with 1013, and logs
  at error level which case it is. So does any failure to build the queue
  that nobody foresaw: it is logged at error level by its type only.
  Rotating or deleting a hook's credential and the recipient-key routes use
  the lifecycle and key services, not the queue, and keep working.
- **What recovers without a restart, and what does not.** The rows and the
  mount are read on every call, so a restored row or a corrected mount takes
  effect on the next request. Missing rows are also recovered by mounting
  the original key: the app imports it. The app secrets are read once, when
  the app builds its key store, so a corrected `SECRET_KEY` or
  `WEBHOOK_ROTATION_SECRET_KEY` takes effect only when the app restarts. A
  running process whose key was *replaced* keeps refusing until the rows it
  started with are back or the process restarts.
- **The earlier mounted file (#22).** A valid key at
  `WEBHOOK_FINGERPRINT_KEY_FILE` is imported unchanged when no key is
  stored, at startup or on first use; afterwards the mount is optional. A
  process keeps a valid key it has read from the mount, so a file that goes
  away before the import is still imported. A file that is present but
  invalid or larger than a key file, and one that differs from the stored
  key, close webhook work on the replica that sees them. Neither key is
  picked silently. The refusal says what the rows record: that the stored
  key was imported from a file mounted here, that the queue holds no call,
  or whether the oldest held call's time is before, in the same millisecond
  as, or not before the time the stored key was made. The two times are
  compared at the millisecond a call's time is kept to. They are readings
  of replica clocks and a fingerprint cannot be checked against a key, so
  the refusal never says which key to keep; it ends by saying to keep the
  file and the rows until that is decided. A process that has seen the two
  differ never imports the mounted key afterwards.
- **Rotation.** The app secret rotates under the same key; see "Rotating
  SECRET_KEY" in `deploy/k8s/dev/README.md`. A key first made or first
  imported while both secrets are set is committed with a wrap under each,
  `SECRET_KEY`'s the newer, so both sides of that rollout open it and so
  does a rollback to the previous secret alone. Once a key exists only
  `SECRET_KEY` is given a wrap. A rotation that would displace a wrap newer
  than the one it began from is refused before anything is written. A
  replica that has the rotation secret checks the stored key at startup and
  every minute after, without a webhook call: it writes `SECRET_KEY`'s wrap
  when a key is stored and logs that none is stored when the tables are
  empty. The check never generates a key. So a key that a replica still on the
  old secret made during the rollout has its second wrap within a minute,
  and the previous secret is removed only after every replica has logged
  `ready`, or after a replica has twice logged that no key is stored once
  the last replica on the old secret has stopped. With one app secret
  nothing is scheduled: startup reads the key once and makes none.
- **Logs and formatting.** Logs name what happened and the wrap versions
  present. The key, a wrapping key, an app secret, a stored value and the
  mount's path appear in no log line, error or `repr`. The intake, device
  and socket handlers log the reviewed refusal text and, for any other
  failure, its type alone.

What this design costs, compared with a dedicated mounted file. Items 1 to 5
are the ones to weigh. Items 8 and 9 are the two states that need a person;
first use, a restart, a scale-out and an orderly rotation need none. Item 10
is what a restart cannot check.

1. **Who can recover the key, and for how long.** Anything holding both the
   app secret and database access can unwrap it: the app and the migration
   Job, and so anyone who can read the `build-app` Secret (it holds
   `SECRET_KEY` and `DATABASE_URL`) and reach the database. With the key,
   that holder can tell which stored calls to one hook are retries of one
   another, and can check a guessed body against a stored row's
   `content_mac`. It cannot read a payload: payloads stay sealed to the
   device. A reader of the database alone, or of a backup alone, can do
   neither.
   - **Rotating the app secret does not revoke access to the fingerprint
     key.** The key itself never changes. The previous secret still opens
     its wrap until the rotation after it removes that wrap.
   - **An older backup with its matching secret recovers the same key still
     in use.** That holds for as long as the backup is kept, even after the
     live wrap is gone. Access ends only when every backup holding a wrap
     under a leaked secret is destroyed.
2. **"Environment" binding means build channel.** The wrap is bound to the
   build channel, the queue name, the key id and the wrap version. Two
   installations that share a channel and an app secret are not separated: a
   key row copied from one opens in the other.
3. **The marker lives in the same database as the key.** The app has
   nowhere else durable. Key rows that are gone are told from first use only
   by evidence the app has: a call the queue holds, or a key this process
   has opened. A freshly started process over a queue that holds no call has
   neither, so a fresh database, a restore to a snapshot from before first
   use, or a database writer who deletes the key rows and every call, gets a
   new key.
   - **A cold replica cannot see another replica's file (#22).** A replica
     that starts with empty key tables, a queue that holds no call and no
     file it can see cannot know that another replica has the old key file.
     If it gets there first it generates a key, and the replica with the
     file then stops with "differ" instead of importing. No held call is
     affected, because the queue held none. Where the queue does hold calls,
     the replica without the file refuses and waits for one that has it.
4. **What a new key loses.** Retries of calls received under the old key,
   arriving inside their 30-day window, are stored and delivered a second
   time. Outstanding history cursors stop working, so a device paging
   through history starts again from the first page.
5. **A restore loses what came after the backup.** Restoring a database
   brings the same key back, but retry records created after the backup are
   gone, so those calls can be delivered twice. Hook changes and call
   history after the backup are lost with them.
6. **Rotation needs the previous secret once.** It is supplied as
   `WEBHOOK_ROTATION_SECRET_KEY` for one rollout. Replicas configured with
   different new secrets at once do not overwrite each other: the later one
   is refused and its webhook work stays closed until the settings agree.
   The previous secret may be removed only on what the log shows after the
   last replica on the old secret has stopped: `ready` from every replica,
   or two `none stored at a rotation check` lines from one. That can mean
   waiting up to two minutes. Removing it sooner can leave a key that a
   replica on the old secret made without a wrap under the new one: webhook
   work then answers 503 until the previous secret is supplied again; the
   key is not lost and no second key is made. While the rotation secret
   stays set, each replica reads the key tables once a minute. On a
   deployment that has never made a key it logs one line a minute, and a
   replica whose check is refused logs that refusal once a minute until the
   cause is fixed.
7. **Downgrade.** Downgrading migration `c3a9f1e47b62` refuses to run while
   the key tables hold a row and the queue holds a call, because dropping
   the key would orphan those fingerprints. Once the queue holds no call the
   downgrade is permitted and drops the initialised key; the next first use
   makes another, and outstanding history cursors stop working.
8. **A mounted key that differs from the stored key needs a person to
   choose.**
   - *What the operator sees.* Work that needs the queue answers 503 (a new
     delivery socket closes with 1013) on every replica that sees the file.
     The error log says `differ; neither is chosen`, then what the rows
     record, and ends `Keep the mounted file and the stored rows as they are
     until it is decided which key to keep`. It never says which key that
     is: no stored time shows which key a call was fingerprinted under.
   - *What they must do.* Keep both keys, and decide from records the app
     does not hold (when the Secret was created or changed, which backups
     hold which key rows, what was deployed when). If that does not settle
     it, webhook work stays closed and nothing is deleted. Once decided:
     stop every replica and pause rollouts, check the rows are still the
     ones noted, then either take the mount out and start the app (the
     stored key is kept) or delete the rows in both key tables and start the
     app with the mount (the file is imported). Retries of the calls
     received under the key that was not kept can be delivered a second
     time. The steps are in `deploy/k8s/dev/README.md`.
   - *What triggers it.* The optional #22 key file is mounted and holds a
     different key from the stored one. That needs the Secret changed after
     its key was imported, key rows restored or changed apart from the calls
     beside them, or the cold-replica order in cost 3. A restart, a rotation
     and more replicas that see the same file do not cause it.
9. **An abandoned rotation whose new secret is lost needs one row deleted
   by hand.**
   - *What the operator sees.* A rollout that sets another new `SECRET_KEY`
     answers 503 for work that needs the queue, and the error log says `this
     rotation cannot make one` and names the wrap that is in the way: `wrap
     version N is newer`. Replicas still running the old `SECRET_KEY` keep
     working.
   - *What they must do.* Nothing by hand while the abandoned secret is
     still held: set it as `WEBHOOK_ROTATION_SECRET_KEY` and rotate on, or
     set `SECRET_KEY` back. Only when that secret is gone for good, in this
     order: verify that a held secret opens the wrap being kept (a running
     replica's `ready` line says so), stop every replica and pause rollouts,
     check that the table still holds exactly the two versions the refusal
     named, delete the one row of `hosted_webhook_key_wraps` whose `version`
     is that N, and start the app. The app never deletes it.
   - *What triggers it.* A rotation whose new secret wrote its wrap, was
     rolled back to the old secret, and was followed by a rotation to a
     different new secret after the first new secret was thrown away. A
     rollback alone does not need this, and neither does a rotation that
     completes; keeping the abandoned secret until a later rotation has
     completed avoids it. A key first made while
     `WEBHOOK_ROTATION_SECRET_KEY` held a secret other than the one being
     rotated away from leaves the same rows.
10. **A restart cannot verify history.** A process that has just started has
    no earlier key to compare with. It accepts any complete, consistent
    marker and wraps that its app secret opens (every wrap a configured
    secret made must open, all to one key, and a mounted key must agree),
    and, when no rows are stored, a valid mounted key. It accepts them even
    when they belong to a different receipt history from the calls the
    queue holds: rows restored from another backup, or rows replaced by
    someone who holds the app secret and can write to the database. Only a
    process that was already running refuses a different pair, and it stops
    refusing when it restarts. After such a change, retries of the held
    calls can be delivered a second time. Nothing is logged as wrong,
    because the new process sees nothing wrong.

## Open risks

1. **Label rules differ.** Hosted labels must be `str.isprintable()`. The
   bridge refuses only `char::is_control`, so a bidi or zero-width format
   character (U+202E, U+200B) passes the bridge and fails hosted
   (`bridge/src/store/webhook_hooks/rows.rs`,
   `bridge/src/webhook_settings.rs`). Settings render labels as escaped
   text; no handler text is shown. Reported on #1511.
2. **Unavailable fingerprint key.** Intake and device HTTP routes answer
   503. Since #32 the delivery socket closes with 1013 after the device
   authenticates, where it used to raise. A socket that is already connected
   keeps the queue it was given until it reconnects: it goes on delivering
   stored calls and taking receipts while new calls are refused. The
   scheduled sweep keeps running with the database alone. A mounted file
   that is invalid or differs normally stops only the replicas that see it,
   so a deployment can be partly closed.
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
   `content_mac`. Since #32 that is whoever holds the app secret and
   database access, or an old app secret and a backup from its time (see
   "Fingerprint key", cost 1).
7. **Not run here:** the PostgreSQL race and advisory-lock cases (they need
   a disposable loopback database), and Linux aarch64. The fingerprint
   key's own PostgreSQL cases were run for #32.

## Final gate evidence

Recorded on #1511 with #1521's result.
