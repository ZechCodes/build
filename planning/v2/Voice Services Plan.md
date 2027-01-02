# Voice services plan

Design for #2036 and #2037. Zech approved milestone 1 on 28 December 2026, with Goblin as the second computer, and Apache-2.0 for the kit, the API description and `voice-check`. Milestone 2 and any publication still need their go. Commands, screens, fields and release targets below are proposals unless marked current.

## What someone can do on a second computer

1. Install one service on the computer running the Build bridge. Point the starter kit at existing speech files and a running local chat server. Someone with a speech-to-speech model can skip the entire kit.
2. The installer writes one private registration file on that computer. In **App settings → Voice agent**, choose the computer and service, review what it can read and do, enable voice and press **Start**. Installing, selecting and enabling never open the microphone. No bridge restart.
3. To try a different local chat model, change one section of the kit settings. To replace the whole pipeline, implement the local WebSocket contract and run the standalone checker. Build keeps the microphone, playback and permissions.

## Two milestones

Zech chose a separate, code-only kit on 28 December 2026. The kit never fetches, converts or ships models, llama.cpp or CUDA. Show Zech the registration and API before implementation. **All example commands in this plan are unrun recipes.** This review authorizes no publication and qualifies no release.

**1 · Private second computer.** Use `voice.d/`, the settings picker and the extracted Nemotron → Dory → Pocket service over the current EdgeInstant adapter. One conversation per bridge. No need for the new service API, native chat or checker yet. Keep this work private. Provide the manual setup notes and doctor alongside the extraction.

**2 · First public version.** Keep legacy, add local API v1, `voice-check` and native chat as the default for custom models. Support English on Linux x86-64, one speech recognizer and one synthesizer, with NVIDIA for the Dory recipe. Include the opt-in local text log and a verified guide. Publish nothing before this milestone and explicit authorization. No marketplace, cloud requirement, remote installer or automatic switching.

**Later.** The kit can record its own text without transcript messages on the public API. Synthetic adapters can prove interchangeability before supporting a second speech engine. A local profile file is enough before connecting the prompt editor's managed folder.

### Why the private milestone works

Static check against `origin/dev` at `0e7c03433` and `origin/build/voice-seven-tools` at `cbb10c6d2`. The trial's `front.py` handles `/readyz` and `/v1/realtime` in standalone Dory mode. `DoryMode.run` calls `Line.begin`, offering both `session.build.owns_calls` and `session.build.input_gate` with 24 kHz formats. The bridge's `abilities.rs` and `edgeinstant.rs` read and echo both in the first `session.update`. `DoryMode.set_up` consumes those flags, enables explicit gate handling and lets `Line` own withdrawals. `Line.settings` echoes the tool definitions, choice and limits in `session.updated` with both formats. The bridge checks those fields, without requiring another flags echo. Preserve the later instructions/map update, speech events and silence handling. No EdgeIn model process is needed.

Multiple registrations work **after** the registry and selection changes. `edgeinstant::connect` takes an endpoint and schemas per connection. It has no global model name or per-adapter singleton. Keep a single shared slot and pass the selected endpoint into that call. Negotiate the flags anew each time, including when switching to a server offering neither. Today the startup config and app picker still accept only one. Extract the standalone listener, add a private socket option alongside the trial's loopback support and remove the upstream socket requirement and mode page. Point Dory's client at a running server instead of launching the cached one.

For milestone 1, use these two files on the same computer, even alongside `voice.json`. Both entries use the same adapter. The first example assumes the new private listener. The second uses a different test service on loopback.

```json
{"version":1,"name":"Desk voice","adapter":"edgeinstant","socket":"/run/user/1000/build-voice-desk/service.sock"}
```

```json
{"version":1,"name":"Other voice","adapter":"edgeinstant","port":18741}
```

Save as `voice.d/desk.json` and `voice.d/other.json` respectively. Check A → Stop → B → Stop → A with different flags and permissions, the same display name in a second run, no dialing of the wrong entry at Start, a busy concurrent Start, and old clients seeing legacy alone. A readiness response has no v1 body in this milestone. Check HTTP status only. Keep private installs on this adapter across updates unless explicitly migrated. New public installations use the examples below.

## Milestone 1 contract for the bridge and app (#2041)

The two shared inputs are [registrations.json](../../fixtures/api/voice/registrations.json) and [services.json](../../fixtures/api/voice/services.json). Use their exact spellings for #2042 and #2043. These are future examples outside the live verb catalogue. This fixture change leaves wire 3.80.0, the deployed capability list and [the legacy peer greeting](../../fixtures/api/voice/peer-greeting.json) unchanged.

**Registration.** In `registrations.json` each `valid` member is a complete file indexed by filename stem. Only `legacy` names `voice.json` outside the directory. The other files use exactly `version: 1`, `name`, `adapter: "edgeinstant"` and one non-null `port` or `socket`. No other adapter is valid in this milestone. Apply the checks under “Register on the machine” below. Count directory entries excluding dot and dot-dot, including temporary files, and count candidate `*.json` registrations excluding temporary files before parsing. A private but malformed file never suppresses another valid service. Reject unsafe directory ownership, mode, links or either overflow for the whole new directory only. Set `registration_error` on any refusal. Each invalid case starts from `desk.json` in a safe directory. Replace its filename, entire object (`file`), raw bytes (`text`, UTF-8) or indicated filesystem metadata. Simulate size with trailing spaces. Directory limits are totals including the example. Reasons in the fixture are local test labels only. Never send rejected data to the app.

**Version and discovery.** #2042 adds `voice.services.list` and `voice.services.v1` together at the next additive minor (target `3.81.0` here, advance `since` too if already used). Follow [wire versioning](../../ARCHITECTURE.md#wire-versioning-and-capabilities) in that change, including API_VERSION, versions.json, session.hello, the previous-minor manifest, the typed verb fixture and HTTP resource manifests. Use `POST /v1/voice-service-queries`, optional operation `voice_services_list`. Register the verb by name. Offer the selection feature like the other scoped voice capabilities, on the authorized HTTPS Opening or greeted peer even with zero rows. The example greetings show only relevant fields and operations. Require both capability names and the matching transport, plus the operation on HTTPS. The method name alone grants nothing. Check interactive owner and both scopes at dispatch. Do not probe older bridges. For registry rows, `voice.services.v1` implies controls 2 even when there is no legacy `voice` descriptor. Keep `build.voice.v1` and the existing optional voice capability names. No per-row model feature negotiation.

**List.** `params.check` is an optional boolean, absent means false. No other parameters. False reads the registry and existing observations without dialing. True permits bounded readiness checks. Always return a complete ID-sorted list including enabled legacy, up to 32 new rows plus legacy. Use a monotonic safe-integer `revision` within `bridge_epoch`, incrementing for any changed snapshot including observations. Discard stale replies. A failed fetch is distinct from a successful empty result. Each row has the fields in `list.result`. Omit UTC RFC 3339 `checked_at` only for `unchecked`. The `states` table names the outcomes. `not_running` includes timeout and failed connections, `unsafe` means privacy checks refused a socket. A 200 is provisional. Other HTTP failures count as `not_running`. A failed setup format or tool echo is `incompatible`. Detect incompatibility on a failed protocol handshake at Start, never by passing personal data to a probe. A cached observation grants no access.

**Start.** The app sends `service_id` and `binding` together at the top level of `POST /v1/voice-tickets` or the sealed `voice_proof_v1`. Use the same fields in desktop IPC only when the native client supports bound selection. A desktop without that support may use only the legacy path. Preserve optional tools and HTTP takeover. No change to URLs, ticket replies, peer begin/challenge or media frames. Treat the binding as an opaque canonical lowercase UUIDv4 assigned by the bridge, stable across restarts while identity is unchanged. Persist the association privately. Rotate on a changed endpoint or observed removal and re-addition. A fresh registry read must find the ID and exact binding. Pin that entry’s generation through ticket, takeover and redemption or peer admission. Recheck before retiring any other session, dialing or releasing any audio or context. A revision change elsewhere is immaterial.

