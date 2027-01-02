# Explicit HTTP resources

This subtree owns placement and transport contracts, not authentication,
application handlers, scheduling, session lifecycle or SSE. `resources.tsv` is
the only resource catalogue. It maps closed resource/action endpoints to the
existing method names; no request chooses a method name. The existing typed
registry and execution service remain the only domain validator and executor.

The integration seam is:

```rust
operation(verb: &str, path: &str, query: Option<&str>)
    -> Result<&'static ResourceOperation, RouteError>
resolve(verb: &str, path: &str, query: Option<&str>, body: Value)
    -> Result<ResolvedRoute, RouteError>
// ResolvedRoute { method: &'static str, params: Value,
//                 operation: &'static ResourceOperation }
```

The runtime verifies the device credential before matching the resource and
checking its scope. It then binds the Opening and reserves request and reply
bytes before reading the body. After bounded JSON parsing, it resolves that
match, calls `execution::Invocation::decode` and submits with the exact
request and event context. A resolved route grants no
permission. Every shared error/detail, source/path precondition, operation
metadata and cancellation rule stays with shared execution/runtime.

Nonempty queries are rejected. Complex and nullable selectors use named POST
query resources with JSON. Path placeholders use existing selector names and
one URL-encoded segment each. The decoder decodes once and refuses malformed
encoding, separators, control characters and dot segments. A body cannot
contradict a path selector. All remaining fields, including unknown fields,
reach existing validation without new parameter rules. Registered v1 methods
reject unknown fields; six legacy methods preserve their existing unknown-field
compatibility, defaults and optional-field behavior. GET resources accept only path selectors and no body
fields. The REST catalogue excludes route aliases, redirects, absolute URLs,
arbitrary Git commands, method tunnels, interactive terminal operations and QA
routes.

Run `nice -n 10 node scripts/http-resource-manifest.mjs` from the repository root
to regenerate `fixtures/api/http/{resource-manifest,openapi}.json`; `--check`
rejects drift. The browser imports the manifest; desktop copies the reviewed
artifact into its packaged source tree and checks equality at integration.
Manifest version 1 identifies the resource schema. Wire 3.96.0 has 235
resources. Operation IDs are method names with dots replaced by underscores.
Opening `transport` advertises the mounted operation IDs, plus
`resource_manifest_version: 1`, `terminal: "webrtc"` and
`durable_events: false`. The terminal WebSocket descriptor is an additive
transport member. Clients reject incompatible versions or partial required
operation sets before enabling the HTTP connection.

The optional dynamic model catalog uses the existing `GET /v1/models`
resource. On a device advertising `models.dynamicCatalog`, send
`Accept: application/json; build-model-catalog=dynamic` to opt in to
`dynamic_harnesses`. Offers that report upstream completeness appear in
`dynamic_harnesses_with_completeness` with a `complete` boolean. Each offer
can include a `dropped_models` count. A missing count means zero. In a ready
offer, `complete: false` or a positive count leaves absent saved choices
unconfirmed. Linux and macOS bridges advertise the dynamic catalog capability
during discovery and when a qualified installation or an installation error
is present. Omitting the opt-in omits both arrays.

Live transcription uses four optional `transcription.live_*` operations, all
requiring `bridge:write` on the initiating Opening. The chunk POST carries at
most one second of raw mono PCM16 in a 64 KiB JSON body. Polling for the
result uses POST because it consumes the final answer.

Wire 3.96.0 adds optional GET and PUT on `/v1/space-key` and PUT on
`/v1/projects/{project_id}/space`. All three require `bridge:write`. Key
export requires the same verified device user as installation. Both PUT
bodies are bounded at 1 KiB. `project.space_changed` invalidates the project
list. It contains just the project id and space id plus the event envelope.

Wire 3.95.0 adds three optional icon operations. `GET /v1/icons` lists
the device's overrides without images. `POST /v1/icon-queries` reads one
owner and revision, with a JSON request cap of 8 KiB. `PUT /v1/icons`
sets or clears the choice and requires `bridge:write`. Its 192 KiB JSON
cap allows a 96 KiB PNG encoded as base64 plus metadata. Both owner selectors
stay in the JSON body. The `icons.changed` event tells listeners to refresh
the list and carries no identity or image bytes.

The optional `agent_rename` operation uses
`PUT /v1/entities/{entity_id}/agents/{agent_id}/name` with `bridge:write`.
A blank `name` clears the user's choice. The result carries `agent_id` and
the resulting display `name`, or null when the ordinal is used.

Task ask dismissal uses `PUT /v1/tasks/{task_id}/comments/{comment_id}/dismissal`.
The device user needs `bridge:write`. The resource returns the committed task
and the acknowledged comment ID. Its operation is optional when clients open
a session with an earlier bridge.

Failed-message dismissal uses `POST /v1/entities/{entity_id}/failed-message-dismissals`.
The device user needs `bridge:write`. The reply carries the committed dismissal
marker and its thread ID. Its operation is optional for earlier bridges.

