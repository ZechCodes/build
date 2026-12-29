# Transcription security checklist

Scope: #556's transcription of recordings on the machine: the `transcription.*`
operations of wire 3.72.0, their settings and server key, the server and command
transcribers, and the composer and Settings that use them. Build's own engine
(#557) adds its own checklist.

**Scoped score: 100/100** (ten points each).

A recording that becomes text is never sent as a message, so
[Voice Messages](<Voice Messages Security Checklist.md>) and its delivery rules
are unchanged. Two things are the owner's decision, as the settings say: a server
on another machine receives the audio, and a command runs as Build's own user
with that user's access.

| # | Control | Evidence |
|---|---|---|
| 1 | Off until the owner turns it on, and choosing a transcriber takes the authority every other write needs. `start`, `configure` and `cancel` need the `bridge:write` scope, checked by `authorize_resource` (`http/runtime.rs`) as for `settings.set`; an operation no one classified is refused. | `starts_off_and_keeps_what_was_saved`, `off_takes_no_recording_and_still_runs_a_test`; the classification in `api/effects.rs`, held complete by its own tests |
| 2 | The server key is stored readable by its owner alone, never answered and never printed. A settings file that others can read, or that is a link, is not used. | `the_file_is_owner_only_and_an_unsafe_one_is_not_read`, `the_key_is_never_answered_or_printed`, `configuring_never_answers_the_key`; `transcriptionPanel.test.js`: "saves a server and its key, and keeps the key out of the page and the cache" |
| 3 | The key and audio go to the chosen address or nowhere: no redirect is followed and no proxy used. A key needs `https` or a server on the machine itself, and is dropped when the address changes to another origin. | `never_follows_a_redirect`, `sends_no_authorization_without_a_key`, `a_key_needs_https_unless_the_server_is_this_machine`, `a_key_stays_with_its_server` |
| 4 | A command runs by its full path with its arguments as given, never through a shell, and is started through `core_dump::forked_command`. It gets a short list of environment variables, so none of the bridge's secrets. | `answers_what_the_program_printed_for_arguments_no_shell_read`, `gives_the_program_none_of_the_bridges_other_variables`, `the_recording_comes_last_unless_an_argument_places_it`; the core dump guard test |
| 5 | A custom command starts a new session. Build signals its original group on exit, timeout, excess output or cancellation before reaping the leader. Linux x86-64 and arm64 also block changes of group and session. See platform limits below. | `a_command_leads_a_session_of_its_own`, `cancelling_stops_a_helper_that_attempted_setsid`, `timeout_stops_a_helper_that_attempted_setpgid`, `ends_with_the_program_and_kills_what_it_left_running`, `dropping_the_run_kills_the_whole_group`, `stops_a_program_that_prints_without_end` |
| 6 | Work is bounded: 5 MiB of audio, 64 KiB of text, a bounded server answer, 120 seconds, two jobs at once and 32 kept. The app ends a recording at 2:30. | `refuses_silence_of_no_length_and_audio_past_the_limit`, `says_why_the_server_gave_no_text`, `stops_at_the_time_limit_and_forgets_the_answer_later`, `runs_two_at_once_and_cancelling_frees_a_place`, `keeps_a_bounded_number_of_finished_jobs`; `voiceRecorder.test.js`: "ends by itself, keeps what was recorded and says what the limit was" |
| 7 | Audio on disk is brief and private: only a command needs a file, in a 0700 folder, 0600, deleted when the run ends in any way, and swept at the next start if the bridge was killed. | `a_recording_is_the_owners_alone_and_goes_with_its_folder`, `a_failed_command_leaves_no_recording`, `opening_removes_what_a_killed_bridge_left` |
| 8 | Audio, transcripts and keys are not logged or journaled. A command's error output is discarded, since it may hold a transcript, and none of the operations is one the write journal keeps. | `debug_never_prints_audio`; by inspection, the transcription code writes no log line, and `ACK_CONFIRM_METHODS` names no `transcription.*` operation |
| 9 | What comes in is checked. Audio must be exactly one format, so no transcriber parses a file a client made up. The answer must be plain text without control characters. It joins the draft as typed text and is sent only by the person. | `takes_exactly_the_one_format`, `refuses_audio_that_is_not_the_one_format`, `refuses_what_is_not_text`; `voiceMessage.test.js`: "adds the text after the draft and gives up the recording, sending nothing"; `taskComposerVoice.test.js`: "puts the text after the description and files nothing until asked, never with the recording" |
| 10 | The person is told who hears them and loses nothing. Settings names the server that receives the audio, a failure says why and keeps the recording, and a discarded recording's text is dropped. | `browser/transcription.test.js`: "chooses and sets up a transcriber for this browser"; `voiceMessage.test.js`: "keeps a recording that failed, says why, and tries it again", "drops text that arrives after the recording was discarded"; `taskComposerVoice.test.js`: "keeps a failed recording for Retry or Delete…", "asks before Cancel throws a recording away…" |
| 11 | A recording goes only to the device chosen in App settings (#673). One that is away, too old, unpaired or not set up is named and the recording kept; no other device is asked. Choosing a device turns its switch on only when it was off, only to `when_needed`, and the page says so first; if that fails the choice is not saved. The choice is kept per account in this browser and holds no key. | `chosenTranscription.test.js`, `transcriptionChoice.test.js`, `transcriptionPage.test.js`, `transcriptionTwoBrowsers.test.js`; `browser/transcription.test.js`: "keeps a recording its chosen device cannot take, and offers the sound" |

## Custom command limits (#626)

- On Linux x86-64 and arm64, the inherited [seccomp filter](https://man7.org/linux/man-pages/man2/seccomp.2.html)
  denies `setsid` and `setpgid`. If setup fails, the command does not run.
  [`no_new_privs`](https://docs.kernel.org/userspace-api/no_new_privs.html) means
  commands cannot use `sudo` or setuid helpers to gain privileges.
  See `a_required_filter_failure_stops_the_command_and_says_why` and
  `the_command_cannot_gain_privileges_on_exec`.
- GNU `timeout` can run a command that finishes before its deadline. A shell
  can start a background helper and wait for it. See
  `timeout_can_wrap_a_transcriber` and `a_shell_can_wait_for_a_background_transcriber`.
- On macOS and other Linux architectures there is no filter. A descendant
  that changes process group or session can outlive exit, cancellation or
  timeout. Build signals only the original group. The no-filter path is
  exercised on Linux by `platforms_without_a_filter_still_run_and_clean_up_the_group`.
- On any platform, work handed to a separate service is outside the group.
  The bridge does not search for or signal individual detached processes.

## Validation record

At `9757b1e50`, on `b1e7d9f68`:

- Full bridge suite on Linux: 10,826 passed, 0 failed, 79 ignored. An earlier
  run failed one secret-staging test (`stage_socket`), which this work does not
  change; its group then passed three times alone.
- Clippy on all targets, formatting, eslint and the app build: passed.
- Full app suite on Linux: 20,662 passed, 2 failed, 7 skipped. The two failures,
  `pushSealedChromium` and `terminalTransportLabelLayout`, timed out waiting on
  the browser while the machine was heavily loaded. This work changes neither,
  and both files passed when rerun alone. The only code change since is to the
  waits in `voiceMessage.test.js`, whose 20 tests pass.
- Desktop HTTP tests: 251 passed, 0 failed, 16 skipped. HTTP resource coverage,
  the generated manifest and the repository's script tests: passed.
- Semgrep on the 83 changed files and gitleaks on the branch: no findings. No
  ratchet annotation added.
- Audio: Chromium records WebM and WebKit on macOS decodes an AAC `audio/mp4`
  file, each to 16 kHz mono 16-bit WAV at the right pitch.

## Not verified

- No real speech server or command was used. Tests use a stand-in server and
  small programs, so how well a given model transcribes is untested.
- No recording was made in Safari itself. The `audio/mp4` file WebKit decoded
  was made with ffmpeg.
- Build's own engine (#557) is not part of this work.

## #557 Build's own transcription engine

Scope: downloading, installing, running and removing the built-in transcriber,
`bridge/src/transcription/builtin/`. It covers Build's side of it, not an audit
of sherpa-onnx, ONNX Runtime or the Moonshine model.

**Scoped score: 100/100** (ten points each).

| Control | Evidence |
| --- | --- |
| Files come only from fixed HTTPS addresses in Build's source, and a caller can name only the release it was shown. | `every_bridge_target_has_a_release_pinned_over_https`, `plain_http_is_refused`, `the_transcription_engine_is_the_3_73_capability_addition` (the install takes one parameter, `release`), `installs_what_was_confirmed_and_removes_it`. |
| Every download's size and SHA-256 are compiled in and checked before anything is unpacked or run. A mismatch is thrown away and named as a changed download. | `exactly_the_pinned_file_is_kept`, `another_file_a_longer_or_shorter_one_and_none_have_changed`, `a_changed_download_installs_nothing_and_runs_nothing`. |
| Only the program and its library leave the archive. Links, wrong sizes and paths that climb out are refused or ignored. | `only_the_named_files_are_written`, `entries_that_climb_out_are_never_written`, `a_link_a_wrong_size_a_missing_file_and_a_broken_archive_are_refused`. |
| The install is staged in a private folder and renamed into Build's state folder whole. A failed, cancelled or killed install leaves nothing behind. | `a_finished_install_transcribes_and_leaves_nothing_else`, `one_install_at_a_time_and_a_dropped_one_leaves_nothing`, `removing_deletes_the_engine_and_tidying_what_a_crash_left`, `a_running_install_is_joined_kept_from_removal_and_cancelled_cleanly`. |
| An engine that does not work on the machine is removed, with the reason. | `an_engine_that_fails_or_mishears_the_clip_is_removed_with_the_reason`. |
| The pinned engine runs at low priority with a short environment and no port. It uses group cleanup on exit, limits and cancellation. It runs in the foreground without detached helpers, so live previews keep the ordinary spawn path without the custom command filter. | `the_engine_gets_its_model_and_a_low_priority`; it runs through `transcription/process.rs`, whose own tests cover limits and cancelling. |
| Audio is written only to a private temporary folder that is deleted on every path. Neither audio nor text is logged. | `a_recording_is_the_owners_alone_and_goes_with_its_folder`, `opening_removes_what_a_killed_bridge_left`. |
| On both passes, words from one part cannot mask an empty or whitespace-only answer to detected speech in another. A wholly empty piece can still be retried. Unresolved detected speech or excessive repetition fails the recording. | `words_in_the_quiet_opening_cannot_hide_missed_speech`, `words_on_retry_cannot_hide_an_empty_answer_to_earlier_speech`, `speech_after_a_quiet_opening_is_heard`, `speech_the_engine_missed_is_tried_again_from_its_likely_start`, `one_silent_answer_to_speech_fails_the_whole_recording`, `a_piece_that_repeats_itself_fails_the_whole_recording`, `speech_without_a_pause_is_cut_and_loses_nothing`. |
| Installing, cancelling and removing need the `bridge:write` scope, and no MCP tool reaches them. | They are in `WRITE_METHODS`; `read_only_grant_can_read_but_cannot_dispatch_a_mutation` covers every write route. |
| Addresses and names from the bridge are escaped in Settings, and nothing is downloaded before its size, memory use and language are shown. | `spa/test/transcriptionEngine.test.js`. |

The upstream releases can be replaced. A replaced file no longer matches its
digest, so it is refused until Build pins the new one.

### Validation record

- Full bridge suite on Linux at `67ce7aeb2`: 10,862 passed, 0 failed, 80
  ignored. This run predates the per-part check in #621.
- Clippy on all targets at `813020357`, formatting, eslint and the app build:
  passed. The transcription tests passed again at `58026c55a`.
- Full app suite on Linux at `58026c55a`: 20,754 passed, 12 failed, 7 skipped.
  The 12 are in `projectsChatNavigation.test.js` and
  `railComposerStillness.test.js`, and fail the same way on `6e05fcb59` without
  this work. The composer, voice and transcription tests passed again after
  merging that base.
- Real install, transcription and removal: passed on Linux x64 and on an Apple
  silicon Mac.
- Real speech through the whole path on Linux: a 29-second public domain
  recording (LJ Speech), played as the microphone in Chromium, sent as the app's
  WAV and transcribed by the installed engine. All 77 words reached the
  composer, and nothing was sent.
- Lost words: 139 LJ Speech clips joined into 16 recordings and compressed as a
  browser would. Of 2,382 words, 43 were wrong, 19 missing and 9 added. No
  spoken passage was missing.
- Semgrep on the changed files and gitleaks on the branch: no findings.

### Not verified

- The Linux arm64 engine has not been run. Its memory figure is an estimate, and
  every install there is tested with a clip before it is kept.
- The Intel Mac engine was run only under Rosetta.
- The full bridge suite has not finished on a Mac; the transcription tests pass
  there.
- An empty part the speech detector misses can still go unnoticed, as can
  missing words within a part that returns text. The detector needs five
  100 ms slices above its recording-wide threshold. Repeated clicks or a
  loud hum can also reach that threshold and cause a false failure.

## #689 Live composer dictation

Scope covers wire 3.74.0, the live worker and the browser from microphone
press to draft. The engine, scratch files, process group and whole-recording
job retain the controls above. No new download, listener or service is added.

**Scoped score: 100/100** (ten points each).

| Control | Evidence |
| --- | --- |
| Live capture requires a text destination, all four advertised methods, the live capability and the chosen device's ready built-in transcriber. The bridge independently checks its switch and engine. | `chosenTranscription.test.js`, `transcriptionSettings.test.js`, `voiceMessage.test.js`, `live_is_only_for_an_enabled_builtin_engine` |
| All four methods require write authority. They use the existing encrypted connection. The session is bound to the exact initiating Opening, including reads and cancellation. | `every_live_call_needs_write_scope_and_skips_the_journal`, `one_opening_owns_the_audio_results_and_cancellation` |
| Audio does not enter the write journal, logs or push feed. Session audio and words have no debug output. Results stay in memory and terminal results are consumed once or expire after ten seconds. | `bridgeApiWrites.test.js`, `silence_is_a_failure_and_abandoned_answers_expire`, `process.rs` discards stderr. The worker publishes only to its own in-memory receiver. |
| Chunks must be consecutive base64 PCM16LE mono at 16 kHz. Each holds at most one second. A gap, invalid payload or overflow invalidates the session. | `bad_audio_wrong_order_and_overflow_end_the_session`, `liveAudio.test.js` |
| Eight chunks per second with burst eight, at most two seconds ahead, eight queued, 16 status polls per second, 150 seconds of samples, 64 KiB combined text, 32 live entries. | `caps_the_chunk_rate_and_recording_length`, `status_polls_are_bounded_and_do_not_extend_a_session`, `live/input.rs`, `Window::check_size` |
| Live and batch share two running slots. Closing the Opening, cancelling, dropping the service, ten seconds idle or decoding and the 180-second deadline all end recognition. Dropping a pass kills the process group and deletes its private scratch files. | `shares_the_batch_limit_and_stops_even_a_stuck_engine_on_cancel_or_idle`, `a_slow_trickle_cannot_extend_the_hard_limit`, `dropping_the_run_kills_the_whole_group` |
| Preview work is serial. Each recognition pass covers at most eight seconds. Settled words and their audio boundary advance together. | `revises_only_the_last_phrase_and_consumes_the_final_answer_once`, `no_samples_are_dropped_when_a_slow_worker_combines_chunks`, `quiet_previews_skip_recognition_but_soft_audio_is_still_finalized` |
| The browser keeps the complete recording independently of Web Audio. A stalled stream, interrupted context or lost connection falls back to the whole WAV on the original device. A failed job keeps that file for retry or discard. | `liveTranscription.test.js`, `browser/liveDictation.test.js` checks that the WAV includes audio recorded after disconnection. |
| The worklet uses one microphone lease and silent output. The client closes the audio context on completion, failure or discard, limits outstanding blocks to eight and cancels a late session after discard. | `dictationCapture.js`, `liveTranscription.test.js`, `voiceRecorder.test.js` |
| Preview words are DOM text outside the saved draft. The final result joins the current draft once, after any active composition ends. User edits, selection and send controls survive dictation. | `composerVoice.test.js`, `voiceMessage.test.js`, `browser/liveDictation.test.js` across agent chat, task chat, task page and new task form |