**Compatibility.** With both fields omitted, accept only the unchanged legacy offer on the same Opening or peer, including older desktop clients. A missing legacy offer cannot select a directory entry. Reject partial, null or malformed pairs as invalid requests, never as omissions. New clients select even legacy explicitly on a registry bridge. An older app ignores the registry and sees `voice` and `voice.duplex.v1` only when legacy is present. An older bridge receives neither field and no list request. A stale directory selection stays unavailable on downgrade.

**Errors.** After authentication, check existence then binding before slot reservation. Use `start.refusals` for the exact codes. HTTP ticket conflicts use `start.conflicts`. Peer admission uses `voice_end_v1.code`. A provider failure after admission uses the existing voice `error.code` on either stream. Preserve takeover_available and takeover_stale handling. #2043 must change both browser and desktop conflict readers and the desktop error allowlist. Unknown 409 codes map to `voice_start_failed` (“Couldn’t start voice”), never `busy`. An opaque failed socket upgrade still reports connection loss. Do not send raw error text or fall back to another service.

**Permissions.** Use the ordered tuple `[accountId, deviceId, serviceId, binding]` in `permissions` as the logical key. The last two components come from the selected row. This key is local and never a provider credential. Keep each registration’s own choices, including model swaps and software updates. A new key starts from current permission row defaults without inheriting grants. Copy only on explicit action. Migrate the old device and model once to matching legacy only, preserving all settings. No display-name match to a directory service, even when names coincide. For both migration and explicit copy, walk the current permission rows. If the source lacks a row, use its safe default (Ask for a missing verdict or new write row, Never for a row that defaults to Never). Never fill a gap with Always, even if the destination had that grant. In `permissions.missing_row`, `expected` applies to both operations and shows only the rows under test.

## Register on the machine

Use one JSON file per service under the bridge's channel state root. Production uses `~/.build/voice.d/` and dev normally uses `~/.local/state/build-dev/voice.d/`. Resolve the actual configured root. A file is an explicit machine opt-in. An installer can add or remove its own entry without rewriting anyone else's settings.

For the later public adapter only, on a machine where the account's UID is 1000, `voice.d/desk.json` contains

```json
{
  "version": 1,
  "name": "Desk voice",
  "adapter": "build",
  "socket": "/run/user/1000/build-voice-desk/service.sock"
}
```

On the same machine, `voice.d/lab.json` contains

```json
{"version":1,"name":"Lab speech model","adapter":"build","port":18741}
```

- The filename stem is the stable ID, matching `^[a-z][a-z0-9_-]{0,31}$`. Reserve `legacy`. Use the current model label rules for `name` (1–64 ASCII letters, digits, spaces, dots, dashes or underscores, trimmed). Display the ID alongside duplicate names. File version, local service protocol and Build's app wire version evolve separately. `adapter` is `edgeinstant` in milestone 1. The proposed `build` value is reserved for milestone 2. One endpoint serves one configured model or pipeline. No command, arguments, URL, prompt, credentials or model download fields.
- Only the bridge OS user or an installer they run writes these files. Directory 0700, regular single-link files 0600 or 0400, effective UID owner, no execute/special bits, no symlinks. Open relative to a verified directory descriptor with no-follow and nonblocking flags, check the opened descriptor, read at most 4,097 bytes and reject over 4,096. Require a single UTF-8 object with unique known keys and exactly one endpoint. Ignore temporary files. Bound enumeration (32 registrations and 128 directory entries, reject the new directory on overflow). Refuse a bad entry independently, show a generic local configuration warning and rate-limit fixed codes only. Never log filenames, paths, labels, raw exceptions, file contents, keys or payloads.
- Prefer a private Unix socket. Use an absolute OS-valid path, no expansion. Before **each** probe and connection verify the real parent directory and socket are owned by the bridge user with no group/other access, check type without following links, then check connected peer UID as in `endpoint.rs`. An absent socket can appear later. A port is an integer 1024–65535, always IPv4 `127.0.0.1`. No DNS, proxy, redirect, cookies or provider-chosen address. Another local account can bind or reach TCP. Show that warning. Require servers to reject browser Origins, validate Host and avoid permissive CORS.
- A backend key, if needed, belongs to that service alone. For example, load an owner-only file outside Build via systemd `LoadCredential=` and pass only its read-only descriptor to the adapter that needs it. No key in the registry, argv, UI, tool results or environment dumps. The kit needs none by default. No Build secret API or credentials cross this boundary.

### Compatibility and reload

Today `bridge/src/voice/config.rs` reads `voice.json` once. Leave that file as an independent, reserved entry with the existing parser and checks. For example

```json
{"enabled":true,"adapter":"edgeinstant","model":"EdgeIn-Omni-2B-INT8","port":18611}
```

Its `model` is the label. Missing or `{"enabled":false}` means no legacy entry. A refusal never enables anything. Keep the original file untouched even when the new directory exists. Removing a new registration cannot select legacy. Old bridges ignore the directory. Old apps receive the single old descriptor only for legacy. An admission with no service ID can only mean that descriptor on the same still-valid offer. Never point old clients at the first new service. If legacy changes under an old greeting, require a fresh Opening or peer greeting.

Today `main.rs`, the conditional HTTP routes in `http/runtime.rs` and the peer greeting depend on a startup `Option<VoiceService>`. Mount a registry and the existing single slot at startup even when empty. Keep all routes owner-gated. A small periodic rescan (every five seconds, outside the app lock), an explicit refresh and a fresh read at Start suffice. Writers create a private temporary file, sync and rename atomically. Swap validated snapshots as a unit.

Give each valid entry an opaque stable binding for its normalized ID, adapter and endpoint (the persistent UUID above). Never expose the endpoint. Use a separate per-entry in-memory generation for outstanding tickets and running sessions. Changing a binding, removing an entry or losing access to it invalidates its tickets, closes its session, stops capture and retires outstanding work. Reject stale checks by generation. An unrelated file or readiness change leaves a session alone. Re-adding an observed removed entry needs selection again. A program replaced behind an unchanged address is **not detectable** this way. The user must trust the host and installer.

## App settings and admission

**Voice agent** shows the saved Enable switch (initially off), then devices with their service choices. A row might read “Workshop · Desk voice · Ready · checked 12 s ago”. Show selected service, local socket or shared loopback warning, supported tools/updates, permissions, cross-device sharing and a **Refresh** button. In an empty list, link to “Install or register on this computer”. No text box for an address. A paired client must not be able to turn the bridge into a local port scanner, run an installer or redirect speech.

| Evidence | Row and action |
|---|---|
| Never checked or old observation | Unchecked or last known state with age. Allow selection from cache. |
| No listener, timed out or refused private socket | Not running. Check the service on the named computer. Show the separate `unsafe` state for failed privacy checks. |
| HTTP 503 on readiness or upgrade, respectively | Starting or In use. Retry later. Never take over silently. |
| Wrong protocol or incompatible handshake | Incompatible. Say which side needs updating when known. |
| Successful compatible readiness check | Ready. Start still checks again. Legacy readiness only verifies HTTP until the first handshake. |
| Previously selected row absent from a complete snapshot | Unavailable. Keep its name and require a new selection. |

