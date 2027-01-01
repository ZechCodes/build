# Hosted bridge HTTP dependency and interface review — #910

Reviewed 2026-10-29 against frozen base
`fd2341443e0ffb88cdad7e4c9bb73ff53eb16269`. This records the hosted dependency
selection and actual HTTP authority boundary; deployment remains outside this task.

## Dependencies

* **PyJWT 2.15.1**, MIT, new exact direct dependency. PyPI uploaded the wheel on
  2026-09-28 (lock records its SHA-256), satisfying the existing seven-day cooldown.
  No new dependency is introduced by the wheel; EdDSA uses the already locked
  `cryptography` backend. We do not install a JOSE network/JWK client or implement
  signature framing. [Upstream changelog](https://pyjwt.readthedocs.io/en/stable/changelog.html)
  and [maintainer advisories](https://github.com/jpadilla/pyjwt/security/advisories)
  were inspected. The September recursion/OKP/JWK/options regressions are addressed
  by 2.15.x; 2.15.1 additionally corrects padding compatibility. This adapter uses
  a stored raw Ed25519 public key, never JWK URLs or embedded keys, restricts the
  whole protected header to `alg=EdDSA` and the expected type, supplies a new options
  dictionary, bounds input before decoding, and independently validates integer
  times against one request timestamp. Actual Rust `jsonwebtoken` signatures are
  checked by the hosted validator in `test_bridge_http_proofs.py`.
* **idna 3.18**, BSD-3-Clause, now an exact direct dependency because the adapter
  imports it. The version and artifacts already existed in the reviewed lock;
  promoting it adds no packages or artifact changes. The standard library's IDNA
  2003 processing incorrectly maps `faß.de` to `fass.de`; UTS46 with STD3 processing
  agrees with the Rust URL origin contract (`xn--fa-hia.de`). IP encodings that
  become numeric only after Unicode mapping are rejected. [Maintainer usage and
  license metadata](https://pypi.org/project/idna/3.18/) and
  [maintainer advisories](https://github.com/kjd/idna/security/advisories) were
  inspected. No DNS lookup is involved.

The lock changes only add PyJWT artifacts and the two direct requirements.
Existing provider and TLS dependencies remain locked. This review does not claim
that a package can have no undiscovered vulnerability.

## Hosted interface

All absolute audiences derive from the configured approving origin, never a request
Host or a proof's key/URL. The compact-JWS types use paired-device Ed25519
keys, `iss=sub=device UUID`, a scalar exact audience, integer `iat/exp`, positive
lifetime at most 30 seconds, at most five seconds skew and a 16–128 character jti.
Registration allocation, final registration, discovery and introspection types are disjoint.

* `POST /api/devices/{id}/http-endpoint/challenge`, JSON `{proof}`, requires
  fixed `build-http-registration-challenge+jwt` with this exact route audience.
  Proof/JTI spend, capacity check and nonce creation share one locked transaction.
  It returns `{challenge_id, nonce, expires_at, http_options: true}` (Unix seconds, 60 seconds).
  Unsigned callers allocate no state; no old-client fallback exists.
* `POST /api/devices/{id}/http-endpoint`, `{proof}`, accepts signed registration
  claims `challenge_id, nonce, origin, endpoint_epoch, previous_endpoint_epoch,
  enabled`. Its type is `build-http-registration+jwt`, audience is this exact
  endpoint. The predecessor epoch must match; state changes require a new epoch.
* `POST /api/bridge-discovery/challenges`, guarded `{origin}`, returns
  `{challenge_id, nonce, origin, expires_at, issuer, account_id, resume_url}`.
  Resume route is `/app/?bridge_discovery={id}`. Guarded GET of the challenge path
  returns the same data to the initiating client while pending. Maximum eight live
  challenges per account; account/session IDs cannot be supplied as authority.
* `POST /api/bridge-discovery/complete`, guarded `{challenge_id, proof}`, validates
  type `build-http-discovery+jwt`, audience this exact completion URL, and signed
  `issuer, origin, endpoint_epoch, challenge_id, nonce` against current registration
  and the authenticated account/client. It returns the initial credential response.
* `POST /api/devices/{id}/http-credentials`, guarded `{family_id, endpoint_epoch}`,
  returns a new access token in the same live family after all ownership checks.
  DELETE of `/api/devices/{id}/http-credentials/{family_id}` revokes that binding.
* `POST /api/bridge-http/introspect`, `{token, client_assertion}`, requires type
  `build-http-introspection+jwt`, audience this exact URL, and signed `token_hash`
  (SHA-256 hex). Return `{active:false}` for an unknown, wrong-purpose/target,
  expired/revoked token. Active response includes `issuer, account_id, device_id,
  family_id, origin, endpoint_epoch, authorization_epoch, scope, exp, token_id`.
  A failed assertion is 401. The bridge's verifier applies its independent
  request-start-plus-30-second hard deadline; hosted service does not cache authority.

Credential responses contain `issuer, account_id, device_id, origin,
endpoint_epoch, family_id, access_token, expires_at, scope, name, fingerprint`.
Times are Unix seconds. Scope is the OAuth space-delimited string
`bridge:read bridge:write`; event subscriptions require read authority. Tokens use
32 random bytes and a separate `bhttp_` prefix, are stored only by SHA-256 hash,
and expire in five minutes at most. Every credential response is no-store.

## Several HTTPS addresses

`GET /api/devices` preserves the singular `transport` projection for older clients.
Each approved device also includes `pairing_generation` and `http_endpoints`.
The generation covers the owner, device, creation time, authorization epoch and
paired keys. A removed and recreated pairing gets a different generation even
when the same keys are used and the epoch starts over. Each active descriptor
contains `option_id`, canonical `origin`, `endpoint_epoch`, `termination`,
`enabled` and `assignment_revision`. Only the legacy slot may be hosted.
Missing declarations mean unknown termination. Automatic may consider only
an explicit direct declaration bound to the current pairing, origin and epoch.
Disabled options keep their predecessor for recovery and disappear from discovery.

New listeners require `http_options: true` on the registration challenge and use
`build-http-option-registration+jwt` at the same registration audience. The
signed claims and acknowledgement include a canonical UUID `option_id`. The
distinct type prevents an older worker from treating a named registration as
a legacy replacement during a rolling upgrade. A signed `termination` declaration
of `direct` or `unknown` applies to a personal listener. Changing it requires a
new endpoint epoch. All registrations take the device lock before checking the
predecessor, uniqueness of active origins and the 16 active named option limit.

For a selected address, POST `{origin, option_id, endpoint_epoch, pairing_generation}`
to `/api/devices/{id}/http-discovery`. The challenge echoes the selection and
binds it through completion. Each selection has its own eight outstanding
challenges per pairing, independent of Add by URL. Pending recovery can add one
exact origin to the document's normal 16. Legacy requests without a selector
work only with the original slot. Its selector is `legacy`. Bridge proofs omit
`option_id` there. Named discovery and introspection proofs include the option
UUID. Credential responses, renewal requests and active introspections include
that UUID too. A family is valid only for its issuing option and current epoch.
Only the affected option's families and pending selections end on rotation.
Loss of shared authority still ends all of them.

Migration `b14ffd35377c` leaves the single legacy row in `bridge_http_endpoints`
and adds `bridge_http_options`. Older workers still read at most one row per
device. Named families store a separate issuer namespace so an older worker
cannot renew or introspect them as legacy grants. On the wire the issuer is
always the approving origin. A schema downgrade discards named options and
their grants and pending challenges while preserving the legacy slot.

## Issuing client and logout boundary

Browser families bind to an unpredictable per-login identity persisted through
the supported authentication-completion hook before the first authenticated
cookie. The #923 ownership profile pins Skrift 0.2.0a10/Litestar 2.24.0/Advanced
Alchemy 1.11.0: primary passkey completions add/flush through the same request
session and leave its commit to Skrift; the four known post-commit completions
use an owned private identity transaction. Unknown or mismatched contexts fail
closed. A configured inner-session response guard clears authentication before
error cookie serialization and on escaping exceptions/cancellation, including
later hooks and caller commit failures. Ordinary requests never mint a missing
identity; legacy cookies must
reauthenticate before using bridge HTTP. Issuance and introspection require the
existing active server identity, scoped to its authenticated account. Successful framework CSRF-protected
logout revokes that binding's families and pending challenges. A durable logout
tombstone prevents captured pre-logout cookie bindings from reminting HTTP authority.

Skrift's existing access JWT omits its refresh-family identity. Desktop families
therefore bind conservatively to the exact **verified access jti and immutable exp**
plus account/client identity. Family and child token expiry never exceeds that
parent exp. Introspection/renewal also check Skrift's access-jti revocation table.
A different OAuth access jti requires fresh discovery. There is no claim of stable
installation identity or refresh-spanning family continuity. Authenticated
`POST /api/bridge-http/logout` with JSON `{}` revokes the exact current parent
binding; individual DELETE supports explicit family cleanup before token rotation.
An offline logout cannot deliver a hosted revocation event: tokens expire within
five minutes and the bridge's thirty-second grant deadline remains independently
capped by token expiry. The client must clear local credentials and handles.

Device revocation increments its authorization epoch and revokes registration and
families in one transaction. All grants recheck current approval, owner, active
account, alpha membership, origin, endpoint epoch, authorization epoch and family
state. Unique `(device,jti)` records and conditional challenge updates prevent
replay across workers. Per-device live replay records cap at 1,024; exhaustion
refuses work instead of evicting live guards. Expired replay/token/challenge rows
are pruned during their respective transactions.

App HTML receives one enforced CSP assembled inside the pinned framework security
middleware. The fixed policy remains, with at most sixteen current owned endpoint
origins and the initiating client's one live pending candidate. Other accounts,
expired/consumed challenges and disabled/revoked registrations cannot extend the
next document policy. Existing loaded documents retain their reachability policy;
server authorization, expiry and client handle closure enforce revocation. No
hosted arbitrary URL fetch, DNS probe, redirect-following credential client, or
global `https:` connect permission is added.

## Evidence and limitations

Meaningful red runs observed the missing service/controller/migration, missing
logout tombstone, uncapped desktop parent token expiry, wrong IDNA processing,
suspended-account admission and Unicode IP alias acceptance. Targeted tests then
passed for those behaviors, independent-connection replay races, forwarder and
cross-account rejection, wrong-device introspection, replay-budget refusal,
endpoint changes, actual framework logout and CSP cookie/nonce ordering. The
migration is executed against legacy SQLite rows and reversed; metadata/index/FK
parity is checked. A real PostgreSQL deployment and cross-slice live HTTPS/browser
qualification remain coordinator integration work; these tests do not certify a
public rollout or completion of the entire dual-transport security matrix.

Final hosted evidence: full `nice -n 10 uv run --frozen python -m pytest buildapp
-q --disable-warnings` exited 0 with 1,090 passed / 10 skipped. The skips were
nine pre-existing disposable PostgreSQL proofs (one migration/bootstrap test,
four column-privilege cases and four schema-create cases) and one generated
landing asset check. No bridge HTTP test was skipped. After the final parent-expiry,
identity-fingerprint and unpadded-key changes, the six bridge HTTP test modules
passed 62 tests with exit 0; Ruff's complete hosted gate exited 0.

The first Semgrep run reported three unverified-decode findings. Negative fixture
construction now begins from verified fixture claims. The sole production
unverified decode has one exact-rule suppression with a local rationale: its
untrusted issuer selects a database-pinned key and cannot authorize, consume a
challenge or mutate state; the separate verifier enforces the signature and
complete profile before authority is considered. Wrong-key/type/audience tests
exercise that boundary. The final eleven-file Semgrep run exited 0 with zero
findings; no global rule was disabled. The policy slice separately scanned its
four Python files with zero findings.

Registration persists the SHA-256 identity fingerprint as well as owner/epoch.
Every credential verification compares it to the current paired key. Changing the
paired identity invalidates the old registration and requires a fresh endpoint
epoch to register again; previous grants remain revoked. Paired public keys accept
both existing standard-base64 encodings, with or without trailing padding, under
strict alphabet validation. A Rust-signed proof verifies against the real bridge's
unpadded persisted key representation.

## Rust feature graph correction

Pinned `aws-lc-rs =1.17.0` reuses the version but not the baseline feature graph.
`cargo metadata --locked` resolves baseline `aws-lc-sys, prebuilt-nasm`; the HTTP
JOSE harness resolves `alloc, aws-lc-sys, default, prebuilt-nasm, ring-io,
ring-sig-verify`. `jsonwebtoken =10.3.0` enables those defaults and introduces
ISC-licensed `untrusted =0.7.1` alongside baseline `untrusted =0.9.0`. This is a
real transitive-package/feature delta, not a no-dependency-change claim. The
provider remains one aws-lc version, but the actual expanded graph requires
independent implementation review and #911's consolidated lock evidence. See
[upstream aws-lc feature descriptions](https://github.com/aws/aws-lc-rs/blob/main/aws-lc-rs/README.md).

#922 further requires every old unsigned allocator worker to leave service before
protection is claimed. The at-most-60-second legacy capacity recovery is measured
from the last old-worker allocation. No deployment is part of this task.
