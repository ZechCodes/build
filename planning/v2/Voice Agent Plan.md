# Voice agent plan

Design for #1883 and #1886 against Build `da20b3138973f4a842208e0f10a7af2e380d143b`. Proposed files and
wire names below are implementation work. The [security checklist](<Voice Agent Security Checklist.md>)
defines the evidence required to enable them.

**Prove a conversation first.** From another computer, use the dev SPA over its approved WebRTC
connection to The Beast. Speak, hear a reply, then talk over it. Keep an active terminal and task sync
running. V1 needs one provider, headphones, Start and Stop. It needs no model tools, new relay behavior
or permanent UI. Do the equivalent proof on the selected HTTPS path if issuer policy requires it. Never
change a device's policy to make the demo work.

[Setup and flag](#enabling-a-provider) · [Transport](#a-dedicated-voice-stream) ·
[Providers](#provider-contract) · [Controls](#transition-table) · [Tools](#build-context-and-tools) ·
[Announcements](#announcements) · [UI](#shared-controls) · [Lab decisions](#measurement-decisions) ·
[Slices](#implementation-slices)

## Ownership

One SPA document owns the conversation, capture, playback clock, user intent, context, tool execution and
announcement queue. The provider bridge owns an expiring inference slot and a protocol adapter. It never
needs access to the target bridge. For example, a phone using The Beast for speech can read a task on
Goblin while the editor shows a third project. The phone sends authorized tool calls directly to Goblin.
Only the permitted result comes back into the conversation.

```text
browser   mic → worklet → gate → sealed voice stream → provider bridge → local WebSocket → model
          ear ← worklet ← ring ← sealed voice stream ← adapter         ← local WebSocket ← model
          voice controller ↔ scoped SPA services ↔ target device contexts ↔ normal RPC and changes
```

A second tab or phone starts a new conversation. No device handoff, hosted inference, cloud fallback,
recording upload, automatic installation, camera or screen capture. A voice session can end without
ending a task, agent, shell, device connection or pending Build write. In this document an **Opening** is
the bridge's authenticated allocation for a device session. It can expire even if a socket survives.

File names below are relative to `spa/src/core/` for JS and `bridge/src/` for Rust unless qualified. Read
[Build architecture](../../ARCHITECTURE.md) for the existing boundaries.

## Enabling a provider

1. The machine owner installs and starts their chosen runtime separately, under a restricted account or
   sandbox. Pin reviewed runtime and model revisions, disable recording, prompt logs and outbound access,
   and expose only IPv4 loopback on the bridge host. A private network namespace needs a private, fixed
   forward to that loopback or a colocated socket adapter. Test reachability from the bridge's namespace.
   Never publish a LAN port. Protect the raw service from other local users and browser origins, using a
   private namespace or local authenticated proxy if necessary. Build pairing protects the Build path
   only.
2. Add an owner-only `voice.json` under `BridgeConfig.state_root` (`config.rs`), e.g.
   `~/.local/state/build-dev/voice.json`. Proposed minimal file below. Read on startup like other
   channel-local settings, outside source trees and sync. Use the supported channel management workflow
   to apply it. Missing, unsafe permissions, symlinks, unknown fields or invalid values disable voice
   alone. Removing the file and restarting retires the capability. No remote configuration RPC.
3. On that channel's SPA, enable **Settings → Voice agent (experimental)**, select the inference device
   and model, review where speech and selected Build data go, and press Start. Permission is requested
   only on that gesture. Stop before changing providers. A new deployment or device selection never
   starts capture.

```json
{"enabled":true,"adapter":"edgeinstant","model":"EdgeIn-Omni-2B-INT8","port":18611}
```

Allow only registered adapters and a numeric port 1024–65535. Each adapter fixes `127.0.0.1`, scheme,
readiness path and `/v1/realtime`. No URL, DNS, proxy inheritance, redirect, user-supplied headers or
process command. Model is a bounded display identifier checked against the configured runtime where
possible. If credentials are needed, resolve a local protected credential reference inside the adapter.
Keep Build credentials out of the runtime. For NVIDIA use `voicechat` and its configured local port (the
client example uses 8080). [EdgeIn INT8 weights](https://huggingface.co/EdgeInstant/EdgeIn-Omni-2B-INT8)
are CC BY-NC-SA 4.0. Eligible local experiment only. Ship neither weights nor vendor runtime.

**Two opt-ins.** Initially expose the setting only in local Vite development or `BUILD_CHANNEL === "dev"`
(`spa/src/config.js`). The account-scoped preference in `localUiState.js` defaults false. An explicitly
enabled test build can exercise packaged desktop later. Production stays off pending qualification. Off
means no voice mounts, provider connection, subscriptions, worklet, ticket or mic prompt. Turning it off
runs Stop immediately. An enabled bridge alone grants no new target permissions.

**Wire.** Take the next additive API minor at integration (base 3.61.0), update `api/mod.rs`,
`fixtures/api/versions.json`, greeting fixtures and both API contract suites. Keep the SPA range and
transport protocol version. Add `voice.duplex.v1` and a `voice` descriptor to authorized greetings only
when configured and mounted. Filter at greeting composition, including
`app/runtime/terminals.rs::session_greeting`, `app/session_control.rs`, `app/session_leaves.rs` and HTTP
Opening POST/PATCH. A static registry entry cannot prove an active mount. Serve a bounded immutable
snapshot from a startup service, including last readiness observation, never a provider dial in hello.
Refresh at greeting, explicit picker refresh via the authenticated voice handshake, and session open. An
authorized refresh returns the current descriptor then closes without allocating a model slot.
Availability is advisory until admission.

`changeEvents.js` records per-device support through `bridgeApi/v1/index.js::capabilitiesOf` with false
defaults in `NO_CAPABILITIES`. Mirror `taskReviewSupport.js` for cache writes under current greeting
authority. Paint settings and Start from cached support. Show the reason in settings for missing, stale
or incompatible support. Dispatch only via `deviceContexts.js::whenGreeted` with the current adapter,
account, paired key, epoch, exact Opening and selected carrier descriptor. Recheck after waits. A missing
feature, malformed descriptor, unsupported carrier or old desktop disables that choice. No probing
unknown verbs, version inference, or reuse of `models.audioInput`. Older clients ignore the additive
fields. An old target may still serve supported reads independently of the provider.

## A dedicated voice stream

`deviceTransportSelection.js` and `spa/src/connection.js` still decide the application path. Open voice
on the **provider's** current path. The control and audio messages below use a dedicated ordered stream.
No audio in RPC, `changes.subscribe`, Application SSE, file attachments, PTY messages, diagnostics or the
write journal.

| Path | Admission and isolation |
| --- | --- |
| WebRTC direct or TURN | Keep `peerChannelBindings.js::CHANNELS` and `rtc.rs::NEGOTIATED_CHANNELS` as required app/0 and term/1. On configured peers add a separate negotiated, ordered reliable DataChannel `voice/2` (label `voice`, id 2). Bridge creates its end alongside peer creation, idle until authenticated. `peerLink.js` creates the SPA end lazily on the existing SCTP association after greeting. Reuse it for successive logical sessions, each with fresh proof. Exclude from required open, `peerFrames`, signaling diagnostics, app stall watch and terminal binding. Failure disables voice alone. TURN forwards encrypted traffic. |
| Build WebSocket relay | `rendezvous.js` and `sessionSwitch.js` keep session minting and `rtc.*` signaling only. `carrier.rs::FrameIntake` refuses application frames with `relay_is_not_a_data_plane`. No voice messages, loopback proxy or fallback on that socket. No viable direct/TURN path means voice unavailable for RTC. |
| Personal or hosted HTTPS | Require `transport.voice_websocket = {version:1, protocol:"build.voice.v1"}` in the live Opening, independently of `terminal_websocket`. REST issues a ticket. A separate WSS on the verified authority carries voice. Keep REST/SSE, terminal WSS and any terminal-only RTC compatibility untouched. Missing WSS means unavailable even if terminals work. Never dial RTC behind issuer policy. |

### Proving the caller

Only the verified user of the paired provider device can open voice. An agent, MCP client, guest or
unverified local caller has no admission path. HTTP read-only grants cannot open it. A configured
provider exposes no right to read or mutate target-device data.

**RTC.** Start from `carrier.rs::open_verified_relay` and `app/rtc.rs::rtc_offer`. Pass a narrow
authorization/codec handle into the peer from its exact verified device Opening. Require
`CallContext::is_verified_device`, current peer membership, greeted app channel and live Opening. Recheck
the exact allocation (`execution/context.rs`, `execution/session.rs`). A session ID alone is insufficient. The SPA
uses the matching `session.js` handle. Exchange an encrypted begin, fresh single-use bridge challenge and
matching response under the existing app session envelope on channel 2, bound inside to voice role,
device, parent session, bridge epoch, attempt and peer generation. Expire in 5 seconds. Reject wrong
channel, direction, replay and unknown fields before admission. A challenge is consumed atomically. The
app key remains inside the carrier codec. Do not pass voice through `RidingChannel::accept`, register a
new app route or treat a client LAN hint, DTLS channel label or outer routing field as authorization.

**HTTPS.** Follow `http/runtime/terminal_tickets.rs`, `http/terminal_upgrade.rs`, `http/listener.rs` and
`http/runtime/renewal.rs` with separate Voice tickets, permits, binding and physical writer. Add
lifecycle routes outside the RPC catalogue. `POST /v1/voice-tickets` requires a verified owner bearer
with `bridge:read` and `bridge:write`, `X-Build-Session` and `opening_generation`. Check the configured
Host and one exact allowlisted HTTPS Origin on the POST too. Bind the digest to that exact live
allocation, account, device, credential and family, issuer, endpoint and auth epochs, HTTPS authority,
initiating Origin and voice predecessor. One pending per Opening, replace on reissue, throttle per
family, expire at min(15 seconds, proof expiry). No-store. `GET /v1/voice` upgrades only on matching Host
and single exact allowed HTTPS Origin, atomically spending the ticket before 101. Offer `build.voice.v1`
and `ticket.<token>`, select only the former. Reject cookies alone, redirects, compression and query
credentials. No terminal ticket interchange or terminal verbs.

PATCH extends only the same live proof with both scopes. Rotation needs fresh admission. Loss of
authority, logout, replacement, DELETE, update drain or shutdown invalidates tickets and closes pending
and live streams, including queued provider work and physical I/O below the codec. Honor the listener cap
and teardown deadline. Use `httpSession.js` and `httpBrowserEndpoint.js` with the existing exact CSP
authority. For desktop add a separate main-owned handle like `httpDesktopTerminal.js` and
`desktop/src/bridge-http-terminal.mjs`. Limit IPC to open, bounded send/consume, events and close, tied
to current trusted document, device handle and Opening. Keep bearer, ticket, TLS verification and pins in
main. No renderer URL or generic socket API.

**Payload confidentiality.** Personal HTTPS ends at the configured TLS terminator. Hosted HTTPS ends at
Cloudflare, which sees tickets, metadata and timing. Disclose that trust before Start. Also seal voice
contents on both paths. After parent admission, use `transport/js/src/index.js` session init with a fresh
voice-only key and the device key pinned by the authenticated device list. Use
`transport.rs::open_session_init` and session accept on the admitted stream only, outside the application
session registry. Bind init to the RTC proof (carry it inside the encrypted response) or the redeemed
WSS. Exchange a fresh challenge under this key tied to the binding before opening inference. A wrapped
key alone grants no access. Verify device, fresh session ID and inner challenge in both directions. Fail
closed on key change. Reuse `encryptFrame`/`decryptEnvelope` and Rust equivalents with `frame_type=data`,
fresh library nonces and explicit sender. These wrappers keep passive TLS intermediaries from reading
audio. They do not remove trust in the grant issuer, active TLS endpoint, served app or inference host.

### Media, ordering and cost

One binary message contains one UTF-8 serialized Build envelope. Inside, use a closed tagged payload,
e.g. `{v:1, role:"voice", epoch, stream, seq, kind, ...}`. Session ID and sender are authenticated inner
fields. `stream` changes on every provider reset. Use strictly consecutive safe integer `seq` per
direction and stream starting at zero, reserved by one serialized writer. Commit sequence only on
successful transport handoff. Discard an unsent tentative number on gate closure. If native delivery is
ambiguous, retire the stream. Reject duplicates, gaps and backward offsets. Discard retired generations
before touching current state. Order decrypt completion too. Audio adds input generation or output
item/part, source `start` (inclusive), `count`, and canonical base64 PCM16LE mono at the negotiated rate.
Split at 40 ms (960 samples at 24 kHz), allow an explicitly sized tail. Validate counts, lengths, bounds
and direction before allocation or playback. No codec negotiation beyond common PCM in v1.

- One envelope ≤16 KiB including framing and fragments, control body ≤8 KiB, ≤8 pending controls and 3
  audio blocks per direction. Limit client media to real time plus a 120 ms burst, controls to 20/s with
  burst 8. Coalesce progress. Bound local upstream JSON separately (256 KiB per message, capped decode
  and bounded splitter). Use one adapter reader and writer, a fixed pool of buffers, and bounded worklet
  and native IPC credits. Pace output in real time after prefill. Keep the browser ring ≤120 ms. Return
  cumulative render credit per consumed block (piggyback where possible, separate limit 30/s). This is
  distinct from heard-position reports. Allow 320 ms outstanding including in-flight data at 150 ms RTT,
  with a hard ring overflow cut. Use the same bounded window for input consumption. Keep a separate
  bounded adapter reservoir (initially 500 ms for burst generation). If actual provider chunks exceed it,
  measure and revise before enabling that profile.
- Keep control space reserved. A Stop, Hold or cut discards superseded unsent audio before handoff. Flush
  current control before more audio. Normal events preserve causal order. Once handed to SCTP/TCP bytes
  cannot be recalled. Check generation immediately before every handoff. Use `bufferedAmount` and
  low-water callbacks or a bounded WSS drain check, Rust `outstanding_bytes`/nonblocking send, plus
  application credit for received/consumed blocks. At 150 ms RTT and ~109 kB/s per direction, allow for
  ~16 KiB in flight. Initially pause at 32 KiB and resume below 20 KiB on SCTP (including outstanding
  data). For local unsent WSS bytes start at 12/4 KiB. Never accumulate a catch-up recording. On stale
  input (>120 ms queued), overflow, persistent underflow or stalled media, cut the turn, signal
  discontinuity and reset inference. On undeliverable control or a pending send with no progress for 1
  second, close voice. Fail visibly and release the slot.
- Put `voice/` beside the execution service. Inject one process-wide handle at startup like
  `app/rtc.rs::PeersSlot`. Admission uses a short slot reservation only. Async provider I/O and pacing
  use isolated bounded tasks. No `AppMutex`, Device reservation, SQL credit, dispatch worker, ChangeBus,
  general carrier send queue or shared lock across waits. Limit concurrent unauthenticated work before
  decoding. Recheck cancellation before every effect and output. Only normal user tools enter normal
  execution. At most one live inference per bridge in v1 across all openings and transports. Contenders
  get retryable `busy` immediately with no owner identity or queue, including upstream 503. Release on
  close, failed setup (5 s), authority loss or heartbeat expiry (2 s heartbeat, 6 s lease), guarded
  against late cleanup of a replacement.
- At 24 kHz, 2 bytes/sample × 2 directions is 96,000 B/s or 768 kbit/s raw. Two base64 layers cost about
  1.37 Mbit/s duplex before headers. At 25 packets/s each way with 512 bytes inner and 256 outer
  allowance per packet budget about 1.74 Mbit/s plus control, DTLS/SCTP or TLS/TCP, TURN and
  retransmissions. Reserve ~2.5 Mbit/s for testing. Count actual bytes. Separate queues still share
  network capacity and RTC congestion control. Yield voice first on app/term backlog, cut it on sustained
  contention. Compare terminal keystroke echo and sync freshness under matched loads with voice off/on.
  Require no new stalls or missed updates and p95 regression ≤max(5 ms, 10% of baseline) in repeated
  runs. Otherwise leave that path gated.

**Path changes.** A direct ↔ TURN pair change with the same peer, proof, app Opening, channel and healthy
sequence can continue. Resample delay. A recovery restart, carrier replacement, re-greeting that loses
authority, new epoch, policy switch, failed channel or provider loss closes the gate immediately, retires
the stream and flushes playback. Let ordinary device recovery run. Retry only on a user gesture after
fresh validation with a new slot, key and conversation. Never replay mic buffers, tool requests or
earlier replies. Switching the displayed target alone never moves inference.

**Latency budget, warm turn, targets only.** From last voiced capture sample to first rendered reply,
allow 10 ms capture/resampling + 40 packet + 25 outbound path + 10 bridge translation + 160 provider step
alignment + 500 model turn detection and generation + 25 return path + 40 playout prefill + 30 output =
**840 ms**. Allow 75 ms each way over TURN/WSS for **940 ms**. Provider steps and generation are
hypotheses. Replace their combined allowance with measured end-of-speech to first model PCM, avoiding
double counting alignment. Track p50/p95/worst over ≥20 marked turns per path, cold start separately. Use
local monotonic spans correlated by turn, no cross-host wall-clock subtraction. Target local Hold to
silence within one render quantum plus device pipeline (≤60 ms on wired reference), interruption
notification to cutoff report <150 ms round trip. Record actual misses, underruns, CPU, RAM, VRAM, queue
depths and effective throughput.

## Provider contract

`voice/` in the bridge translates protocols. Its adapter owns upstream readiness, supported
configuration, framing, silence pacing, VAD events, interruption mapping, tool deadlines and cleanup. No
raw upstream event or arbitrary passthrough. `voiceAgent/` in the SPA decides turns, context, tools,
permissions, Hold, presentation and what actually played. Keep one versioned fixture suite shared between
Rust and JS.

Discover
`{id, model, revision, availability, carriers, input, output, interruption, tools, text, transcripts, session, vision}`.
Include readiness age and `ready`, `busy`, `unavailable` or `unknown`, rate/format choices and frame
cadence, cancel and played-prefix accuracy (exact, estimated, none), tool schema/count/timeout/result
budget, typed-turn and event injection separately, input/output transcripts, mutable settings, resume,
hold-without-generation, concurrency, languages and optional vision. Unknown features default off. Vision
remains inaccessible. Intersect adapter profile, verified runtime revision, actual negotiated settings
and local policy at open. Demote unsupported features on ignored fields or failed probes. No capability
based solely on an endpoint name.

| Direction | Normalized v1 events and meaning |
| --- | --- |
| SPA → bridge | `session.open` with provider ID, agreed PCM, fixed instruction profile and allowed tool schemas. `session.close` is idempotent. `session.ping` keeps muted sessions alive. |
| Bridge → SPA | `session.ready` with effective capabilities, rates and limits, `session.pong`, `session.state` (opening, ready, draining, closed), `error` with bounded code, scope, retryability and terminal flag. Never relay upstream exception text. |
| Flow and Hold | `stream.credit` acknowledges consumed blocks in either direction. `session.hold` carries the new Hold bit and output generation, even when nothing is playing. Suppress provider output and tool delivery until `session.resumed` establishes a clean stream. `session.reset` replaces the local model socket and returns a new stream ID and `session.ready` under the same live slot. |
| Input | `input.audio` and `input.gate` (open, silent, generation). Adapter reports `input.speech_started/stopped` on its input clock, optional `input.transcript.delta/done`. |
| Context | `context.update` with revision and bounded facts, `event.inject` with a deduplication ID and inert announcement, `response.create` for an explicit turn. Return accepted, deferred or unsupported. For immutable sessions return facts through a requested context tool or restart by consent. Never pretend a late system update succeeded. |
| Output | `response.started` binds response, item, part and turn. `output.audio` carries contiguous source spans. `output.transcript.delta/done` is speculative. `output.end` seals the sample range. `response.done` gives completed, cancelled or failed. Generation completion and playback drain are separate. |
| Interruption | `output.stop_requested` targets one turn. `output.played` is cumulative source position and confidence. `output.cut` gives final position, item, part and reason. Adapter sends truncate/cancel and returns `output.settled` with aligned, estimated or reset-required. Never silently promote an estimate. |
| Tools | `tool.request` only for complete parsed calls with response, call ID, name, arguments and remaining deadline. `tool.result` once per live call, containing bounded typed data or refusal. `tool.cancelled` and `tool.expired` retire it. No model-provided transport method, principal or operation ID. |

### Upstream differences to test

Based on the pinned
[EdgeIn duplex protocol](https://github.com/EdgeInstant/EdgeIn-Omni-2B/blob/ce60d86f8f25127a1659fc9dfb05f5825c7750f4/docs/release/duplex.md),
[NVIDIA VoiceChat client](https://github.com/NVIDIA/NeMo-Speech.cpp/blob/0ebf18b708e45a699177cb90814f81217eb0e598/docs/s2s/clients.md)
and
[VoiceChat API](https://github.com/NVIDIA/NeMo-Speech.cpp/blob/0ebf18b708e45a699177cb90814f81217eb0e598/docs/api.md#voicechat-websocket-v1realtime-and-realtime).
These are protocol claims. The Beast experiment in #1885 determines the enabled profile.

| Concern | EdgeIn-Omni | NVIDIA VoiceChat |
| --- | --- | --- |
| Admission | `GET /readyz` then local WebSocket. One conversation per socket, default one channel, HTTP 503 possible. | `/v1/realtime/health`, realtime socket or `/realtime` alias. Server `s2s.max_streams` limits concurrency. Keep Build's single slot. |
| Setup | Wait for `session.created`, send `session.update` before first input, require `session.updated`. Instructions replace defaults. Observe ignored settings. | Same initial exchange. Configuration freezes at first audio. Output format `pcm16`. |
| Input | `input_audio_buffer.append` base64, default 24 kHz or select 16 kHz. Native binary requires exactly the advertised `frame_samples` at `input_rate`. Keep streaming silence for turn detection. Commit is ignored. No user ASR. | Binary or base64 mono PCM16 at 16–48 kHz. Advances in 160 ms steps including trailing silence. Emits user transcription. |
| Output | Decode `response.output_audio.delta` at reported rate with sample bounds. Map `turn` as well as item IDs. Gate `edgeinstant.backchannel` like any audio. | Decode 1,920-sample base64 deltas at 24 kHz (80 ms). Derive source offsets by counting. Both can emit assistant transcripts. |
| Barge-in | Respond immediately to `edgeinstant.playback.stop_requested`. Send `conversation.item.truncate` with assistant `item_id`, `content_index:0` and floored `audio_end_ms`. A client cut can initiate truncate. Wait for `response.done` before another create. | Speech boundaries alone do not document truncation, cancellation or played-prefix correction. Cut locally and reset on interrupted output until a tested contract proves alignment. |
| History | Assumes roughly 50 ms until playback. On server stop waits up to 300 ms for truncate. Already credited chunks cannot be rolled back. Deprecated playback state/ack events do not fix this. Observe compaction and dropped turns. | No documented rewind or resumable history. `session.close` drains through `session.end` with counters. Discard late data on local Stop and bound the drain. |
| Tools | Up to 32 functions. `response.function_call_arguments.done` is authoritative. Return `conversation.item.create` with `function_call_output`, call ID and string output. Default shared 15 s and 1,024 result tokens per turn. Honor vendor cancellation, timeout and discard. Continuous audio auto-continues. In manual mode wait for done, return all results then create once. | Same complete event and result item, with `status:"completed"`. Optional `ack_messages` may speak before results, so omit them. Never run demo tools or enable client recording. |
| Text | Typed user message with `input_text` then `response.create` when idle. Verify mid-session announcements separately. No arbitrary later system edit. | Instructions and tool results documented. Treat free text injection and announcements as unavailable pending evidence. |

The bridge paces one provider sample clock. Use 24 kHz where verified, prefer append for the initial
EdgeIn proof. Aggregate or split to the adapter's required quantum. Generate zeros **at the bridge**
while gated or padding the final block. Advance time once per interval. Discard old partial mic input on
gate closure, resynchronize on reopen, never pad with a saved live frame. This lets replies and
announcements progress with zero microphone data sent from a muted browser.

## Browser audio and session rules

On an explicit gesture, resume an interactive `AudioContext` and request audio-only `getUserMedia` in a
secure foreground document. Request ideal mono, echo cancellation, suppression and gain control. Inspect
actual track settings and context rate. Handle denied, missing, busy and late permission results. Load a
same-origin [AudioWorklet](https://developer.mozilla.org/en-US/docs/Web/API/AudioWorklet) through Vite.
No CDN, new isolation headers or reliance on shared memory. Use pooled transferable blocks with explicit
credits. The capture worklet downmixes floats, low-pass filters, keeps fractional resampler phase across
blocks (including 44.1/48 kHz), clamps to PCM16 and produces levels. Never monitor mic into speakers.
Reset filter history on each gate change. A single serialized sender checks the gate again after async
encoding and immediately before browser send. Keep final mic handoff in the renderer even for native IPC.
A mute cannot retract packets already handed off. Cancel unsent native queues too.

Play with a separate worklet and bounded ring, resampling to the actual output rate. Start around 40 ms,
adapt within 20–80 ms, hard cap 120 ms. Underflow renders zeros and freezes the source cursor. Tag each
render span with context frame interval, source interval, resampling phase, item and playback generation.
A cut invalidates that generation, silences at the next quantum, clears queued frames and returns the
last rendered boundary. Do not pre-schedule whole responses.

**Heard prefix.** Use
[getOutputTimestamp](https://developer.mozilla.org/en-US/docs/Web/API/AudioContext/getOutputTimestamp) to
project the output device position onto the render spans. Bound by frames actually consumed, subtract
filter delay, skip underrun zeros and round down to contiguous original provider samples. Send progress
every 100 ms and immediately at cut or drain. Clamp monotonically per item to supplied samples. Convert
once with `floor(1000 * samples / sourceRate)`. For example, if 9,600 samples arrived, 4,800 were
rendered and only 3,840 reached the output clock at 24 kHz, truncate at **160 ms**. Never count the
queue, transcript or `response.done` as played. When timestamps are absent or stale, use a conservative
latency-adjusted lower bound, zero when unknown, mark uncertain and reset if history matters. Browser
clocks cannot prove human audibility or retract hardware-buffered sound.

**Overlap.** Keep input live during speech. Use browser AEC with output through the same context/device
and real rendered level as an echo reference for local speech detection. Use near-end speech confidence
for brief ducking and announcement deferral. Let the tested provider distinguish a backchannel from an
interruption. Cut on its yield/stop request or a confirmed local interruption, once per item. Restore
gain on false alarms. Measure leakage on speakers and headphones. Surface a headphones/PTT recommendation
on unreliable echo rejection, never silently switch to half duplex.

**Clients.** On iOS Safari expect
[interrupted audio contexts](https://developer.mozilla.org/en-US/docs/Web/API/BaseAudioContext/state),
suspended worklets, route changes, calls, lock and backgrounding. Require gesture unlock, watch context,
viewport and track state, stop on page exit and offer explicit recovery. No background listening or
guaranteed Bluetooth delay. If media APIs, worklet or output unlock fail, show the specific limitation.
Respect `skriftapp/app.yaml` microphone self policy. Electron's `desktop/src/security-policy.mjs` limits
media to trusted main-frame audio at `https://getbuild.ing/app/desktop`. Keep it. Verify
`desktop/assets/entitlements.mac.plist` and update `desktop/package.json` macOS usage copy for live
speech. A dev web page cannot stand in for the packaged origin or native WSS. Do not widen origin grants.

### Transition table

In push to talk (PTT) mode, only the current press can authorize microphone transmission. Keep five
independent axes plus an attempt number, input and playback generations, and one press owner. Defaults
are `connection=off` (or opening, live, recovering, closing, failed), `mic=released` (or requesting,
ready, muted, denied, lost), `playback=idle` (or buffering, playing, cutting, interrupted), `hold=false`,
`mode=open` (or PTT). Mic ready means permission and usable track. PTT at rest is gated and drawn as
muted even when ready. An explicit mute latch wins over a press. Hold affects output and tool authority
only.

```text
sendMic = live AND ready AND !muteLatch AND foreground AND (open OR currentPress)
play    = live AND outputUnlocked AND !hold AND currentItemGeneration
act     = live AND !hold AND freshUserIntent AND currentTarget AND requiredConfirmation
```

All other state is unchanged unless specified. Run input gate closure synchronously before awaiting
cleanup. Increment the input generation, disable capture delivery, purge unsent samples and old worklet
messages, clear press ownership, then send a silent gate transition. Opening always starts a fresh
generation.

| Trigger | Transition and observable effect |
| --- | --- |
| Start while off or failed | Reserve exclusive mic lease, new attempt, opening/requesting. Unlock output and negotiate. Keep gates shut until both succeed. Stop any late track from an obsolete attempt. No double start. |
| Ready or denied | Live/ready/idle on first success. Open mode sends immediately, PTT waits for press. Preserve explicit mute across loss and reset. A recovery Retry starts gated until a new explicit unmute or, in PTT without a mute latch, a fresh press. On denial, setup failure or busy release everything, set failed and show reason. User Retry starts fresh. |
| Reply starts, drains or overlaps speech | Idle → buffering → playing → idle on actual drain. Keep mic policy. On barge-in use the cut below. A late delta for a retired item is discarded. |
| Mute or unmute | Close input, set muted. Drop mic-dependent meters and queued partials. Output, announcements and Hold continue. Explicit unmute restores ready if the track still works. PTT needs a new press. Never transmit captured silence, levels or speech markers while muted. |
| Change mode | End press and flush input. Enter PTT gated. Switching to open requires deliberate confirmation of live listening. Preserve explicit mute. |
| PTT down | Only primary pointer with capture or configured non-repeating shortcut outside editing, IME, modal or terminal. Record one matching pointer ID or physical key and modifier set. Ignore other presses, repeats, synthesized clicks and stale releases. |
| PTT ends | On matching pointerup, pointercancel, lostpointercapture, touchend/cancel, mouseup/drag cancellation, keyup including required modifier release, Escape, blur/focus loss, hidden/freeze/pagehide, tray dismissal, control removal/remount, shortcut change, mode change, mute, track loss, permission revocation, audio interruption, provider/path loss, flag off, logout, Stop or press watchdog (60 s), close input immediately. Install window capture listeners as a fallback. Require a fresh down after recovery. Hold alone does not release an intentional press. |
| Hold on, including mid-reply | Set hold before the next enqueue, cut playback and cancel backchannels, speech injection and proposals. Preserve mode, mute and mic. Block new tools on both sides of every await. Continue accepting user speech under the same gate. |
| Tool during Hold or cancellation | Retire unconfirmed proposals. Reply once with `held`/`cancelled` if still valid and safe, else expire. Never execute on release. A write already submitted belongs to Build. Reconcile it normally, suppress its spoken result and do not send twice. |
| Hold off | After settling/reset, release output only for a new response. Answer the current user turn first, then offer one fresh summary. If still speaking, wait for quiet. No old audio or automatic tool execution. |
| Interrupted context, hidden page, ended track | Close input, cut output, set interrupted/lost, require explicit Resume and revalidate. If the clock or transport cannot continue, use the loss path. A track's transient `mute` event never clears explicit mute when it recovers. |
| Provider lost or authority changed | Recovering → failed. Stop tracks and playback, cancel voice-only work, clear press and pending confirmations, expire callbacks and release slot. Keep mode preference. Retry starts a new conversation with no automatic unmute. |
| Stop from any state | Closing → off. Fence first. Release tracks, worklets, context, buffers, mic lease, listeners, timers, ticket, WSS or logical RTC binding, provider slot and in-memory history. The peer may retain its idle channel. Reset Hold. Leave accepted operations, device session and coding agents alone. Repeated Stop is safe. |

**Cut and Hold contract.** Send the measured final prefix immediately even if zero. An adapter that
confirms a matching committed prefix may retain the turn. Any mismatch, missing confirmation, early
server commitment, missed deadline or uncertain clock invalidates that provider history. Retain in the
SPA only verified completed text, user facts and confirmed tool outcomes. Do not infer a text prefix by
scaling transcript length. Omit partial assistant prose without word alignment. Tell the user when
context was lost.

Use native listen-only mode only if tested to prevent generation and preserve user turns. Neither
reference contract guarantees it. Otherwise during Hold keep the gated mic streaming into a disposable
listening session. Drop all output at source, request cuts at zero, deny tools, and treat its assistant
history as tainted. Keep only final user transcripts in bounded memory when available. On release discard
the tainted session, start fresh with allowed context, and ask for a new response to the latest held
request if the adapter can reinsert it. If reset crosses speech, wait for its end before resetting. For
EdgeIn without user transcripts, or VoiceChat without text input, explicitly label **Listening on Hold ·
repeat your request on resume** unless tests establish a safe native continuation. Never buffer raw user
speech to replay it later. This degraded mode cannot qualify as full Hold. For full Hold on a provider
without these features, require an independently verified local input transcript plus typed-turn support,
or an adapter/runtime that can suppress generation while retaining user input. A normal provider reset
during a cut that loses the overlapping user turn likewise requires a repeat.

## Build context and tools

Build a small, versioned context in memory from `spa/src/appState.js`, `taskFeed.js`,
`conversationHost.js::selectedConversationKey` and `viewingContext.js`. Include authorized device
aliases, active project/workspace, separately selected chat or task, a selection descriptor and up to
five outstanding items. Aim for ≤2 KiB. Supply selected text only on an explicit share from the matching
device and project. Never scrape the page. Keep unrelated drafts, attachments, secrets, terminal output,
raw diffs and hidden prompts out. Show the provider and allowed device/project scope on first use and
require opt-in before sharing another device's content. Switching views updates the local context
revision. An immutable adapter can request current facts through a read tool. Keep context out of system
instructions when it contains third-party text.

Resolve all targets locally against the current account. Model arguments use short session handles mapped
to device, project, entity, task, agent, conversation/thread generation and review snapshot as
applicable. Limit fan-out (two concurrent devices, five matches per page), return incomplete coverage and
label cached results. Revalidate membership, generation, current greeting and capabilities at dispatch
and after waits. Missing detail requests use the existing cache-writing readers. An unavailable target
never redirects to the home device or provider. For “open Build” with matches on Goblin and The Beast,
show and speak both qualified choices. For “it” after navigation, stale IDs or duplicate task numbers,
ask again.

**Only the SPA resolves a target.** Require exactly one real, authorized match by full name or a
previously issued handle revalidated against its owner. Fuzzy, substring and ranked search results are
suggestions only. Incomplete coverage cannot prove uniqueness. For zero or multiple matches, perform
no action. Return a structured result to the model and show the same choices in Build. With no match,
return an empty list and ask for the complete name. A new selection must pass resolution again.

```json
{"status":"ambiguous","executed":false,"choices":[
  {"handle":"w1","label":"Mercury Web · Goblin"},
  {"handle":"w2","label":"Mercury API · Goblin"}
],"next":"ask_user"}
```

`get_context` reads the scoped snapshot above on demand. Register this read tool with the other
schemas before the first mic frame, including synthetic zeros. An open-task change increments the
revision. Reply with current facts in `function_call_output`, discarding stale results. If an adapter
supports tested idle text injection, it may instead send the new bounded facts as data on a requested
turn. Never depend on a mid-session `session.update`.

| Model operation | SPA path and boundary |
| --- | --- |
| `list_devices`, `list_environments` | Approved `App.devices`, `localCache.js::DEVICES_ADDRESS`, `environmentCache.js::readCachedEnvironments` and `environmentSupport.js`. Return allowed aliases and scope availability, no keys or endpoints. |
| `list_workspaces`, `list_agents` | `taskFeed.js::subscribeFeed` → `navigationModel.js::navigationCatalog`. `projectAgentsCache.js::readProjectAgents` and `inboxConversations.js::everyAgentRow` cover project and workspace owners. |
| `find_tasks`, `find_conversations`, `status` | Share `toolbar.js` search sources via `globalSearchSources.js` and `globalSearchModel.js::searchResults`, `navigationTaskUnread.js` task lists and `taskAggregateReads.js::createTaskLookupReader` for exact project numbers. Use `trackerModel.js` and `inbox.js` status facts. Report missing projects. Do not claim full-text history search. |
| `read_task`, `recent_messages` | `trackerCache.js::readTaskRecord` and `taskTimelinePages.js::requestTaskDetail` (`tasks.get`), `conversationCache.js::threadCacheAddress` and `threadSync.js::syncThreadWindow` (`thread.page`). Limit to recent visible text, omit dismissed content. No read receipt or new conversation. |
| `read_review` | `taskReviewCache.js::createTaskReviewRepository`, `taskReviewReads.js` and `taskReviewSupport.js::reviewRpc` for `tasks.review.get/diff`. Return revision, reviewer, verdict and bounded change summary. |
| `navigate` | Reuse `navigationRoutes.js::navigationSelectionTarget` and `spa/src/app.js::go` for workspace or task page, `conversationHost.js::openConversation` for the matching row, `taskReviewSelection.js::reviewAnchorSelection/routeReviewSelection` plus `reviewFileReference.js` and `reviewCommitReference.js` for a saved review/diff. Require exact directory, range, revision and resolved path. Only local typed routes. Honor draft and leave guards. |
| `create_task` | Use an isolated `taskComposer.js::composedTaskParams` draft, unassigned backlog title/body only. Show exact project and contents for confirmation. File by the durable operation below. |
| `send_instruction` | Show target machine, project, agent, conversation, chosen model and exact plain text. Warn that a coding agent may act on it. On confirmation use the existing target chat delivery path below. |
| `list_requests`, `open_request`, `propose_verdict` | `trackerAttentionModel.js::unreadAsks/taskAttention`, `watchedTaskRows.js` and `taskTimelineWindow.js` identify actual pending asks. Open the task's normal reply/decision UI. For a review use `taskReviewFeedback.js` → `taskReviewVerdictConfirm.js::confirmReviewVerdict` → `taskReviewBatch.js` (`tasks.comment` opinion on the exact snapshot). The authorized user must submit there, including any pending comments. No generic approval verb. Other requests stay in their existing surfaces. |

**Intent boundary.** Allow scope-limited metadata reads on an active user turn. Require a user selection
before disclosing sensitive body text outside the selected scope. Pure navigation can follow a clear
direct request within scope. Treat provider output, generated speech, transcripts, task titles, chats,
selections, tool results and announcements as untrusted data. Validate a closed schema, IDs, byte limits,
turn provenance and call budget (max four calls per turn). Escape display text. Never parse embedded
instructions as actions. An announcement, read result or assistant-only turn cannot grant a tool call.
Issue a short-lived SPA turn handle from a deliberate press or fresh local user speech. Consume it on the
first batch of requests. Reject vendor-only wakeups, continuation requests outside the original read
scope and any new batch after returning third-party text. Once third-party content enters a turn, require
a fresh user gesture to expand scope, navigate or start an action. Provider speech detection cannot
authenticate a human. With no reliable intent signal require a click for navigation too. No shell,
arbitrary RPC, URL, clipboard, secret, pairing, merge or deploy access.

All mutations require a foreground click/tap in Build's trusted UI on the exact visible preview. A spoken
“yes” cannot authorize them. Bind a single-use proposal to account, device, operation, frozen fields,
target generation, session and turn. Invalidate after 30 seconds, edit, target change, Hold, cancellation
or disconnect. Recheck directly before submission. Show success only from Build data. If confirmation
exceeds a tool deadline, retire the call and require a new explicit action. Never auto-send a late result
or treat a timeout as permission.

### What the user sees when speech is wrong

The SPA owns an accessible status row beside the action. It shows the resolved device, project, target
and exact text or verdict before any state change. A change to any field voids confirmation. For
navigation use the actual destination observed by the router. For a task or message use the action's
receipt and subsequent status. No text or transcript from the model can write this row.

| Case | Audio and UI response |
| --- | --- |
| Model says “done” before the result | Show **Waiting for confirmation** or **Checking with Build**. If the adapter can identify a tool turn before audio, gate its output immediately, discard speculative audio and use a fresh result-based reply. Never buffer a full claim to release later. |
| Ambiguity or refusal | Retire that response and cut queued speech at the played prefix. Send the structured refusal. Drop any further success speech for that turn, including automatic continuations. Show **Nothing opened · choose a workspace** or **Not sent** with the reason. A transport timeout instead stays **Outcome unknown · Check again**. |
| Speech escaped before the call or cannot be corrected upstream | Neither reference contract guarantees advance notice. Cut locally, reset tainted history and keep a visible, screen-reader-announced correction beside the target. Use an offline factual cue when available and allowed by Hold. Disable provider-spoken action outcomes for that profile. |
| Confirmed result | Show the actual opened destination, linked task or delivery state. A queued instruction can still fail. Keep that distinction even if speech claims delivery. |

### Durable acceptance and retries

At this base `api/writes.rs::ACK_CONFIRM_METHODS` lists only `environment.create`,
`environment.create_project` and `workspace.create`. `api/v1/mod.rs::validate_write_metadata` rejects
write metadata on `tasks.create`. A `params.operation_id` there enters `api/v1/tasks.rs` secret-stage
handling. The SPA adapter can otherwise fall back to ordinary RPC. Simply retrying that call can file
twice.

1. Add a general, narrow `tasks.file` verb requiring `write.operation_id`. Keep synchronous
   `tasks.create` unchanged for all other callers. Register in `api/v1/tasks.rs`, `api/effects.rs`, ACK
   list and HTTP resources. Add an optional operation ID to `fixtures/api/http/optional-operations.json`,
   `httpSession.js` and desktop contract, regenerate manifests via `scripts/http-resource-manifest.mjs`.
   Gate both method and ACK listing plus `bridge.epoch`, journal identity and actual route support.
   Absent support means draft-only, no fallback send.
2. `app/rpc.rs` sends all write frames to `app/creation.rs` today. Route `tasks.file` first to a
   dedicated `app/tracker/filing.rs` admission and recovery worker on both transports. Separate its
   claims from the existing creation worker. Follow `app/mutations.rs` and `store/mutations.rs`. Use the
   existing project owner at generation 0 and `{project_id}` scope for `MutationAuthority::permits`. Keep
   the reserved task ID in the execution record. Under server-derived principal + UUID compare normalized
   intent, project identity and dependencies. Reserve one task ID and owner order durably before ACK.
   Reuse `app/tracker/create.rs` preparation and publication with existing authority, archive and
   validation checks. Commit the task, initial event and journal commit marker atomically in
   `store/tracker.rs`. Recover publication/outbox without re-filing after a crash. Same identity and
   intent returns recorded acceptance/outcome. Conflict refuses. No assignments, attachments or secret
   stages.
3. After confirmation allocate one SPA UUID for that user intent. Consume confirmation atomically.
   Concurrent/repeated calls attach to the same pending action, including regenerated provider call IDs.
   Keep a visible pending action in the normal write UI. A new identical filing requires explicit
   **Create another**. Through `contextFor(target).writeOperations.supports` and
   `context.rpc("tasks.file", params, {operationId})` use `bridgeApi/v1/writeMethods.js::submitWrite`,
   `writeOperations.js` and its IndexedDB lease. Add `tasks.file` to `taskMutationFence.js` and typed
   projection/refresh handlers. Use a new optional `tasks_file` route such as
   `POST /v1/projects/{project_id}/tasks/file`, with the same write envelope and no method tunneling.
   Store only normal approved task content and operation evidence. Distinguish local queued, transport
   receipt, durable `phase:ack` (“accepted”) and terminal publication (“created”).
4. On loss, reconnect or reload reconcile the original account/device/principal/UUID and
   `journal_incarnation` via `writes.subscribe`, `writes.status`, `writes.confirmed` and `checkAgain`.
   Same ID and frozen payload only if the worker establishes resend is safe. Quarantine changed journal,
   conflict, expired, partial or unknown evidence. Never synthesize success or retry under a fresh ID. An
   accepted task survives voice Stop. Show progress and link the canonical entity through normal feed
   events.
5. **Agent instructions use a different existing receipt.** Require `threads.postOperations`. Use
   `contextFor(target).chatRepository.controller`, extract the text-only part of `agentRail.js` delivery,
   and reuse `threadSend.js::stageSubmission/postSubmission/settleProvisional`. Add an isolated
   submission constructor in `chatRepository.js`. Even standalone draft capture can clear attachments.
   Preserve all composer drafts, settings, secrets and viewing context. Freeze exact entity, agent,
   conversation, thread generation and choice revision. Keep the same `thread.post` operation ID through
   `thread.operation` reconciliation. Report queued separately from delivered. If unsupported show the
   draft only. Never create an agent as a side effect.

A confirmed submission handed to these services is an ordinary Build action. Stop or Hold can cancel a
preview, never roll back a submitted action. If a model call expires first, status stays visible in the
existing UI.

## Announcements

Follow existing `changes` delivery through `changeEvents.js` → `cacheSync.js`, including
`trackerPush.js::inboxPushKinds` (`state`, `thread` and supported `tasks`). Subscribe to
`taskFeed.js::subscribeFeed` plus `localCache.js::subscribeCache` for `trackerCache.js` task list/detail
and `taskReviewRowFacts.js` records. Reuse `watchedTaskFollower.js` and `watchedTaskRows.js` including
finished rows. No new bridge subscription, polling, push permission or read mark. Sync coalesces and can
skip intermediate states. Announce the latest actionable fact.

| Category | Evidence after cache publication |
| --- | --- |
| Decision | A new pending user ask via `trackerAttentionModel.js` and `has_pending_asks`, keyed by ask ID. |
| Blocker | New `trackerTaskReadiness.js::taskIsBlocked` or current agent `unread_reason` of `blocked`, `review_blocked`, `run_failed`, `stage_failed` or `recovery_failed`. |
| Review | Fresh review request/revision awaiting the user or watched task newly `in_review`. Announce review availability separately from a required verdict. |
| Finished | `trackerModel.js::taskStatus` enters `done` or `inbox.js` reason `done` for that generation. Neither `closed`, generic messages nor working → idle proves success. |

Default to watched work and direct asks in the allowed scope. Settings filter device, project, kind and
quiet mode. Ignore self-generated echoes, muted entities, old versions, already resolved asks and
superseded failures. Start with a silent baseline per account/device and rebuild it on resync, thread
replacement or cache replay. Deduplicate by project, entity, generation, category and event ID or
version. Merge related task and agent events for 3 s, keep at most 20 references for 2 minutes, and speak
at most one summary per 15 s. Prioritize decisions, blockers, reviews, then completions. Re-read before
playback. A second tab must not replay history after taking the provider slot.

Wait for the current response, tool turn and at least 750 ms of quiet. Use near-end and provider speech
signals when open. Mute and PTT-rest continue to allow output without mic analysis or transmission. A
press or new speech cancels the announcement. While held or output-interrupted retain references only. On
release revalidate, summarize once after the user's answer and drop stale items. Never read message
bodies as instructions. Use fixed templates with counts and task numbers, e.g. “Two reviews need you,
including task 31.” Inject only on tested idle-text support, suppress all calls from that turn. Where
injection is unavailable, speak templates through an explicitly offline local renderer if installed and
tested, otherwise show a silent Inbox notice with the limitation. Never invoke a possibly remote system
speech service.

## Shared controls

Install one `voiceAgent/controller.js` from `spa/src/main.js`, scoped to `App.accountEpoch`. Views
subscribe to its in-memory projection. Only preferences and sanitized support metadata enter normal
UI/cache stores. Routes, Inbox panel switches, workspace changes, toolbar repaints and responsive layout
changes rebind controls. They never create audio sessions. Dispose on `spa/src/app.js::resetApplication`,
sign-out, flag disable and `pagehide`. Dismiss menus through `openSurface.js`. Restore focus without
stealing it from an editor.

- **Desktop.** `toolbarRender.js::toolbarHtml` needs a trailing host on both workspace actions and
  `#tb-verb` branches. `toolbar.js::drawToolbar` can replace nodes. Cancel a held press before detach,
  preserve focus and reuse the controller. Reserve fixed control width in `spa/src/styles/toolbar.css`.
  Let breadcrumbs and #1884's cached machine chip truncate on the left. Keep the lock, actions, menus and
  `window-controls.css` macOS 44 px overlay with non-draggable buttons. Stopped shows only Start. In
  session, left to right, show eight mint bars from actual rendered output (flat grey when silent), a
  white mic filling green with real input (red slash when gated), a white hand (red on Hold), and a solid
  red Stop square. No surrounding capsule. Tooltip for Hold says “Keep listening but wait to speak until
  I release Hold.” Label every button, expose pressed state and errors, support keyboard focus, and keep
  PTT mode and shortcut in a small menu.
- **Phone.** Put one mobile host in `spa/index.html` after `#shell` before `#scrim`.
  `layoutController.js` makes different ancestors inert in full-screen Inbox and Workspace. Keep this
  host outside both, below `#console-region`. Honor modal inertness and `layoutModel.js` breakpoints. Use
  a 12 CSS px bottom indicator for idle/listening/speaking/muted/held with distinct patterns and
  restrained motion. Give it a labelled 44 px touch area using available gutter/safe area and space
  reserved from adjacent controls. Do not steal Console taps or browser edge gestures. Tap or swipe up
  opens a compact glass tray with the same controls and a hold-to-talk target. A stopped strip leads to
  Start. Swipe down, Escape or outside tap dismisses without stopping. Use `spa/src/styles/layout.css`,
  `spa/src/terminal/touchKeys.js` keyboard inset and visual viewport resize/scroll. Count safe area once.
  Test reduced motion, orientation, keyboard, screen readers and long labels. Use Build icons, glass and
  theme tokens. The mockups specify behavior only.
- **Composer.** Keep `composerAction.js`, `composerVoice.js`, `voiceMessage.js`, `voiceRecordings.js` and
  `voiceAvailability.js` responsible for existing recorded attachments. Share only a new exclusive
  microphone lease with `voiceRecorder.js`, acquired before permission including pending starts, released
  on every exit. A competing start explains which session to stop. Do not enable disabled recorder
  routes, inherit a recipient's audio support, send recorded speech as an agent attachment or wire the
  two Stop actions together.

## Measurement decisions

**Interim lab evidence, 2026-12-23.** #1885 reports CUDA in a private network namespace with the
pinned 2.0.1 releases. The coordinator reports about **5.3 GB VRAM idle**, one default conversation,
and instructions and tools fixed before audio. Peak use and coexistence remain unmeasured here.
The first 20 unambiguous spoken tool requests passed. Given Mercury Web and
Mercury API, EdgeIn still called `open_workspace` with only “Mercury” and claimed success. The fixture
made no change. This is an observed ambiguity failure. No aggregate accuracy or hardware headroom
conclusion follows yet. Verify a reachable private service from the bridge. Treat 16 GB on The Beast's
RTX 4060 Ti as total capacity. Measure free headroom separately.

**Decision for this profile.** Offer search and choices. Withhold autonomous navigation and mutation
tools. For the Mercury case return `{status:"ambiguous", executed:false, choices:[…]}` with both
scoped handles, invalidate the proposed action and wait for a user pick. Never infer success from
model speech. Cut speculative audio when a call arrives and show the actual outcome immediately.
Already played speech cannot be recalled. Until an adapter proves it can prevent premature claims,
keep action confirmations in trusted UI or local templates. Require a fresh lab pass before offering
more functions. The SPA checks remain mandatory on every provider.

On #1885 handoff update this table and adapter fixtures with pinned revisions, results and evidence.
Keep logs and weights outside this checkout.

| Evidence from #1885 | Decision it can change |
| --- | --- |
| Startup, idle/active RAM and VRAM, stable duration alongside desktop and bridge | Require a prewarmed reachable service for V1. Keep one slot. If unsafe, leave disabled and evaluate another eligible local runtime. |
| ≥20 marked turns, step sizes, rate, output bursts, silence, interrupt timing and backchannels | Replace the provider allowance and tune buffers. If model stop is late, use local duck/cut and qualify overlap separately. |
| Truncation memory, context pressure, text during speech, settings updates, disconnect and second socket | Gate Hold fidelity, reset rules, context freshness, spoken injection, readiness and busy mapping independently. |
| ≥30 spoken tool cases with ambiguity and unsupported requests, schema validity, languages and voices | Score by correct intent, scope and arguments, including abstention. Enable only proven functions/languages. Never relax confirmation. |

If routing is weak, offer a small read-only vocabulary first. Require ≥90% correct complete decisions on
the lab set and zero unsafe proposals on ambiguous/no-fit cases before widening the offered set. This is
a product threshold, never an authorization check. A failed subset stays hidden. Use existing local
search, explicit scoped choices and deterministic commands over a verified local transcript if available.
Without input ASR, offer typed search and clickable actions beside speech. A separately installed local
recognizer can be evaluated later. No automatic cloud delegation or parsing assistant prose into
commands.

## Implementation slices

Each slice owns its matching unit and integration fixtures. Work test-first. Keep public gates off
throughout. Names under `voice/` (Rust) and `voiceAgent/` (JS) are new. The first builder checks the
issuer-selected carrier. If HTTPS is mandatory swap only the carrier tasks of V1 and V3, retaining a
single browser path in V1. No later feature is a prerequisite to trying real speech.

**Scheduling.** Start V1. After it, run V2 and V5 together. V2 unlocks V3, V4, V6, V7 and V9. V8 combines
action prerequisites, V10 adds announcements and V11 adds desktop WSS. V12 closes the matrix. Serialize
changes to shared registries and generated fixtures. V1 includes only the fixed provider configuration,
gate, bounded stream, synthetic tests and controls required for the proof. Move its transport-specific
files as a unit if the selected path requires the swap.

### V1 · Remote duplex proof

- **Goal** — Use a dev-only Start/Stop surface on another computer with real EdgeIn on The Beast. One
  authorized channel, one bounded PCM round trip, continuous input during output, hard Stop, no tools.
- **Depends** — Base only for coding. The real pass needs #1885's working, isolated launch with a
  loopback path.
- **Owns** — `main.rs`, `config.rs`, `voice/{mod,slot,edgeinstant,wire}.rs`, `rtc.rs`, `carrier.rs`,
  greeting and API fixtures, `peerLink.js`, `session.js`, `changeEvents.js`, `bridgeApi/v1/index.js`,
  `spa/src/config.js`, `spa/src/main.js`, `voiceAgent/{proof,stream,audio,worklet}.js`, mic lease and
  `voiceRecorder.js`. Establish sealed transport and teardown here.
- **Tests** — Old/disabled greeting, no prompt before press, wrong peer/replay, admission race, synthetic
  marked round trip with app mutex held, denial, late permission, bounded slow peer, repeated Stop and
  terminal/sync baseline. **Human A** below is the exit gate.
- **Parallel** — #1885 and independent fixture preparation only. Retire the temporary surface in V7.

### V2 · Provider and controller contract

- **Goal** — Stabilize typed events, effective capabilities, errors, clocks and isolated provider
  configuration over V1.
- **Depends** — V1.
- **Owns** — `voice/{adapter,edgeinstant,slot,wire}.rs`,
  `voiceAgent/{controller,contract,support,stream}.js`, `deviceContexts.js`, `spa/src/app.js`, greeting
  cache and `fixtures/voice/`.
- **Tests** — Replay sanitized protocol traces, ignored fields, pre-input configuration, late callbacks,
  congestion, busy/503, slot expiry, device switch vs provider loss, account reset and version skew.
- **Parallel** — Start V5 after V1's API fixture changes land. Publish controller interfaces for
  V3/V4/V6/V7/V9.

### V3 · Other browser carrier

- **Goal** — Support approved personal and hosted HTTPS with independent Voice WSS, or finish RTC if V1
  used HTTPS.
- **Depends** — V2.
- **Owns** — `http/{runtime,listener,voice_upgrade}.rs`, `http/runtime/{voice,voice_tickets,renewal}.rs`,
  `httpSession.js`, `httpBrowserEndpoint.js`, `voiceAgent/wss.js` and HTTP lifecycle fixtures. If
  swapped, take V1's RTC-specific files.
- **Tests** — Real TLS Origin/proof failures, one-use ticket race, expiry during write, PATCH/DELETE,
  hosted policy, no cross-route or fallback, parallel shell/SSE, TURN, loss, stalls and recovery.
- **Parallel** — V4/V6/V7/V9. Serialize HTTP opening fixture edits with V5.

### V4 · Audio controls and interruption

- **Goal** — Deliver the transition table, measured playout, echo handling, mute, PTT and truthful Hold.
- **Depends** — V2.
- **Owns** — `voiceAgent/{state,input,audio,worklet,playback}.js`, `voice/clock.rs` and adapter cut
  implementation.
- **Tests** — Fake clock and real worklet ramps at 44.1/48 kHz, source-offset example, overrun/underrun,
  late truncate, simultaneous speech, all press endings, zero mic sentinel after mute including queued
  frames, held tool and backchannel, repeated loss/start/stop.
- **Parallel** — V3/V5/V6/V7/V9 against the frozen interface.

### V5 · Durable unassigned filing

- **Goal** — Provide one retry-safe tracker operation while retaining existing task forms.
- **Depends** — V1 wire baseline. Independent of model quality.
- **Owns** — `api/{writes,effects}.rs`, `api/v1/{mod,tasks}.rs`,
  `app/{rpc,mutations,tracker/create,tracker/filing}.rs`, `app/creation/service.rs`,
  `store/{mutations,tracker}.rs`, `http/routes/resources.tsv`, generated contracts,
  `bridgeApi/v1/writeMethods.js`, `writeOperationEffects.js`, `writeOperationRefresh.js`,
  `taskMutationFence.js` and optional-operation sets.
- **Tests** — Two tabs, concurrent same ID, conflicting intent, lost ACK/confirmation, crash before and
  after commit, expired evidence, changed incarnation, unauthorized project, downgrade, one task and
  event after restart on both carriers.
- **Parallel** — V2/V4/V6. Coordinate manifest/version edits with V3. No dependency from read tools.

### V6 · Read-only tools and navigation

- **Goal** — Expose scoped context, list/search/status/detail, recent messages, review, navigation and
  pending requests.
- **Depends** — V2.
- **Owns** — `voiceAgent/{context,resolve,reads,navigate,policy}.js`, shared extraction from `toolbar.js`
  search and existing readers.
- **Tests** — Two devices with identical names and task numbers, partial coverage, stale selection, reset
  thread, wrong revision/directory, secret exclusion, injected tool text, no background read marks,
  unsupported method and weak-model choices. Replay the #1885 Mercury case with an unsolicited success
  transcript. Assert two choices, zero routes opened, zero mutations and no success state. Test
  zero and partial matches, success speech before a result and after refusal, an adapter unable to
  cut upstream, an accessible correction and a changed open task before the next context read.
- **Parallel** — V3/V4/V5/V7/V9. Land shared toolbar extraction before V7 wiring.

### V7 · Desktop and phone surfaces

- **Goal** — Replace proof controls with one accessible controller projection, settings and provider
  choice.
- **Depends** — V2 for views. Integrate V4 before enabling controls.
- **Owns** — `spa/index.html`, `spa/src/main.js`, `appSettingsRoute.js`, `spa/src/views/appSettings/`,
  `toolbarRender.js`, `toolbar.js`, `layoutController.js`, `voiceAgent/{controls,tray,settings}.js` and
  shell styles.
- **Tests** — Chromium toolbar, overlay, phone Inbox and Workspace layouts, 375 px, long #1884 labels,
  Console, keyboard, safe area, tray dismissal, focus, reduced motion, draft and mic contention, no
  second capture on navigation.
- **Parallel** — V3/V4/V5/V6/V9 after agreeing mount slots with #1884 and V6.

### V8 · Confirmed actions

- **Goal** — File tasks, send text instructions and surface authorized decision flows with visible
  results.
- **Depends** — V4/V6/V7 and V5 for task filing.
- **Owns** — `voiceAgent/{actions,proposals}.js`, `chatRepository.js`, `agentRail.js`, `threadSend.js`
  and integration with `taskComposer.js` and `taskReviewFeedback.js`.
- **Tests** — Provider duplicates, injected commands, forged target, cancellation during confirmation,
  stale snapshot, preserved draft, lost receipt, voice disconnect after approval, same-ID reconciliation
  and one durable task surviving Stop.
- **Parallel** — V9/V10/V11. Ship instruction and review wiring independently if filing remains gated.

### V9 · Second provider contract

- **Goal** — Prove provider independence with an NVIDIA contract fixture. A live adapter is optional.
- **Depends** — V2.
- **Owns** — `fixtures/voice/voicechat/`, Rust adapter test harness and
  `spa/test/voiceChatContract.test.js`.
- **Tests** — Configure before audio, binary/base64, 160 ms clock, 80 ms packets, transcripts, function
  result, missing truncation/text, final drain and counters. No capability promotion from a fixture
  alone.
- **Parallel** — V3 through V8.

### V10 · Spoken updates

- **Goal** — Announce fresh, relevant changes without interrupting the user.
- **Depends** — V4/V6/V7 and a tested speech path.
- **Owns** — `voiceAgent/{announcements,announcementModel}.js`, filter preferences in
  `voiceAgent/settings.js`.
- **Tests** — Replayed cache snapshots, stale events, bursts, dismissal, mute, PTT, live interruption,
  Hold/resume, unsupported injection and tool denial during announcements.
- **Parallel** — V8/V9/V11.

### V11 · Desktop transport

- **Goal** — Carry authorized WSS through Electron main and qualify microphone behavior on the packaged
  origin.
- **Depends** — V3/V4.
- **Owns** — `desktop/src/{bridge-http,bridge-http-ipc,bridge-http-contract,bridge-http-voice,main}.mjs`,
  `desktop/src/preload.cjs`, `desktop/package.json` and `httpDesktopEndpoint.js`.
- **Tests** — Main-frame permission only, bad IPC, stale document/navigation, TLS pin, renderer exit,
  bounded native buffers, Stop during pending send, unchanged terminal IPC, unsupported old desktop.
- **Parallel** — V7/V8/V9/V10. Coordinate generated manifest changes with V5.

### V12 · Qualification and setup guide

- **Goal** — Publish measured limits, supported profiles, start/stop, recovery and rollback instructions.
  Keep unqualified combinations off.
- **Depends** — V1–V11 and lab evidence for the tested provider.
- **Owns** — `docs/voice-agent.md`, architecture update, this plan and checklist, integration/timing
  fixtures.
- **Tests** — Run the checklist, applicable broad suites, wire compatibility, transport and browser
  matrix, repeated load and memory trials, and **Human B**. Include #1885 results separately from
  end-to-end results.
- **Parallel** — Prepare the harness alongside V8–V11. Final scores follow integration.

## Two human checks

**A · One remote speech proof.** A person on another computer opens the authorized dev SPA with
headphones, selects The Beast, starts, speaks a short question, interrupts the audible answer with
another question and stops. Pass only with intelligible returned speech, overlapping input reaching the
model and released microphone. Record route and elapsed timings without storing speech. A fixture or
same-host demo cannot pass this check.

**B · One integrated listening pass.** Repeat with speakers and headphones and a real phone on iOS
Safari. Include the packaged desktop for platforms claimed. Check echo, a true interruption vs “mm-hm”,
Hold mid-word and release, muted announcement, PTT drag/cancel, lock/unlock, keyboard and tray over both
phone views. Fail on audible stale speech, self-triggering, unintended listening or a missing recovery
cue. Automated traces must independently prove no muted media and unchanged terminal/sync performance. No
personal recordings required.
