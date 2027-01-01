# Account-authenticated REST/SSE and URL discovery

This contract describes the implementation at the December 2026 dev baseline.
The original #905 proposal is in Git history. [Architecture](../../../ARCHITECTURE.md#system-topology)
describes transport selection and shared execution. [Lifecycle OpenAPI](openapi.yaml)
covers the bridge endpoints below. The [generated resource OpenAPI](../../../fixtures/api/http/openapi.json)
covers explicit application resources.

## Listener and endpoint policy

Both HTTPS modes mount the same HTTP runtime on the shared execution service.
WebRTC uses that same service through its own adapter. Transport selection
follows issuer policy and the saved device preference. A network failure
does not switch transports or replay a write with an uncertain outcome. See
[connection selection](../../../ARCHITECTURE.md#connection-state-machine)
and [the adapter handoff](../../../docs/shared-execution-api.md).

- Personal mode reserves the endpoint slot whenever `BRIDGE_HTTP_ORIGIN` is
  set. To serve it, enable `BRIDGE_HTTP_ENABLED` and supply an explicit
  nonzero IP:port in `BRIDGE_HTTP_BIND`, the external HTTPS origin, and
  `BRIDGE_HTTP_TLS_CERT` and `BRIDGE_HTTP_TLS_KEY`. With no
  `BRIDGE_HTTP_ALLOWED_ORIGINS` override, the configured web origin is the
  allowed caller. Invalid personal settings turn off the personal listener
  and report a reason. The supervisor validates the policy and TLS files,
  binds the socket, registers the endpoint and durably acknowledges it
  before it starts listening. [Settings](../../../bridge/src/http/settings.rs)
  · [startup](../../../bridge/src/main.rs) · [supervisor](../../../bridge/src/http/supervisor.rs)
- With no personal origin, the bridge requests hosted setup under account
  policy. On supported Linux x86_64/aarch64 devices, the bridge uses the
  device-signed `/api/devices/{device_id}/hosted-tunnel/challenge` and
  `/api/devices/{device_id}/hosted-tunnel` routes. It claims the assigned
  origin and runs a supervised connector
  to loopback ingress. Cloudflare terminates public TLS and can read REST,
  SSE and terminal WSS traffic. The issuer's `rtc_allowed` and the device's
  readiness history govern WebRTC eligibility during setup and outages.
  [Hosted bridge](../../../bridge/src/http/hosted.rs)
  · [connector lifecycle](../../../bridge/src/http/hosted/session.rs)
  · [account and tunnel policy](<../Account Types and Hosted Tunnels Plan.md>)
- The listener checks the request authority against the configured endpoint.
  It canonicalizes configured HTTPS caller origins and compares any supplied
  Origin to the exact serialized values, including for CORS preflight.
  Rejected preflight can return `403 preflight_forbidden`, and a disallowed
  Origin returns `403 origin_forbidden`. The hosted loopback listener uses
  one valid `CF-Connecting-IP` for source budgets, falling back to the socket
  peer. The personal listener uses the socket peer. Protected routes also
  require a device bearer. [Listener policy](../../../bridge/src/http/policy.rs)
  · [client attribution](../../../bridge/src/http/listener/client_source.rs)
- Shutdown fences local openings and their outputs before socket teardown,
  with a 5 s listener teardown budget. The supervisor attempts hosted
  deactivation on an ordinary stop. An exact managed-restart invocation
  can preserve the registration through a marker valid for 60 s. A new
  process registers and acknowledges its policy before serving again.
  [Runtime](../../../bridge/src/http/runtime.rs)
  · [listener](../../../bridge/src/http/listener.rs)
  · [restart intent](../../../bridge/src/http/endpoint_restart.rs)

## Discovery and credentials

The bridge registers its canonical HTTPS origin and endpoint epoch at its
approving issuer through the signed
`POST /api/devices/{device_id}/http-endpoint/challenge` and
`POST /api/devices/{device_id}/http-endpoint` exchange. A paired identity
signs a purpose-specific JWS. The issuer verifies the signature with the
stored paired key and checks the one-use challenge and current device and
account authority. The endpoint proof does not establish a network path.
[Device proofs](../../../bridge/src/http/discovery.rs)
· [issuer routes](../../../skriftapp/buildapp/bridge_http_controller.py)
· [issuer tests](../../../skriftapp/buildapp/test_bridge_http_auth.py)

Add by URL follows three steps.

1. An authenticated client requests a pending challenge at
   `POST /api/bridge-discovery/challenges`. A saved device address can use
   `POST /api/devices/{device_id}/http-discovery`, which also binds the
   expected device. The browser can reopen a hosted document carrying the
   exact origin in its account-scoped CSP. Desktop main performs native
   HTTPS requests and checks verified origins and handle ownership.
   [Browser flow](../../../spa/src/core/httpDiscovery.js)
   · [saved browser recovery](../../../spa/src/core/httpBrowserRecovery.js)
   · [document policy tests](../../../skriftapp/buildapp/test_bridge_http_policy.py)
   · [desktop tests](../../../desktop/test/bridge-http-ipc.test.mjs)
2. The client sends `POST /.well-known/build-bridge` with JSON
   `{challenge_id, nonce}`, without account cookies or an Authorization
   header and with redirects refused. The bridge returns `200` with
   `{proof}` and `Cache-Control: no-store`. The bridge signs its own origin,
   endpoint epoch, identity, issuer and the challenge. The HTTP route caps
   the request at 4 KiB with a 5 s deadline. It charges the source's request
   budget before reading the body, up to 10 requests per source in a rolling
   minute. Inputs reach the separate signing budget after schema and local
   replay checks. It permits four attempts per source and wide prefix per rolling
   minute. The 128 wide-prefix slots bound aggregate signing to 512 attempts
   under the device limit of 600. The replay ledger holds up to 1,200
   challenge IDs for 65 s. See the
   [source budget table](../../../ARCHITECTURE.md#http-ingress-admission).
   [Discovery route](../../../bridge/src/http/runtime/discovery.rs)
   · [limiter](../../../bridge/src/http/discovery_limits.rs)
   · [mounted tests](../../../bridge/src/http/runtime/tests/discovery.rs)
3. The client sends the proof and challenge ID to
   `POST /api/bridge-discovery/complete` at the issuer. The issuer checks
   account and client binding, current ownership, registration and exact
   origin and epochs before spending the challenge and minting a
   credential. It never fetches the submitted endpoint.
   [Issuer controller tests](../../../skriftapp/buildapp/test_bridge_http_controller.py)
   · [proof tests](../../../skriftapp/buildapp/test_bridge_http_proofs.py)

Device bearers are opaque, scoped to the account, device, origin, endpoint and
authorization epochs, and a stable client family. They travel in Authorization
over verified HTTPS. Tokens last up to five minutes, capped by the issuing
authority's expiry. Account-authenticated
`POST /api/devices/{device_id}/http-credentials` rotates a token within the
same family. The bridge verifies it at `POST /api/bridge-http/introspect` on
its approving issuer over TLS without redirects, using a separate paired
device assertion. The verifier caches positive grants by token digest for up
to 30 s from verification start, capped by token expiry. Clients schedule
Opening renewal before this deadline. The verifier holds at most 1,024 cached
grants and uses a 2 s network deadline. It reserves 16 of 64 waiter slots,
16 of 64 lookup jobs and three of eight concurrent issuer lookups for
established credentials and live-Opening renewals. Unknown bearers also
draw on the [source budget](../../../ARCHITECTURE.md#http-ingress-admission).
Grant expiry and locally observed revocation fence output. Issuer revocation
can take up to the remaining freshness window to be observed locally
while the issuer is available. During an outage, revocation can be delayed
until the next explicit response on an existing Opening (see PATCH below).
[Verifier](../../../bridge/src/http/auth.rs)
· [issuer authority tests](../../../skriftapp/buildapp/test_bridge_http_auth.py)
· [browser renewal](../../../spa/src/core/httpBrowserEndpoint.js)
· [desktop renewal](../../../desktop/src/bridge-http.mjs)

## Mounted lifecycle

| Route | Successful response |
| --- | --- |
| `POST /v1/sessions` | `201` Opening for the verified caller. JSON `{api_range}` negotiates the bridge wire version. The response includes session ID, opening generation, greeting, hard grant expiry and the mounted transport descriptor. |
| `PATCH /v1/sessions/{session_id}` | `200` Opening with the deadline in force and the same session ID and generation. Send the new bearer and no body. |
| `DELETE /v1/sessions/{session_id}` | `204` after retiring the opening and its bindings. Accepted durable work can settle independently. |
| `POST /v1/subscriptions` | `201` with `subscription_id`, `opening_generation`, `events_path` and `durable: false`. The JSON body is `{"kind":"application"}`. Use `X-Build-Session` and name the last-issued handle in `X-Build-Subscription` on replacement. |
| `GET /v1/subscriptions/{subscription_id}/events` | `200` with the one-use Application stream, using the path handle and `X-Build-Session`. |
| `DELETE /v1/subscriptions/{subscription_id}` | `204` after deleting the current handle, using `X-Build-Session`. |
| `POST /v1/terminal-tickets`, `GET /v1/terminal` | `201` for the ticket and `101` for the authenticated WSS upgrade. See [Terminal WebSocket](../../../bridge/src/http/routes/README.md#terminal-websocket). |

POST requires successful hosted verification. PATCH always asks hosted.
If the issuer is unreachable, the exact current bearer can carry only its
already-live Opening for another 30 seconds, even past token expiry.
The client retries with jitter around every 20 seconds. This authority
cannot open a session, replace a credential or revive a closed Opening.
The bearer needs `bridge:read`.
Its issuer, account, device, family, origin, endpoint epoch and authorization
epoch must match the existing Opening. The path ID qualifies a live Opening
for reserved admission capacity. Each Opening allows two concurrent renewals,
including lookup work that outlives its request. Further attempts return
`429 overloaded`. The live stream follows the renewed lifecycle. A failed
renewal leaves authority unchanged or observes revocation. An expired
Opening cannot revive. PATCH can return
`401 invalid_credential` for an invalid bearer or retained ended Opening and
`404 not_found` when the record is absent, reaped or belongs to another
binding. [Mount and Opening](../../../bridge/src/http/runtime.rs)
· [renewal implementation](../../../bridge/src/http/runtime/renewal.rs)
· [verification tests](../../../bridge/src/http/runtime/tests/subscriptions/verified_renewal.rs)

## Application resources

The [route catalogue](../../../bridge/src/http/routes/resources.tsv) maps
175 explicit operations at wire 3.49.0 to the shared dispatcher. The transport
descriptor advertises operation IDs and resource manifest version 1.
[Route documentation](../../../bridge/src/http/routes/README.md) explains
placement, headers and typed parameter normalization. The generated schemas
carry source links and checked examples. The shared registry validates domain
parameters and results.

Resources require the account/device bearer and `X-Build-Session`. Operations
marked `requires_events` also require `X-Build-Subscription`. A supplied
handle is checked even on routes where it is optional. Request metadata uses
`X-Build-Request-Id`, `X-Build-Priority`, `Idempotency-Key` and
`X-Build-After` with the existing wire rules. The HTTP adapter returns
`200` carrying the shared reply frame for reads and writes, including
domain errors and write metadata. Journal admission and outcome recovery
use the existing write resources and push frames. There is no separate HTTP
`202` receipt protocol.

Application refusals use JSON fields `error`, `error_code` and
`retryable`. Discovery handler and request policy refusals also carry
a generated `request_id`. The authenticated resource matcher returns
`405 method_not_allowed` with JSON and `Allow`. An unsupported method
that reaches Axum's matched lifecycle method router gets an empty
`405` with `Allow`. The terminal upgrade handler validates its method
itself and refuses a non-GET handshake with `400 invalid_request`
after the request passes policy and Origin checks. The HTTP/1.1 parser
can return an empty `431` before routing. If the request reaches the
policy's header byte check and fails it, the response carries JSON
`431 headers_too_large`.
[Resource and refusal handlers](../../../bridge/src/http/runtime.rs)
· [listener](../../../bridge/src/http/listener.rs)
· [request policy](../../../bridge/src/http/policy.rs)

`GET /v1/settings` and `PATCH /v1/settings` address device settings. The optional
`POST /v1/tasks/{task_id}/secret-detail-queries` returns bounded task detail
with attachment metadata when advertised. Secret-bearing task bodies and
comments continue through the shared task methods and their authority checks.
Settings secret management also checks the advertised `secrets.management`
feature and resources including `/v1/secrets/inventory-queries` and
`/v1/secrets/{secret_id}/edits`. Secret uploads are sealed before entering
the generic adapter. [Secret wire](../../../docs/secret-wire.md)
· [task guard tests](../../../bridge/src/http/runtime/tests/task_secret_guard.rs)
· [management tests](../../../bridge/src/http/runtime/tests/secret_edit.rs)
· [client coverage pin](../../../scripts/http-resource-coverage.test.mjs)

## SSE wire and recovery

Clients fetch the event path with a device bearer and `X-Build-Session`,
omitting cookies and refusing redirects. The response is
`text/event-stream; charset=utf-8` with `Cache-Control: no-store`.

| Frame | Wire content |
| --- | --- |
| `event: hello` | JSON with `durable: false`, `recovery: "current_state_refresh"`, subscription ID, opening generation and bridge epoch. First frame. |
| `event: event` | A shared push frame as JSON. Its `type` identifies the application event. |
| `event: reset_required` | Best-effort overflow hint with `reason: "output_overflow"`, `recovery: "current_state_refresh"` and `durable: false`. |
| Comment | Exact bytes `: keepalive\n\n` on a 15 s heartbeat. |

SSE emits no event IDs. Any `Last-Event-ID` returns
`400 cursor_unsupported`. A stale or consumed handle returns
`409 stream_replaced`. An empty `405` with `Allow: GET` rejects HEAD before
it can consume a handle. Clients create a new handle on reconnect and refresh
current state through shared sync and epoch fences. Logical change subscriptions
use the existing REST resources and have eight ordinary slots plus the reserved
`s-thread` slot. [Mounted stream](../../../bridge/src/http/runtime/subscriptions.rs)
· [SSE encoder](../../../bridge/src/http/sse.rs)
· [SPA session](../../../spa/src/core/httpSession.js)
· [stream tests](../../../bridge/src/http/runtime/tests/subscriptions/contract.rs)

## Bounds and acceptance

- **SSE:** eight live streams per credential family, 32 MiB shared SSE buffer
  pool, and 1 MiB per stream, allowing 32 streams globally. The per-stream
  queue also caps at 128 items. Replacement counts the prior stream until
  its reservation drops. A full family or pool refuses a new GET with
  retryable `429 overloaded`. The stalled-write cut is 10 s, authority
  recheck is 25 ms for idle bodies and pending socket output, and heartbeat
  is 15 s. [Limits](../../../bridge/src/http/limits.rs)
  · [body](../../../bridge/src/http/sse_stream.rs)
  · [listener](../../../bridge/src/http/listener.rs)
  · [bounds tests](../../../bridge/src/http/runtime/tests/subscriptions/stream_bounds.rs)
- **REST:** 288 MiB request/reply wire reservation pool, capped at 144 MiB
  per family and per Opening. The default is 1 MiB in and 8 MiB out, with
  per-resource request overrides in the manifest. The wire allowances
  exclude parsing and domain allocations. The listener has a 128-socket
  cap, a 16 KiB header limit, a 64-header parser limit and a 5 s header
  timeout. Authorized body reads have a 10 s idle timeout. The runtime
  allows up to 16 Openings per family and 1,024 total. [Limits](../../../bridge/src/http/limits.rs)
  · [route bounds](../../../bridge/src/http/routes/README.md#bounds)
- **Measured in #977:** four RTC carriers and 32 SSE streams across four
  families, with 32 RTC calls and 32 REST calls completing under overlapping
  load. A full 1,024-frame RTC admission queue refused more work while REST
  progressed. Each SSE client got the three ordered pushes without duplicates.
  All 32 idle streams and session entries ended at 25 ms after local
  authority invalidation. Stalled writers ended within 25 ms. Composed drain
  completed at 0 ns of paused virtual time within a 5 s bound. The November
  run used separate 32 MiB RPC and SSE pools. Current tests use the constants
  above. The measured revocation bound starts at local invalidation.
  [Recorded qualification](../../../scripts/bridge-http-qualification/CROSS_TRANSPORT.md)
  · [current acceptance tests](../../../bridge/src/http/runtime/tests/subscriptions/cross_transport.rs)

[Account HTTP security checklist](<../bridge-http-910/Account HTTP Security Checklist.md>)
records the ten scored controls and their witnesses.