Voice filing uses `POST /v1/projects/{project_id}/tasks/file` through a
verified device-user Opening with `bridge:write`. `tasks.file` is its own
greeting capability and `tasks_file` is an optional Opening operation.
Pass the canonical UUID as JSON `operation_id`. A reply carries the saved
task ID and number and a `receipt_incarnation`. Pass `receipt_only: true`
with the operation ID and no task text to read the receipt, or to obtain the
incarnation before submitting. An absent receipt returns `task: null`.
Supply the saved `receipt_incarnation` on reconciliation or resubmission
to refuse a request against a different database incarnation.

The OpenAPI describes actual placement, headers, auth and wire envelopes. Its
domain parameter/result schemas are explicitly incomplete: the registry has no
schema reflection. Type names/source links come from `v1_method!`; examples are
existing wire fixtures checked against the compiled registry. Neither examples
nor opaque objects claim complete machine-readable parameter constraints.
Legacy entries link to their implementations. The shared Invocation object
check retains their existing unknown fields and domain checks. The
[bridge lifecycle OpenAPI](../../../../planning/v2/bridge-http-905/openapi.yaml)
covers discovery, Opening, subscriptions, asset streams, and terminal and voice upgrades.
[HTTPS asset streams](../../../../docs/bridge-asset-stream.md) document the optional
raw byte path and its independent Opening capability.

An authorized owner Opening with both read and write scopes adds
`voice_websocket` and the optional `voice_services_list` operation, with
`voice.services.list` and `voice.services.v1` in the greeting. The
`POST /v1/voice-service-queries` resource returns the available services,
including an empty list. The optional boolean `check` allows readiness probes.
An Opening with `voice.debug.v1` includes the bridge log directory as
`debug_log_path` in that resource. An explicit `local_debug: true` on Start
requires a bound registration. Omission leaves logging off. The ticket and
any takeover confirmation preserve the exact Start choice and authority.
The legacy `voice` descriptor and `voice.duplex.v1` are present when
`voice.json` is enabled. The separate ticket POST and WSS upgrade bind the
exact Opening and HTTPS Origin. The socket carries only live voice frames
and uses independent capacity. A freshly verified PATCH with the same
identity and both scopes keeps a live conversation across token rotation.

## Metadata and event binding

Resources return HTTP 200 with shared
`{id,ok,result,error,error_code,retryable,details,bridge_epoch,write}` reply
frames for domain results. A transport refusal can instead carry a status
and the adapter's fixed error object. Lifecycle replies are separate typed
objects. Metadata travels in Authorization, X-Build-Session,
X-Build-Request-Id (optional, runtime generates an ID if absent),
X-Build-Priority (user/background), Idempotency-Key and X-Build-After. The latter
two retain existing per-method write semantics; no universal acknowledgement,
automatic retry or exactly-once claim is introduced.

X-Build-Subscription is the sole event handle. `requires_events` is true only
for session.hello, changes.subscribe/unsubscribe, writes.subscribe and
fs.uploadBegin/Chunk/Finish/Abort. These methods capture exact event/output
bindings or binding-owned upload lifetimes. Stored tasks.attach/thread.attach
and writes broadcasting independent ChangeBus notifications do not require a
stream. Any supplied handle is checked, even for a pure read. Runtime rejects
missing required handles as stream_required, stale handles as stream_replaced
before dispatch, and passes the captured binding to shared execution. The
Opening's initial pure greeting is separate from exposed session.hello, which
registers update/model/harness producers and therefore requires a stream.

[`runtime/subscriptions.rs`](../runtime/subscriptions.rs) mounts the stream.
`POST /v1/subscriptions` with `{kind:"application"}` issues a handle. Replacing
it requires the last-issued handle in `X-Build-Subscription`. Its one-use
events GET binds the Opening's Application stream, starting with
`event: hello` and `durable: false`. Each shared push is an `event: event`
frame with a JSON `type`. The 15 s heartbeat is `: keepalive\n\n`.
The stream has no event IDs and refuses `Last-Event-ID` with
`400 cursor_unsupported`. DELETE, replacement, Opening close and failed
authority checks end the stream. Clients refresh current state on reconnect.
Application SSE carries changes and state. `term.list` stays on REST,
including for background cache sync.

## Terminal WebSocket

The default HTTP runtime mounts the terminal WSS routes and advertises WSS
on Opening POST and PATCH. Both routes are lifecycle endpoints on the verified
HTTPS listener. The REST catalogue and Application SSE subscription keep
their existing operation and event sets.

