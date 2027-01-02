# Account HTTP security checklist — #910

**Author design score: 100/100** across the ten account HTTP controls
below. Each control is worth ten points. Independent #921 acceptance and
release remain held. #922 and #923 corrected the allocation and logout
findings in #921. The original #910 account-authority evidence and later
mounted integration evidence are linked below.

These controls cover issuer and bridge authorization, exact origin and
endpoint binding, and the lifetime of a grant and its output. Related
checklists cover terminal tickets and sockets, connector credentials and
secret storage.

- [Terminal WebSocket security checklist](<../Terminal WebSocket Security Checklist.md>)
- [Account types and hosted tunnels security checklist](<../Account Types and Hosted Tunnels Security Checklist.md>)
- [Secret wire security checklist](<../Secret Wire Security Checklist.md>)
- [Device secret vault security checklist](<../Device Secret Vault Security Checklist.md>)

| Check | Witness | Status |
| --- | --- | --- |
| Exact HTTPS origin, paired issuer and key provenance | Rust `origins_are_https_and_canonical_without_url_aliases`, `unapproved_and_other_issuer_cannot_sign`, `stored_unpadded_transport_identity_keys_can_sign_standard_jws`. Issuer tests cover canonicalization, rejected aliases, IDNA and empty ports. [Bridge proof tests](../../../bridge/src/http/discovery/tests.rs), [issuer origin vectors](../../../skriftapp/buildapp/test_bridge_http_auth.py#L282) | 10/10 |
| Standard JWS algorithm, explicit purpose, pinned paired key, audience and time | `test_rust_signed_standard_eddsa_vectors_verify`, `test_signed_wrong_claims_refused`, `test_remote_keys_critical_headers_and_type_substitution_refused`. [Issuer proof tests](../../../skriftapp/buildapp/test_bridge_http_proofs.py) | 10/10 |
| Registration authority, predecessor epoch, owner/alpha state and paired-key fingerprint | `test_discovery_routes_require_membership_and_json_and_bound_body` refuses a forged account field. Signed allocation tests cover replay, capacity and rollback. `test_registration_confirmation_is_identical_and_cannot_overwrite_disable` and `test_changed_paired_identity_key_invalidates_old_endpoint` cover predecessor epochs and paired-key changes. [Controller](../../../skriftapp/buildapp/test_bridge_http_controller.py#L171), [allocation](../../../skriftapp/buildapp/test_bridge_http_allocation.py), [PostgreSQL](../../../skriftapp/buildapp/test_bridge_http_postgres.py), [issuer authorization](../../../skriftapp/buildapp/test_bridge_http_auth.py) | 10/10 |
| Account/client/origin-bound discovery; one-use challenge and replay guards | `test_forwarded_proof_cross_account_and_replays_are_refused`, `test_discovery_completion_refuses_a_different_live_browser_binding`, `test_replay_budget_refuses_instead_of_evicting_live_guards`. `test_competing_connections_cannot_mint_two_families` checks a concurrent challenge spend. [Issuer authorization](../../../skriftapp/buildapp/test_bridge_http_auth.py), [concurrent completion](../../../skriftapp/buildapp/test_bridge_http_races.py), [mounted discovery](../../../bridge/src/http/runtime/tests/discovery.rs) | 10/10 |
| Target-device and scope-bound grants; stable operation owner | `test_other_owned_device_cannot_introspect_target_token`, Rust `every_target_binding_and_unknown_scope_is_rejected`, `rotation_preserves_principal_and_binding_but_closing_never_revives`. [Issuer authorization](../../../skriftapp/buildapp/test_bridge_http_auth.py), [bridge verifier](../../../bridge/src/http/auth/tests.rs), [mounted TLS renewal](../../../bridge/src/http/runtime/tests/subscriptions/verified_renewal.rs) | 10/10 |
| Revocation, logout and account suspension | `test_browser_logout_invalidates_issued_token_and_family` and `test_logged_out_binding_cannot_start_fresh_discovery` cover logout. Both `test_issued_token_and_family_refused_after_authority_change` cases prove a still-unexpired token becomes unusable for introspection and its family cannot renew after account suspension or membership revoke. [Issuer authorization](../../../skriftapp/buildapp/test_bridge_http_auth.py), [login session](../../../skriftapp/buildapp/test_bridge_http_login_session.py) | 10/10 |
| Exact desktop parent issuance and hard expiry caps | `test_two_same_account_desktop_issuances_isolate_logout_and_rotation`, `test_desktop_near_expiry_parent_has_no_authorization_grace`, `test_desktop_parent_expiry_and_revocation_cap_the_family`; Rust delayed-expiry/freshness tests. [Issuer authorization](../../../skriftapp/buildapp/test_bridge_http_auth.py), [bridge verifier](../../../bridge/src/http/auth/tests.rs) | 10/10 |
| A routine desktop token refresh moves one family, and no ending can lose to it | Both tokens must be live desktop tokens of the caller's account, neither logged out, and the new one must expire later: `test_a_move_is_refused_once_either_token_has_ended`, `test_tokens_only_move_forward`, `test_a_move_names_one_exact_family_of_that_token_account_and_device`, `test_a_browser_caller_cannot_use_a_desktop_token`, `test_no_answer_or_log_line_contains_a_token`. PostgreSQL runs each ending against the move in both orders: `test_postgres_nothing_survives_an_ending_that_races_a_token_move`. A lost delete followed by a late move still ends at sign-out: `test_a_lost_delete_then_a_late_move_still_ends_at_sign_out`. The app logs out every held token, or closes and deletes with both after a failed move. [Move](../../../skriftapp/buildapp/test_bridge_http_token_renewal.py), [races](../../../skriftapp/buildapp/test_bridge_http_postgres.py), [app renewal](../../../desktop/test/bridge-http-renewal.test.mjs), [held tokens](../../../desktop/test/access-tokens.test.mjs) | 10/10 |
| No credential redirects; bounded network/cache/queue and irreversible closure | Rust redirect-trap, response-size, eight-network-call, cancelled-caller queue, local-disable-after-cache-eviction and delayed-mint tests; cache inspection retains only digests. [Bridge verifier](../../../bridge/src/http/auth/tests.rs), [stream bounds](../../../bridge/src/http/runtime/tests/subscriptions/stream_bounds.rs) | 10/10 |
| Private bounded per-account document policy with one enforced CSP | `test_real_skrift_assembly_has_one_account_csp_keeps_nonce_and_nonapp_defaults`, desktop verified-token policy and stale/reassigned origin tests in `test_bridge_http_policy.py`. [Issuer document policy](../../../skriftapp/buildapp/test_bridge_http_policy.py) | 10/10 |
| Schema constraints and isolated migration | `test_migration_adds_constraints_indexes_and_preserves_legacy_approval` executes upgrade and downgrade over legacy schema and checks data, constraints and indexes. [Migration test](../../../skriftapp/buildapp/test_bridge_http_migration.py) | 10/10 |

The issuer verifies discovery proof without fetching the submitted URL. Account
cookies and OAuth stay at the configured issuer. Direct discovery signs
captured endpoint configuration. Successful issuer verification mints a
device-bound bearer. Application errors use fixed messages for failures
involving proofs, tokens, signing keys and upstream responses. The narrow
Semgrep suppression covers using an untrusted issuer identifier to look up
the paired verification key, followed by mandatory signature and claims
verification. [Mounted discovery](../../../bridge/src/http/runtime/tests/discovery.rs),
[issuer discovery and authorization](../../../skriftapp/buildapp/bridge_http_auth.py),
[issuer proof verification](../../../skriftapp/buildapp/bridge_http_proofs.py)

## Mounted integration evidence

### Hosted and personal ingress

Each device has one current HTTP endpoint.
A configured personal origin takes precedence. The issuer requires a matching
current assignment and validates its generation for hosted registrations.
Changing to personal or losing the hosted assignment fences the obsolete
hosted endpoint. Cloudflare terminates hosted TLS and can read ordinary HTTP
traffic. Application sealing still applies to the secret value fields
covered by the secret wire contract. [Hosted claim and withdrawal tests](../../../skriftapp/buildapp/test_hosted_tunnel_claim.py),
[personal origin precedence](../../../bridge/src/http/settings.rs),
[secret wire](../../../docs/secret-wire.md)

### Renewal and revocation

Opening PATCH revalidates the exact binding. A successful
renewal preserves the opening and live SSE stream. Verified revocation of
the token backing the opening ends that authority. During an issuer outage,
a timely PATCH can continue only that live Opening with the same credential.
See [issuer outage controls](<../Connection Outages Security Checklist.md>).
A bridge bearer lasts at most five minutes and is capped by its desktop OAuth
parent when applicable. Cached authority expires by token expiry or 30
seconds after verification began, whichever comes first. The Opening can
survive bearer expiry while checks cannot reach the issuer. A remote sign-out
may therefore take effect only when the issuer answers. After a routine
desktop refresh moves a family to the new access token, revoking the replaced
token alone no longer ends it. Revoking or logging out the new token does. The 25 ms idle
and stalled output checks measure local authority invalidation. [Mounted TLS renewal](../../../bridge/src/http/runtime/tests/subscriptions/verified_renewal.rs),
[bridge verifier](../../../bridge/src/http/auth/tests.rs),
[local revocation tests](../../../bridge/src/http/runtime/tests/subscriptions/cross_transport/),
[issuer authorization](../../../skriftapp/buildapp/test_bridge_http_auth.py)

### Bounded output and client refusals

The SSE pool is 32 MiB with up to eight
streams per family. Each stream queues at most 1 MiB and 128 events. A stalled
socket write cuts after 10 s and healthy heartbeats run every 15 s. The
in-process #977 run held four WebRTC carriers and 32 SSE streams, completed
32 calls on each transport, and joined all stream tasks within the 5 s drain
bound. A separate browser and desktop qualification run observed 401 after
revocation and 429 on a ninth family stream. Current tests use the production
288 MiB RPC pool independently of the SSE pool. [Adapter limits](../../../bridge/src/http/limits.rs),
[SSE queue](../../../bridge/src/http/sse.rs),
[SSE stream](../../../bridge/src/http/sse_stream.rs),
[listener](../../../bridge/src/http/listener.rs),
[cross-transport tests](../../../bridge/src/http/runtime/tests/subscriptions/cross_transport/),
[#977 qualification](../../../scripts/bridge-http-qualification/CROSS_TRANSPORT.md)

### Task secrets and settings

The explicit resource catalogue and shared
execution still govern access. The task-secret detail POST keeps attachment
metadata behind the typed authorization path. Secret inventory and edit
resources require the advertised feature and current authority. Receipt
recovery on HTTP requires write scope. Project and environment Settings
deletion use explicit resources. Secret value release stays on the private
session socket. [HTTP coverage pins](../../../scripts/http-resource-coverage.test.mjs),
[task secret guards](../../../bridge/src/http/runtime/tests/task_secret_guard/),
[management admission](../../../bridge/src/http/runtime/tests/secret_edit/),
[private release protocol](../../../docs/device-secret-release.md)

## REST admission and discovery hardening (#993)

The affected controls retain the **100/100** offline checklist score.

| Re-scored control | Score | Targeted witness |
| --- | ---: | --- |
| Exact HTTPS origin | 10/10 | Configured HTTPS origins normalize before policy matching. Ordinary requests and CORS preflights use the exact serialized origin. Invalid configuration and inbound Origin aliases are refused. |
| Account/client/origin-bound discovery and replay guards | 10/10 | Invalid requests and replays leave the signing allowance available. Four signing attempts per rolling minute apply to each source, IPv6 /48, and wide prefix. The 128 signing slots represent IPv6 /32 or IPv4 /24 prefixes. One /48 occupies one slot even when it rotates /64s across windows. A fresh wide prefix can sign with a free slot. The combined shares can spend at most 512 of the 600 device attempts, and replay guards survive across budget windows. |
| Bounded network/cache/queue and irreversible closure | 10/10 | Auth and mounted TLS tests cover connector client attribution, direct socket attribution, hierarchical source quotas, fresh verification after an established credential's evidence expires, and two in-flight renewal attempts per Opening including detached lookup jobs. A repeated SSE GET leaves its original stream running. HEAD leaves the unused handle available to GET. |

The dedicated hosted loopback listener accepts one valid
`CF-Connecting-IP` for source-rate accounting. A missing, duplicated or
invalid value uses the socket peer. The direct listener uses the socket peer.
The regressions use isolated TLS and issuer fixtures.

## Saved address recovery — #1162

The address setting survives grant retirement. Hosted renewal still checks the
exact original family, epoch, account and client binding. Automatic discovery
uses the same one-use origin challenge and signed proof as Add by URL, with a
paired device ID captured before completion. A valid proof from another device
cannot mint a family for that saved setting. The browser and desktop also check
the saved fingerprint when supplied, and keep the previous address on failure.
The issuer can fill a legacy desktop setting's missing fingerprint only if the
saved device, address and transport choice still match. Device retirement
removes the stored setting.
Logout still tombstones the client. Expired OAuth parents and revoked families
still cannot renew, and fresh discovery requires current signed-in authority.

A managed restart closes all live sessions and outputs locally before preserving
the endpoint record for the exact marked invocation, with a one-minute marker
lifetime. Startup still registers
and durably acknowledges its policy. Policy change, explicit disable and an
ordinary stop retain hosted revocation. The exact-origin, no-store document CSP
continues to scope browser proof and application traffic. Admission of a saved
origin does not bypass certificate validation, CORS, or browser local-network
permission. The permission action carries neither a bearer nor a proof.

Recovery allocation reuses an unspent client-, device- and origin-bound
challenge without extending its expiry. A changed address retires that
client's previous challenge. Per-device recovery budgets leave the interactive
Add by URL budget intact during outages. Proof verification, one-use spend
and replay checks apply to every completion, including shared-tab reuse.

Regression witnesses include `test_saved_address_discovery_refuses_another_owned_bridge`,
`test_routes_discover_renew_revoke_and_never_accept_client_authority`,
`test_hosted_cookie_reissue_keeps_family_until_sign_in_expires`, browser saved
recovery and permission tests, the native saved-device test, and the bridge
restart-intent and endpoint-epoch harnesses. The ten controls retain their
100/100 design score.

Gitleaks initially identified the three public fixed-key JWS vectors as JWTs.
The coordinator reviewed the fixture and authorized only their exact historical
commit/file/rule/line fingerprints in `.gitleaksignore`; the JWT rule remains
enabled. The final committed-range scan records its exit in the task report.

Correction qualifications: #922 allocation proofs spend JTI and allocate nonce
under one device lock/transaction, retain replay guards through exp+5, and have
no unsigned compatibility path. All old allocator workers must drain before
protection is claimed; legacy recovery is at most 60 seconds after the last unsigned
allocation. #923 forbids committing borrowed auth sessions: caller commit owns
new passkey account/enrollment/client atomicity. Post-commit failures may leave
an account/unused identity row but issue no authenticated cookie. Transaction
fixtures represent post-verification passkey output, not external credential
verification. Raw PostgreSQL author logs preserve distinct physical connection
PIDs and actual lock relationships.

Final correction author gates: 1,169 hosted tests passed, ten baseline skips;
all twelve PostgreSQL cases executed. The 37 focused login ownership/guard
cases and 37 Rust harness cases passed. Ruff, clippy/fmt and Semgrep passed.
The #910 author report binds these historical exits and the committed-range
Gitleaks result to its immutable candidate head.
