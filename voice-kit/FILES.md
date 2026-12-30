# Where each file came from

The kit's code and documentation were written for Build. The table credits the shared sources used by the kit.
The packages in `locks/` are only named there; each has its own licence, and `uv` downloads them from where they are published.

"Moved" means from Build's own `scripts/voice-seven-tools` at commit `78a280619`, where the file has the same name. Its history up to there
is in Build's repository, and `git log --follow` shows it.

| File | Where it came from |
|---|---|
| `FILES.md` | written for this folder |
| `LICENSE` | Apache License 2.0 text from Build's `voice-service/LICENSE` |
| `README.md` | written for this folder, including the local audio and diagnostics boundaries |
| `SETUP.md` | written for this folder, including first-time Qwen and Dory recipes, model swaps, rollback and the pinned checker |
| `VERSION` | written for this folder |
| `installer/__init__.py` | written for this folder |
| `installer/chat.py` | written for this folder |
| `installer/checks.py` | written for this folder |
| `installer/commands.py` | written for this folder |
| `installer/deleting.py` | written for this folder |
| `installer/http.py` | written for this folder |
| `installer/logs.py` | written for this folder |
| `installer/native_check.py` | written for this folder |
| `installer/packages.py` | written for this folder |
| `installer/place.py` | written for this folder |
| `installer/registration.py` | written for this folder |
| `installer/running.py` | written for this folder |
| `installer/settings.py` | written for this folder |
| `installer/trouble.py` | written for this folder |
| `installer/unit.py` | written for this folder |
| `installer/versions.py` | written for this folder |
| `installer_stand_ins.py` | written for this folder |
| `locks/build.txt` | made for this folder from the names and checksums on pypi.org and download.pytorch.org |
| `locks/ears-cpu.txt` | made for this folder from the names and checksums on pypi.org and download.pytorch.org |
| `locks/ears.txt` | made for this folder from the names and checksums on pypi.org and download.pytorch.org |
| `locks/front.txt` | made for this folder from the names and checksums on pypi.org and download.pytorch.org |
| `locks/sizes.json` | measured for this folder |
| `locks/speech-cpu.txt` | made for this folder from the names and checksums on pypi.org and download.pytorch.org |
| `locks/speech.txt` | made for this folder from the names and checksums on pypi.org and download.pytorch.org |
| `service/as_written.py` | ported from the local spoken-numbers trial for #2101 |
| `service/build_side.py` | moved, then changed |
| `service/by_ear.py` | moved, then changed |
| `service/carry_on.py` | moved, then changed |
| `service/chat_protocol.py` | written for this folder |
| `service/chat_socket.py` | written for this folder |
| `service/chime.py` | moved, unchanged |
| `service/cut_off.py` | moved, then changed |
| `service/debug_files.py` | written for this folder using Build's voice log storage layout |
| `service/debug_filter.py` | written for this folder using Build's credential and voice log rules |
| `service/debug_log.py` | written for this folder |
| `service/distance.py` | written in Build's `scripts/voice-seven-tools` after that commit, then moved |
| `service/dory_calls.py` | moved, then changed |
| `service/dory_helpers.py` | moved, then changed |
| `service/dory_memory.py` | moved, then changed |
| `service/dory_words.py` | moved, then changed |
| `service/ears.py` | moved, then changed |
| `service/echo.py` | moved, then changed |
| `service/gaps.py` | moved, then changed |
| `service/hearing.py` | moved, then changed |
| `service/helpers.py` | moved, then changed |
| `service/jail.sh` | split out of `sandbox.sh` |
| `service/kit_helpers.py` | written for this folder |
| `service/lag.py` | moved, then changed |
| `service/line.py` | moved, then changed |
| `service/loudness.py` | split out of `near.py`, which is no longer here |
| `service/native_chat.py` | written for this folder |
| `service/native_helpers.py` | written for this folder |
| `service/native_profile.py` | written for this folder |
| `service/notes.py` | split out of `front.py` and `transcript.py`; the log with a largest size is new |
| `service/on_screen.py` | moved, then changed |
| `service/one_profile.py` | written for this folder |
| `service/plain_mode.py` | written in Build's `scripts/voice-seven-tools` after that commit, then moved |
| `service/profiles/plain.json` | written in Build's `scripts/voice-seven-tools` after that commit, then moved |
| `service/prompt_folder.py` | moved, then changed |
| `service/prompts.py` | moved, then changed |
| `service/questions.py` | moved, then changed |
| `service/raw_text.py` | moved, then changed |
| `service/remembered.py` | moved, unchanged |
| `service/sandbox.sh` | moved, then changed |
| `service/serve.py` | written for this folder |
| `service/speech.py` | moved, then changed |
| `service/stand_ins.py` | moved, then changed |
| `service/taken.py` | written for this folder |
| `service/talk.py` | split out of `front.py` |
| `service/test_as_written.py` | ported from the local spoken-numbers trial for #2101 |
| `service/test_build_side.py` | moved, then changed |
| `service/test_by_ear.py` | moved, then changed |
| `service/test_carry_on.py` | moved, then changed |
| `service/test_cut_off.py` | moved, then changed |
| `service/test_debug_log.py` | written for this folder |
| `service/test_debug_provider.py` | written for the disposable Build and kit qualification |
| `service/test_dory_helpers.py` | moved, then changed |
| `service/test_ears.py` | moved, then changed |
| `service/test_echo.py` | moved, then changed |
| `service/test_gaps.py` | moved, unchanged |
| `service/test_hearing.py` | moved, then changed |
| `service/test_helpers.py` | moved, then changed |
| `service/test_kit_helpers.py` | written for this folder |
| `service/test_lag.py` | moved, then changed |
| `service/test_line.py` | moved, then changed |
| `service/test_loudness.py` | split out of `test_near.py`, which is no longer here |
| `service/test_native_chat.py` | written for this folder |
| `service/test_on_screen.py` | moved, then changed |
| `service/test_plain_mode.py` | written in Build's `scripts/voice-seven-tools` after that commit, then moved |
| `service/test_prompt_folder.py` | moved, then changed |
| `service/test_prompts.py` | moved, then changed |
| `service/test_questions.py` | moved, then changed |
| `service/test_raw_text.py` | moved, then changed |
| `service/test_remembered.py` | moved, unchanged |
| `service/test_serve.py` | written for this folder |
| `service/test_taken.py` | written for this folder |
| `service/test_talking.py` | written for this folder |
| `service/test_v1.py` | written for this folder |
| `service/test_v1_checker.py` | written for this folder, using the pinned Build checker and its shared vectors |
| `service/test_voice.py` | moved, then changed |
| `service/v1_audio.py` | written for this folder using the kit's recognition and playback code |
| `service/v1_model.py` | written for this folder |
| `service/v1_native.py` | written for this folder, using the shared v1 speech and tool lifecycle |
| `service/v1_plain.py` | written for this folder using the kit's Plain profile and streamed Dory calls |
| `service/v1_session.py` | written for this folder from the shared Build voice service v1 contract |
| `service/v1_wire.py` | written for this folder from the shared Build voice service v1 contract |
| `service/voice.py` | moved, then changed |
| `service/what_changed.py` | ported from the local screen-change trial for #2117 |
| `service/wording.py` | split out of `needle_words.py` |
| `test_careful.py` | written for this folder |
| `test_chat.py` | written for this folder |
| `test_commands.py` | written for this folder |
| `test_debug_logs.py` | written for this folder |
| `test_deleting.py` | written for this folder |
| `test_docs.py` | written for this folder |
| `test_registration.py` | written for this folder |
| `test_settings.py` | written for this folder |
| `test_setup_notes.py` | written for this folder to run the documented setup commands with disposable files and stand-in programs |
| `voice-kit` | written for this folder |
