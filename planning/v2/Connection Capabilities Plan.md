# Connection capabilities

Design for #877 against `98653fe67`. [Security checklist](<Connection Capabilities Security Checklist.md>)

Give each device one picker. The bridge offers routes, the account grants access to Build services and the user chooses. Ship the picker for existing routes first.

## Connection decisions

1. **Automatic.** Try Direct HTTPS, then an existing ready Build tunnel, then WebRTC. History can reorder Direct addresses only. The optional encrypted-only switch filters routes before dialing (#968).
2. **Build TURN.** The Invite preview allowance is **10 GB of TURN egress per account per UTC month** across all devices. Observe and compare with Cloudflare before enforcement.
3. **Build tunnels.** The Invite preview allowance is **3 hosted tunnels per account**. Keep existing assignments. The proposed idle release policy follows. After 30 days without a client and a week's notice, release the provider tunnel, reserve the hostname and recreate on demand.

**Invite preview, decided 31 December 2026.** These limits are for the invite preview and may change. Later plans may be paid. Read the plan name, preview flag and effective allowances from the issuer. Keep roles, grants and plans independent. Plan and allowance overrides use the existing operator audit. Show the member their usage in the device menu and Insights, and give administrators overall and per-account usage. Label estimates, freshness and missing measurements clearly.

People without invites get bridge-only access after the invited alpha is running well. Keep today's invite checks until that separate final stage.

## Picker and consent

Under **Devices & keys → device → Connection**, show the saved choice, available routes and why any are unavailable. A Linux bridge could offer all of these at once.

| Option | Source | Kind | Example state | Who can read ordinary work and terminal traffic |
| --- | --- | --- | --- | --- |
| Home · `https://192.168.1.20:9443` | Bridge | Direct HTTPS | Needs local network permission | App and bridge. TLS ends on the bridge. |
| Internet · `https://desk.example:8443` | Bridge | Direct HTTPS | Ready | App and bridge using the owner's certificate. |
| My TURN | Bridge | WebRTC | Ready | App and bridge. TURN sees network metadata and ciphertext. |
| Build WebRTC with Cloudflare TURN | Account | WebRTC | Ready | App and bridge, including through Cloudflare TURN. |
| My tunnel | Bridge | HTTPS tunnel | Ready | The TLS terminator can read and change traffic. Name it when known. |
| Build HTTPS tunnel | Account | HTTPS tunnel | Set up | Cloudflare can read or change requests, responses, bearer headers and terminal bytes. |

**Automatic** uses the [current app policy](../../ARCHITECTURE.md#connection-state-machine). A future release can also offer bridge WebRTC profiles. Direct avoids signaling and paid relay use. Own ICE settings precede Build's so the owner's servers get first try. Bound each attempt, skip unavailable routes and back off after a round. Show whether WebRTC actually went direct or used TURN. Peers may learn each other's IPs.

- Adding Direct HTTPS in the app or CLI shows the address, who can read traffic and its inclusion in Automatic. Save that consent with the pairing, option, exact origin and termination declaration so a new phone can use the only route immediately. A routine certificate renewal preserves consent. Changing the address or trust terms requires a fresh disclosure. A certificate alone cannot establish who terminates TLS.
- Treat third-party and unknown termination as a tunnel, including legacy personal URLs until the owner confirms direct termination. Automatic can use an existing, ready Build tunnel unless encrypted-only is on. It never provisions or wakes a tunnel. Personal and unknown routes still require a pin. Resolve notice for existing users before production (#968). Explain who can read code, prompts and terminal traffic before saving the pick. Bind it to origin, pairing, operator and disclosure revision. A promotion notice conveys no consent.
- A specific pick retries only that option. If unavailable, preserve the choice and offer Retry, Choose another and Automatic. On switch cancel stale attempts and fence late pushes. Require a verified greeting before resubscribing. Terminals, files, wake and voice follow the same selection. Require supported WSS on HTTPS or show an update reason. Never replay uncertain actions or terminal input. See [connection recovery](../../ARCHITECTURE.md#connection-state-machine).

### One contract

`ConnectionOption` carries stable opaque ID, source, kind, revision, plain-text label, optional canonical origin, reader and operator, state, reason and optional retry/reset time. Ready means authorized to try. Keep grant revision, endpoint epoch and assignment generation distinct. Never reuse retired IDs. No credentials, ICE lists or file paths in descriptors.

- Start with `GET /api/devices`, the existing verified Add by URL setting and issuer registrations. Add signed bridge support and termination declarations, independent grants and quota state as available. The issuer knows registered HTTPS origins, including private addresses. Explain that when adding one. **Only bridge STUN/TURN profiles require sealed discovery.**
- Merge by issuer, owner, device, pairing generation, source and ID. Enforce source authority, reject conflicts and require matching registrations for HTTPS. Intersect grants with bridge support. Keep unsupported, pending, exhausted or stale rows visible. Only complete newer snapshots retire rows.
- Render sanitized snapshots from cache offline. Save the choice per client and pairing, scoped to the pinned key. Refresh on sign-in, revision change, reconnect and picker open. Revalidate before use. Clear sensitive cache on logout and forget retired pairings. A cached choice grants no authority.
- In `deviceTransportSelection.js` use one selector and one implementation per kind for preparation, opening, renewal and teardown. Source adapters supply settings or Build credentials. Share HTTP discovery, openings and tickets between both HTTPS kinds.

## Bridge setup

**Can I connect directly today?** Yes. Enable a reachable HTTPS listener with a trusted matching chain and key, exact advertised origin and allowed app origin. The bridge registers and records issuer acknowledgement before listening. Add by URL still requires sign-in, approval, signed device proof and a scoped grant. REST, SSE and supported terminal WSS can work without the signaling relay. See [current setup](../../docs/how-to/tailscale.md).

**Connection → Add** and the proposed local `build-bridge connections` CLI support add, test, edit, rotate, disable and remove without environment changes or reinstall. Choose a concrete certificate name and listener port from the bridge, or use manual entry for wildcard names and port forwarding. A local Tailscale identity can be provisioned after signed public-name consent. The bridge verifies its own TLS handshake and offers the browser a short-lived anonymous image check. The CLI can register protected file locations and permitted binds over an owner-only local socket. Use profile IDs in the app. Never accept arbitrary remote file paths or commands. Confirm removal of the last route and keep CLI recovery available.

**Authorization.** A signed-in owner on an approved pairing already has terminal access. A compromised account or issuer can already reach the bridge. We trust both, the client code and host. A new phone needs no visit to the machine. For each new bridge profile list, preparation or edit, require a fresh bridge nonce and a short-lived, single-use issuer authorization obtained over authenticated issuer HTTPS. Bind purpose, audience, owner, pairing epoch, device keys, nonce, ephemeral client session public key, session and expiry. Verify client proof of possession covering the request, revision and reply key. Recheck authority and atomically spend the challenge before acting. Reject replay, substitution, wrong audience and outstanding challenges after restart. Seal edits to the paired bridge over an existing connection, even over HTTPS.

Store versioned settings under the bridge state root outside workspaces. Import `BRIDGE_HTTP_*` once, preserving disabled intent. Respect `BRIDGE_ICE_*` restrictions. Stage changes, commit by expected revision and reconcile only affected routes. Use secret references and a separate service store following [device vault](../../docs/device-secret-vault.md) encryption, key, permission and crash recovery rules. No agent grants. Use masked input or protected stdin locally. Keep TLS keys in approved owner-only files. Fail closed on tampering or key loss.

### Several HTTPS addresses

Replace the unique `BridgeHttpEndpoint.device_id` slot with one record per pairing and option. Give each a unique canonical origin, distinct bind socket, supervisor, leaf fingerprint, epoch, predecessor check and durable acknowledgement. Support NAT port mapping and IP clients without SNI. Reject overlapping binds. A personal tunnel forwards to a dedicated listener. Leave external tunnel setup to the owner. Its connector credentials stay outside Build. Keep hosted connector isolation and quarantine.

Bind registration, discovery, grant family, renewal, introspection, opening and single-use WSS tickets to the selected endpoint, origin, pairing and epoch. Require current assignment generation for hosted routes. Keep exact Host, CORS, Origin, redirect refusal, cookie isolation and reserved hostnames. Revoke siblings only on loss of shared authority.

**Recommend a domain name** for private or public use. Offer literal IPv4 only where the browser permits it. A name with an IPv6 DNS record avoids the literal IPv6 policy issue.

| Layer | IP audit at the base |
| --- | --- |
| Bridge | `http/discovery.rs` accepts canonical dotted IPv4 and bracketed IPv6. `http/policy.rs` checks authority and effective port. `http/settings.rs` requires an explicit bind socket. |
| Issuer | `bridge_http_proofs.py` canonicalizes both families. `bridge_http_policy.py` emits exact HTTPS and eligible WSS sources for up to 16 owned origins plus one pending discovery. Prioritize the selected endpoint on bound reload. |
| SPA | `httpEndpoint.js` accepts both. Align empty-port and alias rejection across parsers and preserve local network permission prompts. |
| Desktop | `bridge-http-network.mjs` accepts both. Main uses native HTTPS/WSS with certificate verification. Keep renderer IPC scoped to the verified endpoint. |

[CSP Level 3](https://www.w3.org/TR/CSP3/#match-hosts) restricts literal IP matching. I tested only Chromium 159.0.8154.58 on Linux. With intercepted responses and exact `connect-src`, DNS and IPv4 fetches passed, an unlisted origin failed and Chromium ignored bracketed IPv6 HTTPS and WSS sources. Live TLS, WSS, desktop, Firefox and Safari remain untested. For a confirmed block suggest DNS or a supported desktop app. Never widen CSP. Distinguish permission denial, wrong device and certificate errors when known. When fetch hides the cause, say “Couldn’t reach or verify this address. Check network access and certificate trust.”

### Certificate renewal

`BRIDGE_HTTP_TLS_CERT` and `BRIDGE_HTTP_TLS_KEY` supply paths. `PreparedHttp::prepare` calls `tls::load_identity` once, parses a nonempty PEM chain, checks key compatibility and permissions, and records the leaf fingerprint. Today there is no reload, host, expiry or full-chain check. Non-Unix key permissions currently fail closed. [Let’s Encrypt IP certificates](https://letsencrypt.org/2026/01/15/6day-and-ip-general-availability) became generally available in January 2026 with 160-hour validity.

1. Before readiness verify key match, server use, validity, [DNS or exact IP subject alternative name](https://www.rfc-editor.org/rfc/rfc9525.html) and a chain including needed intermediates to a configured trust anchor without network fetches. A private root must also be trusted by the client. Local validation cannot prove reachability.
2. Let the owner's ACME client renew. Watch parent directories, periodically check content and expiry and accept a reload hook. Safely reopen both files and retry partial replacements. Swap a validated same-leaf chain atomically. On leaf change fence only that endpoint, register the next epoch against its predecessor, persist acknowledgement, swap TLS and reconnect with fresh grants. No bridge restart.
3. Warn on failure. Keep the last good pair only while valid and authorized. At expiry close locally, withdraw readiness and retry deactivation. Reconcile uncertain registration before serving again.

## Own STUN and TURN on first contact

Today `relay.rs` trusts broker ownership checks, `carrier.rs` allows `rtc.*` signaling and `rtc.rs` accepts browser-supplied ICE servers. Anyone with the public key can seal a session. Require the [owner authorization above](#bridge-setup) inside it. See [relay architecture](../../ARCHITECTURE.md#relay-and-direct-connection).

1. Advertise only protocol support and revision in a signed issuer report bound to the pairing and keys. Separate signaling from paid TURN and `hosted_ready_once`. Keep the bridge socket available with working HTTPS or no grants. Scope the gateway token and routing rechecks to the approved device, owner and client.
2. Before ICE or `session.hello`, run `session_init` / `session_accept` with the pinned device transport key. Exchange the challenge and proof inside sealed signaling. A new phone can discover private profiles without a data path. If signaling fails, existing HTTPS still works independently. Otherwise offer local setup and retry.
3. Return a complete sealed snapshot within the relay's 64 KiB frame including wrapping. Prepare one ID and revision separately. Bind the one-use answer to client, attempt, session, expiry and ICE generation. Authenticate ordered messages and reauthorize restart or reattachment. Close rendezvous after signaling. No application RPC or settings writes over relay.
4. Resolve the saved profile on the bridge. Support STUN alone, static TURN and time-limited credentials such as coturn shared-secret credentials. Prefer temporary credentials and keep mint secrets local. Static passwords default to bridge-only use, which can limit connectivity. Let the owner enable client sharing with a warning that copies require rotation at the provider. Keep received values in memory only. Neither the broker nor getbuild.ing sees readable bridge-supplied credentials.
5. For Build WebRTC the issuer and Cloudflare handle their own credentials. Bind the approved server list and credential digest to the attempt with issuer proof. Keep the Cloudflare key server-side. Accept only verified Build bundles or selected local settings on the new protocol.

Before authorization permit only bounded handshake work. No inventory, credentials, DNS, mDNS, ICE or provider requests. Rate-limit every stage and use uniform denials. The broker sees routing, sizes and timing and can disrupt delivery. Outer routing fields confer no authority. Remove ICE URL logging and redact traces, errors, IPC and dumps.

Validate server schemes, hosts, transports, ports and counts. Reject URL overrides, userinfo, aliases, redirects and loopback, link-local, metadata, multicast or unspecified service targets. Check resolved and actual destinations on each bridge connection. Require explicit owner approval for private targets and changed destinations before gathering. Browser ICE controls its own DNS resolution. Keep peer LAN candidates separate under existing ICE and mDNS bounds.

## Account grants and compatibility

Separate admission, device approval, signaling, `build_webrtc` and `build_tunnel`. Give grants independent revisions and audited overrides. Check current authority at mint, provisioning, claim, registration, renewal, introspection and relay admission. Withdraw only affected services. Device or account revocation ends all routes and pending attempts. Preserve heartbeat refusal and the one-hour maximum unconfirmed window for active peers.

| Population | Rollout |
| --- | --- |
| Active redeemed invite | WebRTC by default. The issuer switch `BUILD_INVITE_TUNNELS=1` adds setup on a compatible Linux bridge after capacity approval. The switch defaults off. No new grant creates a tunnel or disables WebRTC. |
| Existing `tunnel_access=true` member | Grant both. Preserve assignments, generations, hostnames and personal addresses. Review existing-user notice before production (#968). |
| Existing `tunnel_access=false` member | Preserve WebRTC. Migration records a tunnel denial on existing false policy rows, including ambiguous ones. A missing policy row can inherit the invite default. A previous legacy withdrawal stays denied. |
| Active Skrift administrator without invite | Preserve existing access and grants explicitly. Build `account_type` confers neither. |
| Never invited | No grants. No app access until the final bridge-only stage. |
| Disabled, revoked or removed | Deny access, including after opening bridge-only sign-in. |

**Independent grants (#944).** Migration `ce359d17a944` adds independent
account grants and revisions. Existing legacy grants remain the source of
inherited access. Never copy new defaults into `tunnel_access`. The operator
can grant or deny either service with an audited change. The previous
issuer can read and write the expanded schema. See the [release order and
rollback boundary](../../skriftapp/README.md#independent-grants-rollout).

| Combination | Effective behavior |
| --- | --- |
| Older issuer, any bridge | The issuer ignores the extra claim in the signed proof. Legacy response headers and HTTPS acknowledgement enforce bootstrap. |
| Current issuer, older bridge | Missing or malformed support restores the old WebRTC rule on the next valid claim. Preserve any existing assignment. A pairing that once required explicit setup keeps that restriction. |
| Current issuer and bridge, older app | Stable legacy `transport.rtc_allowed`, origin, source and promotion disclosure. An older app does not see a reason to leave its tunnel. |
| Current issuer, bridge and picker | A signed `independent_rtc: true` final claim enables the pairing's additive `transport.build_webrtc`. Automatic can also use an existing Build tunnel under #968. A saved pin stays pinned. |
| Released relay | Admission and 60-second rechecks use the internal `rtc_allowed` decision. Upgrade the relay before using independent withdrawals. |
| Upgraded relay | Also recheck each new session between owned sockets. Share concurrent checks, keep the last approval on delay or outage, and retire that connection even on late refusal. Accept legacy device replies. No change to the relay wire format. |

The new decision is advisory in the app. Gateway and ICE issuance, renewable
sessions, TURN release and revocation recheck authority on the issuer. Only
legacy bootstrap consults `BUILD_RTC_BOOTSTRAP`, personal configuration and
`hosted_ready_once`. Losing a grant affects just that service. The heartbeat
revision prompts a fresh claim. A bridge must receive affirmative permission
and the independent header to keep signaling after hosted readiness.

**Setup.** A capability report alone reserves no resources. The existing
owner action binds a reservation to the signed mode revision. After an
upgrade a pending or ready assignment keeps its generation, hostname and
credentials. Disabling invite expansion preserves those reservations.
Provisioning for untouched legacy pairings still follows the legacy switch.
Never use promotion or setup confirmation as consent to send traffic.

**Later stages.** Require upgrades for new endpoint and private ICE
capabilities. Once migrated, reject old mode writes, unscoped authority,
legacy offers and automatic tunnel selection. Preserve this minimum on
rollback. Stop new setup first and keep cleanup and revocation running.

Version pre-dial reports separately from [application wire capabilities](../../ARCHITECTURE.md#wire-versioning-and-capabilities). Gate settings and invalidations by named verbs and subscription kinds. Update minor version, hello, opening and contract fixtures. Verify JS, Rust and reference interoperability.

## Costs and proposed controls

**Cloudflare facts checked 31 December 2026**

- [Realtime pricing](https://developers.cloudflare.com/realtime/sfu/platform/pricing/) shares 1,000 GB per month across TURN and SFU, then charges $0.05 per GB of egress. This is the provider account's pool. For example, 2,000 GB combined would cost $50 above the allowance.
- [Credential API](https://developers.cloudflare.com/realtime/turn/generate-credentials/) and [the exact request example](https://developers.cloudflare.com/realtime/turn/replacing-existing/) confirm `customIdentifier` on `credentials/generate-ice-servers`, up to 64 characters. TTL is 60–172800 seconds. `POST /v1/turn/keys/{key_id}/credentials/{username}/revoke` returns 204 on success. Preserve the opaque username securely until expiry and redact request paths. The [TURN FAQ](https://developers.cloudflare.com/realtime/turn/faq/) describes asynchronous expiry. Do not promise immediate disconnection on revocation.
- [GraphQL analytics](https://developers.cloudflare.com/realtime/turn/analytics/) exposes `callsTurnUsageAdaptiveGroups` with `keyId`, `customIdentifier` and summed `egressBytes`. Sampling and reporting delay preclude a hard byte cutoff. Verify attribution, delay, refresh and revoke behavior on a dedicated dev key before rollout.
- [Tunnels for Platforms](https://developers.cloudflare.com/tunnel/features/tunnels-for-platforms/) includes 1,000 tunnels per Cloudflare account. Purchased extra capacity costs $4.50 per tunnel per month. Idle and disconnected tunnels occupy slots until deleted.

### TURN

Observe immediately with an opaque random tag per environment and account, separate read-only analytics access and no behavior change. Poll short windows per key and tag, replace overlapping buckets and reconcile against provider totals including untagged use. Recover missing five-minute buckets within provider retention in bounded batches for this UTC month and, on days 1–3, the previous month. Measure typical and high usage, reporting delay and aggregate exposure before enforcing the preview limits.

**Preview exposure.** At 10 GB (10,000,000,000 bytes) each, 100 fully used allowances consume the shared 1,000 GB if nothing else draws on it. Beyond the pool, 10 GB costs $0.50 per account at list price. Sampling and reporting delay allow overshoot. The observation release does not warn, deny or shorten credentials.

In a separate enforcement release, after measurement checks and approval, warn at 80% across devices per UTC month. Show estimated egress, update time and reset date. At the measured limit deny new TURN leases including restarts and legacy calls. Offer authorized STUN-only WebRTC and bridge options. After 15 minutes without fresh coverage, warn that new logins and renewals will pause and live relayed sessions may drop. Pause after 24 hours below 80% or one hour at or above 80%, measured from the last covered interval. Show “Usage unavailable” and a retry time. Missing intervals affect only accounts below their allowance. When measured bytes reach it, refuse issuance and queue active logins even with gaps or stale polling. During key rotation keep the last coverage in this environment until the new key reports. See the [issuer rollout notes](../../skriftapp/README.md#invite-only-alpha-controls). Rate-limit mints across workers and provide aggregate spend alerts and a global stop.

Once both peers support refresh, shorten 24-hour credentials to a proposed hour. Renew only as needed with fresh authorization and ICE restart when required. Revoke outstanding usernames on abuse or withdrawal. Credentials can be copied and usage can overshoot before enforcement.

### Build tunnel release and return

Report held slots immediately. In the later enforcement release reserve one slot transactionally on each explicit setup up to the effective allowance. Grandfather existing excess and block additions. Count pending, ready, idle and deleting tunnels against capacity until confirmed gone. Keep `HOSTED_TUNNEL_CAPACITY` and `HOSTED_TUNNEL_ACCOUNT_LIMIT` with complete shared inventory, headroom and no automatic purchases. Preserve the [commercial and Public Suffix List gates](<Account Types and Hosted Tunnels Plan.md#capacity-and-operator-inputs>).

1. **Measure client use.** Count from the most recent issuer receipt of a verified client opening or live session renewal on this hosted endpoint and generation, using a signed bridge report. Start at first readiness if never used, or migration time for unknown history. Connector uptime, heartbeat, probes and other routes do not count. Use issuer-side admission and renewal leases to cover in-flight reports. Defer removal on missing or uncertain evidence. At day 23 notify the owner in the app with the release date and a Keep action. Allow at least seven days after notice. Use or Keep resets the window. Record Keep separately from actual use.
2. **Release safely.** After both deadlines pass, lock and recheck the generation, activity, notice and absence of live or opening sessions. Serialize admission and release. A racing use either cancels release or queues a wake after cleanup. Fence claims, withdraw registration, revoke grants and stop the connector. Remove the owned CNAME, confirm no DNS references, disconnect replicas, delete the exact provider tunnel and confirm absence. On uncertainty hold capacity and retry. Never leave DNS pointing at a deleted tunnel.
3. **Reserve the name only.** Today `hosted_tunnel_store.py` replaces both label and generation. Separate the durable hostname reservation from each provider tunnel name, UUID and secret. Mark the assignment dormant, with no live DNS or credential. Exclude it from automatic creation and orphan cleanup. Release provider capacity, retain the user's logical slot and show “Reserved · reconnect to restore” with Release or Move. Explicit release, ownership change or revocation retires the name. Never transfer it to a new pairing.
4. **Wake on demand.** Only an authorized client opening a deliberately selected tunnel or requesting setup can wake it through the issuer. Recheck grant, pairing, capacity and reservation. Coalesce concurrent requests. Create a fresh generation with a distinct provider name, UUID, connector secret and endpoint epoch. Verify exact ownership and DNS target, and require fresh registration and grants. Keep prior generation IDs through reconciliation. Match provider names, DNS ownership markers and target UUIDs in adoption and orphan cleanup. Reject obsolete callbacks, claims and deletes by generation and resource ID. Show setup or capacity delay and offer other routes. Restoring the reserved name may have to wait for capacity.

## Delivery and risk

Each row can ship in small reviews. Start observation and the picker together. Release the picker first, then app setup for Direct HTTPS, then personal STUN/TURN. Infrastructure work can overlap as shown.

| Work | Dependency and result | Main risk to prove |
| --- | --- | --- |
| Observe TURN | Start independently with existing mints. Check attribution and totals before enforcement. | Attribution, privacy and sampling. |
| 1. Picker | Existing APIs only. Show and save current choices on web and desktop. | Legacy issuer restrictions, cache and reader consent. |
| 2. Direct HTTPS | Develop endpoint migration, owner proofs and CLI alongside 1. Ship app setup and certificate reload after 1. Add concurrent addresses and personal tunnels next. | Grant isolation, certificate rotation and lockout. |
| 3. Own STUN/TURN | Develop signaling after the owner proof contract in 2. Ship after 2 with sealed discovery and private settings. | Unauthorized server requests and credential disclosure. |
| Independent grants | Implemented in #944. Activate per pairing after picker and compatible signaling. Invite-based tunnel expansion remains off by default. | Legacy automatic provisioning or transport lockout. |
| Limits and idle release | In parallel after grants. TURN requires measurements checked against provider totals. Tunnel release requires endpoint isolation, client activity evidence and approved policy. | Overspend, false inactivity and dangling DNS. |
| Last. Bridge-only access | After the invited alpha runs reliably, review recovery, costs and failure rates. Ship behind a separate switch. | Re-admitting revoked users or leaking paid services. |

All earlier work keeps current invite gates. Only the last stage changes `alpha_membership.py` and related browser and desktop entry, device approval, heartbeat, relay, HTTP and SQL authorization checks. Admit active bridge-only users there while retaining pairing, abuse controls, device limits and separate paid-service and alpha feature checks.