1. Add a minor Build wire capability `voice.services.v1` on authorized HTTPS Openings and greeted peers, independent of `voice.duplex.v1` for legacy. Advertise the appropriate voice transport even on an empty registry to capable clients. `voice.services.list` returns a full bounded snapshot with bridge epoch, monotonic revision and rows `{id,name,adapter,binding,transport_kind,state,checked_at?}`. Only interactive owners with read and write scopes can list or start. Include no local addresses. Pull on greeting, settings entry and Refresh, and every five seconds while the panel is visible. Listing while off reads files only. Request a readiness check explicitly in the list RPC while enabled and viewing settings or on Start, with two concurrent one-second requests at most and a short shared cache. No background model starts.
2. Extend `providerCache.js` and `support.js` with per-account, per-device snapshots. Only the current greeting can replace them. Ignore out-of-order replies and discard checks for superseded bindings. Expire on unpair or sign-out. Failed pulls leave the last observation. Render entirely from cache, including during reconnect. No connection spinner or emptying the list on disconnect.
3. Save `{deviceId,serviceId,binding}` and policy by account and service in local UI state. Migrate today's `{deviceId,model}` only to matching legacy on that device, preserving enabled, permissions, announcements and sharing. Keep the v1 record for old clients. Store the new selection in a separate v2 record, disable the v1 enabled bit on switching away and never read a stale v1 edit back over v2. A new app on an older bridge still uses its original single descriptor and existing admission without service fields. A new service starts disabled with its own choices, sharing off, lookup/navigation Always and write rows following their declared defaults. Show those defaults before Enable. Display all current permission rows right under the chosen service. **Copy permissions from …** copies those rows from a named configured service in one action. Leave Enable, sharing, debugging and updates alone. Never inherit grants automatically. Returning to a registration restores its choices. Renaming it, updating the kit or swapping any internal model, voice or profile leaves them intact. Require explicit reselection for a changed endpoint and treat a different binding as new. Changing service ends voice first. No silent Start on update, reload or reconnect.
4. Extend `descriptor.js`, `authority.js` and desktop main/preload together. Start requires a fresh matching account, pairing, transport, supported controls, row and policy. Without a greeting report `voice_unanswered`. Send ID and binding only when negotiated, bind them and the resolved generation to the one-use WSS ticket or sealed peer proof, recheck on redemption and before dialing. Preserve Origin, identity, scopes, challenge, epoch, deadline, explicit takeover and revocation checks. If selection changed, refuse before mic audio or context. Never downgrade a registry selection to an unbound Start, including on older desktop IPC. Keep the media channel independent of terminals and sync.

## Two boundaries today

