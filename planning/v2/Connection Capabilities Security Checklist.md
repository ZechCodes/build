# Connection capabilities security checklist

For the [#877 plan](<Connection Capabilities Plan.md>). **Required implementation score 100/100.** Award ten points per row only after all checks pass. This design review awards no implementation points. Attach commit, platform, command, exit status, redacted results and outstanding live checks to each implementation review. Require all ten before general rollout. Reopen row 10 before enabling access without invites.

Assume a relay that can misroute or replay envelopes, a readable HTTPS edge, stale clients and concurrent workers. Trust the issuer, account, client code and bridge host. A compromised account or issuer already has bridge access.

| # | Control | Evidence required for 10/10 |
| --- | --- | --- |
| 1 | Account and device authority | Test all grant combinations, invites, Skrift administrators, account types, missing rows and operator denials. Refuse foreign, unapproved, replaced and disabled pairings on web and desktop. Exercise routing rechecks, heartbeat refusal, bounded issuer outages, pending offers, HTTP renewals and connector release. Withdrawing one grant preserves unrelated routes. |
| 2 | First contact and replay | From a new phone on an approved pairing with no cache, Build TURN or HTTP, list and prepare private ICE profiles over sealed signaling without a host visit. Require the single-use issuer authorization, bridge nonce and proof of the client session key. Refuse a ticket alone, wrong audience, substituted keys, stale or reordered frames, restart replay and duplicate challenges across workers. Before authorization observe no inventory, secrets, DNS, ICE or provider calls. Enforce rate and frame bounds. Refuse application and settings RPC over relay. |
| 3 | ICE destinations and credentials | Exercise STUN alone, static bridge-only and explicitly shared passwords, temporary credentials and both TURN sources. Require selected servers only, authorized restarts and no gathering after cancellation. Test URL overrides, cross-profile reuse, DNS changes, mapped IPv6, prohibited ranges, private target approval and LAN bounds. Document browser DNS limits. |
| 4 | Settings and secrets | Edit from a new phone with the same fresh issuer and client proofs. Test concurrent and replayed edits, last-route confirmation, CLI recovery and refusal of arbitrary paths and binds. Inspect owner permissions, safe replacement, vault isolation, key loss and crashes. Check fixture markers in broker, issuer, cache, IPC, logs, diagnostics, arguments, environment, dumps and backups. Allow only intended in-memory copies and issuer-minted Build credentials. No private keys or shared mint secrets leave their owner. |
| 5 | Direct HTTPS renewal | Test DNS, IPv4 and IPv6 handshakes with a controlled clock. Reject incorrect SAN type, wrong key, expired or future validity, incomplete chain, wrong usage and unsafe permissions. Simulate partial renewal, atomic replacement, missed watch, expiry offline, registration conflict, lost acknowledgement and crash mid-swap. Verify the renewed leaf without restart, old grant refusal on rotation, no unregistered listener and unaffected siblings. |
| 6 | Endpoint isolation | Run home, public, personal tunnel and hosted endpoints together. Reject cross-use of Host, origin, pairing, epoch, grant family, bearer, discovery challenge, ticket and assignment. Test exact CORS/CSP, document limits, no redirects or issuer cookies, network permission, native IPC, single-use WSS and active stream revocation. Test DNS and IP with trusted and untrusted chains on each browser and desktop. Distinguish observable CSP blocks from TLS and reachability failures. |
| 7 | Consent and cache | Adding Direct HTTPS discloses its reader once. On a new phone, Automatic connects to that sole route. Exercise Direct HTTPS → existing Build tunnel → WebRTC in order. When personal WebRTC ships, test it ahead of Build WebRTC. On failure, quota refusal, wake, terminal and file access, Automatic uses only current eligible routes. It never creates or wakes tunnels. Under #968 only ready Build tunnels qualify and only with the encryption switch off. Require an explicit pick for other tunnels and renewed consent on pinned trust changes. Pinned choices never switch. Check offline paint, account change, re-pair, sign-out, stale pushes and no replay of input or uncertain writes. |
| 8 | TURN accounting | Observation leaves eligibility and TTL unchanged. Use a fake provider and authorized dev key to verify opaque tags, GraphQL egress, refresh, username revocation and cutoff lag. Simulate sampled, stale and duplicate reports, concurrent mints, UTC rollover, legacy calls and aggregate stop. Check warning, reset time, STUN-only recovery and zero paid calls for bridge-only users. |
| 9 | Tunnel lifecycle | Race the last slot with pending, grandfathered, deleting and unrelated inventory. Simulate 30 days with an active connector but no client. Require seven days of notice. Test Keep, renewal, missing reports, concurrent opens and restart during release. On DNS failure retain the tunnel. Confirm DNS absence before deletion and provider absence before freeing capacity. Verify a dormant reservation survives sweeps without live DNS. Concurrent authorized wakes restore the same name once with new provider identity, secret, epoch and grants. Reject discovery wakes, stale deletes, old credentials, new owners and over-capacity restores. Re-run the [hosted checklist](<Account Types and Hosted Tunnels Security Checklist.md>). |
| 10 | Compatibility and admission | Test old and new bridge, SPA, desktop, issuer and relay in both rollout directions. Ship the picker with existing APIs and Direct HTTPS without sealed discovery. Verify strict fixtures, no probes, no backfill allocations, no legacy bypass or tunnel switch on rollback. Deny uninvited entry until the alpha is stable. In the last stage allow only active bridge-only access without invites. Deny paid endpoints and revoked or disabled users. Repeat with the switch off. |

Record supported platforms, accounting lag, approved limits, rollback results and [hosted release gates](<Account Types and Hosted Tunnels Plan.md#capacity-and-operator-inputs>). The score authorizes no spending, new membership or deployment.

## Independent grants (#944)

**Scope** — The checks below cover the grant, compatibility and routing changes
against `9ef47f87e`. The broader #877 controls above remain release gates for
their respective stages. This review grants no capacity, deployment or
membership approval.

| Points | Check | Local evidence |
| --- | --- | --- |
| 10 | Account authority | `test_account_policy.py` and `test_hosted_tunnel_setup.py` cover missing policy, active invite, Skrift admin, suspension, legacy withdrawal, operator denial and the default-off switch. The operator records separate revisions and audit history. |
| 10 | Pairing authority | `test_device_transport.py`, `test_devices_heartbeat.py` and `test_disabled_account_access.py` exercise owner, approval, membership, replacement and heartbeat revision changes. The picker projection grants no server access. |
| 10 | Upgrade and rollback | `test_independent_grants_migration_and_safe_rollback` and a disposable PostgreSQL 16 rehearsal preserve current assignments and ambiguous denials. The previous ORM reads and writes the expanded schema. Unsupported downgrades stop before dropping data. |
| 10 | Signed capability | `test_new_claim_is_accepted_by_legacy_contract_and_signature_covers_capability` also ran against the archived issuer. Editing or deleting the signed flag returns 401. The unmodified proof returns the same assignment and credentials. |
| 10 | Compatibility | `test_signed_capability_follows_current_bridge_and_pairing` and bridge hosted tests cover omitted and mistyped claims, revocation, issuer rollback, strict headers, acknowledgement order and refusal. Legacy listings keep the original route. |
| 10 | Independent access | `test_independent_withdrawals_preserve_sibling_authority` exercises all four combinations, HTTP introspection and renewal. Hosted readiness and personal addresses leave WebRTC available on an authorized pairing. |
| 10 | TURN and signaling withdrawal | `test_rtc_sessions.py` covers web and desktop gateway validation after withdrawal, ICE mint, a renewal race, active session checks, the revoke queue and reconciliation. Provider cutoff remains asynchronous. |
| 10 | Relay | Relay unit and broker tests cover owner routing, admission, simultaneous openings, failed and delayed lookups, late denial and replacement sockets. A confirmed denial clears the connection and routes. An outage preserves prior socket authorization. |
| 10 | Setup and worker | `test_independent_setup_is_explicit_and_reservations_survive_rollbacks` and the last-slot race cover reservation, worker reconciliation and pending or ready assignments. A signed capability alone reserves nothing. |
| 10 | Picker and disclosure | `deviceTransportSelection.test.js`, `connectionChoices.test.js` and Chromium `connectionPicker.test.js` cover old and new projections, web and desktop, saved choices, explicit URLs, disclosure and Automatic excluding tunnels. |

See the [rollout sequence](../../skriftapp/README.md#independent-grants-rollout)
before using independent denials or granting new reservations. The previous
image can run on the expanded schema but cannot enforce policies it predates.

**Independent grants score — 100/100** for the ten scoped checks at
`84a50325b` on Linux x86_64, Python 3.13, Node 22.23.4, Chromium 159
and Rust 1.100.1. The release-wide checklist above remains open.

* `uv run --frozen pytest -q --disable-warnings -rs buildapp` with disposable
  PostgreSQL 16.16 and temporary files in `/dev/shm` exited 0 with 2,406
  passes and one unbuilt landing-page skip. Rechecking the affected issuer
  tests after the gateway change passed 140. The old issuer proof passed.
* Gated `cargo test --lib http::hosted` passed 39 with three ignored
  entries, including the isolated real connector test. Relay and presence
  library tests passed 56. The relay broker and presence integration tests
  passed 32. The session tests include an issuer denial 250 ms after startup
  and a stalled request past the five-second HTTP deadline.
* Chromium and unit picker tests passed 63. The full gated SPA run exited 1
  with 24,454 passes, 12 skips and seven failures reproduced on the base.
  After separate fixes for the legacy greeting fixture, Direct HTTPS port
  field and dictation focus timing, all 33 tests in the three affected files
  passed together three consecutive times. SPA build, lint, HTTP coverage,
  desktop and buildctl tests exited 0.
* Local issuer HTTP lookup took 5.30 ms median and 7.07 ms p95 across 100
  warm requests. The relay waits up to 30 ms before using prior socket
  authorization. A late refusal still removes the connection. Recheck
  latency on dev after release.

The full bridge suite belongs to review. Live rollout, real connector
validation, Cloudflare usage comparison and provider cutoff measurements
are outside this local check. No limits or invite expansion were enabled.

## Bridge-published Direct HTTPS addresses (#956)

Scope is the sealed setup extension, browser reachability check, Tailscale
certificate lifecycle and recovery of a picked address. The score covers the
ten local checks below. It does not award a release-wide score or authorize a
rollout.

| Points | Control | Evidence |
| --- | --- | --- |
| 10 | Only the paired owner may list, test or write. | Issuer `test_connection_setup.py` and SPA `directHttpsSetup.test.js` exercise approval, account and pairing changes. The same issuer check precedes local discovery. |
| 10 | Bind approval to the exact request, reply key and live session. | Bridge `http::setup::tests` covers nonce reuse, expiry, a replaced Opening and signed request changes. No automatic replay after uncertain writes. A certificate request can outlast its approval by up to three minutes. `connections::owner::issuance::tests` covers one request at a time, a failure reported once, and a closed session stopping the request and removing its files. Every progress check needs a fresh approval. |
| 10 | Do not turn setup into an arbitrary network diagnostic. | Only profile leaf SANs with the local listener port receive network-specific reasons. Other network failures share the four-second failure deadline and opaque result. ICE server selection and credentials are unchanged. |
| 10 | Keep file paths and private keys local. | `connections::owner::tests` checks the revision, exact route ID, local origin and bind, consent and preservation of manual files. Only the local CLI can supply arbitrary paths. The Tailscale process uses a fixed executable search list, bounded output and a deadline. It returns the key over a pipe into memory that is cleared after use. The bridge writes it to a private staging directory with mode `0600`. CLI output never reaches logs or the app. |
| 10 | Rotate only approved identities. | `connections::tailscale::tests` uses a temporary CLI and CA. It exercises changed identities, symlinks, key permissions and failed replacement retaining the old pair. A matching local issuance record and key pair identify a prior bridge issuance. A changed pair during issuance aborts the swap. A receipt alone grants no access or owner assurance. The enabled listener owns the renewal worker. Disabling the listener stops it. |
| 10 | Keep the browser check separate from application access. | `connections::probe::tests` and the live-listener test in `supervisor::renewal_tests` check the provisional socket, authority, Origin, replay and draft name. `directHttpsProbe.test.js` checks Chromium sends no cookie, bearer or referrer. No CSP change. Only normal discovery can authorize a session. |
| 10 | Require consent and keep recovery local. | `directHttpsEditor.test.js` checks the reader and public-name warnings, correction, renewal and manual override limits. `connectionPicker.test.js` exercises retry, no tunnel traffic before the explicit switch to Automatic, and the disclosure of a ready tunnel. Only the picker and ring render the new failure state. |
| 10 | Do not mint TURN credentials or affect quota. | No provider, accounting or grant changes. The test uses a TLS loop and a browser image request. Provider cutoff tests remain a release gate. |
| 10 | Respect the #968 Automatic policy. | Saved addresses are Direct HTTPS. Neither discovery nor a failed direct pick creates or wakes a tunnel. Tunnel provisioning and cleanup are unchanged. |
| 10 | Keep earlier clients and bridges usable. | The existing `connections.setup` envelope carries optional fields. New diagnostics require opt-in. Older inventories keep manual entry. Managed file references use the existing settings schema. A rollback to a version without automatic renewal requires manual renewal before expiry. |

**Published addresses score — 100/100** for the ten checks above at
`ec3cf67b3` on Linux x86_64 and the Mac mini, with Node 22.23.4, Chromium and Rust
1.100. The release-wide checklist above remains open.

* The full bridge suite, `cargo test --locked`, exited 0 on Linux with 11,930
  passes and 119 ignored tests. Clippy with `--all-targets -- -D warnings`
  exited 0.
* The focused run of `http::connections`, `http::setup::tests`,
  `http::supervisor` and `http::tls` passed all 73 tests on Linux. On the Mac
  mini it exited 101 with 72 passes, including every certificate, renewal
  and issuance test. The one failure is
  `reserved_port_refuses_connections_while_registration_retries`. It fails the
  same way on the base `328fc5692`, and this change does not touch
  `supervisor.rs`.
* `npm test` at `50af13931`, with the same app source, exited 0 with 25,008
  passes and 14 skips. The SPA build and lint, 54 affected server tests, 531
  desktop tests, 31 HTTP coverage tests, Ruff, Rust formatting, Semgrep and
  Gitleaks exited 0.
* The Tailscale tests use a temporary command and CA. No real certificate was
  requested.

The user's iPhone check covered the corrected manual address. It did not
exercise this build. Live certificate issuance, unattended renewal and
reconnect on real Linux and Mac tailnets, iOS browser permissions and
mixed-version rollout remain live checks. Do not request a public name
or change a running bridge as part of the local test suite.

## Automatic and the encryption switch (#968)

This section covers the app changes against `e611ab0c7`. It supersedes the
earlier restriction on ready Build tunnels for dev. It does not approve
a production rollout, change a grant or authorize provisioning.

| Points | Control | Evidence |
| --- | --- | --- |
| 10 | Current authority | `deviceTransportSelection.test.js` rejects missing assignments, pending setup, malformed origins, revoked devices and duplicate Direct registrations. A local URL or history entry supplies no authority. |
| 10 | No provisioning | The planner receives ready offers only. Chromium's setup test counts zero requests on cancel and one explicit reservation after confirmation. |
| 10 | Encryption classification | WebRTC qualifies, including over TURN. A hosted tunnel never does. Unmarked Direct, Tailscale names and arbitrary extra flags do not qualify. Personal and manually added addresses stay out of Automatic. |
| 10 | Filter before dialing | `connectionOffline.test.js` observes no HTTP opening after switching. Chromium records no tunnel request when an assignment appears with the switch on. `connectionChoices.test.js` rejects a stale candidate and stale native discovery. |
| 10 | Active session retirement | A newly restricted choice closes the old HTTP session. Local and sibling-tab tests change the dial key even if a tunnel won under a previous WebRTC-only key. Switching off and back on in another tab cannot preserve a tunnel under a restricted key. |
| 10 | Recovery | No eligible encrypted option produces a blocked selection, a plain-language reason and no HTTP recovery candidate. A subsequent allowed WebRTC opening works. Last-winner hints do not expand eligibility. |
| 10 | Local choice | Tests cover account, pairing, sign-out and restart. Pending and recoverable reads withhold new dials. With no IndexedDB or after the store stops retrying, startup and change notices use encrypted-only Automatic in memory. Eligible WebRTC stays live, HTTPS closes and the picker reports failed saves. |
| 10 | Rollback | The restricted choice has its own ID. The unmodified readers from `45e66a6f7` and `807f38c14` returned `blocked / invalid_choice` for that serialized choice with a ready tunnel and Direct address, both with and without WebRTC permission. This only protects clients that read the same local choice. |
| 10 | Explicit pins | Tests retain pins on retirement or reassignment, require confirmation on trust changes and select restricted Automatic directly from a pin. The existing disclosure revision and migration stay intact. |
| 10 | Disclosure and access | The Automatic card and setup dialog explain that tunnel traffic is encrypted in transit and TLS terminates at Cloudflare’s edge. Keyboard and touch exercise the switch. The picker tests check light and dark at 390 and 1280 px, including card labels and overflow. The waiting screen explains the restriction beside an online device and links to the picker. |

**Automatic app score — 100/100** for the ten dev checks above at
`12e9d4465`. The bridge owner mark, live infrastructure and production
notice remain open. The rollback script and screenshots are on #968.
Review #977 has the revision 2 test lists.

* `automaticRoutes.test.js` verifies that history can reorder only Direct
  addresses. WebRTC starts 100 ms after a pending tunnel, waits at most
  until 1,500 ms from tunnel launch and can proceed immediately on ordinary
  tunnel failure. Cancellation retires both attempts. The isolated HTTP
  fixture in `connectionOffline.test.js` uses simulated time and credentials
  with real app code for grant renewal, stream setup and greeting. An 800 ms
  tunnel beat WebRTC ready at 370 ms. A speculative wake leaves WebRTC
  alone. Withdrawing the tunnel preserves a live WebRTC fallback and closes
  a live tunnel even when it inherited an earlier WebRTC dial key.
* The deadline is a fallback value. The earlier Quick Tunnel experiment
  measured a first GET. [Quick Tunnels do not support server-sent events](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/#limitations),
  which the authenticated session needs before its greeting. Measure cold
  and repeat authenticated openings including slow runs on a disposable
  named tunnel when one is available.
* `bash verify-rollback.sh` at the repository root used Node 22.23.4 on
  Linux x86_64. The previous readers rejected all four cases. The new
  reader selected WebRTC when permitted and stopped otherwise. This checks
  the stored choice and does not exercise a deployed downgrade.
* On Linux, `../scripts/heavy-build.sh --short-test` in `spa/` passed all
  282 tests in connectionStorage, connectionChoices, connectionOffline,
  httpConnections, localUiStore, voiceAuthority, voiceOffByDefault and
  the Chromium connectionPicker and directHttpsEditor files. The tests
  cover a recoverable read across retry rounds, lost storage on startup
  and on a change notice, live WebRTC pushes, HTTPS retirement, failed
  saves, and a presence refresh during a save.
  Both Chromium files passed two more runs of 28 tests each.
* The Mac mini passed 4,737 tests in 230 files on `2e482b506` before
  the presence fix. On `12e9d4465`, `TZ=UTC npx vitest run $(cat final-focus-977.txt)`
  passed 375 tests in 16 files, including voiceAuthority, voiceOffByDefault
  and the Direct HTTPS editor. Both runs used `spa/` as the working directory.
* In `spa/`, `npm run build` passed on the Mac mini with chunk size,
  module format and dynamic import warnings. `npm run lint` passed on Linux. At the repository root,
  `node --test scripts/http-resource-coverage.test.mjs` passed all 30 checks.
  `semgrep --config auto --error` found no issues in 23 changed source and
  test files.

**Open before production.** Existing users may have received a grant without
setup. Earlier setup promised a separate choice, and a promotion notice was
never permission to route traffic. Decide how to notify those users before
Automatic first dials a tunnel. A losing attempt can also disclose traffic.
Enforce any required notice in `automaticEligible` before racing.

**Bridge follow-up #974 after #956.** Direct termination alone cannot serve as the
new mark. Current edits can set it without an explicit owner decision. Bind the
owner's mark to the registered address, configured certificate source and
public key. Keep it through renewal at the same address and source with an
unchanged key. [Tailscale issuance](https://github.com/tailscale/tailscale/blob/b3c6c81757947c70eb17104a2c5403dfbf3580a5/feature/acme/cert.go#L786-L820)
can generate a fresh key. A renewal run by the bridge itself for the same
address and configured source preserves where HTTPS ends. Install the new
certificate and rebind the mark atomically, or retain both prior values on
failure. A new address, source, manual key replacement or ambiguous provenance
must clear the mark before publishing the registration. A file watcher alone
cannot establish who performed a renewal. Test these cases before trusting
any Direct mark in the app.
