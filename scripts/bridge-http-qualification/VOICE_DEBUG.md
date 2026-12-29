# Private voice log qualification

Run the real Build SPA, bridge and Chromium in disposable state with two scripted v1 providers. Build the SPA with the repository's pinned Node and npm versions, and use a `build-bridge` binary built from the same source. Run from the repo root with the fixture's Python environment and Chromium on `PATH`.

```sh
nice -n 10 skriftapp/.venv/bin/python scripts/bridge-http-qualification/voice_debug.py \
  --bridge-bin "$(pwd)/bridge/target/debug/build-bridge"
```

The fixture selects loopback ports, creates a temporary home and signs into a synthetic account. It prints the source revision, checkout status and SHA-256 digests of the bridge binary and served SPA. It needs neither a device microphone nor a model. The supported fixture first starts with logging off and checks for absence of both the log directory and provider debug ID. It starts again with logging on, then revokes consent and checks that one final `session_end` record has reason `revoked`. A third Start with consent off forwards microphone input and leaves the log byte-for-byte unchanged. The fixture then switches to a service which omits `local_debug` and verifies bridge logs with no provider ID.

## Gate and proposal order

`input.gate` is what the provider receives after the app sends `build.input_gate`. The exact version-1 wire shapes are in `voice-service/README.md`. Use a different synthetic marker for every title or body. Search all three possible rotations and correlate records by `session_id` and the numeric `call` field.

| Control | Order to replay | Expected log |
| --- | --- | --- |
| Clean open gate | Open the gate. Deliver audible blocks with consecutive offsets. Send `response.created` and a known `create_task` proposal with a distinctive title. Deliver the next consecutive input block while the same gate stays open so a clocked app can receive the proposal. | `tool_call` and `tool_arguments` with the safe title. The browser fixture returns a previously disclosed marker in the body, which the arguments record omits. Approving the actual modal produces `permission` and a `tool_result` with outcome and duration. |
| Late after Mute | Leave the open-gate round active. Click Mute and wait until the provider receives `input.gate {open:false}`. Send another known proposal on that round. | A new `tool_call` and its `tool_result`, without `tool_arguments`. The fixture checks this while consent is still on, then revokes consent. |
| Stale after reopen | Let a response begin from clean input in the first open gate. Close and reopen the gate with no new audible input. Send the earlier response's proposal. If clocked, send one consecutive silent block to let the proposal be delivered. | Fixed tool metadata for a delivered call. The old response cannot attach text to the reopened gate. |
| Damaged before delivery | Open the gate and deliver audible input at offset 0. Start the response and send the proposal while the clocked bridge still holds it. The next app block starts at 1920 samples, skipping 960. Observe `build.input_loss` in the app and `input.gap` at the provider before the incomplete proposal arrives. | Fixed tool metadata. No dictated field from the incomplete proposal. |
| EdgeInstant | Use a disposable, explicitly selected legacy registration with logging enabled. Keep its gate open and issue a known tool proposal after audible input. | Fixed tool metadata and outcomes. EdgeInstant supplies no Build v1 input-to-turn evidence for argument text and receives no provider debug ID. |

The fixture automates the clean and late rows. `voice::debug_log` tests exercise privacy and storage, including stale generations, loss, disk errors and rotated files. The `voice::service_v1::flow` tests exercise the clocked delivery and loss order. Read, export and erase commands are covered by #2088.