Read against `origin/dev` at `0e7c03433`, [architecture](../../ARCHITECTURE.md#experimental-voice-websocket), [current guide](../../docs/how-to/voice-agent.md), `bridge/src/voice/` and `spa/src/core/voiceAgent/`. The app talks to the bridge. Only the bridge talks to the service. In the tables B means bridge and S means local service. Field lists describe payloads beside the event name.

### Current EdgeInstant adapter, in order

| Direction | Message and effect |
|---|---|
| B → S | `GET /readyz`. 200 proceeds, 503 means loading. Upgrade `ws://127.0.0.1[:port]/v1/realtime` on that endpoint (same path on a socket). Upgrade 503 means busy. Five seconds total setup. JSON text events with `type`. |
| S → B | `session.created` with `session.type=realtime` and `audio.input.format` and `audio.output.format` both `{"type":"audio/pcm","rate":24000}`. Optional `session.edgeinstant.frame_samples,input_rate` give 1–1000 ms frames. Optional `session.build` offers `input_gate` and `owns_calls`. |
| B → S | `session.update` sets realtime, input format, exact function `tools` and `tool_choice` (`auto` or `none`). Echo understood build flags. With tools include Build instructions, `tool_timeout_seconds=300`, `max_tool_result_tokens=4096`. |
| S → B | `session.updated` must confirm both formats, identical schemas, choice and requested tool limits before audio. `edgeinstant.session.ignored_fields` fails. |
| B → S | Optional second `session.update` with realtime and replacement instructions embedding the permitted starting map. Once before audio or an announcement. Later update acknowledgments are ignored. |
| B → S | `edgeinstant.input.gate {open}` on first state/change if negotiated. `input_audio_buffer.append {audio}` carries standard padded base64 signed PCM16 little-endian mono at 24 kHz. Normally 960 samples = 1,920 bytes = 40 ms. While gated the bridge generates zeros every 40 ms. No captured audio should cross a mute. |
| S → B | `input_audio_buffer.speech_started {audio_start_ms}` and `input_audio_buffer.speech_stopped` track speech in sent audio. `edgeinstant.decision {action,frame,waiting,playback}` settles ignored speech on ignore or a non-yield while waiting. The bridge tracks old speech across gate changes and offers Answer for eligible cases. |
| S → B | `response.output_item.added {turn,response_id,output_index:0,item:{id,type:message,role:assistant}}` starts every response, including silent calls. One active turn, strictly increasing positive safe integers. IDs use 1–64 ASCII letters, digits, hyphens or underscores. |
| S → B | `response.output_audio.delta` names turn, response_id, item_id, output_index and content_index (both 0), rate 24000, contiguous `sample_start` from zero, exclusive `sample_end` and `delta`. 1–12,000 samples, decoded bytes exactly twice the count. Optional `response.output_audio.done` with the same stream IDs seals the audio. |
| S → B | `response.output_item.added` at index 1–32 with `item:{id,type:function_call,call_id,name}` for an offered tool. Then `response.function_call_arguments.done` matching turn, response_id, output_index, item_id, call_id, name, and `arguments` as a complete JSON object encoded in a string, ≤4,096 bytes. Deltas never run. |
| S → B | `response.done {turn,response:{id,status}}` ends generation, completed or cancelled. A completed turn may still have calls outstanding and audio queued. Calls can be answered while the turn is open too. |
| B → S | `conversation.item.create` with `item:{type:function_call_output,call_id,output}`. Output is a JSON string, with literal less-than signs escaped inside JSON as for names. One final result per accepted ID. Service continues on results without a normal `response.create`. |
| S → B | `edgeinstant.playback.stop_requested {turn,response_id,emitted_samples,played_samples}` for the current or last finished turn. Bridge checks sample counts, discards queued sound and asks the app for its rendered prefix. |
| B → S | `conversation.item.truncate {item_id,content_index:0,audio_end_ms}` after a service or local cut. Map page positions back through skipped blocks, cap at emitted samples and round down by 24 samples/ms. Explicit end-turn also truncates a silent tool turn. `response.cancel` breaks a silent wait on Hold. |
| S → B | `edgeinstant.function_calls.cancelled {turn,response_id,call_ids,reason?}` withdraws exact pending calls. Normally a cut also retires calls. With `owns_calls` they survive audio cuts and may get one settlement after withdrawal. Hold, expiry, explicit end and disconnect still win. |
| B → S | A spoken update is `conversation.item.create` with a user message containing one `input_text` (≤512 bytes), then `response.create`. Answer for ignored speech also sends `response.create`. The adapter compensates for EdgeIn dropping requests after function rounds. |
| S → B | `error` usually ends voice. For `invalid_request_error`, `conversation_already_has_active_response` means a queued announcement. A cancellation for `tool_result_too_large` drops the turn, notifies the app and excuses the following `invalid_input` once. Unrecognized events including transcripts and separate backchannels are ignored. Ping/pong is transport only. |

Today provider writes time out at 1 s, write buffer 32 KiB, incoming frame/message 256 KiB, average 128 events/s with an eight-second burst. Bad IDs, formats, sequence, base64, oversize or broken provider transport close voice. The app sees bounded codes such as `busy`, `model_not_ready`, `provider_unavailable`, `slow_peer`, `slow_connection` and `protocol`. Raw service error text stays out of the app and logs.

### Current app messages that stay inside Build

`wire.rs` uses `{v:1,stream,seq,kind,…}` with per-direction sequence from zero and 16 KiB maximum on WSS or the sealed WebRTC voice channel. It is a different protocol from the provider's. Desktop main owns HTTPS tickets. On WebRTC `voice_begin_v1`, `voice_challenge_v1` and `voice_proof_v1` admit a session, `voice_frame_v1` carries it, ping/pong tests liveness and `voice_end_v1` ends it.

| App → bridge | Bridge → app and meaning |
|---|---|
| Optional `build.notices`, `build.context` and `build.clock {id:0,at}` after ready | `session.created` opens media. Later `build.clock {id}` requests a matching clock reply. Both sides send `heartbeat`. |
| `build.input_gate {open,at?}` and `input_audio_buffer.append {start,audio,at?}` | `build.speech_missed` when input is lost. `response.output_audio.delta {block,turn,start,delta}` delivers paced audio. |
| `playback.interrupt {turn,samples}` for a local cut or `playback.cut_ack` with the same fields | `output_audio_buffer.cleared {turn}` requests the latter. `build.hold {held,turn,samples,generation}` from the app gets `build.resumed {generation,turn}` on release. |
| `conversation.item.create` with result or typed update, `build.end_turn {call_id}` | `response.function_call_arguments.done {response_id,call_id,name,arguments,remaining_ms,unprompted?,incomplete?}` carries an object. `build.call_retired {call_id,reason}` or `build.results_too_long` retires work or reports overflow. |
| `build.answer {id}` for an offered utterance | `build.speech_ignored {id,spoken}`, `build.speech_resumed`, or terminal `error {code}`. |

## Local API v1

The [standalone v1 contract](../../voice-service/README.md) defines the `build` adapter's local
HTTP and WebSocket interfaces. The directory carries the Apache-2.0 specification, schemas,
synthetic traces and CPU check. `voice-check`, bridge tests and SPA tests read the v1 vectors
directly from `voice-service/`. Existing [registration and discovery fixtures](../../fixtures/api/voice/)
stay with the app-to-bridge contract.

- Keep the actual socket and IPv4 Host rules. Confirm the common major in readiness and the
  selected features and tool definitions on the connection before any conversation data leaves
  Build. Use an explicit `build` registration. Legacy stays on EdgeInstant.
- Send no audio on a closed input gate. Closing lets the service finish pre-mute speech.
  A gap affects only the request that lost input. The next clean request can proceed
  immediately. Build uses the bridge's input boundary to associate calls with requests.
- A cut trims playback history to the rendered sample prefix and preserves accepted calls.
  Hold retires all open calls and response cancel retires its own round. Late settlements are
  tied to their original call and turn. They cannot reopen retired work.
- Only the service can report `results_too_long`. It can report after the final result until it
  starts a newer turn or the round retires. Opaque local debug IDs require selection and
  explicit opt-in. v1 sends no transcript or approval events.

See the [vector conventions and checker scenarios](../../voice-service/VECTORS.md) for exact
comparisons, runtime IDs, sample units and the limits of a standalone conformance result.

## What the service can do

A service can listen to everything forwarded during a session, speak arbitrary audio, and propose any offered action with invented arguments. It can lie about speech and what it did. It gets no Build token, RPC, generic filesystem, terminal, credential, approval or settings access through this API. A program running as the user's OS account may already have powers outside this API. Only install code you trust. A local address alone cannot prevent egress, copying audio, reading private data or impersonating another listener. Use private sockets, isolation and a trusted backend with logging disabled. Explain that hosted HTTPS goes through Cloudflare, which can read voice traffic, whereas the verified WebRTC path is end-to-end encrypted.

### Decisions stay in Build

1. Offer only known schemas allowed by the current committed `permissionRows.js` policy. The bridge rejects unoffered functions. The app re-parses against `toolDefinitions.js` and checks `policy.js` and `buildDispatch.js` at preparation, after any wait and immediately before disclosure or effect. Pin account, session, service binding, policy revision, target, scope and preview content. Invalidate pending work on edit, Stop or revocation. Target bridges still authorize independently.
2. **Never** hides and refuses. **Ask** requires a real on-screen approval of that exact operation. Voice saying “yes”, a service event, another call, a tool result, a prompt example or pressing push-to-talk never approves a preview. **Always** runs an eligible operation without an extra voice confirmation. No per-model warning prompts during conversation. A spoken answer to an agent's question is itself an action governed by the answer row. It cannot press Approve on a voice permission prompt.
3. Resolve current session IDs or unambiguous names only. Recheck the open chat or project and the exact review snapshot. Keep the existing per-request limits of three consecutive refused rounds, ten changes and thirty calls. A continuation uses its original request's limits and outcomes. A second press cannot reset an active reply. A fresh request has its own record and can repeat an action. Preserve durable operation IDs, report uncertain outcomes and never resubmit an uncertain write automatically.
4. For v1, use normal policy when the bridge opens a turn on the user's input. Captured audio that Build classifies as sound qualifies regardless of duration, pauses, background sound or recognition latency. Keep the agent's wording and interpretation out of the permission decision. When a turn responds to an announcement with no intervening user sound, refuse its changes with `user_must_ask`. Apply ordinary permissions to the first request after a dropped announcement.
5. If audio was lost within the request, refuse the affected change and return `part_not_heard` explaining that some input was missing so the agent can ask again. Keep that outcome with the affected request. The next independent request needs no quiet interval or recovery delay. Keep Mute, Hold, withdrawal, expiry, current permissions and at most one effect per call.
6. For a valid v1 call envelope with arguments that do not fit the offered tool, return one `invalid_arguments` result with a hint and skip dispatch. The service can send a corrected call with a fresh ID in the same session. Broken framing, unknown turns and reused call IDs remain terminal.

**App work already under way under #1883.** #2038 fixes the unconditional verdict dialog in `actionTools.js`. A requested Always verdict skips the dialog after rechecking the open review, exact snapshot, decision authority and policy immediately before sending. Send only the verdict and summary. Leave unsent comments alone and refuse a missing required reason. Ask retains the dialog. Legacy EdgeInstant keeps its existing request and post-update confirmation behavior.

### Text debugging (#2028)

**Off by default**, including after setup, update and missing settings. Standard logs have fixed codes and timings only. Do not carry over the trial's default-on `transcripts.jsonl`, persisted `devices.txt` or prompt dumps. Keep buffers in memory and clear them on Stop. Never record PCM, encoded audio, samples in exceptions or crash dumps. Disable backend request logging and telemetry in the documented setup.

**Settings.** The selected registration has its own switch. It starts off. Build explains that the log can include dictated words and secrets in unusual formats, and that anyone with access to the bridge's OS account can read the files. Mute stops microphone input. Tool details and a supported service's spoken reply for a clearly attributable request that finished before Mute may be saved afterward. The settings panel displays the bridge's configured directory from its authorized service inventory. The v1 service contract supplies no service log location, so that location remains unavailable until a service or installer can reliably report it.

For milestone 2 the bridge owns `<state-root>/voice-logs/` for app and bridge events. The kit writes complementary records in `state/logs/` under the installed service folder, including for custom installations, when `local_debug` is selected. Use an opaque, per-conversation correlation ID in the negotiated session update for matching the two sets. No credentials in that ID. Show the bridge directory in settings and mark the service directory unavailable when the service cannot report it. Turning on applies next Start. Turning off stops logging immediately by ending the session and discarding pending text. No API transcript event or editor required. For other services show which fields are unavailable. Keep the private milestone's trial logging disabled until consent and filtering are in place.

| Keep when enabled | Exclude or redact before queueing |
|---|---|
| Kit records what STT heard before correction, corrected words if different, final spoken text and where playback was interrupted. A clearly attributable reply to a completed pre-Mute request may be saved after the gate closes. | No audio, prompts, hidden reasoning, raw screen notes or speech captured while the gate was closed. Drop stale generations and ambiguous spans across a mute. |
| Kit records the tool name and argument text **as generated**, before repairs, translation or validation, including dictated text. Keep a separate mapped name and call ID if rewritten. | Remove credentials, keys and secrets before persistence. Keep known sensitive spans marked as redacted. Drop unsafe or unparseable fields where separation fails. Never include secret attachment values or credential-bearing inputs in model context. |
| For results, keep outcome, safe error code, matched names or IDs and elapsed time. For example, a refused message can show which agent matched. | Construct a fresh allowlisted result summary. No raw error strings, file, task or chat contents returned by tools, diffs, terminal output or nested payloads. |
| Bridge records permission row and outcome from bounded app events, session/version information, model mode and profile revision when available, mutes, interruptions, errors and end reason. | No secret-entry fields, typed credentials, private file contents or raw exceptions. Keep operational logs text-free even with debugging enabled. |

Use source exclusion plus redaction of known secrets, credential forms and sensitive fields. Arbitrary dictated words can be sensitive. Never promise to identify all secrets someone speaks. Cap text fields at 4,000 bytes and flag truncation. Bound both writers, rotate each at 20 MB with three files maximum, use private 0700/0600 directories/files without links. Provide `voice-kit logs show`, `export` and `delete` across both locations including rotations, with private explicit export destinations. No upload. Drop records and report a code on disk failure. Validate with synthetic dictated text that must survive, and secret, tool-content and mute markers that must not. Coordinate with #2028.

**Build writer (#2087).** Linux x86-64 bridges advertise `voice.debug.v1` with the authorized registration inventory. The app binds each saved grant to account, paired device, service and registration binding. A Start can carry `local_debug: true` only with a valid bound selection and the advertised capability. Older clients omit the field. Turning off aborts the active session and clears pending log records. An explicit revocation records one fixed `session_end` with reason `revoked`. An explicit Stop records `stopped`. A transport that ends without an explicit boundary discards pending records. A provider which does not offer `local_debug` gets no debug ID. It can still be used with bridge-side logging enabled.

Build stores UTF-8 JSON Lines at `<state-root>/voice-logs/voice.jsonl`, with `voice.jsonl.1` and `voice.jsonl.2` as older files. Each line has `v: 1`, `session_id` and UTC `at`. The fresh UUID in `session_id` is also the service `debug_id` when selected. A `tool_call`, optional `tool_arguments`, `permission` and `tool_result` join by `session_id` and numeric `call`. Tool results carry a fixed `outcome` and `duration_ms`. A reader or exporter can acquire a shared lock on the verified directory descriptor to coordinate with the writer's exclusive lock. Read, export and erase are tracked in #2088.

**Pre-Mute requests (#2123).** The bridge can keep bounded, allowlisted dictated fields from supported v1 calls when it can tie them to a request the user finished saying before the gate closed. Tool details from that request can be saved after Mute. EdgeInstant and calls tied to stale, damaged or ambiguous input contribute only fixed tool and outcome metadata. The bridge never stores transcripts or uses raw prompts, starting maps, announcements, tool results or other payloads as log sources. Build filters credential-shaped text before queueing. Ordinary dictated words can repeat terms present in the model's context. A service's own heard and spoken text depends on its implementation of `local_debug`, with kit logging covered by #2088.

## The code-only kit

The extracted kit starts on the EdgeInstant adapter and gains the v1 service interface in milestone 2. It can be forked or skipped. Use `~/.config/build-voice/desk.toml` (0600) for its local settings. This example assumes the user already has the files and has started a server. The kit does not start or manage that server.

```toml
version = 1
[stt]
adapter = "nemotron"
file = "/home/alex/models/voice/nemotron-speech-streaming-en-0.6b.nemo"

[chat]
adapter = "openai"
base_url = "http://127.0.0.1:18742/v1"
model = "my-local-model"

[tts]
adapter = "pocket"
folder = "/home/alex/models/voice/english"
voice = "alba"

[prompts]
profile = "standard"
```

Native structured calls are the public default in milestone 2. For milestone 1 and the documented Dory recipe replace **only** the chat table. The server in the guide uses a private socket. The adapter supplies its own Standard profile.

```toml
[chat]
adapter = "dory"
socket = "/run/user/1000/dory/server.sock"
model = "dory"
```

Accept one private socket or explicit loopback HTTP base with fixed `/v1`, no embedded credentials, redirects or proxies. For a keyed server allow a credential name only. A different voice selects another available embedding. A different STT or TTS engine selects an installed adapter and its file or folder. Validate paths and schema before loading. Config never imports arbitrary Python or runs shell strings. A new engine requires an adapter in the author's installation. Keep only Nemotron and Pocket as supported speech adapters initially. Validate interchangeability with second, synthetic adapters in tests. On edits, validate, wait for idle and reload the kit, preserving its registration. Profiles are snapshotted at conversation start.

### Four replacement interfaces

| Part | Contract |
|---|---|
| Streaming recognition | `reset(session)` clears state and hints. `favour(names)` replaces up to 400 permitted names of 60 characters each for the next sentence. Unsupported hints are a declared no-op. `feed(pcm,start)`, `flush()`, `cancel()` produce `{session,until,words,end}`. Replace the partial since last end, commit once on end. Report progress in input samples about every 200 ms. Nemotron resamples to 16 kHz and relies on pauses. An explicit end marker also works. Reject stale generations. |
| Decision model | `respond(messages,tools,cancel)` yields text fragments, complete typed calls and final status. `result(call_id,output)` appends a matched result before continuing. Text alone never executes in the generic adapter. Cancel stops generation and discards incomplete calls. Keep model context bounded, trim whole completed exchanges and preserve outstanding IDs. |
| Synthesis | `speak(id,text)` yields tagged PCM16 mono 24 kHz chunks and an end for that ID. `stop(id)` drops queued text and interrupts synthesis. Ignore late chunks. Adapt sample rate inside the adapter. Keep alignment from phrase to sample ranges for cuts. |
| Prompts | `load(adapter,profile)` returns validated immutable rules, descriptions, examples, named notes and revision. The adapter renders them in its own format. No authority to define tools, supply permissions, paths or executable expressions. |

**Generic chat.** POST `/v1/chat/completions` using [Chat Completions](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create/) with `model`, role messages, `stream:true` and negotiated schemas wrapped as `{type:"function",function:{name,description,parameters}}`. Omit tools when empty. Support a complete JSON response or streamed SSE. Assemble `delta.tool_calls` per choice and index, require a stable ID and offered name, bound buffers and validate the complete argument object at completion before forwarding. Map backend IDs to unique service call IDs. Append `assistant.tool_calls` then one `role:"tool"` message with matching `tool_call_id` per result. Reject incomplete or conflicting calls. Never infer success from prose. A text-only chat backend can operate with tools disabled.

**First profiles.** Ship a built-in Standard per supported adapter and allow `file="/home/alex/prompts/brief.json"` instead of `profile`. Validate a private, no-follow, ≤64 KiB JSON file once at session start. Keep a compatible last good version or fall back to built-in Standard with a fixed warning. Preserve Dory's format 1 prompt/tools/examples/notes and 4,000-token limit. Native chat gets structured examples without Dory grammar or tokenizer calls.

**Later, editor integration.** Follow `origin/build/agent-prompts` at `2aca6d0ab`, `agent-prompts/voice-dory/`. An optional `folder` selects `active.json` (`{"format":1,"profile":"brief"}`), `profiles/brief.json` and editor metadata `agent.json`. Preserve reserved Standard, atomic `status.json` with in-use ID, hash, tokens and sanitized error, and changes on the next conversation only.

### Extract by responsibility

Based on `origin/build/voice-seven-tools` at `cbb10c6d2`, under `scripts/voice-seven-tools/`. Reconcile #2020 and #2035 before extraction. Several files contain more than one responsibility.

| Group | What to take and change |
|---|---|
| Useful with any model | Extract the request loop from `dory_mode.py`, subprocess supervision from `helpers.py`, recognition and synthesis wrappers from `ears.py`, `speech.py` and `dory_helpers.py`. Keep engine internals behind their adapters. Share `hearing`, `lag`, `gaps`, `voice`, `echo`, `near`, `far`, interruption, bounded queues, cancellation, withdrawal and unknown-write handling. Share `prompt_folder` file reading and `transcript` rotation ideas. Keep language heuristics like `cut_off` and `unclear` replaceable. No remembered names across sessions. |
| Dory only | `dory_helpers.write` currently reads `delta.content`. Isolate `dory_calls.Pieces`, `dory_words`, `dory_memory` synthetic user results, `whom.form` grammar, custom aliases, example rewriting, retry/claim repairs, `prompts.py` parsing, `MAIN/ASIDE` warming, `id_slot`, `cache_prompt`, `/apply-template`, `/tokenize` and loop tuning. The server flags move to the guide. Dory-specific wording repairs never run for native calls. |
| Build specific | Reuse `front.py` readiness and session lifecycle and `line.py` pacing with the v1 events. Keep the seven-to-eighteen mapping (`build_side.py`) only where an adapter requests aliases. `on_screen`, `pointing`, `questions`, `which`, `chosen`, `by_ear` and `own_words` help resolve Build references. Use structured names and permitted `get_context` instead of scraping instructions. Only the SPA decides access, target validity, approvals and effects. |

Use the trial's 0.3 s speculation pause and 1 s reply delay as starting points for tuning recognition and replies. The legacy EdgeInstant Dory recipe keeps its 1.6 s quiet interval for changes. Build v1 permissions use the turn's originating request and its input loss state. Cancel speculation on more speech, discard lagged fragments and request repetition. Require on-screen approval for Ask. Omit the EdgeIn proxy, Needle, mode web page, switch-over scripts and model downloader. Require a test with no Dory modules installed and a strict mock server rejecting every nonstandard field. Fragment two native calls, mix in literal `send(…)` prose and verify only the two structured requests reach the mock Build side.

## Install, update and remove our code

From a verified tagged checkout of the future kit, as the bridge user, use one entry point. These are proposed commands. The owner prepares the model files, server and TOML separately. `--channel dev` targets the separate dev root. Default is production.

```sh
./voice-kit install desk --config "$HOME/.config/build-voice/desk.toml"
./voice-kit doctor desk
./voice-kit update desk
./voice-kit remove desk
```

- Initial target is Linux x86-64 with systemd user units, working unprivileged bubblewrap namespaces, Python 3.12, uv and an NVIDIA card for the documented server. The kit itself uses CPU speech helpers. No required CUDA for a separately provided native chat backend. Other platforms and cards can implement the API independently.
- Install our tagged code into `~/.local/share/build-voice/desk/` and hash-locked Python packages into isolated environments. Trial pins include aiohttp 3.14.5, NeMo 3.1.0 with torch/torchaudio 2.9.1+cpu and Pocket TTS 4.0.1 with torch 2.16.0+cpu. Re-lock each minimal environment, remove unused trial packages and audit transitive dependencies for bundled models or GPU runtimes. Require CPU wheels. Estimate 1–3 GB of package downloads and 6–10 GB installed on a cold system, pending clean-machine measurement. Show actual sums and cache hits before installation. No dependency resolution at voice startup.
- Keep the trial's `sandbox.sh` isolation for STT and TTS. Read-only code, interpreter and selected model files, temporary memory-backed scratch, no home, network, GPU, inherited credentials or telemetry. The front process needs the selected chat socket or loopback and the service socket. Restrict its file access, run under `systemd --user` with private runtime directory and 0077 umask, and disable core dumps. An independently running chat server has its own security boundary. The kit cannot sandbox it retroactively.
- `doctor` works before registration. Report one remedy per missing prerequisite with a local guide link. For example, “Nemotron file missing — What you need / Speech”, “Pocket tokenizer missing — What you need / Voice”, “Chat server refused connection — Start a server”, “No native tool calls — Change a model”, “Socket is shared — Register privately”, “User namespaces disabled — Install on Linux”. Check schema, locked packages, permissions, free space, helpers, model availability, server identity/model and bounded synthetic chat/tool round trip. Check Dory-specific endpoints only for that adapter. Check driver and free card memory where applicable before a local Dory launch in the guide. A running non-Dory server need only pass its API checks. No microphone or real actions. Never print secrets, responses or file contents.
- Create the user unit, start and check readiness before atomically registering. On a missing package, failed sandbox, inaccessible model, occupied listener, missing card or out-of-memory failure, identify the remedy and stop. Never kill a listener, disable isolation, replace a different registration, pick another GPU or install system packages. On server loss after installation show Not running or Starting and end any affected session.
- Serialize changes per instance. Update from a chosen verified tag, stage a new environment, wait for idle or report busy, then switch and check. Roll back code and unit on failure. Keep the same service ID, socket, TOML, policy and profiles. Remove only the matching managed entry, unit and kit environment while idle. Retain user models, server, configuration and logs, and say how to delete them. Do not restart Build or stop other services.

## Guide page draft · What you need

A **bridge** is the Build program running on your computer. It connects your app to a **voice service** there. If you already have a compatible service, skip this page and register it. For the example below, you supply the files and run the chat server yourself. Download on a different machine and copy verified files over if this computer stays offline. The running kit needs no cloud.

These are the trial's versions. The commands below are a proposed manual recipe for a second machine, unrun in this design task. Sizes are decimal bytes from the makers' file metadata for the exact revisions. Follow each maker's terms.

| Component and source | File | Bytes | When needed |
|---|---|---:|---|
| [NVIDIA Nemotron Speech](https://huggingface.co/nvidia/nemotron-speech-streaming-en-0.6b/tree/ebe59e5a817142986528bbbee5dba8db7b38ed50) | `nemotron-speech-streaming-en-0.6b.nemo` | 2,473,041,920 | Streaming English STT |
| [NVIDIA Dory 2.0 4B](https://huggingface.co/nvidia/NVIDIA-Nemotron-Labs-Dory2.0-4B-GGUF/tree/a08b6fd522cfca5b2a5d63cb075073da944125c9) | `NVIDIA-Nemotron-Labs-Dory2.0-4B-BF16.gguf` | 8,243,634,912 | Only to make your own Q5 model |
| [Kyutai Pocket TTS without cloning](https://huggingface.co/kyutai/pocket-tts-without-voice-cloning/tree/0fc18535ef60b43603130f82832a2b6dbbe6b04b/languages/english) | `languages/english/model.safetensors` | 219,029,196 | English synthesis |
| Same Kyutai revision | `languages/english/tokenizer.json` | 245,020 | Tokenizer |
| Same Kyutai revision, [Alba by Alba MacKenna](https://huggingface.co/kyutai/tts-voices#alba-mackenna) | `languages/english/embeddings/alba.safetensors` | 6,244,152 | Example voice |

**With your own running chat server**, the four speech inputs total 2,698,560,288 bytes. **With the manual Dory recipe**, all five total 10,942,195,200 bytes before Python packages, compiler, CUDA or llama.cpp. The trial's “11 GB” describes a different installed tree. No Needle, Cactus, EdgeIn, Parakeet, other languages or voice cloning files are needed. See [NVIDIA speech terms](https://www.nvidia.com/en-us/agreements/enterprise-software/nvidia-open-model-license/), [Dory terms](https://openmdw.ai/license/1-1/), [Kyutai's usage conditions](https://huggingface.co/kyutai/pocket-tts-without-voice-cloning) and [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).

**Capacity.** The trial reports Nemotron at 1.5 GB RAM running, up to 5.5 GB loading plus 2.5 GB temporary unpack space and 30–45 s startup. Pocket runs on two CPU threads, allow roughly 1–2 GB RAM initially (estimate). Both use CPU, no VRAM. The trial's Q5 Dory server used about 3.6 GB VRAM and loaded in about 12 s. Allow at least 4,500 MiB free before starting it and roughly 3–5 GB host working space including mapped weights (estimate). Aim for 16 GB system RAM with ample free memory, four or more modern CPU cores and a 6 GB or larger NVIDIA card. Stagger cold starts. These are planning figures, not measured minima. Supply your own server's requirements if different.

### Get the speech files

With HTTPS `curl` and `sha256sum`, work in a new private directory. The trial placed the Alba embedding beside the tokenizer. The checks below use the trial's `setup.sh` digests. Stop on any error.

```sh
set -eu
umask 077
mkdir -p "$HOME/models/voice/english"
cd "$HOME/models/voice"
hub=https://huggingface.co
asr=$hub/nvidia/nemotron-speech-streaming-en-0.6b/resolve/ebe59e5a817142986528bbbee5dba8db7b38ed50
tts=$hub/kyutai/pocket-tts-without-voice-cloning/resolve/0fc18535ef60b43603130f82832a2b6dbbe6b04b/languages/english
curl -fL --proto '=https' "$asr/nemotron-speech-streaming-en-0.6b.nemo" -o nemotron-speech-streaming-en-0.6b.nemo
curl -fL --proto '=https' "$tts/model.safetensors" -o english/model.safetensors
curl -fL --proto '=https' "$tts/tokenizer.json" -o english/tokenizer.json
curl -fL --proto '=https' "$tts/embeddings/alba.safetensors" -o english/alba.safetensors
sha256sum -c - <<'SUMS'
283638054c44f6794e74fe9af9048d78a6d9d6c058c12131856c7859a62ac9cd  nemotron-speech-streaming-en-0.6b.nemo
4c56cbd171c63e8a26ea61f5d48b8a0cd8f3c51f4652c0ab9a19bfcced8c931d  english/model.safetensors
f498428e1eafee50492f7be13dc9bfafcfc12e508cd0eb1b01c92ecd5d8c6687  english/tokenizer.json
5850f417028fb2bf6de31e5e395e56ee7a21ac0e52ef31aebd4a6a2847d72e9c  english/alba.safetensors
SUMS
```

### Optional · build and run Dory yourself

Skip this section for a running native tool-calling server. The trial uses the [Dory support branch in llama.cpp PR 32766](https://github.com/ggml-org/llama.cpp/pull/32766), which was open at design time. Use the exact trial commit, a matching C++ toolchain, Git, CMake and [CUDA Toolkit 12](https://developer.nvidia.com/cuda-toolkit-archive) with its supported driver. See [llama.cpp](https://github.com/ggml-org/llama.cpp/blob/master/LICENSE) and [NVIDIA's toolkit terms](https://docs.nvidia.com/cuda/archive/12.8.1/eula/index.html) for the chosen version. You supply the runtime including `libcudart`, `libcublas` and `libcublasLt`. Nothing from the trial's cached `lib/` ships. Verify the pinned source before building. A changing PR never changes installed systems. After merge, qualify a specific upstream release against both the voice traces and the Dory server settings before updating the recipe.

```sh
set -eu
cd "$HOME/models/voice"
git clone --no-checkout https://github.com/shan18/llama.cpp.git
cd llama.cpp
pin=c7a2009584dce855eb7dece379010e89f1ceb521
git checkout --detach "$pin"
test "$(git rev-parse HEAD)" = "$pin"
cmake -S . -B build -DCMAKE_BUILD_TYPE=Release -DGGML_CUDA=ON
cmake --build build --config Release --target llama-server llama-quantize -j 4
cd ..
```

NVIDIA's pinned repository lists BF16 only. For the trial's conversion, budget about 12 GB peak disk for source plus output alone, 8–12 GB available system memory and a few minutes on a six-core SSD desktop. These are estimates, excluding downloads and compilation. When the Q5 model works, you can delete the BF16 file yourself. The kit never touches either Dory file.

```sh
set -eu
cd "$HOME/models/voice"
dory=https://huggingface.co/nvidia/NVIDIA-Nemotron-Labs-Dory2.0-4B-GGUF/resolve/a08b6fd522cfca5b2a5d63cb075073da944125c9
curl -fL --proto '=https' "$dory/NVIDIA-Nemotron-Labs-Dory2.0-4B-BF16.gguf" -o BF16.gguf
echo '9cbc59e3100d768affe4372fb0cc5cbc2ed28c3e19529171aadd254f344ccd17  BF16.gguf' | sha256sum -c -
./llama.cpp/build/bin/llama-quantize BF16.gguf dory.gguf Q5_K_M 6
```

An alternative is [Niru AI's Q5_K_M](https://huggingface.co/niruai/NVIDIA-Nemotron-Labs-Dory2.0-4B-GGUF), 3,031,298,784 bytes. **Untested by us.** Its card names the same commit. It uses an importance matrix and its hash differs from the trial. Do not assume identical behavior, memory or accuracy. If you trust this third party, use the following in place of the BF16 download and conversion, with a fresh destination.

```sh
set -eu
cd "$HOME/models/voice"
niru=https://huggingface.co/niruai/NVIDIA-Nemotron-Labs-Dory2.0-4B-GGUF/resolve/6f16393cbbf5ad26a29b52dbc61e57852aaeac87
curl -fL --proto '=https' "$niru/Dory2.0-4B-Q5_K_M.gguf" -o dory.gguf
echo '160c72542e43f74b30bcd0d5cf7bf6e081796ff50fb8a56956aa39963a95cd5c  dory.gguf' | sha256sum -c -
```

Start the server separately in a trusted environment. This example adapts the trial's `sandbox.sh` and `dory_helpers.py` flags for a manually run process. It does **not** isolate that process from your home or network. Keep the terminal open. Substitute the actual runtime path in `desk.toml`.

```sh
set -eu
umask 077
cd "$HOME/models/voice"
install -d -m 700 "$XDG_RUNTIME_DIR/dory"
LLAMA_ARG_OFFLINE=1 ./llama.cpp/build/bin/llama-server -m dory.gguf --alias dory \
  --host "$XDG_RUNTIME_DIR/dory/server.sock" --no-ui --no-slots --log-disable \
  -ngl 999 --batch-size 512 --ubatch-size 512 --flash-attn on --no-context-shift --jinja \
  --ctx-size 16384 --parallel 2 --kv-unified --reasoning off --checkpoint-min-step 0 \
  --no-cache-idle-slots --cache-ram 0 --cache-type-k f16 --cache-type-v f16 \
  --override-kv dory2.num_loops=int:2,dory2.recurrent_kv_cache_mode=str:last_loop
```

## Where the code lives

Zech chose a separate public repository for the kit. Create or publish it only under a later, explicit instruction.

| Concern | In Build | Separate kit and how we keep it working |
|---|---|---|
| Releases | One commit can change both sides, but every model experiment travels with the app. | Version the kit independently with semantic versions. Publish supported service majors, feature set and minimum Build capabilities for each tag. Keep legacy as a bridge adapter. |
| Contract | Rust and SPA can share fixtures directly. | Build owns the normative service schema and synthetic traces. Consume the same versioned, checksummed contract directory with the checker and tests. Pin the package version. No private Build checkout or model required for a fork. |
| CI | One integration job is convenient, but Python, CUDA and model setup do not belong in normal Build tests. | Both sides run the same CPU traces. Kit tests use mock STT/chat/TTS plus a fake bridge. Build tests use a fake service and exercise WSS, desktop and peer admission. Compare copies for drift. |
| Joint changes | Atomic upgrade hides version skew in development. | Add opt-in support on the receiving side first, then the sender. Before a tag, test real bridge plus pinned kit with fake backends, current and previous supported tags in both directions, old app/bridge/legacy combinations and a real local machine separately. Fail incompatible combinations before capture. |
| Forks and licensing | A fork carries the entire product and its dependencies. | A fork can choose different models or replace the pipeline behind the same contract. Keep credentials, lab state, model assets and Build transport code out. |

### Licence · Apache-2.0

[AGPL-3.0-only like Build](../../LICENSE) keeps source-sharing obligations for distributed changes and modified network services, while [Apache-2.0](https://www.apache.org/licenses/LICENSE-2.0) lets people distribute changes without opening their source, subject to its notice and other terms. Zech chose Apache-2.0 for the kit, API description and `voice-check` on 28 December 2026, so authors can reuse and adapt them freely while Build keeps its current licence. This settles the terms. Publishing still needs their go.

**Provenance check.** The [current project terms](../../README.md#license) still apply until the owner authorizes a different release. Git history for the proposed extraction files at `cbb10c6d2` shows Zech Zimmerman as author and committer across 87 commits, with Claude co-author trailers. The profile folder history at `2aca6d0ab` also names Zech. No conflicting licence header, attribution to copied third-party code or import of Build's separately licensed transport surfaced in the inspected kit files. [CLA `4](../../CLA.md#4-right-to-relicense) allows the owner to relicense covered contributions. Git authorship alone does not prove rights. Recheck the final file list and any intervening contributions for ownership or signed grants before publication. Exclude or replace any uncertain material. Write the public specification, fixtures and checker under the chosen terms without importing bridge implementation code.

Include the chosen licence, copyright, modification and any applicable third-party notices. Audit any copied code independently. No bundled wheels, models, llama.cpp binaries or CUDA libraries. Recheck the release archive against that list. The model and runtime links on “What you need” are for users obtaining those components independently.

## Guide map

1. **Choose a path.** Define app, bridge and local service. Show where audio goes and who can hear it. Choose “connect a service”, “use the kit” or “write one”. State off by default, no audio storage by Build or the kit, third-party trust and hosted HTTPS visibility. Until #1939 is checked with a real Bluetooth headset, put this warning here and in settings. **A microphone that delivers its sound more than about 0.3 s late can still send the last moment of a mute if the browser hasn't reported the delay by the time the microphone opens, as on the first press of push to talk or just after you switch microphones. Safari and Firefox never report it. Even when the browser reports the delay, a microphone close to or beyond the 2 s limit can still send the end of a mute.**
2. **What you need.** Use the page above, including CPU/RAM estimates, tested revisions, checksums, manual downloads, optional Dory build and the untested alternative.
3. **Start a server and install on Linux.** Native chat first, Dory recipe second. Show the TOML, doctor output, private runtime folder, expected startup delays, update, rollback and removal. Explain that someone else running a server may see the text.
4. **Register privately and turn on voice.** Show both JSON examples, file modes, Refresh, status messages, legacy behavior and how to remove one entry. Pick a service, copy or edit permissions and try “What page is open?” with effects on Never. Confirm that Stop releases the mic.
5. **Change a model or voice.** Replace one table, verify a structured call, select a local profile, inspect any fallback warning, revert and verify saved permissions. Explain the difference between an agent's question and a Build approval.
6. **Write a voice service.** Follow the no-tools handshake, stream audio, handle interruption, add optional features, simulate a refused tool and run `voice-check`. Link schemas, examples, compatibility matrix and version history.
7. **Privacy and troubleshooting.** Explain Mute versus Hold, lost speech, stale targets, uncertain writes, injection, same-user impersonation, background voices, server logging, isolation and what Always allows. Find, export and delete optional text logs. Give remedies by error code and a way to disable voice without disturbing work.

## Delivery order and release checks

Zech has seen the config and API and approved milestone 1. No public repository, release or published guide in milestone 1. The labels below describe proposed work.

| Order | Deliverable and dependency | Risk and acceptance evidence |
|---|---|---|
| 1A | Agree on registration, app capability and selection fixtures. | Medium. Preserve the single legacy offer. |
| 1B | Registry, reload and bound admission over WSS, desktop and peer paths after 1A. | High. Empty to populated without restart, two EdgeInstant entries, stale proofs, single slot and takeover races. |
| 1C | Cached picker, permission migration and copy in parallel with 1B against 1A fixtures. | High. Offline paint, switching back, unchanged model swaps, two-tab edits and no implicit grants. |
| 1D | In parallel extract standalone Dory privately after reconciling #2020/#2035. Keep EdgeInstant, manual setup, user-supplied server, Standard and doctor. | Medium to high. No model acquisition. Preserve `session.build` negotiation and `tell_talking`. |
| 1E | Join B–D on a private second computer. | High. Real setup, both speech recovery tests below, permissions, rollback and legacy continuity. No dependency on service API v1. |
| 2A | Freeze v1 schema, public synthetic traces and licence after the private trial. | High. Confirm provenance and explicit approval before creating the public repository. |
| 2B | Build the bridge and kit v1 adapters and standalone checker against 2A in parallel with native chat and the guide. | High. Hostile frames, cuts, cancellation races, bounded memory, old clients and a native model with no Dory code. |
| 2C | Integrate local opt-in logging with #2028 alongside 2B. | High. Useful dictated arguments retained, mute and secret markers absent. Defer API transcripts. |
| 2D | Verify both sides together and repeat the second-machine test from the guide. | High. Qualify supported versions before authorized publication. |
| Parallel | App work #2038 under #1883 for Always verdicts and #1939 for delayed microphones. | High. Separate from the kit and design review. Keep the slow-mic warning until #1939 passes. |
| Later | API transcript events, another speech engine and editor-managed profiles. | No first-public-release dependency. |

**Kit and bridge recovery tests for milestone 1.** Preserve `DoryMode.tell_talking` at `cbb10c6d2`. It constructs both `input_audio_buffer.speech_started` and `input_audio_buffer.speech_stopped` dynamically. After a spoken update, check that a genuine new request restores ordinary handling while calls belonging to the update remain unprompted. After lost sound, check refusal of changes and recovery on a genuinely fresh request. Include a slow recognition case. Lose the opening “don't” at time T, with the first recognized words at T + 1,600 ms. Dory estimates the start by subtracting 500 ms, so it reports T + 1,100 ms. That clears the bridge's 1,000 ms threshold numerically, even though the utterance began in the gap. Require `incomplete` and `part_not_heard` for the effect. Use independent capture evidence from the app to retain the loss until a distinct clean request. This is a regression requirement. Today's estimator has not been tested here.

**Build v1 request and permission tests.** Drive the real preview UI from a synthetic service and verify ordinary requests in isolated Chromium over HTTPS and WebRTC with a real bridge. A forged approval, spoken “yes”, transcript, tool call or synthetic speech event must never accept the dialog. Exercise the first user request after a dropped announcement and a response to the announcement alone. Use 40 ms blocks to check a 160 ms reply, steady noise, and responses starting 1.4 and 1.6 seconds after speech against normal Always, Ask and Never policy.

Drop one block early in a four-second request and check `part_not_heard` with zero effects. Verify recovery on the next request without a quiet interval and check that a loss outside the request leaves it eligible. Also exercise a temporary send backlog whose blocks all reach the bridge in time. A silent second press or new sound on an open mic must preserve the original reply and its continuation's filed or uncertain result. An independent fresh request can perform the same action with its own record.

Check a correctable argument error followed by a valid call on the same connection. Test decline, approval, stale preview and policy changes, plus the #2038 verdict matrix. Verify the resulting preview, refusal or effect using Build's actions and results. These checks are outside the author checker.

**App release evidence.** Extend the [voice security checklist](<Voice Agent Security Checklist.md>) with service substitution and untrusted-service cases. In `spa/src/core/voiceAgent/audio.js`, `OPENING_SECONDS` is 0.4: the sound that an opening microphone discards. A longer delay that the browser has already reported makes it longer, up to `LONGEST_OPENING_SECONDS`, which is 2. Test delayed input beyond that window with unique synthetic markers spanning mute, unmute, push-to-talk, device changes and Stop. Check the worklet, app handoff, bridge and provider boundary for any muted samples even after reopening. Include a slow Bluetooth device. Only the app can fix capture timing. This belongs to #1939 and app release validation. Neither the service checker nor a design review establishes microphone safety.

**Second-machine exit test.** With no trial cache, follow the private notes in milestone 1 and the candidate guide in milestone 2. Supply the models independently, install code, run doctor and select the private socket without restarting the bridge. Complete a lookup, decline an Ask, run a permitted Always, interrupt a reply and switch services and back. Verify offline operation, memory and download figures, clean removal and a still-working legacy service. In milestone 2 also swap the chat model, run `voice-check` and verify log deletion. Record actual versions, measured peaks and failures before calling the recipe tested.
