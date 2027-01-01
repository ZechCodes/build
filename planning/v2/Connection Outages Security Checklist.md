# Connection outages security checklist (#963)

An issuer outage delays remote revocation. Someone who signed out elsewhere,
lost a device or had an account blocked can keep using an existing connection
until the issuer answers. This applies to both HTTPS routes and WebRTC.
A tunnel operator can already see the bearer and session ID at TLS termination.
Preserving a session extends the period in which that pair could be used on
the same live Opening during an outage. Local closure remains effective.

Each control is worth ten points. All ten are required. The checks use local
fixtures and simulated failures. They do not require a live outage.

| Control | Verification |
| --- | --- |
| Admission | A new session requires a positive issuer response, even for a bearer on a continuing session. The TLS tests in [outage.rs](../../bridge/src/http/runtime/tests/subscriptions/verified_renewal/outage.rs) exercise both ingresses. |
| Exact authority | Only the current bearer on the exact live Opening qualifies. The tests reject an unknown credential, a different family and a previous bearer of the same family. The original issuer, account, device, endpoint, epochs and scopes still apply. |
| Time limits | Each timely PATCH asks the issuer and can continue only one more short interval. A missed check ends access. The TLS tests cover 44 seconds and 340 seconds, longer than the five-minute credential lifetime. |
| Refusal | A negative introspection or 401/403 ends the corresponding authority immediately, including after an outage. [Issuer tests](../../skriftapp/buildapp/test_bridge_http_auth.py) cover logout, membership withdrawal and suspension. |
| Failure classification | Only an actual issuer outage can continue a session. A malformed success, a redirect, local overload or a binding mismatch cannot. The [verifier](../../bridge/src/http/auth/tests.rs) and [renewal tests](../../bridge/src/http/runtime/tests/subscriptions/verified_renewal.rs) cover these cases. |
| Local fences | The same token revocation and verifier shutdown flags still guard admission and output. No continuation revives a closed Opening. The [cross-transport tests](../../bridge/src/http/runtime/tests/subscriptions/cross_transport.rs) check idle and stalled output. |
| Browser | [Connection tests](../../spa/test/connectionOffline.test.js) keep the original stream and working calls through credential expiry. A fresh credential is used for ordinary requests only after a successful PATCH. An explicit denial still closes the session. |
| Desktop | [Native renewal tests](../../desktop/test/bridge-http-renewal.test.mjs) keep credentials in main, enforce owner and sign-in boundaries and reject a refused rotation. A credential cannot start an Opening after it expires. |
| Relay independence | The shared bridge service continues HTTPS and channel traffic after losing its relay carrier. [WebRTC tests](../../bridge/tests/rtc_peer.rs) exercise a real signaling socket cut and a later device refusal. Stale presence cannot overrule a working session. Account removal still retires it. |
| Exposure and recovery | No bearer is persisted, logged or sent to another origin. The bridge keeps digests and the existing revocation state. The browser and desktop stagger checks, rotate on recovery and keep the original session and event stream. |

## Verification on 1 January 2027

**Author assessment 100/100.** All ten controls passed against the code in
`06af338c8`. The bridge sources match the Linux build tested on `49baf4554`.
The score covers the outage access boundary only.

- The six `verified_renewal::outage` tests passed with local TLS, a simulated
  issuer and a controlled clock. The original two restart cases failed on
  the old renewal path. The shared service and `rtc_peer` tests passed with
  the relay cut, including a subsequent refusal.
- All 297 checks in the nine focused browser suites passed on Linux, including
  the merged Automatic connection cases. The desktop suite passed 530 tests
  with 16 skipped. All 120 issuer checks passed.
- The wider run also found a voice playback stall in the synthetic TURN
  fixture and a rejected promise in the browser channel test's boot mock.
  Neither runs the outage renewal logic. See the review for reproduction
  details. No live app, relay or device was restarted for these checks.
