# Voice messages security checklist

Scope: #261's microphone permission, recording, upload and delivery to agents in
chats, steering and task comments, and wire 3.60.0's `models.audioInput`.

**Scoped score: 100/100** (ten points each).

The microphone ships disabled, with its reason shown, in chats and on tasks
(decided 2026-12-22). Transcription is left for later and nothing here does it.

Stored recordings are ordinary attachments and keep the trust assumptions of
[Agent Message Attachments](<Agent Message Attachments Security Checklist.md>).
Delivering one hands its sound to the model's provider, as text and images are.

| # | Control | Evidence |
|---|---|---|
| 1 | Only Build's own origin may use the microphone on the web. The camera stays refused. | `test_only_the_apps_own_origin_may_ask_for_the_microphone`, for all four configurations |
| 2 | The desktop app grants audio alone, to the main frame of the Build origin. Frames, other and lookalike origins, video and unnamed media are refused. | `security-policy.test.mjs`: "the application's own page may use the microphone, and nothing else may", "the camera and unnamed media are refused" |
| 3 | Nothing asks for the microphone until the person presses its button. | `composerVoice.test.js`, `taskVoiceSurfaces.test.js`: "asks for the microphone only when…"; `voiceRecorder.test.js`: "asks for the microphone once however often start is pressed" |
| 4 | The microphone is released on stop, discard, interruption, failure and leaving, including when permission arrives after a discard. | `voiceRecorder.test.js`: the "frees the microphone…", "keeps what was said when the microphone is taken away" and "releases everything on dispose" cases |
| 5 | Stopping never sends. Sending takes a second, separate press. | `taskVoiceSurfaces.test.js`: "stops on the first press and sends only on the next…"; `threadComposerVoice.test.js`: "is stopped, never sent, by the primary button" |
| 6 | Sound goes only to a model on a route where a real recording was heard. No route is verified today, so none receives it and the microphone is off everywhere. | `VERIFIED_AUDIO_ROUTES` is empty; `a_route_nobody_verified_gets_the_files_name`, `a_model_not_listed_with_audio_input_gets_the_files_name` |
| 7 | A recording reaches its recipient alone: a task comment's sound goes with the notice of its addressee, or of the holder when it has none. Other files are not passed as sound. | The six local delivery cases in `bridge/src/app/tests/voice_messages.rs` cover the holder and mixed files; that watchers get the line alone is by code inspection |
| 8 | When the recipient changes to one that cannot listen, the recording can be played or discarded but not sent. | `voiceMessage.test.js`: "follows the recipient…"; `taskVoice.test.js` and `agentRailVoice.test.js` recipient cases |
| 9 | A recording passes the existing attachment intake with its 5 MiB and ten-file limits, and a refused one is kept without a second upload. | `voiceRecorder.test.js`: "stops at the size a message can carry"; `taskVoice.test.js`: "refuses an eleventh file without losing anything", "keeps the recording and the files when the comment is refused, and uploads once" |
| 10 | Required gates and scans pass, with no additions to a ratchet list. | See the validation record |

## Validation record

- Full bridge suite and Clippy at `10f0fc735`: passed.
- App build and full app suite at `10f0fc735`: passed. A focused run of the same
  commit failed two tests that read the page before the agent's record landed.
  Both were corrected without changing app code.
- `test_production_config.py` and the desktop permission tests: passed.
- Semgrep on the changed files and gitleaks 8.30.1 on the branch: no findings.

## Not verified

- No packaged and signed Mac app was built, so its permission prompt is untried.
- No recording was sent to a provider. Row 6 keeps the route off until that is
  done with approval.