| Route | Contract |
| --- | --- |
| `POST /v1/terminal-tickets` | Supply the device bearer with `bridge:read` and `bridge:write`, `X-Build-Session`, the allowed caller Origin and JSON `{"opening_generation":"…"}`. The 201 response is `no-store` and carries `ticket`, `expires_at` and `opening_generation`. A successful explicit Retry with `"retry":true` clears a latched snapshot write timeout on that Opening. |
| `GET /v1/terminal` | HTTP/1.1 WebSocket upgrade over TLS with the exact issuing Origin. Offer `build.term.v1` and `ticket.<token>`. A 101 selects only `build.term.v1` and binds the Opening's exact Terminal stream. The ticket is single-use and each new socket needs its own ticket. |

Both routes require the configured Host and a single explicitly allowed HTTPS
Origin. Upgrade checks Origin before handshake syntax or redemption.
Quota refusal returns 429 without spending a ticket. If shutdown wins after
redemption but before acceptance, the upgrade can return 503 with the ticket
already spent. A snapshot write timeout returns 409 `snapshot_write_timeout`
on ticket renewal until successful explicit Retry or a new Opening.

Opening POST and PATCH keep `terminal: "webrtc"` for older clients and
advertise `terminal_websocket: {"version":1,"protocol":"build.term.v1"}`.
Wire 3.42.0 announces `term.websocket` as implementation support. Terminal
WSS selection requires the descriptor and the capability.

One binary message carries one UTF-8 JSON envelope. The socket carries
`term.create`, `term.attach`, `term.input`, `term.resize`, `term.ack`,
`term.close`, `agent.attach`, and liveness `ping`, plus terminal pushes.
`{"type":"detach","attach_id":"…"}` is a WSS-only control keyed to the
original attach request ID. It releases that socket's interest without
ending the shell or agent. An established interest can receive a
WSS-only `attachment_error` with the same attach ID and a reason.
The fixture's `reset_overflow` case tests the client's receive limit (1009).
The bridge sends `attachment_error` with `snapshot_too_large` in place of an
over-cap reset and keeps the socket open.
See the [v1 fixture](../../../../fixtures/api/http/terminal-websocket-v1.json),
[shared execution contract](../../../../docs/shared-execution-api.md#terminal-websocket-adapter),
and [terminal security checklist](<../../../../planning/v2/Terminal WebSocket Security Checklist.md>).

## Bounds

Default request cap is 1,048,576 encoded JSON bytes; every response cap is
8,388,608 serialized frame bytes. Oversize replies fail explicitly before send,
never truncate. Media's 64 MiB limit is total file size; existing raw/range pages
are at most 1 MiB and remain usable. A legacy unranged media result may exceed
the HTTP cap and must fail explicitly. Runtime serializes into bounded output
once rather than retaining duplicate full serialized responses.

Four large request operations use `4 * ceil(decoded_limit / 3) + 65,536`
bytes for base64 and bounded JSON metadata:

| Operation | Existing decoded maximum | Encoded JSON cap |
| --- | ---: | ---: |
| tasks.attach | 5,242,880 | 7,056,044 |
| thread.attach | 5,242,880 | 7,056,044 |
| fs.uploadChunk | 4,194,304 | 5,657,944 |
| fs.write | 1,048,576 | 1,463,640 |

The manifest also caps `secrets.create` and `secrets.edit` at 64 KiB, and
`secrets.inventory` and `tasks.secretDetail` at 8 KiB. Each attachment request
carries one content_b64 string. `thread.post` can refer to ten separately
uploaded attachments. Existing decoded limits still apply.

[`limits.rs`](../limits.rs) reserves 288 MiB globally for RPC request and
reply wire allowances, with 144 MiB per family and per Opening. Requests above
the default cap also draw on the 22 MiB bulk sub-budget and require one of
two global large-call permits and the Opening's single large-call permit.
Running work retains these reservations through actual settlement.
The separate 32 MiB SSE budget grants eight streams per family and 1 MiB
per stream with a 128-item queue. The listener cuts stalled writes at 10 s
and rechecks stream authority every 25 ms. Parsed values and decoded copies
consume additional memory.

## Validation

The standalone `contract/` package points at this module as its crate root.
The current module uses parent-scoped functions, so that package fails to
compile on dev. The bridge's
[`http_resource_manifest`](../../../../bridge/tests/http_resource_manifest.rs)
test validates the generated manifest and examples against the real typed
registry. [Legacy tests](../../../../bridge/tests/http_resource_legacy.rs)
cover the six untyped operations through the shared handler. The SPA coverage
test scans actual sources without intersecting away unknown methods. It is a
reviewed lexical inventory, not a whole-program JavaScript dataflow proof.
Metadata exceptions identify audited literal uses with multiplicity rather than
whole file/value exclusions. Exact source fingerprints conservatively
cover RPC-helper/metadata files so changed aliases and producers require an
explicit inventory review, even when call syntax stays unchanged. This also
means unrelated semantic edits in those files can require fingerprint review;
formatting/comment changes can also trigger the guard and must not be used to
justify blindly refreshing its inventory. New
or changed helper patterns require coverage review before enabling their views.
These tests do not claim listener/auth/admission/SSE integration evidence.
