# Shared v1 vectors

`vectors.json` and `transport.json` are the shared inputs for `voice-check`, Rust and SPA tests.
The vectors use synthetic names, text and generated PCM. Read the JSON here directly. Every
conversation starts on a new socket. There is no checker or mock-control endpoint in the
service protocol.

## Reading the JSON

- Both files have `format: 1`, the fixture format version. In a conversation, prepend the
  steps in `setups[setup]` to its `steps`. A null `setup` means no prefix. `from` identifies the
  sender, either `bridge` or `service`. Send or expect only the object in `event`. A step with
  `raw` uses that exact text in place of an object, including invalid JSON members.
- For a step with `pcm`, look up `pcm[step.pcm]` in the top-level table. Repeat its signed
  `value` as 2 little-endian bytes `samples` times and encode as standard padded base64.
  Put it in `audio` for an append or `delta` for an output delta. Fixture metadata never
  goes over WebSocket. `race` labels the four operations permuted by the offline test.
- `reject.step` is a zero-based index within `steps`, excluding the setup prefix. It is the
  first rejected step. `structural` covers parsing, type, direction, size and single-message
  schema failures. `ordering` covers structurally valid messages rejected by session state
  or a relationship to a prior message, including echo mismatches and invalid references.
  Both are protocol failures on the wire. Negative conversations run on separate connections.
- Optional `observe` gives Build-side assertions for race traces. `overflow_turns` lists the
  turn IDs for which Build gives a round overflow notice, in order. `forwarded_audio` lists
  pairs of turn and sample start for deltas Build forwards toward playback.
- The transport file contains readiness status/body fixtures and request Host/Origin examples.
  A request row without a status is a valid authority for either route. Match the status
  for rows with one. A negative readiness row gives the local checker's failure classification.

## Comparison rules

| Field or property | Scripted adapter check |
| --- | --- |
| Event type, direction, status and selected feature settings | Compare exactly in the specified sequence. Ignore unrelated envelope metadata and object key ordering. Selection and echo arrays retain order. |
| Tool definitions and synthetic stub outcomes | Compare the selected definitions structurally and in order. Check a result by call ID. Parse `item.output` and compare the JSON meaning. Compare refusal and uncertainty fields exactly. Descriptive output hints can differ in a real app integration. |
| IDs and turns | Literal `call_id` values are symbols when S chooses the IDs. Bind each to the first corresponding live call and require exact equality on later references, distinct IDs and valid syntax. Compare turn 1 exactly and later turns by a strictly increasing binding. Match fields that reference a turn against the binding. `debug_id` is a B input, so match the echo exactly. Change the input ID for a new debug session. |
| Audio and speech positions | Use the exact synthesized bytes for B input and full deterministic replay. When checking S output, validate base64 and compare decoded sample counts, turn, offsets and exact ordering. Equal audio bytes or chunk boundaries are only required when the mock is configured to emit those exact bytes or boundaries. The scenario's total and contiguous samples must match across legal chunk boundaries. Optional speech reports must form valid pairs for the corresponding input segment, with exact positions in a deterministic mock set to emit them. |
| Cut and phase | For a standalone scripted B, send the numeric `played_samples` from the vector exactly. For app and bridge integration, compute it from the simulated worklet prefix, cap at the first gap and compare exactly. Check transport deadlines with a monotonic clock. The untimed fixture steps list causal order, with crossed frames allowed only where the scenario exercises a race. |

When the test supplies both ends, compare the expanded examples exactly along with the stated
expectations. With a mock behind a real S adapter, send or observe each required control, and
use the comparison rules above for values assigned at runtime. A nondeterministic service can
produce valid events with no observable answer to the scripted stimulus. Report those
scenarios as inconclusive if required evidence is missing.

## What to observe

Drive the service through its actual adapter with generated audio and a synthetic tool executor.
Attach a deterministic model behind it when precise turn choices or output timing are needed.
Use an idle disposable instance and separate sessions for negative cases. Time negative
observation windows from receipt of the control by the service where the mock exposes that
point. Transport can deliver frames sent before receipt afterward.

| Scenario | Evidence to require |
| --- | --- |
| Readiness, upgrade and slot | Probe the fixed route, then require the exact subprotocol, no app data before echo, and a 503 on a second valid upgrade while the first remains open. Close mid-response and check a fresh Start, with counters reset and no former output. Refuse wrong Host, browser Origin, invalid subprotocol, bad setup and out-of-bounds frames. |
| `minimal`, `options_not_selected`, `finish_pre_mute` | A short reply can play with no tools or speech reporting. Gate close finishes the already delivered utterance and produces one reply while closed. Verify that the service accepts the next sample offset on reopening with no appended mute samples in between. |
| `discard_gap` | The mock starts an utterance, receives a gap, receives its old tail, then gets a distinct new utterance. Require no response or call sourced from the broken utterance and a response to the clean one. The same sample offset at the gap boundary is intentional. |
| `cut_during_and_after`, `cut_race` | Cut a still-open turn, then cut an already completed turn. The first gets one cancelled done and the second gets no extra done. Require silence for both retired turns when controls take effect. In-flight deltas belong to the old turn. Rust and SPA tests can assert those deltas never reach the player and the next turn is unaffected. |
| `hold_and_cancel` | Hold mid-reply with a pending call and keep listening. Release after a held input block. End a later silent tool round with cancel and supply its late settlement. Require no old output, action or continuation after retirement. The next response is from fresh input. |
| `reverse_results`, `policy_denial`, `withdraw_and_cut` | Match both results by ID in reverse order, including the result before done. Verify a decline and a policy denial as outcomes. After a pure cut the pending calls can still settle. Withdraw only the named call, then supply an uncertain result for the other. The mock reports the uncertainty once and does not resubmit an effect. |
| `round_overflow`, `round_overflow_after_final` | Only S can report the round-size error. Accept it before the result, or after the last result while no newer response has started. Give one notice, retire the round and preserve the next fresh response. |
| `round_overflow_after_continuation` | A synthetic S deliberately reports an old tool round while its continuation is open. Build gives no overflow notice or retirement for the old report. The continuation's own call settles and its audio still plays. |
| `context_announcement_debug`, `new_debug_session` | Accept the optional map before input and do not turn map strings into calls. Speak or drop an idle announcement. Drop a busy announcement without queuing it or simulating user speech. Echo the supplied debug ID and use a different one on a new session. No debug ID appears when consent is off. |
| Reject vectors | End with a protocol failure for invalid structure or phase, with no later output or effects from that session. Also exercise a message fragmented beyond 32 KiB, binary input, a setup timeout and a blocked writer. |

A checker should report the version, selected features, named scenarios, timings and first
differing field or event without logging payloads. Exit 0 for passing required and advertised
scenarios, 1 for a violation, 2 for unreachable, busy or inconclusive. Identify unadvertised
features as unsupported. The offline runner uses no transport at all. The standalone checker
can observe service interoperability only. Real app/bridge tests must separately verify
microphone capture, permissions, truthful playback prefixes, log handling and actual UI effects.
