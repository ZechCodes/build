# Transcription security checklist

## #557 Build's own transcription engine

Scope: downloading, installing, running and removing the built-in transcriber,
`bridge/src/transcription/builtin/`. It covers Build's side of it, not an audit
of sherpa-onnx, ONNX Runtime or the Moonshine model.

| Control | Evidence |
| --- | --- |
| Files come only from fixed HTTPS addresses in Build's source, and a caller can name only the release it was shown. | `every_bridge_target_has_a_release_pinned_over_https`, `plain_http_is_refused`, `the_transcription_engine_is_the_3_73_capability_addition` (the install takes one parameter, `release`), `installs_what_was_confirmed_and_removes_it`. |
| Every download's size and SHA-256 are compiled in and checked before anything is unpacked or run. A mismatch is thrown away and named as a changed download. | `exactly_the_pinned_file_is_kept`, `another_file_a_longer_or_shorter_one_and_none_have_changed`, `a_changed_download_installs_nothing_and_runs_nothing`. |
| Only the program and its library leave the archive. Links, wrong sizes and paths that climb out are refused or ignored. | `only_the_named_files_are_written`, `entries_that_climb_out_are_never_written`, `a_link_a_wrong_size_a_missing_file_and_a_broken_archive_are_refused`. |
| The install is staged in a private folder and renamed into Build's state folder whole. A failed, cancelled or killed install leaves nothing behind. | `a_finished_install_transcribes_and_leaves_nothing_else`, `one_install_at_a_time_and_a_dropped_one_leaves_nothing`, `removing_deletes_the_engine_and_tidying_what_a_crash_left`, `a_running_install_is_joined_kept_from_removal_and_cancelled_cleanly`. |
| An engine that does not work on the machine is removed, with the reason. | `an_engine_that_fails_or_mishears_the_clip_is_removed_with_the_reason`. |
| The engine is a separate low-priority process with a short environment and no port. It is started for one recording and killed with its process group at the end, at the limit and on cancel. | `the_engine_gets_its_model_and_a_low_priority`; it runs through `transcription/process.rs`, whose own tests cover limits and cancelling. |
| Audio is written only to a private temporary folder that is deleted on every path. Neither audio nor text is logged. | `a_recording_is_the_owners_alone_and_goes_with_its_folder`, `opening_removes_what_a_killed_bridge_left`. |
| Text is never dropped silently: a piece with speech and no text, or one that repeats itself, fails the whole recording. | `one_silent_answer_to_speech_fails_the_whole_recording`, `a_piece_that_repeats_itself_fails_the_whole_recording`, `speech_without_a_pause_is_cut_and_loses_nothing`. |
| Installing, cancelling and removing need the `bridge:write` scope, and no MCP tool reaches them. | They are in `WRITE_METHODS`; `read_only_grant_can_read_but_cannot_dispatch_a_mutation` covers every write route. |
| Addresses and names from the bridge are escaped in Settings, and nothing is downloaded before its size, memory use and language are shown. | `spa/test/transcriptionEngine.test.js`. |

The upstream releases can be replaced. A replaced file no longer matches its
digest, so it is refused until Build pins the new one.
