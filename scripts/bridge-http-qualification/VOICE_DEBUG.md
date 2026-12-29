# Private voice log qualification

Run the real Build SPA, bridge and Chromium with two loopback v1 providers. Build the SPA with the repository's pinned Node and npm versions, and use a `build-bridge` binary built from the same source. Run from the repo root with the fixture's Python environment and Chromium on `PATH`.

```sh
ulimit -c 0
nice -n 10 skriftapp/.venv/bin/python scripts/bridge-http-qualification/voice_debug.py \
  --bridge-bin "$(pwd)/bridge/target/debug/build-bridge"
```

The fixture selects loopback ports, creates a temporary home and signs into a synthetic account. It prints the source revision, checkout status and SHA-256 digests of the bridge binary and served SPA. The supported service first starts with logging off and checks for absence of both the log directory and provider debug ID. It starts again with logging on, then revokes consent during the reply and checks that the final `session_end` record has reason `revoked`. A third Start with consent off forwards microphone input and leaves the log byte-for-byte unchanged. A fresh opted-in session then checks push-to-talk release separately. Finally a service which omits `local_debug` exercises microphone input, playback and explicit Stop with bridge logs and no provider debug ID.

For a paired run with the real kit, add `--kit-dir /absolute/path/to/voice-kit` pointing at a checkout with `service/test_debug_provider.py`. The run prints that checkout's revision and the provider fixture checksum. The paired run replaces the supported synthetic provider with the kit's v1 service using deterministic CPU-only speech fixtures. It correlates the bridge and kit logs by the negotiated debug ID, checks the exact arguments of each settled call in both logs, and measures the kit's sent samples separately from Chromium's rendered blocks. It waits for provider socket close and the persisted bridge revoke record, then checks owner-only files, byte-for-byte stability through the opted-out restart, and `logs show`, `logs export` and `logs delete` with both rotations present. Run the standalone fixture for the separate push-to-talk control.

## Gate and proposal order

`input.gate` is what the provider receives after the app sends `build.input_gate`. The exact version-1 wire shapes are in `voice-service/README.md`. Use a different synthetic marker for every title or body. Search all three possible rotations and correlate records by `session_id` and the numeric `call` field.

Chromium's fake microphone loops a waveform with two voiced intervals. The muted-input check requires the provider to receive zero microphone frames while the gate is closed. In the paired run, the kit records exactly one recognition from before Mute. The answer `The garden lights task is ready.` comes from a separate synthetic playback source.

| Control | Order to replay | Expected log |
| --- | --- | --- |
| Active reply and Mute | Deliver audible blocks, then begin a response while the gate is open. Return the seeded title `Order the garden tools`, body `Check stock and delivery` and a separate result-only marker to the provider. Click Mute after lookup settles. Wait for `input.gate {open:false}` before proposing a task on that response. Approve the real Ask. Decline a second proposal with a safe title from the starting map and a credential-bearing body. Send reply audio while muted. | The first `tool_arguments` keeps `Check the garden lights` and `Open the garden gate and test each timer.` in full. The second keeps only its safe title. The fixture matches the persisted result for each numbered call before revoking consent, checks rendered playback and scans for excluded markers. |
| Push-to-talk release | Start a fresh session in push-to-talk mode. Hold the talk control until the provider receives consecutive audible blocks. Release the talk control and wait for `input.gate {open:false}` before sending a new `response.created` and a task proposal with distinct words. Decline the real Ask. | The clean title and body survive on the new response, with fixed call, permission and outcome metadata. |
| Stale after reopen | Deliver audible input in the first open gate. Close and reopen with no fresh audible input, then start a response. Keep the next input block silent so a waiting proposal can be delivered. | Fixed tool metadata for a delivered call. The earlier capture cannot attach text to the reopened gate. |
| Damaged before delivery | Open the gate and deliver audible input at offset 0. Start the response and send the proposal while the clocked bridge still holds it. The next app block starts at 1920 samples, skipping 960. Observe `build.input_loss` in the app and `input.gap` at the provider before the incomplete proposal arrives. | Fixed tool metadata. No dictated field from the incomplete proposal. |
| Gap in later input | Deliver audible input at offset 0, then start the response. Deliver a consecutive quiet block at 960 to confirm the response's input boundary. Skip 1920 and deliver another quiet block at 2880. Wait for `build.input_loss` and `input.gap`, then close the gate and propose a call on the already attributed response. | The accepted reply retains eligible arguments. The gap invalidates the pending input's attribution. |
| EdgeInstant | Use a disposable, explicitly selected legacy registration with logging enabled. Keep its gate open and issue a known tool proposal after audible input. | Fixed tool metadata and outcomes. EdgeInstant supplies no Build v1 input-to-turn evidence for argument text and receives no provider debug ID. |

Chromium exercises active-reply Mute and push-to-talk release in separate sessions. `voice::debug_log` tests cover privacy and storage, including disk errors and rotated files. The `voice::service_v1::flow` tests cover stale input, damage before delivery and loss after the request boundary.
