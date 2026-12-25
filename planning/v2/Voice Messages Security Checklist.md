# Voice messages security checklist

Scope: #261's microphone permission, recording, upload and delivery to agents in
chats, steering and task comments, wire 3.60.0's `models.audioInput`, and #295's
native delivery, refusal and recovery.

**Scoped score: 100/100** (ten points each).

The microphone is on where the agent's connection passes sound and the installed
CLI lists its model with audio, and off with its reason shown elsewhere (#294
replaces the decision to ship it disabled). Nothing here transcribes.

Stored recordings are ordinary attachments and keep the trust assumptions of
[Agent Message Attachments](<Agent Message Attachments Security Checklist.md>).
Delivering one hands its sound to the model's provider, as text and images are.

| # | Control | Evidence |
|---|---|---|
| 1 | Only Build's own origin may use the microphone on the web. The camera stays refused. | `test_only_the_apps_own_origin_may_ask_for_the_microphone`, for all four configurations |
| 2 | The desktop app grants audio alone, to the main frame of the Build origin. Frames, other and lookalike origins, video and unnamed media are refused. | `security-policy.test.mjs`: "the application's own page may use the microphone, and nothing else may", "the camera and unnamed media are refused" |
| 3 | Nothing asks for the microphone until the person presses its button. | `composerVoice.test.js`, `taskVoiceSurfaces.test.js`: "asks for the microphone only when…"; `voiceRecorder.test.js`: "asks for the microphone once however often start is pressed"; `browser/taskFormVoice.test.js`: "shows no microphone while transcription is off" |
| 4 | The microphone is released on stop, discard, interruption, failure and leaving, including when permission arrives after a discard. | `voiceRecorder.test.js`: the "frees the microphone…", "keeps what was said when the microphone is taken away" and "releases everything on dispose" cases; the new task form: `browser/taskFormVoice.test.js`: "turns the microphone off when the form closes…" |
| 5 | Stopping never sends. Sending takes a second, separate press. | `taskVoiceSurfaces.test.js`: "stops with the recording's own button and sends only with Send…"; `threadComposerVoice.test.js`: "is stopped by its own button, the only stop there is while the agent runs"; `taskComposerVoice.test.js`: "puts the text after the description and files nothing until asked…" |
| 6 | Sound goes only through a connection that carries it, to a model the installed CLI lists with audio. Both are checked on arrival and again at handoff. A voice message that fails either is not handed over, by name or otherwise, and is kept. | `voice_messages.rs`: `a_voice_message_no_one_can_pass_on_is_refused_with_its_files`, `a_task_comment_no_one_can_pass_on_is_not_saved`; `voice_message_recovery.rs`: `a_model_changed_after_acceptance_leaves_the_turn_running_and_the_recording_kept` |
| 7 | A recording reaches its recipient alone: a task comment's sound goes with the notice of its addressee, or of the holder when it has none. Other files are not passed as sound. | The local delivery cases in `bridge/src/app/tests/voice_messages.rs` cover the holder and mixed files; `a_new_assignee_never_receives_a_held_recording` covers reassignment; that watchers get the line alone is by code inspection. A recording whose handoff was never confirmed is not repeated: `a_chat_recording_is_never_replayed_after_a_stop`, `a_comments_recording_is_never_replayed_after_a_stop` |
| 8 | When the recipient changes to one it cannot reach, the recording can be played or discarded but not sent. | `voiceMessage.test.js`: "follows the recipient…"; `taskVoice.test.js` and `agentRailVoice.test.js` recipient cases |
| 9 | A recording passes the existing attachment intake with its 5 MiB and ten-file limits, and a refused one is kept without a second upload. | `voiceRecorder.test.js`: "stops at the size a message can carry"; `taskVoice.test.js`: "refuses an eleventh file without losing anything", "keeps the recording and the files when the comment is refused, and uploads once" |
| 10 | Required gates and scans pass, with no additions to a ratchet list. | See the validation record |

## Validation record

#295, on current dev (#319 revision 3), at `9918d3096`, which includes local dev
`71f3beb2b`:

- HTTP coverage guard (27 of 27), full bridge suite with nothing skipped by
  hand, Clippy, Chromium tests, eslint, formatting, the app build and the inbox
  captures: passed.
- Copy to draft restores an unconfirmed recording locally. It sends nothing, and
  dismissing a failed post keeps its capability check and arguments.
- Full app unit suite: 17,064 passed and one failed, in both of two runs. The
  failure is "keeps the words and a saved secret that the composer has not drawn
  when it closes during the draft flush" in `taskSecretComposers.test.js`. It is
  intermittent and predates this branch: alone, it failed 2 of 12 runs on
  unmodified dev `71f3beb2b` and 4 of 12 here.
- Semgrep on the changed app files and gitleaks 8.30.1 on the branch: no
  findings. No ratchet list changed.

#295, exact recorder names (#319 revision 2), at `b7a1c89cb`, which includes
local dev `92405ba0e`:

- Full bridge suite with nothing skipped, full app suite with its Chromium
  tests, Clippy, eslint, formatting and the app build: passed.
- An ordinary upload named like a recording goes by name in chat and in task
  comments on text-only routes. The bridge and app share the cases in
  `fixtures/voice/recorder-files.json`.
- Semgrep on the changed app files and gitleaks 8.30.1 on the
  branch: no findings. No ratchet list changed.

#295, native delivery, at `4376f3bb7`:

- Full bridge suite, full app suite with its Chromium tests, Clippy, eslint,
  formatting and the app build: passed.
- Semgrep on the changed app files and gitleaks 8.30.1 on the branch: no
  findings. No ratchet list changed.

#261, before native delivery:

- Full bridge suite and Clippy at `10f0fc735`: passed.
- App build and full app suite at `10f0fc735`: passed. A focused run of the same
  commit failed two tests that read the page before the agent's record landed.
  Both were corrected without changing app code.
- `test_production_config.py` and the desktop permission tests: passed.
- Semgrep on the changed files and gitleaks 8.30.1 on the branch: no findings.

## Not verified

- No packaged and signed Mac app was built, so its permission prompt is untried.
- No recording was sent to a provider, so that a model hears one through Build
  is untested. The audio listing comes from the installed Codex CLI and the
  `localAudio` input from its app-server protocol; tests use stand-in sessions.
- Claude and Pi get no recordings: Build's adapters for them send text only.
  What Pi itself could accept was not checked.
