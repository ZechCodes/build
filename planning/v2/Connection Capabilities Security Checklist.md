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
| 7 | Consent and cache | Adding Direct HTTPS discloses its reader once. On a new phone, Automatic connects to that sole route. Exercise Direct → personal WebRTC → Build WebRTC in order. On failure, quota refusal, wake, terminal and file access, Automatic never probes, creates, wakes or uses a hosted, personal or unknown-termination tunnel. Require an explicit tunnel pick and renewed consent on trust changes. Pinned choices never switch. Check offline paint, account change, re-pair, sign-out, stale pushes and no replay of input or uncertain writes. |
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
certificate lifecycle and recovery of a picked address. Review evidence
belongs on #956 with the tested revisions, platforms and exit codes.
These checks do not award a release-wide score or authorize a rollout.

| # | What to verify for this change | Evidence or boundary |
| --- | --- | --- |
| 1 | Only the paired owner may list, test or write. | Issuer `test_connection_setup.py` and SPA `directHttpsSetup.test.js` exercise approval, account and pairing changes. The same issuer check precedes local discovery. |
| 2 | Bind approval to the exact request, reply key and live session. | Bridge `http::setup::tests` covers nonce reuse, expiry, a replaced Opening and signed request changes. No automatic replay after uncertain writes. |
| 3 | Do not turn setup into an arbitrary network diagnostic. | Only profile leaf SANs with the local listener port receive network-specific reasons. Other network failures share the four-second failure deadline and opaque result. ICE server selection and credentials are unchanged. |
| 4 | Keep file paths and private keys local. | `connections::owner::tests` checks the revision, exact route ID, local origin and bind, consent and preservation of manual files. Only the local CLI can supply arbitrary paths. The Tailscale process uses a fixed executable search list, bounded output, a private staging directory and a deadline. |
| 5 | Rotate only approved identities. | `connections::tailscale::tests` uses a temporary CLI and CA. It exercises changed identities, symlinks, key permissions and failed replacement retaining the old pair. The enabled listener owns the renewal worker. Disabling the listener stops it. |
| 6 | Keep the browser check separate from application access. | `connections::probe::tests` and the live-listener test in `supervisor::renewal_tests` check the provisional socket, authority, Origin, replay and draft name. `directHttpsProbe.test.js` checks Chromium sends no cookie, bearer or referrer. No CSP change. Only normal discovery can authorize a session. |
| 7 | Require consent and keep recovery local. | `directHttpsEditor.test.js` checks the reader and public-name warnings, correction, renewal and manual override limits. `connectionPicker.test.js` exercises retry, an explicit switch to Automatic and no tunnel traffic. Only the picker and ring render the new failure state. |
| 8 | Do not mint TURN credentials or affect quota. | No provider, accounting or grant changes. The test uses a TLS loop and a browser image request. Provider cutoff tests remain a release gate. |
| 9 | Preserve explicit tunnel selection. | Saved addresses are Direct HTTPS. Neither discovery nor a failed direct pick creates or wakes a tunnel. Tunnel provisioning and cleanup are unchanged. |
| 10 | Keep earlier clients and bridges usable. | The existing `connections.setup` envelope carries optional fields. New diagnostics require opt-in. Older inventories keep manual entry. Managed file references use the existing settings schema. A rollback to a version without automatic renewal requires manual renewal before expiry. |

The user's iPhone check covered the corrected manual address. It did not
exercise this build. Live certificate issuance, unattended renewal and
reconnect on real Linux and Mac tailnets, iOS browser permissions and
mixed-version rollout remain live checks. Do not request a public name
or change a running bridge as part of the local test suite.
