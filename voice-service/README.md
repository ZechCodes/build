# Build voice service v1

This contract describes a local voice service for English speech on Linux x86-64. A service can
implement speech-to-speech directly or connect its own recognition, language and synthesis engines.
Build owns microphone capture, playback, task access, permissions and confirmations. The service
owns recognition, generation and deciding when it has a reply.

**B** means the Build bridge, the WebSocket client. **S** means the voice service, the server.
The separate app-to-bridge protocols carry browser and desktop controls. Only the messages in
this document cross the bridge-to-service connection. Terms such as MUST and MAY describe
interoperability requirements.

A minimal service implements readiness, setup, the input gate and gaps, replies and interruptions.
Return an empty feature list. For a tool-using service, offer `tools`, echo the offered definitions
selected by B, and implement calls, results and withdrawal. The [synthetic conversations](VECTORS.md)
show both cases. Use [voice-check](CHECKER.md) to exercise your adapter over the actual local listener.

Start with the [author guide](AUTHORING.md) to connect a service or run an independent example.

## Local registration and HTTP

Register version 1 with adapter `build`, a display `name`, and exactly one of `socket` or `port`.
Build reads one private JSON object from `voice.d/<id>.json` under the bridge's configured state
root. This example registers a loopback listener.

```json
{"version":1,"name":"Sample voice","adapter":"build","port":18741}
```

The ID matches `[a-z][a-z0-9_-]{0,31}` and `legacy` is reserved. The name is 1–64 ASCII letters,
digits, spaces, dots, dashes or underscores and must already be trimmed. The directory is
owner-only (0700) and files are regular, single-link, effective-UID-owned, 0600 or 0400, at most 4,096 bytes.
Symlinks, unknown or duplicate fields, other endpoint types and null endpoints are refused.
Build allows 32 directory registrations and scans at most 128 directory entries. Only `.` and
`..` are excluded from the entry count. Each registration identifies one configured service.
Select it explicitly in Build and press Start to start a conversation.

| Listener | Request Host |
| --- | --- |
| Private pathname Unix socket | Exactly `127.0.0.1` |
| IPv4 loopback bound to `127.0.0.1`, port 1024–65535 | Exactly `127.0.0.1:<port>` in decimal |

Use a Unix socket where possible. Its path must be absolute and fit the OS pathname limit.
B checks the immediate parent directory and socket entry without following either entry if it is
a symlink. Both must belong to B's effective UID and allow zero group or other access. B verifies
the connected peer UID every time, including on readiness. B dials directly. There is no DNS
resolution, proxy, redirect, cookie, authorization header, or endpoint chosen by S. TCP loopback
is shared with other local accounts, which can reach it or pose as a stopped TCP service.
Verify the actual configured listener. Accept one exact Host header and reject others with 400.
Reject every request carrying an Origin header, including `null`, with 403. Use no CORS.
The two routes are fixed, with no query parameters, and no secrets in the request.

- **`GET /readyz`** responds with UTF-8 `application/json`, max 1,024 body bytes.
  Available S returns HTTP 200 with `{"versions":[1],"features":[]}`. List supported major
  integers and offered feature strings. Initializing or occupied S returns HTTP 503 with
  `{"state":"starting"}` or `{"state":"busy"}`. A probe never claims a slot, starts a model,
  or carries conversation data. B allows one second per probe and at most two concurrent probes.
  A 200 is provisional. A successful Start needs major 1 here and on the actual upgrade.
- **`GET /v1/realtime`** upgrades over HTTP/1.1 only with the selected WebSocket subprotocol
  `build.voice.service.v1`. An unsupported or missing subprotocol receives HTTP 400. A service
  with its single conversation slot occupied returns 503 with `{"state":"busy"}`. An initializing
  service can return 503 with `{"state":"starting"}`. Successful upgrade admits one conversation
  and allocates fresh state. Closing releases the slot, including after a failed setup. B budgets
  five seconds for Start setup through the final echo, including probe and upgrade.

## JSON and setup

