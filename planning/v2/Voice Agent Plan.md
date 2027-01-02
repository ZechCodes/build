# Voice agent plan

Design for #1883 and #1886 against Build `da20b3138973f4a842208e0f10a7af2e380d143b`. Proposed files and
wire names below are implementation work. The [security checklist](<Voice Agent Security Checklist.md>)
defines the evidence required to enable them.

**V1 (#1888) is a remote speech proof over HTTPS and Voice WSS.** From another computer, use
desktop Chromium on the dev SPA with the fixed EdgeIn provider on The Beast. Confirm the live HTTPS
Opening first. Before Start, show **“On hosted HTTPS, voice audio and text are encrypted in
transit, but TLS terminates at Cloudflare's edge, not at your Build bridge.”** Speak, hear a reply, talk over it and Stop. Keep a terminal and sync active. WebRTC belongs to V5. Never change
issuer policy for the demo. [V1 scope](#implementation-slices) defines the entire first delivery.
The rest of the plan describes the intended product.

[Setup and flag](#enabling-a-provider) · [Transport](#a-dedicated-voice-stream) ·
[Providers](#provider-contract) · [Controls](#transition-table) · [Permissions](#permissions) · [Tools](#build-context-and-tools) ·
[Announcements](#announcements) · [UI](#shared-controls) · [Lab decisions](#measurement-decisions) ·
[Slices](#implementation-slices)

## Ownership

One SPA document owns the conversation, capture, playback clock, user intent, context, tool execution and
announcement queue. The provider bridge owns an expiring inference slot and a protocol adapter. It never
needs access to the target bridge. For example, a phone using The Beast for speech can read a task on
Goblin while the editor shows a third project. The phone sends authorized tool calls directly to Goblin.
Only the permitted result comes back into the conversation.

```text
browser   mic → worklet → gate → voice stream over TLS or RTC → provider bridge → local WebSocket → model
          ear ← worklet ← ring ← voice stream over TLS or RTC ← adapter         ← local WebSocket ← model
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
   Never publish a LAN port. See [Local runtime trust](#local-runtime-trust) before testing.
2. Add an owner-only `voice.json` under `BridgeConfig.state_root` (`config.rs`), e.g.
   `~/.local/state/build-dev/voice.json`. Proposed minimal file below. Read on startup like other
   channel-local settings, outside source trees and sync. Use the supported channel management workflow
   to apply it. Missing, unsafe permissions, symlinks, unknown fields or invalid values disable voice
   alone. Removing the file and restarting retires the capability. No remote configuration RPC.
3. V1 exposes one dev opt-in and temporary Start and Stop controls. Start tries the fixed configured
   provider and shows the result. From #1890 use **Settings → Voice agent** to select the inference
   device, model and permissions. Review the destination and TLS disclosure before Start. Only a
   gesture requests permission. Stop before changing providers. A new deployment never starts capture.

```json
{"enabled":true,"adapter":"edgeinstant","model":"EdgeIn-Omni-2B-INT8","port":18611}
```

Allow only registered adapters and a numeric port 1024–65535. Each adapter fixes `127.0.0.1`, scheme,
readiness path and `/v1/realtime`. From #1935 `socket`, the full path of a Unix socket private to the
bridge's account, can replace `port`; the same protocol runs over it. No URL, DNS, proxy inheritance, redirect, user-supplied headers or
process command. Model is a bounded display identifier checked against the configured runtime where
possible. If credentials are needed, resolve a local protected credential reference inside the adapter.
Keep Build credentials out of the runtime. For NVIDIA use `voicechat` and its configured local port (the
client example uses 8080). [EdgeIn INT8 weights](https://huggingface.co/EdgeInstant/EdgeIn-Omni-2B-INT8)
are CC BY-NC-SA 4.0. Eligible local experiment only. Ship neither weights nor vendor runtime.

**Two opt-ins.** The user's setting and the bridge's `voice.json`, on every channel. The first builds
showed the setting only on dev, and #1962 removed that limit. On 2026-12-24 Zech agreed to
ship voice in the 2026-12-26 production release, as experimental and off by default, with the security
checklist unfinished (#1960). The [checklist's gaps](<Voice Agent Security Checklist.md#still-to-show>)
are still open. The account-scoped preference in
`localUiState.js` defaults false. Off means no voice mounts, provider connection, subscriptions, worklet, ticket or mic prompt. Turning it off
runs Stop immediately. An enabled bridge alone grants no new target permissions.

**Wire.** Voice V1 uses API 3.63.0 on the inbox-snooze 3.62.0 base. Task filing uses
3.64.0, Voice tools use 3.65.0, spoken updates use 3.66.0, Voice over WebRTC uses 3.67.0, the starting map and answers to ignored speech use 3.71.0 and carrying on after a network stall uses 3.78.0. Update `api/mod.rs`,
`fixtures/api/versions.json`, greeting fixtures and both API contract suites. Keep the SPA range and
transport protocol version. Add `voice.duplex.v1` and a `voice` descriptor to authorized greetings only
when configured and mounted. Filter at greeting composition, including
`app/runtime/terminals.rs::session_greeting`, `app/session_control.rs`, `app/session_leaves.rs` and HTTP
Opening POST/PATCH. A static registry entry cannot prove an active mount. V1 only checks the current greeting and
Opening at Start. No readiness polling, provider picker or support cache in the proof.

From V2 serve a bounded immutable descriptor from a startup service with last observed readiness.
Refresh the cached descriptor at greeting and at session open. Never dial the provider in hello.
Availability is advisory until admission. `changeEvents.js` records per-device support through `bridgeApi/v1/index.js::capabilitiesOf` with false
defaults in `NO_CAPABILITIES`. Mirror `taskReviewSupport.js` for cache writes under current greeting
authority. Paint settings and Start from cached support. Show the reason in settings for missing, stale
or incompatible support. Dispatch only via `deviceContexts.js::whenGreeted` with the current adapter,
account, paired key, epoch, exact Opening and selected carrier descriptor. Recheck after waits. A missing
feature, malformed descriptor, unsupported carrier or old desktop disables that choice. No probing
unknown verbs, version inference, or reuse of `models.audioInput`. Older clients ignore the additive
fields. An old target may still serve supported reads independently of the provider.

### Local runtime trust

Programs under the bridge's own account are trusted. An agent running as the same OS user can reach the unauthenticated
loopback service without Build, occupy its only slot, or impersonate a stopped model by binding its port
and receiving microphone audio. Loopback and a successful readiness response prove no identity.
For the controlled proof, verify the reviewed process, launch directory and listening endpoint together,
then check `GET /readyz` for HTTP 200 immediately before Start. Stop if the process changes. Use only
non-sensitive test speech. This check cannot eliminate a substitution race.

Zech accepted this limit on 2026-12-24 (#1935/c/tc-01MAMQ2R29854V5X4YYSAQAYAS). A private socket
(#1935) keeps out other accounts, but file mode alone cannot isolate same-user processes. Restrict provider access, browser origins and service egress. Dev and production
bridges can have separate permits while sharing one runtime. Treat upstream HTTP 503 as anonymous
`busy`, release only the requesting bridge's reservation and never evict an unknown runtime client.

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

Only the verified owner of the paired provider device can open voice through Build. Agents, guests,
MCP clients and read-only grants have no Build voice route. The raw local service has the separate
risk above. Provider access grants no permissions on a target device.

**HTTPS (V1).** Follow `http/runtime/terminal_tickets.rs` for the ticket registry. Give voice its own
`StreamClass::Voice` and third current/last binding entries in `execution/session.rs`. Give it a
separate socket permit in `http/limits.rs` (one active voice socket per bridge for V1, counted under
the global listener limit, independent of the 16 terminal permits). Add a sibling upgrade in
`http/listener.rs`. `http/terminal_upgrade.rs` fixes terminal paths, protocol, job type and frame
limits. Factor only generic checks. Reuse `http/policy.rs::terminal_origin` on both voice routes.

1. `POST /v1/voice-tickets` requires the verified owner bearer with `bridge:read` and `bridge:write`,
   `X-Build-Session`, current `opening_generation`, configured Host and one exact allowlisted HTTPS
   Origin. Bind the ticket digest to the exact live Opening, generation, full identity, credential
   proof, initiating Origin and expected voice predecessor. Return no-store. One pending per Opening,
   replaced on reissue, eight per family and 128 total. Apply terminal-equivalent issue throttling.
   Expire at min(15 seconds, proof expiry). A capacity check here can report busy early.
2. `GET /v1/voice` checks the same Host and Origin, upgrade syntax and live bindings. Offer
   `build.voice.v1` and `ticket.<token>`, select only the former. Reject cookies alone, terminal
   tickets, redirects and query credentials. Decline extension offers in the 101 and reject negotiated
   compression at the client. These are lifecycle routes outside the RPC
   catalogue. On hosted HTTPS Cloudflare terminates TLS and can read the ticket, **audio and text**.
   On personal HTTPS name the configured TLS trust boundary. Show this before Start. Use ordinary
   bounded frames over TLS. No extra voice encryption, key exchange or second base64 layer.
3. At redemption validate again, then reserve **both** the voice socket and process-wide model slot
   before atomically consuming the ticket and installing the binding. On contention return busy with
   the ticket unspent. Undo partial reservations on every failure. Send 101 only after redemption.
   A post-spend failure requires a fresh ticket. Browser WebSocket errors can hide HTTP status. For
   an upgrade failure show a generic failure and offer a fresh ticket request on Retry. Return
   typed busy at issue or on the admitted stream when available.

### Renewal and retirement

`http/runtime/renewal.rs::renewed` freshly verifies the bearer. In `resume` use a single critical
section with fixed lock order (terminal registry, then voice registry, then the existing session
resume). Resume the exact Opening once. After `sessions().resume` returns, update both proofs in
one `Opening::while_open` callback under the registry locks. Never nest resume under that output gate.
Support either registry alone. Never hold these locks over network I/O. Preserve terminal semantics.
A new token retires its terminal binding. For a still-live voice binding, atomically replace the
credential proof and deadline on successful PATCH **even when the token changes**, provided the
Opening allocation and generation stand, both scopes remain and all `HttpIdentity` fields match
(issuer, account, device, family, origin, endpoint epoch and authorization epoch). Invalidate unused
tickets tied to the old credential. Recheck proof generation so stale completions cannot restore
revoked access. Never resurrect expired authority or extend a deadline after transient failure.

`httpBrowserEndpoint.js::refresh` and `desktop/src/bridge-http.mjs::renew` must keep voice open on
that rotation. Do not reuse terminal cleanup for voice. The same model socket, conversation, sequence
and mic survive. Verified scope loss fences voice even if REST can continue. Refuse an unrelated
caller's PATCH without disturbing a legitimate owner. If the current client changes family, endpoint,
epoch or binding it must retire voice. On revocation, expiry, logout, DELETE, replacement, failed
renewal at deadline or shutdown, fence queued input, provider effects and physical writes/flushes.
Include voice tickets, pending upgrades, sockets and permits in `http/runtime.rs::reap_ended`,
`retire_mounted` and `retire_all`. Honor update drain and teardown deadlines.

Use `httpSession.js` and `httpBrowserEndpoint.js` with the existing exact CSP authority. V5 adds a
main-owned handle like `httpDesktopTerminal.js` and `desktop/src/bridge-http-terminal.mjs`. Limit IPC
to open, bounded send/consume, events and close tied to the current trusted document, device handle
and Opening. Bearer, ticket, TLS verification and pins stay in main. No renderer URL or generic socket.

### WebRTC and session ownership

**RTC (V5).** Start from `carrier.rs::open_verified_relay` and `app/rtc.rs::rtc_offer`. Pass a narrow
authorization/codec handle into the peer from its exact verified device Opening. Require
`CallContext::is_verified_device`, current peer membership, greeted app channel and live Opening. Recheck
the exact allocation (`execution/context.rs`, `execution/session.rs`). A session ID alone is insufficient. The SPA
uses the matching `session.js` handle. The bridge advertises voice in the
`session.hello` reply on that peer, with `voice_datachannel = {version:1, protocol:"build.voice.v1"}`,
because WebRTC has no Opening to carry it. Exchange an encrypted begin, fresh single-use bridge challenge and
matching response under the existing app session envelope on channel 2, bound inside to voice role,
device, parent session, bridge epoch, attempt and peer generation. Expire in 5 seconds. Reject wrong
channel, direction, replay and unknown fields before admission. A challenge is consumed atomically. The
app key remains inside the carrier codec. Do not pass voice through `RidingChannel::accept`, register a
new app route or treat a client LAN hint, DTLS channel label or outer routing field as authorization.

After proof, carry voice on the authenticated peer under DTLS alone, including through TURN (#2186), when the
greeting offers `payload_protocols: ["dtls-json-v1"]` and the sealed proof asks for it. Otherwise voice stays under
the app session envelope. No new voice-only key or seal.

**One slot.** `voice/` lives beside the execution service. Inject one process-wide handle at startup
like `app/rtc.rs::PeersSlot`. Use a short slot reservation and isolated bounded async I/O. No
`AppMutex`, Device reservation, SQL credit, dispatch worker, ChangeBus, general carrier queue or
shared lock across waits. Recheck cancellation before every effect and output. Only ordinary tools
enter Build execution. Limit provider setup to 5 s from admission. Resolve mic permission before reserving a socket. Use connection liveness independent of mic traffic
(e.g. WSS protocol ping every 2 s with a 10 s lease, allowing browser-managed pong in hidden tabs).
Release on teardown with generation checks against late cleanup.

V1 reports anonymous busy without a waiting queue. From V2, offer **End the other session and start here**
only when server-verified ownership matches the current slot. Bind an expiring takeover choice to
that exact allocation and a fresh owner-authorized request. Require a deliberate UI press. Compare
and retire atomically, notify the old client to Stop, close its model connection, then open a fresh
conversation. Never transfer history or mic state. Refuse stale choices or unknown ownership.
For RTC use verified pairing-owner provenance, never a client-supplied account or hint. If equivalence
cannot be proven across paths, show busy. V5 offers no takeover over WebRTC. An upstream busy alone never authorizes takeover.

### Media, ordering and cost

V1 uses one bounded UTF-8 JSON event per WSS message with Realtime `type` plus Build stream ID and
consecutive safe-integer sequence per direction from zero. Use mono PCM16LE at 24 kHz as base64 in
`input_audio_buffer.append` and `response.output_audio.delta`. Split into 40 ms blocks (960 samples)
with an explicitly sized tail. Include output item/part, source start and count. Validate type, role,
bounds, offsets and decoded size. Reject gaps, duplicates and wrong direction. Discard retired stream
IDs. Serialize writes and advance sequence on handoff only. On ambiguous handoff close the stream.

- **V1 fixed limits.** Cap a Build message including fragments at 16 KiB, local provider JSON at
  256 KiB. The capture worklet holds 25 transferable 40 ms blocks. It drops input when all
  credits are in use, and the renderer discards capture older than 400 ms (#2086). Bound browser
  outbound buffering at 12 KiB, of which media may use 10 KiB. While media cannot fit, capture waits
  in the page until it is too old or the microphone closes.
  The bridge accepts up to 26 input blocks/s with a 200-block burst and forwards up to 25.25 blocks/s
  with a 12-block burst. It drops blocks that arrive too long after they were recorded (#2002). It
  consumes sequence and sample positions on valid dropped input without
  retaining a catch-up queue. The forwarding rate leaves headroom for a capture clock 0.1% fast.
  The browser playback queue holds eleven blocks (440 ms) and renders a 300 ms delivery burst in
  order. Drop playback beyond the cap and clear the queue immediately on interruption. Keep the
  reported rendered prefix before any gap. End voice on oversized messages, arrival floods,
  7.5 seconds in which the microphone sent nothing, eight seconds without playback progress while audio is queued,
  or eight seconds in which all speech arrived too late or a write or media send was stalled. Check
  cancellation before handoff.
  Cap total application-owned voice buffers, including codecs and in-flight copies, at 2 MiB per
  endpoint per session. Track TLS/kernel memory separately. The bridge queues up to twenty-four
  40 ms blocks (960 ms, 46,080 PCM bytes) before the paced sender. When more waits, it leaves out the
  oldest and keeps twelve. A reply starts
  with its first 200 ms (five blocks) at once and goes on at playing speed, so that a network that
  delivers unevenly leaves no gaps. The bridge never sends more than 200 ms ahead of what the browser
  can have played, also after a pause inside a reply or a late send. A cut clears the browser's queue,
  and the next reply starts with 200 ms again. Across the five #1885 traces, 1,920-sample deltas
  reached up to 457 ms of simulated backlog at real-time drain (add 80 ms at each arrival after
  subtracting elapsed time down to zero). Flush on interruption. Replay these before choosing a
  smaller bridge queue.
- **From V2.** Tag mute and cut generations. Drop obsolete media before sequencing, reserve
  control space and prioritize cuts. Watch `bufferedAmount` and Rust `outstanding_bytes`. Yield
  to app/term backlog. Shed voice first under sustained contention.
- **Traffic.** 24,000 samples/s × 2 bytes × two directions = 96,000 B/s or 768 kbit/s raw.
  One base64 expansion gives 1.024 Mbit/s duplex. At 25 blocks/s each way with 256 bytes of JSON
  overhead per block allow ~1.13 Mbit/s before control, TLS and network overhead. Measure actual
  WSS and RTC bytes separately, including RTC envelope, SCTP, TURN and retransmissions where used.
- **Fairness.** V1 compares terminal echo on/off and exercises audio under a held app mutex.
  V6 repeats under matched load, measuring keystroke echo and sync freshness. Require no new stalls
  or missed updates and p95 regression ≤max(5 ms, 10% of baseline). Otherwise keep that path off.

**Path changes.** A direct ↔ TURN pair change with the same peer, proof, app Opening, channel and healthy
sequence can continue. Resample delay. A recovery restart, carrier replacement, re-greeting that loses
authority, new epoch, policy switch, failed channel or provider loss closes the gate immediately, retires
the stream and flushes playback. Let ordinary device recovery run. Retry only on a user gesture after
fresh validation with a new slot and conversation. Never replay mic buffers, tool requests or
earlier replies. Switching the displayed target alone never moves inference.

**Warm latency budget.** #1885 measured 626 ms median, 1,629 ms worst to first reply PCM on local
loopback across 24 turns. The synthetic client paced 160 ms frames at 16 kHz and kept silence
flowing. It backdated the speech end to the last sample at ≥1% full scale in the sent frame and
timed the first non-backchannel delta on its own monotonic clock. This includes model step alignment.
For planning allow 10 ms capture + 40 packet + 10 bridge + 40 prefill + 30 output, plus both network
legs. With 25 ms each way, adding 180 ms gives **806 ms** at the measured median and **1,809 ms**
at the slowest sample. At 75 ms each way add 280 ms for **906 ms** and **1,909 ms**. These are
estimates for allocating time, neither guarantees nor measured browser results. Recheck with the
proof's 24 kHz stream, actual path, jitter and device. Record V1 timings, then V6 p50/p95/worst
over ≥20 marked turns per path from last voiced capture sample to first rendered reply. Use local
monotonic spans correlated by turn. Separate cold start and tool turns. Target local Hold to silence
within one render quantum plus device pipeline (≤60 ms wired). Track stop notification to cutoff
report, underruns, CPU, memory, queue depths and throughput separately from interruption detection.

## Provider contract

`voice/` in the bridge translates protocols. Its adapter owns upstream readiness, supported
configuration, framing, silence pacing, VAD events, interruption mapping, tool deadlines and cleanup. No
raw upstream event or arbitrary passthrough. `voiceAgent/` in the SPA decides turns, context, tools,
permissions, Hold, presentation and what actually played. Keep one versioned fixture suite shared between
Rust and JS.

Discover
`{id, model, revision, availability, carriers, input, output, interruption, tools, text, transcripts, session, vision}`.
Include readiness age and `starting`, `ready`, `busy`, `unavailable` or `unknown`, rate/format choices and frame
cadence, cancel and played-prefix accuracy (exact, estimated, none), tool schema/count/timeout/result
budget, typed-turn and event injection separately, input/output transcripts, mutable settings, resume,
hold-without-generation, concurrency, languages and optional vision. Unknown features default off. Vision
remains inaccessible. Intersect adapter profile, verified runtime revision, actual negotiated settings
and local policy at open. Demote unsupported features on ignored fields or failed probes. No capability
based solely on an endpoint name.

Use Realtime event names wherever the semantics match. Build validates and reconstructs each event.
`build.*` marks transport, local device state or policy absent from the provider contract. This is
the full interface after V1. The proof needs only setup, PCM, interruption, completion and teardown.

| Direction | Normalized events and meaning |
| --- | --- |
| Session | `session.created` advertises the selected profile. Send `session.update` once with fixed rates, instructions and permitted schemas. `session.updated` confirms effective configuration before any input. `error` carries a bounded code, scope, retryability and terminal flag. `session.close` is idempotent. |
| Flow and Hold | `build.hold` sets output generation and Hold even while idle. Suppress delivery until `build.resumed`. `build.reset` replaces the model socket under the live slot with a fresh stream ID and setup. |
| Input | `input_audio_buffer.append`, `build.input_gate` (open, silent, generation), `input_audio_buffer.speech_started` and `input_audio_buffer.speech_stopped` on the input clock. `build.speech_ignored` reports speech the model ignored, `build.answer` asks for its answer and `build.speech_resumed` says the user speaks again; the page first says it takes these with `build.notices`. Optional `conversation.item.input_audio_transcription.completed` only on verified support. |
| Context and announcements | `conversation.item.create` with a bounded typed user item, then `response.create` when idle. `build.context` identifies the requested revision, purpose, deduplication ID and accepted/deferred/unsupported status. Immutable providers can answer a context read via a function result. |
| Output | `response.created`, `response.output_item.added` and `response.output_audio.delta` bind contiguous source spans to response, item, part and turn. `response.output_audio_transcript.delta` and `response.output_audio_transcript.done` are speculative until aligned. `response.output_audio.done` ends the sample range. `response.done` ends generation independently of playout. |
| Interruption | `build.stop_requested` targets one turn. `build.played` reports cumulative position and confidence. `conversation.item.truncate` carries final item, part and floored milliseconds, with Build sample count and reason. Map `response.cancel` where supported. `build.settled` reports aligned, estimated or reset-required. |
| Tools | Accept only complete `response.function_call_arguments.done` with response, call ID, name, arguments and remaining work budget. Return the final `conversation.item.create` with `function_call_output` once per live call, including the result of confirmation. `build.call_retired` reports cancellation or expiry. No model-provided method, principal or operation ID. |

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

Freeze format before **any** audio including silence. On the pinned EdgeIn release a rejected late
24 → 16 kHz change still altered PCM parsing (640 ms clock shift in #1885). Never send a late update.
If one escapes, end that socket and discard its history. Turn off unsupported features on ignored fields.

The bridge paces one provider sample clock. Use 24 kHz where verified, prefer append for the initial
EdgeIn proof. Aggregate or split to the adapter's required quantum. Generate zeros **at the bridge**
while gated or padding the final block. Advance time once per interval. Discard old partial mic input on
gate closure, resynchronize on reopen, never pad with a saved live frame. This lets replies and
announcements progress with zero microphone data sent from a muted browser.

## Browser audio and session rules

The full audio pipeline below is V2. V1 uses Chromium's 24 kHz context, fixed queues and an
intentionally low rendered-sample estimate. It makes no heard-position accuracy claim.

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

Play with a separate worklet and bounded ring, resampling to the actual output rate. Start with
120 ms (three blocks) waiting, or 160 ms after the first block of a shorter sound, and keep the 440 ms
V1 cap for catch-up bursts. Underflow renders zeros, freezes the source cursor and fills the reserve
again before playing on (#2021). Tag each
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
for brief ducking and announcement deferral. A provider stop can be a false positive on short acknowledgments (#1885). Cut on its yield/stop request or a confirmed local interruption, once per item. Restore
gain on false alarms. Measure leakage on speakers and headphones. Surface a headphones/PTT recommendation
on unreliable echo rejection, never silently switch to half duplex.

**Clients.** On iOS Safari expect
[interrupted audio contexts](https://developer.mozilla.org/en-US/docs/Web/API/BaseAudioContext/state),
suspended worklets, route changes, calls, lock and backgrounding. Require gesture unlock, watch context,
viewport and track state, stop on page exit and offer explicit recovery. No phone background listening or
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
lifecycleOK = running AND (desktop OR visible)
sendMic = live AND ready AND !muteLatch AND lifecycleOK AND (open OR (currentPress AND focused AND visible))
play    = live AND lifecycleOK AND outputUnlocked AND !hold AND currentItemGeneration
act     = live AND !hold AND currentTarget AND policyAllowsAtDispatch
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
| Desktop tab hidden or window blurred | End PTT immediately. Open mic stays live with the browser recording indicator, listening state in the tab title or native status and visible Stop on return. Continue replies and enabled announcements. Never auto-unmute. |
| Phone hidden, freeze, lock, interrupted context or ended track | Stop tracks, release the slot, cut output, set interrupted/lost, require explicit Resume and revalidate. If the clock or transport cannot continue, use the loss path. A track's transient `mute` event never clears explicit mute when it recovers. |
| Provider lost or authority changed | Recovering → failed. Stop tracks and playback, cancel voice-only work, clear press and pending confirmations, expire callbacks and release slot. Keep mode preference. Retry starts a new conversation with no automatic unmute. |
| Stop from any state | Closing → off. Fence first. Release tracks, worklets, context, buffers, mic lease, listeners, timers, ticket, WSS or logical RTC binding, provider slot and in-memory history. The peer may retain its idle channel. Reset Hold. Leave accepted operations, device session and coding agents alone. Repeated Stop is safe. |

**Cut and Hold contract.** Build keeps listening under the mic gate. Cut even mid-word and send
the final played prefix immediately, including zero. Suppress output, cancel generation and refuse
calls during Hold. On release wait for quiet, settle the cut and use the current turn. Discard
unplayed audio and speculative transcript. If the provider cannot align history, reset it and
indicate loss of context. Never replay buffered speech or advance the reported position to aid recall.

## Permissions

#1890 owns **Settings → Voice agent** and the single SPA dispatch policy. Store a versioned
`ui-voice-agent` record keyed by signed-in account in this browser profile's `build-ui` IndexedDB
through `localUiState.js` and `localUiStore.js`. Include opt-in, provider device/model, scoped sharing,
announcement preferences, row values and a revision. No cross-device sync. Read the saved record for
paint, subscribe to changes in other tabs, and discard projections on account change. Show all three
choices on every row. Offer these defaults on first setup. Save each choice on change and persist the displayed defaults with the first change.
Missing, malformed and newly introduced rows resolve to Ask. Block dispatch if policy cannot be read.
No model tool, spoken command or provider response can change settings.
Spoken updates has one Spoken or Off choice per kind, all Spoken at first. An invalid saved choice is Off.

| Row | Proposed initial choice | Complete tool membership |
| --- | --- | --- |
| Look things up | Always | `get_context`, `list_devices`, `list_environments`, `list_projects`, `list_workspaces`, `list_agents`, `find_tasks`, `status`, `read_task`, `recent_messages`, `read_review`, `list_requests` |
| Open pages | Always | `navigate`, `open_request` |
| Create a task | Ask | `create_task` |
| Change task status | Ask | `change_task_status` |
| Assign a task | Ask | `assign_task` |
| Message an agent | Ask | `send_instruction` |
| Answer an approval request | Ask | `answer_request` |
| Submit a review verdict | Ask | `submit_verdict` |

Refuse unregistered tools and check the saved setting at dispatch, including after asynchronous
work. Apply changes immediately across tabs. Cancel stale previews without submitting them. Keep
Build's normal authorization, scope, draft, approval and review checks under every choice.

- **Always** runs without a voice confirmation and shows the result. Warn in Settings that instructions
  in task or chat text could trigger an action, including sending a command to a coding agent.
- **Ask** shows the exact scope, target and content. Require a tap on that preview. Edits, Hold,
  target change, expiry or disconnect invalidate it.
- **Never** omits the tool and refuses even a forged call. For fixed schemas gate disallowed calls
  immediately and refresh the tool set on a new model connection.

Ask previews and Build's verdict dialog share one confirmation queue. The browser's 12-second work
budget pauses while a confirmation waits in the queue or is open.
EdgeIn tool sessions allow 300 seconds for a result, with the bridge retiring a call after 295 seconds.
Approval returns the actual outcome. Declining returns a refusal, and failures after approval also
show a Build notice. If a visible confirmation expires, Build shows "Voice request expired".

## Build context and tools

Build a versioned in-memory snapshot from `spa/src/appState.js`, `taskFeed.js`,
`conversationHost.js::selectedConversationKey` and `viewingContext.js`. Keep local aliases,
active project/workspace, separately selected chat or task, a selection descriptor and up to five
outstanding items. Share only fields authorized by lookup policy. Target ≤2 KiB. Share selected text only on an explicit gesture from the
matching scope. Keep drafts, attachments, secrets, terminal output, raw diffs and hidden prompts out.
Require explicit opt-in before sharing another device's content. View changes update the local
revision.

**Names go into the system instructions (#1941). Nothing else the user or a third party wrote does.**
Without the names of the user's devices, environments and projects, the model could not tell what
"the Goblin" was or which tool to ask, and the runtime takes no other text before the first audio
that does not make it speak. The names are sent once as the starting map, only when **Look things up** is Always
and only from devices voice may use. Safeguards: at most 2 KiB, 64 bytes a name, no control characters, quoted JSON
headed as names only, with `<` escaped so a name cannot form one of the model's own markers. A name
can still read like a command. Limit that by what a call can do: permissions, confirmations and
exact targets are checked in the SPA whatever the model was told. Task titles, messages, agent output
and review text stay out of the instructions and reach the model only as tool results or spoken updates.

Resolve all targets locally against the current account. Model arguments use short session IDs mapped
to device, project, entity, task, agent, conversation/thread generation and review snapshot as
applicable. Limit fan-out (two concurrent devices). Fill a 4,096-byte result with as many rows as fit, always with the total and a plain word about what is left out. Revalidate membership, generation, current greeting and capabilities at dispatch
and after waits. Missing detail requests use the existing cache-writing readers. An unavailable target
never redirects to the home device or provider. For “open Build” with matches on Goblin and The Beast,
show both qualified choices and speak them if authorized. For “it” after navigation, stale IDs or duplicate task numbers,
ask again.

**Only the SPA resolves a target.** Open a page by voice on exactly one authorized full-name match
across the complete scope. Otherwise show choices and ask. Accept deliberate selections via
revalidated IDs. Fuzzy results are suggestions only. Keep choices local unless authorized to
share them.

`get_context` reads the scoped snapshot above on demand. It also says what stands on the screen: the
open chat, the page in the workspace area, which of the two a phone has in front, and up to five
questions the user can see there, with their IDs and exact options (#2023). The three-model voice mode
asks for it with every spoken request, so it uses only what the app already holds. It waits 150 ms for
other calls of the same reply, like any lookup. If a very short request ever has to wait for that, the
bridge could send a "no more calls in this reply" frame at the provider's `response.done`. Register permitted read tools with the other
allowed schemas before the first mic frame, including synthetic zeros. An open-task change increments the
revision. Reply with current facts in `function_call_output`, discarding stale results. `get_context`
itself looks again instead, and says what was open while the user spoke (#2118). If an adapter
supports tested idle text injection, it may instead send the new bounded facts as data on a requested
turn. Never depend on a `session.update` after the first audio. The starting map is a second one before it.

| Model operation | SPA path and boundary |
| --- | --- |
| `list_devices`, `list_environments` | Approved `App.devices`, `localCache.js::DEVICES_ADDRESS`, `environmentCache.js::readCachedEnvironments` and `environmentSupport.js`. Return allowed aliases and scope availability, no keys or endpoints. |
| `list_projects`, `list_workspaces`, `list_agents` | `taskFeed.js::subscribeFeed` → `navigationModel.js::navigationCatalog`. `projectAgentsCache.js::readProjectAgents` and `inboxConversations.js::everyAgentRow` cover project and workspace owners. |
| `find_tasks`, `status` | Share `toolbar.js` search sources via `globalSearchSources.js` and `globalSearchModel.js::searchResults`, `navigationTaskUnread.js` task lists and `taskAggregateReads.js::createTaskLookupReader` for exact project numbers. Use `trackerModel.js` and `inbox.js` status facts. Report missing projects. Do not claim full-text history search. |
| `read_task`, `recent_messages` | `trackerCache.js::readTaskRecord` and `taskTimelinePages.js::requestTaskDetail` (`tasks.get` for the whole timeline, since HTTPS cannot carry paging options), `conversationCache.js::threadCacheAddress` and `threadSync.js::syncThreadWindow` (`thread.page`). Limit to recent visible text, omit dismissed content. No read receipt or new conversation. |
| `read_review` | `taskReviewCache.js::createTaskReviewRepository`, `taskReviewReads.js` and `taskReviewSupport.js::reviewRpc` for `tasks.review.get/diff`. Return revision, reviewer, verdict and bounded change summary. |
| `navigate` | Reuse `navigationRoutes.js::navigationSelectionTarget` and `spa/src/app.js::go` for workspace or task page, `conversationHost.js::openConversation` for the matching row, `taskReviewSelection.js::reviewAnchorSelection/routeReviewSelection` plus `reviewFileReference.js` and `reviewCommitReference.js` for a saved review/diff. Require exact directory, range, revision and resolved path. Only local typed routes. Honor draft and leave guards. |
| `create_task` | Use an isolated `taskComposer.js::composedTaskParams` draft, unassigned backlog title/body only. Bind the exact project and contents. File by the durable operation below. |
| `change_task_status` | `statusChange.js` finds the tasks: one by ID, number or title, or every task in a project that fits a status and an agent, "nobody" or "anyone". A description that leaves one out is refused, because it would fit more tasks than the user meant. Ask lists every task and its status in one dialog. Each task is checked again just before `taskStatusMove.js` sends it, and one that no longer fits is left alone. Report each task as changed, already there, failed or unknown. Pull requests stay with the review controls. |
| `assign_task` | `taskAssign.js` finds one task as `change_task_status` does, and one agent of its project. Ask shows the task, the agent, its project, who has the task now, and that the agent starts work on it. The task is checked again just before `taskStatusMove.js::sendTaskAction` sends `tasks.assign`. A task the agent already has isn't sent again. No unassigning. |
| `send_instruction` | Show target machine, project, agent, conversation, chosen model and exact plain text. Warn that a coding agent may act on it. After policy approval use the existing target chat delivery path below. |
| `list_requests`, `open_request` | Where the bridge keeps alerts (`alerts.v1`), `alertRequests.js` lists the open asks the user holds from the alert cache, and opening one goes to its task or chat with the alerts panel on it. On an older bridge, `trackerAttentionModel.js::unreadAsks/taskAttention`, `watchedTaskRows.js` and `taskTimelineWindow.js` identify pending asks. `pendingRequests.js` reads a waiting task from its bridge when the saved copy is missing, partial or older than the task list, for at most six seconds, and names any task it could not read. Later pages come from the list the first page came from, so nothing repeats or drops out. Opening the matching task's normal decision UI is navigation only. |
| `answer_request` | Revalidate the specific open ask and allowed answer. Where the bridge keeps alerts, `requestAnswers.js` sends `alerts.answer` through the panel's `answerAlertFor`: it ends that one ask, which the user must have been given whole before they last spoke. The rest of this row is an older bridge. Under Always and Ask alike, answer only when every request waiting on the task was given to voice whole, in this session, before the user last spoke (`requestMemory.js`), because one reply clears them all. Otherwise send nothing and return the missed ones in full for voice to read out. A request over 3,000 bytes is answered in Build. Reuse the text-only `taskChatComposer.js` delivery path with `tasks.comment` and exact `reply_to` for requests answered by task reply. Keep privileged decisions in their dedicated surfaces. No generic approval verb. |
| `submit_verdict` | Bind the authenticated device user and exact published snapshot. Ask and the confirmation after an unanswered spoken update use `taskReviewVerdictConfirm.js` to show pending comments and require a press in Build, then deliver through `taskReviewBatch.js`. For a prompted Always call, `directVerdict.js` checks the open review and exact snapshot again, then checks permission and reviewer authority before its single `tasks.comment` request. That request contains the verdict and spoken summary. Rejection requires a reason. Drafts stay in the review. |

Enforce [permissions](#permissions) before disclosure or dispatch. Validate typed arguments and
bounds. Show the destination, saved task or delivery state from Build. An unknown outcome stays
visible. `store/tracker_asks.rs` clears all earlier pending asks on a user comment. Show that effect
and check the pending set before answering. `tasks.comment` has no ACK receipt here. On lost reply,
inspect the timeline or review state without resubmitting.

One spoken request can send one verdict per review revision. A refusal that sent nothing can be corrected.
If voice tries a different verdict in the same request, Build names the first verdict and its outcome
and says that the second verdict was unsent.
An Always verdict is sent directly on the current connection. The final check reads the draft's saved
submission, if any, and refuses a new verdict while that submission is still pending. If disconnected
before sending, say that the verdict was unsent. If the reply was lost, report an unknown outcome
and check the review before trying again. A revision published between the app's final read and the
bridge's write can leave the opinion on the older revision. The opinion stays bound to the snapshot
the user named.

### Durable acceptance and retries

`api/writes.rs::ACK_CONFIRM_METHODS` covers environment and workspace creation. `tasks.create`
rejects write metadata and `params.operation_id` selects secret staging. Retrying ordinary creation
can duplicate a task. Keep it unchanged.

1. Add a capability-gated `tasks.file` RPC with required `params.operation_id` and optional HTTP
   resource `tasks_file` (`POST /v1/projects/{project_id}/tasks/file`). Reuse the write protocol's
   operation identity and reconciliation pattern with a post-commit receipt. Leave the early ACK
   list and worker alone. Without support keep a draft.
2. Generalize `store/waiting_on/observed.rs::create_tracker_task_waiting_on_with_receipt` and
   `app/tracker/secret_create.rs::replay` beyond secret staging. Reuse `app/tracker/create.rs`
   authorization, validation and publication. In **one transaction** write the unassigned backlog
   task, initial event and unique receipt keyed by verified principal and UUID. Same project and
   normalized title/body return the original task. Refuse conflicts. Publish after commit.
3. Persist the authorized ID, frozen fields, target and receipt store incarnation in scoped IndexedDB
   before submission. Share one claim across tabs. Reconcile lost replies via an authorized
   receipt-only lookup on the same ID. Use `journal_incarnation` only if reset with that store.
   Resend only after a reliable absence check, with current permission and identical ID and payload.
   Quarantine changed stores or uncertain results. Saved filings offer Retry and Discard in an app
   notice. Retry checks the original receipt before sending, and Discard clears the saved entry.
   Reconnects only check receipts. A deliberate new filing gets a new ID.
4. For instructions require `threads.postOperations`. Reuse `contextFor(target).chatRepository.controller`,
   `agentRail.js` text delivery and `threadSend.js::stageSubmission/postSubmission/settleProvisional`.
   Isolate the submission from composer drafts. Freeze agent, thread generation and choice revision.
   Keep the `thread.post` ID through `thread.operation` reconciliation. Distinguish queued and delivered.
   Stop cancels previews and leaves submitted Build work intact.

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

**As built (#1893).** Settings → Voice agent has a Spoken or Off choice for each category. There is no
device, project or quiet-mode filter. Only watched tasks, and agents that are not muted or dismissed,
count, and only while unread, so the user's own changes are not news. Start with a silent baseline per
source and rebuild it after a full cache replay. After that announce only what last changed after voice
started, on the reporting device's clock. Deduplicate by entity, category and version. Gather for
3 s and speak at most one summary per 15 s, in the order decisions, blockers, reviews, then completions.
Waiting items have no expiry or cap. Each is checked again just before speaking and dropped if it no
longer holds.

Wait for the current reply and 1.5 s of quiet, judged by playback, the local input level and the
provider's speech markers. Mute and PTT-rest still allow updates. A press or new speech stops the
announcement. During Hold and PTT nothing is spoken or shown, and release gives one fresh summary.
Never pass titles, names or message bodies to the model. Use fixed templates with counts and task
numbers, e.g. “Tasks 31 and 40 are ready for review.” Show the exact words in a Build notice with the
titles below them, whether or not the bridge can speak. On a phone the notice sits at the top, clear of
the voice controls. Never use an unapproved remote speech service.

The turn that speaks an update must not change anything. The bridge marks its tool calls as
`unprompted` until the user speaks, and Build's dispatcher refuses marked calls outside Look things up,
whatever the saved permission. A noise can lift that mark, so the app also asks on screen for any change
until its own echo-aware microphone check or a press has heard the user since the update, even under
Always. Approving one of those questions also ends the asking until the next update; declining,
dismissing or ignoring it does not. Loud background speech is an accepted limit.

A request that the model heard only a part of must not change anything either, whatever the saved
permission (#2002). The bridge marks its tool calls as `incomplete`, and the app refuses marked calls
outside Look things up and has the model ask for all of it again. A short complete "yes" after that
counts as a new request, which is an accepted limit.

## Shared controls

Install one `voiceAgent/controller.js` from `spa/src/main.js`, scoped to `App.accountEpoch`. Views
subscribe to its in-memory projection. Store preferences through #1890 and cache only sanitized support metadata.
Keep durable task/message records separate from ephemeral audio. Routes, Inbox panel switches, workspace changes, toolbar repaints and responsive layout
changes rebind controls. They never create audio sessions. Dispose on `spa/src/app.js::resetApplication`,
sign-out, flag disable and `pagehide`. Dismiss menus through `openSurface.js`. Restore focus without
stealing it from an editor.

- **Desktop.** `#voice-desktop` in `spa/index.html` stands inside `#status-tools`, left of
  `#connection-status` (#674). Nothing redraws it on navigation, so an open voice dialog, focus and a
  held press stay. Close a Start or Retry dialog when the machine's voice offer goes or changes; a
  reconnect with the same offer keeps it. `layout.css` reserves the controls' width at the end of the
  console's head, so its tabs scroll beside them. Menus open upwards. Stopped shows only Start. In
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

**Final lab evidence, 2026-12-23.** #1885 ran EdgeIn-Omni-2B INT8 2.0.1 on The Beast's RTX
4060 Ti (16,380 MiB). Runtime `ce60d86f8f25127a1659fc9dfb05f5825c7750f4` and
[weights](https://huggingface.co/EdgeInstant/EdgeIn-Omni-2B-INT8/tree/985c7d27bdb663719ab23a87a9b0c279714781c3)
ran under bubblewrap with private loopback and a Unix socket forwarded to host loopback port 18611.
See #1885's `REPORT.md`, `logs/` and five synthetic `traces/` in the lab folder
`/home/zech/Projects/voice-lab.qcSh`. Keep raw traces and weights outside this checkout.

| Measured on this setup | Design consequence |
| --- | --- |
| HTTP ready after 263 s cold and 23.8 s cached | Prewarm separately. Settings and the guide show **Starting** during known warmup, with elapsed time and manual retry. Distinguish an unreachable service of unknown state. Release mic and slot on failed Start. Never wait through compilation holding them. |
| Model VRAM 5,262 MiB idle, 5,622 MiB short median, 8,602 MiB peak under context pressure. At least 6,887 MiB free. Model RSS 2,751 MiB idle, 2,757 MiB peak. | One session fit beside this desktop. Keep the single slot. Recheck alongside real builds. |
| 24/24 spoken replies, 626 ms median and 1,629 ms worst to first audio. Three yield requests after 536, 585 and 675 ms. “mm-hm” stopped both trials, “uh-huh” did not. | Use the [warm budget](#media-ordering-and-cost). Measure echo and actual cut time in the client. Provider yield alone cannot classify intent. |
| EdgeIn adapter observations only. At 0 ms, one follow-up returned unknown and two found an active reply. At 1,000 ms, all three recalled the fact. Typed announcements sometimes added words. | No general recall guarantee. Send the actual prefix. If text was staged during speech, retry only `response.create` after `response.done`. |
| 16,384-token context, four compactions evicted whole turns and a remembered phrase. One session still answered at 11 min 3 s. Second socket got 503. Reconnect gave a fresh ID and no history. | Invalidate stale facts on compaction. No stronger duration or resume claim. |
| English and Mandarin completed. Spanish started early and was interrupted. One built-in voice. | Expose tested languages and fixed voice only. |
| Ten mock functions, 30/30 clear requests correct with valid arguments, 3/3 unrelated requests abstained, 1/3 ambiguous requests clarified. First audio on 32 calls took 1.80 s median, 3.58 s worst with a stub. | 34/36 routing decisions passed. The sample says little about spontaneous speech, factual accuracy or real tool latency. Test each enabled tool with its actual schema. |

The ambiguous cases were “Mercury” (Web or API) and “Robin” (Mobile or Desktop). Use the same
target resolution for every provider.

**Second provider.** #1885 reports a documented minimum of 16 GB GPU-accessible memory for
[NVIDIA's recommended Q4_K_M](https://github.com/NVIDIA/NeMo-Speech.cpp/blob/main/docs/s2s/README.md)
with about 15.1 GiB free here before EdgeIn. Fit beside the desktop is unverified. V6 uses a
recorded or synthetic contract fixture only. Review runtime and model licenses separately before use.

## Implementation slices

Six deliveries, in user-facing order. Keep public gates off during development. Each slice owns
its tests. Files under `voice/` and `voiceAgent/` are new. Coordinate shared API and fixture changes.

### V1 · Remote duplex proof

- **Goal** — Desktop Chromium on another computer, dev SPA, fixed EdgeIn on The Beast, HTTPS Voice WSS
  only. Confirm the live Opening first. Both opt-ins, Cloudflare notice before Start, temporary Start
  and Stop only. Attempt the configured service on Start and surface failure or busy. Keep capture
  live during output. Use a 24 kHz `AudioContext`, bounded queues and paced output. Recover from a
  brief stall and end voice on sustained stalls or floods. On interruption cut playback locally,
  then truncate at a deliberately low count of
  rendered samples, zero if unknown. Claim no heard-position accuracy.
- **Depends** — Base for development, #1885's verified runtime and listener for real passes.
- **Owns** — `main.rs`, `config.rs`, `voice/{mod,slot,edgeinstant,wire}.rs`, API version and greeting
  fixtures, `execution/session.rs` (`StreamClass`), `http/{runtime,listener,limits,policy,voice_upgrade}.rs`,
  shared checks from `http/terminal_upgrade.rs`, `http/runtime/{voice,voice_tickets,renewal}.rs`,
  Opening descriptor and lifecycle fixtures, `httpSession.js`, `httpBrowserEndpoint.js`,
  `spa/src/config.js`, `spa/src/main.js`, `voiceAgent/{proof,stream,wss,audio,worklet}.js`, temporary
  local opt-in, exclusive mic lease and `voiceRecorder.js`.
- **Tests** — Early production Vite build under the actual `skriftapp/app.yaml` CSP. Emit a separate
  same-origin worklet file, verify load and audio, no `data:` or `blob:` and no policy change. Test
  disabled and old greetings, no fallback, Host/Origin, expiry, replay, capacity before spend, one
  slot, lost session and renewal through rotation on the same model session. End on lost write scope,
  changed family or epoch. Exercise permission denial, late tracks, competing recorder, repeated Stop,
  tab close, sign-out and lost connection. Confirm mic, socket and slot release. Replay synthetic
  traces, one 300 ms pause at each media stage, a capture clock 0.1% fast, a playback burst rendered
  in full and sustained stall teardown. Verify a 30 s reply with 400 ms arriving early preserves
  all blocks in order under late timer wakes. Run one duplex pass holding the app mutex and compare
  terminal echo on/off with sync.
  Time one local synthetic run against real EdgeIn. **Human A** covers the remote live check.
- **Parallel** — Independent fixture preparation. Defer picker, support cache and capability refresh,
  custom resampling, iOS, precise clocks, speech detection, ducking,
  mute, PTT, Hold, transcripts, context, tools, announcements and repeated p95 studies.

### V2 · Desktop and phone controls

- **Goal** — Replace proof controls with one controller for desktop, Workspace and Inbox. Deliver
  mute, push to talk, Hold, interruption, busy recovery and same-account takeover.
- **Depends** — V1.
- **Owns** — `voiceAgent/{controller,state,input,audio,worklet,playback,controls,tray,support}.js`,
  `voice/{adapter,slot,clock,wire}.rs`, `deviceContexts.js`, `changeEvents.js`, `bridgeApi/v1/index.js`,
  `spa/src/main.js`, `spa/index.html`, `toolbarRender.js`, `toolbar.js`, `layoutController.js` and shell styles.
- **Tests** — Desktop hidden open mic, every PTT release, phone suspension, 375 px layouts, #1884,
  navigation without restart, 44.1/48 kHz, echo, mute, mid-reply Hold, played samples, stale takeover.
- **Parallel** — V3 settings and filing after V1. Agree controller interfaces first.

### V3 · Settings and tools (#1890)

- **Goal** — Choose provider and permissions, look up work across devices, navigate, file tasks,
  instruct agents and answer requests or reviews. Land the settings page before enabling actions.
- **Depends** — V1 for #1890 and filing, V2 for live tool integration.
- **Owns** — #1890 owns `appSettingsRoute.js`, `spa/src/views/appSettings/`, `localUiState.js` and
  `voiceAgent/{settings,policy}.js`. Tools use `voiceAgent/{context,resolve,reads,navigate,actions}.js`,
  `taskComposer.js`, `chatRepository.js` and the services above. Filing owns `api/v1/tasks.rs`,
  `api/effects.rs`, `app/tracker/filing.rs`, `store/waiting_on/observed.rs`, `taskMutationFence.js`,
  `http/routes/resources.tsv`, optional operation sets and generated manifests. Coordinate API
  versions and fixtures with V1.
- **Tests** — Cached settings on desktop and 375 px, each row and choice, missing setting, changed
  permission during preview, duplicate names across devices, stale review, preserved drafts, Hold
  during a call, duplicate UUID, conflicting fields, lost response and restart around commit.
- **Parallel** — Build reads and filing separately. V4 consumes #1890's preferences.

### V4 · Spoken updates

- **Goal** — Hear relevant changes while working without interrupting speech.
- **Depends** — V2 and #1890's settings from V3.
- **Owns** — `voiceAgent/{spokenUpdates,updateModel,updateRows,updateSources,announcement}.js`.
- **Tests** — Bursts, replay, quiet mode, resync, mute, PTT, Hold, desktop background and interruption.
- **Asks** — On a device that keeps alerts, each new open ask is announced once by its alert ID (#1978).
- **Parallel** — V3 action integration and V5.

### V5 · WebRTC and packaged desktop

- **Goal** — Use the same controls on direct or TURN connections and packaged desktop HTTPS.
- **Depends** — V1 and V2. Native WSS is independent of WebRTC.
- **Owns** — RTC uses `rtc.rs`, `carrier.rs`, `app/rtc.rs`, `peerLink.js` and `session.js`.
  Desktop owns `desktop/src/{bridge-http,bridge-http-ipc,bridge-http-contract,bridge-http-voice,main}.mjs`,
  `desktop/src/preload.cjs`, `desktop/package.json` and `httpDesktopEndpoint.js`.
- **Tests** — TURN, relay refusal, challenge replay, peer replacement, terminal isolation, main-frame
  permission, TLS pin, IPC bounds, renderer exit, rotation during audio and old clients.
- **Built** — The desktop half (#1908). [ARCHITECTURE.md](../../ARCHITECTURE.md#experimental-voice-websocket)
  records its limits. The packaged app loads the production channel, which has voice since #1962.
- **Parallel** — Both paths can run independently alongside V3 and V4.

### V6 · Qualification and setup

- **Goal** — Publish measured limits, startup including warmup, recovery and rollback instructions.
- **Depends** — V1–V5 for the full matrix. Qualify only paths demonstrated.
- **Owns** — `docs/how-to/voice-agent.md`, architecture notes, checklist and `fixtures/voice/`.
- **Tests** — Recorded or synthetic NVIDIA contract fixture, timing and memory trials, compatibility,
  security checklist and **Human B**. Separate #1885's lab figures from end-to-end results.
- **Parallel** — Prepare fixtures and measurements alongside V2–V5.

## Later, if it comes up

Revisit model-specific Hold recovery, wording of announcements and extra tool safeguards only if
real usage shows a problem. Defer a live NVIDIA run until a suitable host is available.

## Two human checks

**A · One remote speech proof.** A person on another computer opens the authorized dev SPA with
headphones, checks the fixed The Beast destination and Cloudflare notice, confirms the real model
process and loopback listener with the operator (another local process can impersonate it), starts, speaks a short question, interrupts the audible answer with
another question and stops. Pass only with intelligible returned speech, overlapping input reaching the
model and released microphone. Record route and elapsed timings without storing speech. A fixture or
same-host demo cannot pass this check.

**B · One integrated listening pass.** Repeat with speakers and headphones and a real phone on iOS
Safari. Include the packaged desktop for platforms claimed. Check echo, a true interruption vs “mm-hm”,
Hold mid-word and release, muted announcement, PTT drag/cancel, lock/unlock, keyboard and tray over both
phone views. Fail on audible stale speech, self-triggering, unintended listening or a missing recovery
cue. Automated traces must independently prove no muted media and unchanged terminal/sync performance. No
personal recordings required.