One reassembled WebSocket message carries one UTF-8 JSON object with a `type` discriminator, max
32,768 bytes per message in either direction. Reject binary data, duplicate keys at any level,
invalid UTF-8, non-JSON numbers, invalid Unicode strings, unknown event types and events in the
wrong direction or phase. Use integer literals without fractional or exponent parts for counters. The range is
0–9,007,199,254,740,991 unless a smaller range is specified. Put a bound on fragmented messages, writes and queues
before buffering. Ping, Pong and Close are WebSocket controls. Use a one-second blocked-write
limit and a token bucket of 128 incoming data messages per second with 1,024 messages of burst
capacity per direction.

| Order | Sender | Message |
| --- | --- | --- |
| 1 | S | `session.created {version,features,format}` with version `1` and format `"pcm_s16le_24000_mono"` |
| 2 | B | `session.update {version,features,tools,debug_id?}` with version `1` |
| 3 | S | `session.updated {version,features,tools,debug_id?}` echoing step 2 |

Offers are at most 64 unique case-sensitive strings of 1–64 ASCII letters, digits, underscores,
hyphens or dots. B selects from the features it supports, the readiness and socket offers, and the
current app capabilities and permissions. A feature needed by the app or user choice that
disappears at Start fails setup and refreshes discovery. B ignores unrecognized offers, including
future capabilities, and never selects them. If a feature is unselected, using its events fails
closed. `context` requires `tools`. With `tools` unselected, send `tools: []`. Debug ID rules
are in [Optional features](#optional-features).

Compare the version, selected feature array, tool array and presence and value of `debug_id`
exactly. Object key order is irrelevant. Array ordering, nested keys, values and types are
significant. Receivers ignore unfamiliar envelope metadata on known events. The defined objects
inside an event, including tool definitions, tool output items and context rows, use their
specified field sets. Arguments are checked against the particular offered function. Use
schemas to check shape, then independently check state, byte limits and dependencies. The
handshake carries no user audio, context, prompts or tool arguments. Wait for the echo before
sending any of those. There is one negotiation per socket and no later update.

## Input and loss

| Sender | Message | Meaning |
| --- | --- | --- |
| B | `input.gate {open}` | First input control after setup, then only on changes. Input starts closed before the initial state arrives. |
| B | `input_audio_buffer.append {start,audio}` | Audio only while open. Exactly 960 samples (1,920 bytes, 40 ms). |
| B | `input.gap {at}` | Loss while open. `at` equals the number of samples delivered so far. |
| S | `input_audio_buffer.speech_started {start}` | Optional start position of a detected speech span. |
| S | `input_audio_buffer.speech_stopped {end}` | Paired exclusive end of that span. |

All audio is headerless 24,000 Hz mono signed 16-bit little-endian PCM encoded as canonical
standard padded base64, with no whitespace or data URL. Input positions are zero-based sample
counts. The first append starts at 0 and each subsequent append starts at the preceding end,
across gate changes and gaps. An input gap advances no counter. B discards stale captured blocks
rather than replaying them. B sends no audio messages while the gate is closed. Gate events count from
one per socket for local bookkeeping.

Gate closure, including the end of push-to-talk, finishes the input already delivered.
S can finish recognizing it and respond while muted. S can use its own monotonic timer or
internal silence to finish, without advancing on-wire sample positions. Finalize the eligible
pre-close span at most once. Flush it before accepting a new open segment. A gap immediately
invalidates the unfinished utterance and related work based on that broken audio. Never splice
speech from opposite sides of a gap or repair a missing phrase with a timing estimate. Discard
a trailing fragment until a distinct fresh utterance can be recognized. Closing a gate after a
gap cannot revive the discarded input.

S may omit speech events entirely. When used, report non-overlapping pairs with
`0 <= start < end <= delivered_samples`, inside a single clean segment. A stop can follow the
close that finishes its own segment. The next open segment and a gap both fence off prior
speech. B ignores well-formed stale speech positions from a prior segment crossing that fence
and rejects positions beyond what B delivered. Service positions and gate events confer zero
authority. If input was lost inside a request, B refuses the affected change and returns
`part_not_heard` with an explanation that audio was missing. S can ask the user to repeat
the request. Loss stays with that request and its continuations. The next independent
request can proceed immediately, even without a quiet interval.
After a gap, S must not start a delayed reply to the preceding press once a new press starts.
Once the new gate delivers sound, B treats a fresh response as answering the new press and
cannot distinguish a delayed reply to the preceding press.

## Response lifecycle

| Sender | Message | Meaning |
| --- | --- | --- |
| S | `response.created {turn}` | Opens a response, including a round with only tools and no audio. The first turn is 1, later turns strictly increase. |
| S | `response.output_audio.delta {turn,start,delta}` | Zero-based contiguous offsets per turn. Send 960 or 1,920 samples per message, with a final block of 1–1,920 allowed. |
| S | `response.done {turn,status}` | Exactly one terminal marker for generation, status `completed` or `cancelled`. Seals audio and new calls. |
| S | `playback.stop {turn}` | Requests a cut of the current or a still-playing completed response. Stop sending that turn's audio. |
| B | `conversation.item.truncate {turn,played_samples}` | Authoritative rendered prefix for a cut. Send at most once per turn. |
| B | `session.hold {held}` | Hold state transition. Starts false. Retires output and open calls without changing the input gate. |
| B | `response.cancel {turn}` | Ends one round and retires that round's open calls, including a silent wait. |

There is at most one open response. S starts a new turn only after the former open response is
sealed. Pace output within 400 ms ahead of real time from the first delta of a turn. Positions
count emitted samples even when B later drops them. A nonstandard-size final block ends
that turn's audio. B's playback queue holds 24 blocks and trims to the newest 12 when it
overflows. The app holds at most 11 and normally starts with three. A media gap caps the
contiguous rendered prefix even if later sound plays.

A cut silences only audio and future generation for that turn. B stops playback immediately,
discards queued audio on both legs, coalesces cuts and sends the app worklet's contiguous
rendered prefix. Cap it at the first missing block on either leg and at samples actually sent.
Four consecutive 960-sample blocks rendered give 3,840 samples (160 ms), excluding any queued
blocks. If block three was missing, the prefix is at most 1,920. Use zero if the prefix is
unknown. A required app cut acknowledgement that times out ends the session. S drops queued
generation and unheard history upon truncate. If still open, emit `response.done` with
`cancelled`. If already sealed, send no second done. Neither elapsed time nor done implies
anything was heard. An uncut response has no playback receipt.

A pure cut leaves accepted pending calls and their previews live. New in-flight call proposals
for the cut turn are settled without dispatch. Hold silences audio and retires all open calls
while input continues to follow the gate. S stops generation and emits cancelled done for an
open turn. On release S waits for fresh input or a fresh eligible event. Resume no queued work.
Cancel retires only the named round and ends its generation, even if no audio ever played.
If Hold or cancel removes audio that could have played, B also sends the authoritative truncate
for the affected playback turn unless it already did. If a completion crossed a retiring
control in flight, it can close the old turn exactly once without undoing retirement.
A cancelled done seals generation. To withdraw an outstanding call, S uses `tools.cancel`.

Commands attach to the socket session and exact turn. Apply local cuts and retirements before
processing the next eligible output or app effect. Drain structurally valid in-flight frames
from the retired generation without forwarding audio or new actions. Such crossed frames do
not move the rendered prefix, unset Hold or affect the next turn. The service must stop
emitting those frames once it sees the control. Late repeated stop or cancel signals for known
retired work are harmless. Unknown or future turn references are protocol faults. Close
invalidates all state and pending work. Start establishes a new session with fresh counters.

## Optional features

### Tools

Offer `tools` to use dynamically supplied flat function definitions. Here is a sample single
definition:

```json
{"type":"function","name":"get_context","description":"Read the current screen.","parameters":{"type":"object","properties":{},"required":[],"additionalProperties":false}}
```

Build uses at most 32 unique functions. Each has at most 12 properties and all required names
must be distinct and present in those properties. Function and property names match
`[a-z][a-z0-9_]{0,47}`. Include the function description. Property descriptions are optional.
Descriptions contain 1–256 UTF-8 bytes, some non-whitespace text, and no control characters.
Argument properties declare only `string`, `integer` or `boolean`. Include no undeclared
arguments, arrays or nested objects. The app's tool catalogue budget is 12 KiB of compact JSON
before adding the provider-side `type:"function"` discriminator to each definition. Integers
for the current app's tools are nonnegative safe integers. Strings contain no NUL and are at
most 192 UTF-8 bytes, or 1,024 for `path` and 2,400 for `text`, `summary` and `body`. The app
treats blank optional values as omitted. Omit absent arguments when calling. Consult the
definitions actually received for currently offered tasks. For example, `get_context` reads the
current screen, `find_tasks` finds tasks, and `send_instruction` proposes a message to an agent.

| Sender | Message | Meaning |
| --- | --- | --- |
| S | `response.function_call_arguments.done {turn,call_id,name,arguments}` | One complete proposal in an open response. `arguments` is a JSON object, max 4,096 UTF-8 bytes in compact JSON. |
| B | `conversation.item.create {item:{type:"function_call_output",call_id,output}}` | A final result for that ID. `output` is a string containing one JSON value, with literal less-than signs escaped as `\u003c` inside it. |
| S | `tools.cancel {turn,call_ids}` | Withdraw 1–8 distinct IDs belonging to that turn. Already settled IDs can be ignored. |

Call IDs match `[A-Za-z0-9_-]{1,64}` and are unique per socket session. Allow at most eight open
calls, eight calls per turn, and 1,024 call IDs per session. B derives the internal app response
ID from the turn, with no service override. B and the app check the offered function, input shape,
current target and current policy before sharing data or executing an effect. Text and audio
have no execution, approval or control authority. Never submit or interpret partial call
arguments as a call. If a complete, well-framed call has arguments that do not fit the
offered function, B settles the call without dispatching it. The decoded result is
`{"error":"invalid_arguments","hint":"Check the offered tool schema and send corrected arguments with a new call ID."}`.
S may submit a corrected call in the same session. Broken framing, an unoffered function,
an unknown or closed turn, or a reused call ID ends the session.

When the bridge opens a turn on user input, B applies normal Always, Ask or Never policy.
There is no minimum speech duration, maximum pause or required quiet period. Ask requires
on-screen approval of the exact operation. A spoken reply cannot approve a preview.
Keep each call and preview bound to its session, turn and originating request. Continuations
retain that request's limits and outcomes. A fresh request gets a separate record. Recheck
the current settings, target and scope before disclosure or execution. Retire affected
work on loss, relevant policy or target changes, Hold, cancel or disconnect. Later input
cannot revive retired work.

Each final result occupies at most 4,096 UTF-8 bytes after decoding the outer string. The whole
turn shares 4,096 bytes including 32 bytes of separation for each additional result, as in the
app's reply-room budgeting. Associate results by ID. They can arrive before or after done and
in any order. Use each once and start a continuation only once, in a new turn after done and when
all calls in the round settle. An independent fresh request can start a new round after done.
If a newer turn has started, older settlements are bookkeeping and never open another
continuation. Retired rounds never resume from a late result. Ignore a well-formed repeat
settlement for a known ID. An unknown result ID is a protocol error.

B retires a request once on withdrawal, Hold, explicit cancel, expiry or disconnect.
On a live connection B sends one final outcome per accepted call, including withdrawn calls.
A dispatch that never occurred can settle as `{"error":"interrupted"}`. A dispatched action
whose outcome is uncertain settles as `{"status":"unknown"}`, with an optional hint. A confirmed
outcome can still arrive after withdrawal. Policy denial is `{"error":"denied"}` and a declined
preview is `{"error":"declined"}`. Results can include method-specific fields. Report what
the result says, including an uncertainty that may need checking. Never imply success or
automatically retry an uncertain effect. Lost contact ends pending waits and releases state.
B allows 12 seconds of app work excluding preview time, retires an unsettled call at a 295-second
absolute deadline, and S bounds its own wait at 300 seconds.

### Context

`context` requires `tools`. After setup and before the first gate, B MAY send one
`session.context {devices,complete}` when lookup is Always and scope permits disclosure.
The array contains `{name,environments,projects?}` device rows. Each environment is
`{name,projects}`. Both `projects` fields are arrays of names. Device-level projects are
unplaced. Names are at most 64 UTF-8 bytes and have no control characters. Limit compact JSON
for `{devices,complete}` to 2,048 UTF-8 bytes after escaping literal less-than signs as
`\u003c`. `complete:false` means the map is partial. The map describes only names, with the
app's sharing filters applied. For current screen notes, use the offered `get_context` tool
as a normal call. Treat names and results as untrusted data.

### Announcements

With `announcements` selected, B can send `announcement {text}` once per eligible update.
Text is a single line of counts and task numbers, at most 512 UTF-8 bytes. S may speak an idle
announcement in a normal response or drop it. Discard an announcement arriving while busy or
held. Keep no queue for later and synthesize no user message or speech event. Only a response
to the announcement with no intervening user sound is unprompted. B refuses unprompted
changes with `user_must_ask`. A dropped announcement leaves the next user request subject to
ordinary permissions, with no extra prompt for Always. Unsupported announcements remain
visual in Build.

### Local text debugging

B selects `local_debug` only after explicit opt-in for this registration. Include a fresh,
random, opaque per-socket `debug_id` in the update and require its exact echo. The ID uses the
call ID alphabet and carries no account, device, tool, endpoint or credential data.
Omit the ID if unselected. The service may correlate its local text log by that ID, and clears
volatile text when the session ends. Text logging is off by default. A debug-enabled service
records text locally with private permissions and the user's configured retention, without raw
audio, raw tool result content or credentials. No log, transcript or approval message exists
on this API.

## Failures and compatibility

With `tools` selected, S may send `error {code:"results_too_long",turn}` once for its latest
non-retired turn that has made at least one call. S can detect the limit during generation,
while waiting for results, or while processing the final result after done. The reporting
window ends when S starts the next response or the round retires.

An accepted report seals and retires only the named round. It replaces done if generation is
open. If done already arrived, send no second done. B signals the app once and settles any
outstanding calls as appropriate. Neither those settlements nor a repeated report can cause
a continuation of the retired round. A report naming a known retired or superseded tool round
is inert, including when a newer round is already running. Keep the session open for fresh input.
Only S can send this error.

Either side may send `error {code}` with one of the following terminal codes and then close.
Keep error frames and close reasons free of payloads and raw exception text.

| Code | Meaning |
| --- | --- |
| `protocol` | Malformed or invalidly ordered traffic, resource bounds violation or invalid negotiation. |
| `backend_unavailable` | A backend could not start or stopped working. |
| `slow_connection` | Timely progress is no longer possible. |

Use a WebSocket Close even if an error frame cannot be sent. Use 1002 for protocol faults, 1003
for binary data, 1007 for invalid UTF-8, 1009 for an oversized message, and 1011 for internal
failure or stalls. Any unknown error code is a protocol fault. Build maps setup failures and
service failures to its app codes, including `model_not_ready`, `busy`, `service_incompatible`,
`provider_unavailable`, `slow_peer`, `slow_connection` and `protocol`. The app codes are a
separate interface. After terminal failure require a new Start, with no transparent reconnect,
replay, fallback or retargeting.

This service major is independent of the registration version, this package's version and
Build's app wire version. New optional v1 functionality needs a negotiated feature. Unfamiliar
offers and metadata can be ignored, but unknown event types cannot. Incompatible updates need
a new major and a new subprotocol. Enable v1 only for explicitly selected `build` registrations on
a compatible Build app and bridge, with `voice.clock.v1` and current voice notices and controls.
EdgeInstant registrations and the reserved `voice.json` legacy service use their existing
handshake. Connecting a v1 service never gives it a Build credential, app RPC, arbitrary
filesystem access or authority to accept on-screen approvals.

## Schemas and offline check

Use [messages.schema.json](messages.schema.json) for WebSocket messages and its
`#/$defs/bridge` and `#/$defs/service` entries for direction checks.
[readiness.schema.json](readiness.schema.json) describes both readiness bodies. These are
Draft 2020-12 schemas. They enforce field shapes and dependency combinations inside one
message. Separately validate raw UTF-8 and JSON, decoded base64, byte budgets, dynamic
tool definitions and arguments, readiness status and shared major, offers and echo, phase,
counters, outstanding work, timing, user consent and session lifetimes. A schema alone
cannot prove these rules.

From this directory, run `python3 -B test_contract.py` (Python 3.10+). It checks the canonical
offline traces, their failure classes, readiness cases, cut order permutations and package
checksums. It uses only the standard library. See [VECTORS.md](VECTORS.md) for how to consume the
vectors and what can be observed through a real connection.

Copyright 2026 Build contributors. This directory is licensed under Apache-2.0. See [LICENSE](LICENSE). The written specification,
examples and validator were authored for this package without importing Build implementation
code or copying private fixture content.
