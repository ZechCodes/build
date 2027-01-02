# Build web app (Skrift)

A minimal [Skrift](https://github.com/ZechCodes/skrift) app that provides **auth**,
the device registry/pairing api, gateway-token minting, and serves the Build SPA.
After login you write a goal → a planning agent writes a plan → you approve → a
coding agent implements it → you watch the git diff appear live.

Manage coding agents on your machines with git-native review. The SPA connects
to the bridge over WebRTC or verified HTTPS. The relay's `/ws/client` carries
WebRTC signaling.

- WebRTC encrypts traffic end to end between your app and bridge, including through TURN.
- For personal HTTPS, who can read traffic depends on where your TLS or private tunnel ends.
- Hosted HTTPS passes through Cloudflare. Cloudflare tunnels encrypt traffic in transit, but TLS terminates at Cloudflare's edge, not at your Build bridge. This option is planned.

- `app.dev.yaml` — controllers (BuildController + devices api + Skrift auth/admin),
  sqlite, dummy auth, and a dev-relaxed CSP.
- `buildapp/controllers.py` — `BuildController` at `/app`: requires a Skrift session
  (else redirects to `/auth/login`), then serves the built SPA (`buildapp/static/`).
- `buildapp/devices_controller.py` — device register/lookup/approve/list/revoke,
  `POST /api/gateway-token`, and the relay-facing `/internal/*` endpoints.
- The SPA source lives in `../spa/` (Vite, vanilla ES modules, zero CDN). Build it
  with `cd ../spa && npm install && npm run build` → emits `buildapp/static/`.

## Run

```bash
# 0. Build the SPA bundle (one time, and after SPA changes):
build_channel="$(SKRIFT_ENV=dev uv run --frozen python -B -m buildapp.build_channel)" &&
  ( cd ../spa && npm install && VITE_BUILD_CHANNEL="$build_channel" npm run build )

# 1. Secret + first-run setup (one time):
echo "SECRET_KEY=$(python3 -c 'import secrets;print(secrets.token_urlsafe(32))')" > .env
SKRIFT_ENV=dev uv run --project /path/to/Skrift skrift db upgrade head   # migrations → ./app.db
sqlite3 ./app.db "INSERT INTO settings (id,key,value,created_at,updated_at) \
  VALUES (randomblob(16),'setup_completed_at','done',datetime('now'),datetime('now'));"

# 2. Serve the api + SPA
SKRIFT_ENV=dev uv run --project /path/to/Skrift skrift serve --port 8090   # :8090

# 3. Relay + bridge (separate shells)
RELAY_PORT=18090 RELAY_API_URL=http://127.0.0.1:8090 ../bridge/target/debug/relay
BRIDGE_API_URL=http://127.0.0.1:8090 BRIDGE_WEB_URL=http://127.0.0.1:8090 \
  BRIDGE_RELAY_URL=ws://127.0.0.1:18090 BRIDGE_IDENTITY_FILE=/tmp/bld/id.json \
  BRIDGE_REPO=/tmp/bld/repo BRIDGE_WORKTREES=/tmp/bld/wt \
  ../bridge/target/debug/build-bridge serve
```

Build is **invite-only**: `/app/`, the whole browser API (device approval included)
and `/app/downloads` all require a redeemed invite, and everyone else gets a 403
"invite only" page. Give yourself one before step 2 by seeding a local `open_link` invite:

```bash
sqlite3 ./app.db "INSERT INTO invites (id,token_hash,email,kind,invited_by,expires_at,\
  redeemed_by,redeemed_at,revoked_at,created_at,updated_at) VALUES (randomblob(16),\
  '$(printf %s DEV-INVITE | shasum -a 256 | cut -d" " -f1)','','open_link',NULL,\
  datetime('now','+14 days'),NULL,NULL,NULL,datetime('now'),datetime('now'));"
```

Open <http://localhost:8090/app/> → log in with **Dummy Login (Dev)** (any email) →
open <http://localhost:8090/invite/DEV-INVITE> with that account to redeem it →
pair the bridge with the pairing code it printed → write a goal → review the plan →
approve → watch the diff.

(The compose dev stack does this for you: `deploy/app-dev-entrypoint.sh` seeds one
unused email-bound invite for `qa@localhost` with the raw token in `BUILD_DEV_INVITE_TOKEN`,
default `COMPOSE-INVITE`, and `web/pair.mjs` redeems it before it pairs.)

The WebRTC QA harness lives in `../web/` alongside the Playwright app-flow test.

- `API_URL=http://127.0.0.1:8090 RELAY_URL=ws://127.0.0.1:18090 node e2e.mjs` — WebRTC encrypted round-trip
- `… node qa.mjs` — 16-check task-lifecycle suite (bridge needs `BRIDGE_QA_AGENT=1`)
- `APP=http://localhost:8090 node skrift-flow.mjs` — Playwright: login → goal →
  plan → approve → live diff, screenshots to /tmp/build-app-*.png
- Multi-device: set `PREFER_DEVICE_ID=<device uuid>` to pin the device under test,
  `QA_EMAIL=<email>` to log in as the device's owner.

## Production

`app.yaml` is the real production config (loaded when `SKRIFT_ENV` is unset or
`production`): passkey-only auth pinned to `https://getbuild.ing` (dummy auth is
dev-only; Skrift hard-blocks it in production), rate limiting on, env-driven
Postgres (`$DATABASE_URL`), and a CSP that allows the WebRTC relay at
`wss://relay.getbuild.ing` and exact HTTPS/WSS authorities for eligible bridge
endpoints and the active discovery candidate. Dummy auth, the relaxed CSP, and
the `/internal/*` localhost fallback live only in `app.dev.yaml`.

The SPA bundle is served from the same origin. The container build reads
`build_channel` from its selected app YAML and passes it to Vite. Only
`build_channel: prod` enables public installers and release downloads. When
building the bundle for production outside the container, read the channel as in
the local example using `SKRIFT_ENV=production` and set
`VITE_RELAY_URL=wss://relay.getbuild.ing`.

Container (migrates then serves — `skrift db upgrade heads` runs framework +
app migrations against `$DATABASE_URL` on every start; production sets
`BUILD_MIGRATE_ON_START=0` and migrates in a Job instead, see
`deploy/k8s/migrate.yaml`):

```bash
podman build -t build-app -f skriftapp/Containerfile .   # from the repo root
podman run -e SECRET_KEY=... -e INTERNAL_API_SECRET=... \
  -e DATABASE_URL=postgresql+asyncpg://user:pass@host:5432/db \
  -p 8080:8080 build-app
```

Required env: `SECRET_KEY`, `DATABASE_URL`, `INTERNAL_API_SECRET` — the shared
secret the relay must present as `X-Internal-Secret` on `/internal/*` (see
`buildapp/internal_auth.py`) — plus the four outbound-email variables:
`SMTP_USERNAME` (the FastMail login address), `SMTP_PASSWORD` (a FastMail
app password), `SMTP_FROM_ADDRESS` (the address mail is sent from, e.g.
`Build <hello@getbuild.ing>`), and `WAITLIST_NOTIFY_ADDRESS` (where a new-signup
notification goes; empty disables it). `app.yaml` interpolates the three `SMTP_*`
variables and the app refuses to boot without them.

`SECRET_KEY` also wraps the webhook fingerprint key, which the app makes on
first use and keeps in its database (`buildapp/webhook_fingerprint_key.py`).
Changing `SECRET_KEY` without the steps in "Rotating SECRET_KEY"
(`deploy/k8s/dev/README.md`) closes webhook intake with 503 until the previous
secret is supplied as `WEBHOOK_ROTATION_SECRET_KEY`; it never replaces the key.
`WEBHOOK_ROTATION_SECRET_KEY` is optional and set only during a rotation.
`WEBHOOK_FINGERPRINT_KEY_FILE` is optional: a key file from an earlier
deployment is imported unchanged when no key is stored yet. Rotating
`SECRET_KEY` does not change the fingerprint key or revoke access to it.

`BUILD_RTC_BOOTSTRAP` controls the legacy WebRTC bootstrap exception for accounts with
tunnel access. It defaults to `on` when unset. Every explicit value except
the case-sensitive `on` disables the exception, including an empty value.
On [compatible pairings](#independent-grants-rollout), the independent
WebRTC grant replaces this exception for new clients.

Optional: `GITHUB_RELEASES_TOKEN` — a fine-grained GitHub PAT with `Contents:
read` on `ZechCodes/build`, the one repository everything ships from
(`buildapp/releases.py` names it; no template, script or SPA file carries a
download URL). Present, the api streams release assets out of the GitHub REST
API, which is what a private repository needs; absent, the same routes `302` to
the public asset URLs. That decision is made once, in
`release_assets.asset_source`, and nothing else reads the variable — so removing
the secret at launch is the whole change.

### Invite-only alpha controls

All controls default off. Leave them off until dev shows real tagged accounts
and the usage report has been compared with Cloudflare totals. Keep the same
settings on all issuer replicas. A plan override changes the allowance only.
Existing membership, device, RTC and tunnel access checks still apply.

| Setting | Effect |
| --- | --- |
| `TURN_PREVIEW_LIMITS=1` | Require tagged logins for redeemed invites on the alpha plan. The default is 10,000,000,000 estimated egress bytes per UTC month across all devices. Warn at 80%. Allow up to 30 new login reservations per account per minute, including renewals. |
| `TURN_GLOBAL_LIMIT_BYTES` | Optional decimal byte ceiling per UTC month across this environment’s metered keys. Warn in issuer logs at 80%. Zero or malformed nonempty values stop issuance. |
| `TURN_GLOBAL_STOP=1` | Stop new TURN logins and queue existing ones for revocation, even if the usage feed has no data. |
| `BUILD_TUNNEL_LIMITS=1` | Require an explicit setup request. Each invited alpha account can hold three assignments by default, one per device. Pending and retiring assignments count until removed. Existing assignments survive allowance reductions. |

Only tagged bytes count toward an individual allowance. The aggregate guard
uses the larger of provider totals and summed detail including unknown and
untagged traffic. Missing intervals can undercount both, and other services
can share the provider bill. Use the manual stop for urgent intervention.
Check the provider independently. Reporting and revocation delays allow
overshoot. The worker rechecks active accounts without waiting for a login.

Count completed five-minute intervals from UTC month start. Once tagged
bytes reach the allowance, refuse new logins and queue active ones even
when intervals are missing or stale. Below the limit, warn after 15 minutes
of stale coverage. Measure from the last covered interval end on the current
key. Until its first successful poll after rotation, use the latest coverage
of any key in the same environment, or UTC month start if none exists. Pause issuance after one hour at or above 80%,
otherwise after 24 hours. Refreshing the feed resumes eligible mints.
A pause also affects renewals, so live relayed sessions may end within ten
minutes. A refusal returns STUN with a reason and reset or retry time.
Personal routes and direct WebRTC remain subject to their existing grants.

For tunnels, enable the worker switch first and drain old workers before
enabling the issuer switch. Match `HOSTED_TUNNEL_ZONE_NAME`, host prefix,
account ID and wrapping key across both. Keep the Cloudflare write token
on the worker alone. The issuer commits a pending assignment before the
worker checks provider capacity and provisions it. The existing production
capacity of 10 covers only three full allowances. Obtain approval for more
capacity before inviting people with tunnels.

To roll back, clear TURN controls to restore ordinary issuance. Already
queued revocations still run. To pause reservations, follow the steps below.
Clearing `BUILD_TUNNEL_LIMITS` removes the allowance check and restores
automatic provisioning only for eligible legacy pairings.

### Independent grants rollout

1. Apply migration `ce359d17a944` once. Leave the database expanded on
   application rollback. The prior image can read and write its columns
   with `BUILD_MIGRATE_ON_START=0`. Do not run an older migrator against
   a newer head. The downgrade refuses unrepresentable policy, migrated
   pairings and assignments that would be lost.
2. Upgrade and drain old tunnel workers, then roll the issuer and SPA.
   Keep `BUILD_INVITE_TUNNELS` unset. Existing bridges retain bootstrap
   and their current tunnel behavior.
3. Roll the relay before using independent withdrawals. Both versions check
   the same permission at device admission and every minute. The previous
   version allows two existing sockets to open sessions until that check.
   The upgraded relay shares a check across concurrent openings to one
   device connection. After 30 ms it uses the socket's last authorization.
   A denial within the five-second lookup closes that connection and its
   sessions. An outage leaves established sockets intact.
4. Before upgrading bridges, drain old issuers and verify the issuer's
   `HOSTED_TUNNEL_ZONE_NAME`, host prefix, account ID and wrapping key
   match the worker. Only the worker needs the provider write token.
   Upgrade a bridge to activate that pairing on its next signed claim.
   Existing tunnels continue. For new ones, open **Devices & keys →
   device → Connection → Set up Build HTTPS tunnel** and separately
   choose the tunnel after reviewing its reader.
5. Only after capacity and release approval, `BUILD_INVITE_TUNNELS=1`
   on the issuer offers new reservations to active redeemed invites
   without an override or prior withdrawal. Every other value leaves this
   default off. Explicit grants and existing access continue. The worker
   recognizes committed reservations independently of that switch.
   Neither allowance enforcement switch changes.

To stop invite expansion, unset `BUILD_INVITE_TUNNELS`. To pause *all*
new explicit reservations, remove only the issuer's
`HOSTED_TUNNEL_ZONE_NAME`. Keep its host prefix, account ID and wrapping
key, and leave the worker running for existing slots, cleanup and revocation.
Reverting a bridge restores the old WebRTC rule on its next signed report.
Roll back only to a grant-aware issuer and worker once using independent
denials or newly granted tunnels. Older binaries cannot enforce those
denials or recognize new-only reservations. Before activation the prior
image can be restored directly with the expanded schema.

### Inbox spaces rollout

Run `skrift db upgrade heads` before serving the spaces API. Migration
`492ab576ea01` follows the independent grants migration `ce359d17a944`.
It adds an empty `space_settings` table while the previous app continues
serving. On application rollback, leave the table in place and keep
`BUILD_MIGRATE_ON_START=0`. The downgrade refuses to drop a populated table.

### Hosted tunnel worker

Run `python -m buildapp.hosted_tunnel_worker` from `skriftapp/` as a separate
process after applying the assignment and signed-mode-report migrations. Worker
replicas use the same issuer database, zone and host prefix. PostgreSQL elects one
worker per zone and prefix for each reconcile pass. The worker listens for
committed changes and also checks every 30 seconds.

| Setting | Value |
| --- | --- |
| `DATABASE_URL` | The issuer's PostgreSQL URL using `postgresql+asyncpg`. |
| `HOSTED_TUNNEL_API_BASE_URL` | Cloudflare v4 API base URL, including `/client/v4`. |
| `HOSTED_TUNNEL_ACCOUNT_ID` | Cloudflare account ID. |
| `HOSTED_TUNNEL_ZONE_ID` | Cloudflare DNS zone ID. |
| `HOSTED_TUNNEL_ZONE_NAME` | DNS zone with a wildcard edge certificate. Dev and prod use `builduser.net`. |
| `HOSTED_TUNNEL_HOST_PREFIX` | Required on worker and issuer. Use `bd` for dev and `b` for prod. The prefix starts with a lowercase ASCII letter and may contain up to seven more lowercase ASCII letters or digits. |
| `HOSTED_TUNNEL_API_TOKEN_FILE` | Mounted provisioner-only token with account Tunnel Write and DNS Edit scoped only to `builduser.net`. |
| `HOSTED_TUNNEL_WRAPPING_KEY_FILE` | Mounted file containing the environment's base64-encoded 32-byte wrapping key. The claim issuer uses the same key. |
| `HOSTED_TUNNEL_CAPACITY` | Maximum number of non-deleted tunnels in the environment's zone and prefix namespace. |
| `HOSTED_TUNNEL_ACCOUNT_LIMIT` | Required ceiling on the complete account inventory, including idle tunnels and other consumers. |
| `HOSTED_TUNNEL_MODE_SOURCE` | The issuer's signed-mode adapter, `buildapp.hosted_tunnel_source:hosted_mode_source`. |

The issuer uses the account ID and wrapping key file for credential issuance.
It verifies the hosted origin against the assignment's canonical hostname.
Both `b-<32 lowercase hex digits>` and `bd-<32 lowercase hex digits>` stay
reserved under every domain, regardless of issuer configuration or assignment
removal. The worker scopes tunnel names and DNS ownership markers by zone and
prefix. Dev and prod use separate credentials and prefixes in the shared
tunnel-only `builduser.net` zone, under its `*.builduser.net` edge certificate.
If a standalone worker created assignments with the earlier zone-only naming,
retire those assignments and confirm cleanup with that worker before switching
to the new namespace.

To replace one assignment, run
`python -m buildapp.hosted_tunnel_worker rotate DEVICE_ID GENERATION` with the
worker's configuration. The command withdraws the matching assignment and queues
reconciliation. The worker confirms DNS and tunnel deletion in order before it
allocates a fresh generation. A pending assignment reports `capacity` when
either limit is reached and `collision` when provider resources have ambiguous
ownership. Both limits are checked against a complete inventory. Leave account
headroom for concurrent creates by independent workers or other consumers.

### Downloads

`GET /app/downloads` (alpha members only) answers the platform table, the
checksums URL and a copyable install one-liner, minting the ten-minute **download
token** the line carries; `POST /app/downloads/token` mints another when a page
has been open too long. The line runs with no browser session, so
`GET /app/downloads/{asset}` accepts that token in `?t=` as well as a session —
and asks the alpha question either way, so a revoked invite closes a live token.
Downloading a tarball spends it; the checksums and the signature do not, because
one install fetches all three. `GET /install.sh` serves the script the image
ships (`COPY scripts/install.sh`) with this deployment's origin and the token
substituted in.

### Email

`SKRIFT_ENV=dev` uses the console backend: outbound mail is logged instead of
sent, so dev needs no credentials at all. To send real mail from a local server,
put `SMTP_USERNAME`, `SMTP_PASSWORD`, `SMTP_FROM_ADDRESS` and
`WAITLIST_NOTIFY_ADDRESS` in `skriftapp/.env` (gitignored) and run:

```bash
SKRIFT_ENV=mail uv run --project /path/to/Skrift skrift serve --port 8090
```

`app.mail.yaml` is the dev config plus the production SMTP block, with the
public base URL pointed at `http://localhost:8090` so unsubscribe links in the
mail land back on the local server that signed them.

FastMail: `smtp.fastmail.com:587` with STARTTLS; the username is the login
address, the password is an app password (not the account password), and the
from address must be an address or alias on that account.

The one-time setup is normally the Skrift web wizard (a fresh deploy serves
`/setup` until completed); the steps above seed it non-interactively.

### Invites

An operator creates invites from **/admin/invites**, behind the `administrator`
permission. There are two explicit kinds, both single-use and valid for 14 days:

- **`email_bound`**: the existing **Send invite** form takes an address and mails a
  link that only that address can redeem. Existing rows and API requests that omit
  `kind` keep this behavior.
- **`open_link`**: **Create one-off link** needs no address or waitlist entry and
  sends no email. Copy the URL from the immediate response: it is shown only once,
  never saved in a flash/session or recoverable from the table. An unclaimed row
  has an empty, non-null email. Its first redemption records the account's
  canonical address and user ID; the table then shows who joined.
  By design, this proves nothing about ownership of the entered email address.

An account that already holds a redeemed, unrevoked invite cannot spend another
link. It sees an already-member page and the link stays unused. Claims for one
account serialize so concurrent links cannot grant two memberships. After the
old membership is revoked, the account can redeem a fresh invite to rejoin.

`POST /api/invites` supports scripts under the same administrator guard. Send
`{"kind":"open_link"}` to create an open link, or `{"email":"person@example.com"}`
(optionally `"kind":"email_bound"`) to send an addressed invite. An open-link
request must omit `email`; unknown kinds are refused. Both return `invite_id`,
`kind`, `email`, `expires_at`, and the one-time `url`. Creation is limited to
20/minute and 300/day per IP, matching the waitlist invite-send budget. Admin
forms additionally require CSRF. Both kinds can be revoked from the table,
including after redemption to remove membership.

Only token hashes are stored. Token responses and invite/auth pages use
`Cache-Control: no-store` and `Referrer-Policy: no-referrer`. The framework/server
log filters redact invite credentials even on errors; the shipped server has
access logging disabled. A proxy that adds request logging must likewise redact
`/invite/…` and invite-bearing `next` queries and must not log response bodies.
Optional Logfire observability remains disabled; its direct exception capture
requires equivalent redaction before enabling it.

**/admin/waitlist** lists every waitlist signup, newest first, with the state of
the newest invite sent to that address and one button per row: **Invite** for an
address never invited, **Resend** once a link is out (or has expired or been
revoked), none once they have joined. Both ask for confirmation first. A resend
revokes the link the address still holds before mailing a fresh one, so only one
live link exists. The send route is rate limited in `app.yaml`
(`waitlist_invite_send`).

**Accounts exist only through an invite** (`buildapp/signup_invite.py`,
`buildapp/auth_controller.py`). Opening an unused link signed out binds its ID to
the encrypted session and redirects to `/auth/login`. The account creation view
shows a read-only address for `email_bound`, or an empty, editable email field
for `open_link`. Newly entered addresses must pass the existing waitlist address
validator. The sign-in view remains at `/auth/login?view=signin`, with a link back
to account creation while the invite is usable. `view` is allow-listed; without
an invite it cannot reveal account creation.

`BuildAuthController` wraps five of Skrift's existing handlers. Both registration
steps recheck the carried invite. The options step records the invite ID,
canonical account email, and explicit consent choice in the encrypted session;
completion refuses a different invite or email, or an expired/revoked/spent
invite. `signup_invite.admits` retains the original bound-address comparison.
Completion atomically claims the invite with a conditional database update, so
competing requests cannot spend it twice or overwrite the winner's address.
Skrift still commits account creation before Build's claim: a race lost at that
boundary can leave an account without membership, which all membership gates
refuse. A failed claim sends the browser to the matching invite outcome page,
including “already used” with guidance to ask for another link after a lost race.
This destination does not depend on a saved `next` URL. Skrift clears the binding
when it rotates the session; existing accounts
signing in from a link return to it to redeem.
If signup requires a second factor, redemption likewise happens at the link
after that factor succeeds. This path records no product-email consent, even
if the signup checkbox was checked.

Browser and PWA sign-out keeps Skrift's CSRF check, logout hooks and session cleanup,
then redirects to `/app/` and its sign-in page with `/app/` as the return destination.
Cancel on the logout confirmation also returns to `/app/`. Desktop intercepts
`/auth/logout` for its native credential and storage cleanup, then quits.

The account creation form has an **unchecked** optional product-email checkbox
for both kinds. The choice comes only from the successful, CSRF-checked options
request and is saved with successful redemption. `user_email_preferences` is
Build's one-to-one extension of the Skrift user (`user_id` unique, cascading on
user deletion): `product_email_opt_in` plus UTC `product_email_opted_in_at`, null
when not opted in. Missing rows (including existing users) mean no consent.
The admin invite row shows **Email opt-in: Yes/No** after redemption.

Waitlist confirmations and invitation emails remain transactional. There is no
product-mail campaign sender today; any future one must obtain recipients from
`email_consent.consenting_product_email_addresses`, which requires an active
user, explicit consent, and its timestamp. Use the existing signed unsubscribe
URL from `waitlist_unsubscribe_token` for product messages as well. A confirmed
or one-click unsubscribe clears the user's consent and removes their waitlist
entry; merely viewing the confirmation page changes neither. Rejoining the
waitlist does not restore product consent.

Apply migration `e2a4b6c8d0f1` before running this version. It adds the constrained
invite kind and user preference table without granting consent to old users.
Downgrading keeps invite rows and revokes unclaimed open links before removing
their kind, so the older email-bound-only app cannot redeem their blank address.
Upgrading again recognizes those retained revoked rows as open links. See
[Invite Security Checklist](../planning/v2/Invite%20Security%20Checklist.md).

Local browser check (throwaway database, passkey auth, the local origin as
`auth.redirect_base_url`, no bridge needed):

```bash
SIGNIN_URL=http://localhost:8391 INVITE_TOKEN=<local-raw-token> \
  SIGNUP_EMAIL=browser@example.com CHROMIUM_PATH=/usr/bin/chromium \
  nice -n 10 node ../web/passkey-signin-check.mjs
```

Run once with each invite kind; the check creates an account and spends the
invite. Never point it at production. `SCREENSHOT_DIR` records the sign-in and
signup states.

Alpha membership has one definition, in `buildapp/alpha_membership.py`: an
active account with a redeemed invite that has not been revoked. There is no
members table — revoking someone's redeemed invite from /admin/invites, or
disabling their account, is how they lose access. Both also end their devices'
access: the relay's lookups, bridge HTTP and the bridge heartbeat ask the same
question. `buildapp/oauth_account_guard.py` refuses a disabled account's OAuth
code and refresh-token exchanges, which Skrift's token endpoint does not.

Two rules as built differ from the design contract the streams branched from,
and this is the text to read instead:

- **Redemption.** Both kinds require state OPEN. An `email_bound` invite also
  requires `canonical_address(user_email) == canonical_address(invite.email)` — casing and
  whitespace, nothing more (`buildapp/waitlist_address.py`). Issuing an invite
  still applies the waitlist's deliverability rule, so the stored address is
  already normalized; *matching* one must not, or a dev or QA account at an
  address the waitlist refuses (`qa@localhost`) could never redeem the invite the
  compose stack seeds for it.
- **Invite mail.** `compose_email` takes one `action=EmailAction(...)` value
  rather than a separate `action_url=` and `action_label=`, so a link cannot go
  out with half of it missing (`EmailAction` lives in `buildapp/email_template.py`).

Tests: `uv run --frozen pytest buildapp` (from this directory).
Lint: `uv run --frozen ruff check buildapp` — correctness plus the C901
complexity cap (CLAUDE.md “Complexity gates”).


### Hosted dev schema regression on disposable PostgreSQL

The normal Python gate skips `test_dev_schema_postgres.py` unless
`TEST_DEV_POSTGRES_URL` is set. This additional proof runs both real migration
heads twice, bootstrap and rollout checks, and the real ASGI dispatcher against
a restricted role. Fresh subprocesses load the unchanged hosted-dev config before
any Build models, flush a user-owned Device, and complete the real passkey signup
and invite-redemption HTTP path (only authenticator verification is mocked).
They assert persisted user/passkey, invite claim and email consent records; the
ordinary Python gate also resolves every FK with cold dev and production imports.
The proof verifies that dev tables, foreign keys, and migration
version records stay in `build_dev`; production canary reads/writes, public DDL,
and assuming the production role must fail. With the separate local-admin URL
below, it also grants and revokes each column privilege and CREATE on several
other schemas (including catalog schemas), requiring preflight rejection each
time. These privileged tests accept only the same loopback server and database
as the dev URL, with the disposable `postgres` administrator. The proof accepts only an asyncpg
URL with a loopback host, database `build`, role `build_dev`, and no URL query
options. Never use a cluster connection or live credentials.

From `skriftapp/`, create the disposable PostgreSQL16 instance (the passwords
below are public test fixtures):

```bash
docker run --detach --rm --name build-dev-schema-proof \
  --publish 127.0.0.1:55480:5432 \
  --env POSTGRES_PASSWORD=disposable-admin --env POSTGRES_DB=build postgres:16-alpine
docker exec build-dev-schema-proof pg_isready -U postgres -d build
# Wait for pg_isready to succeed before running the SQL.
docker exec -i build-dev-schema-proof psql -U postgres -d build -v ON_ERROR_STOP=1 <<'SQL'
CREATE ROLE build LOGIN PASSWORD 'disposable-prod';
CREATE TABLE public.prod_canary (id integer PRIMARY KEY, value text NOT NULL);
INSERT INTO public.prod_canary VALUES (1, 'untouched');
ALTER TABLE public.prod_canary OWNER TO build;
CREATE ROLE build_dev LOGIN PASSWORD 'disposable-dev' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 10;
CREATE SCHEMA build_dev AUTHORIZATION build_dev;
ALTER ROLE build_dev IN DATABASE build SET search_path = build_dev;
GRANT CONNECT ON DATABASE build TO build_dev;
SQL
TEST_DEV_POSTGRES_URL=postgresql+asyncpg://build_dev:disposable-dev@127.0.0.1:55480/build \
TEST_DEV_POSTGRES_ADMIN_URL=postgresql+asyncpg://postgres:disposable-admin@127.0.0.1:55480/build \
  nice -n 10 uv run --frozen pytest buildapp/test_dev_schema_postgres.py -q
docker exec build-dev-schema-proof psql -U postgres -d build -At \
  -c 'SELECT id,value FROM public.prod_canary'
# Expected canary: 1|untouched
docker stop build-dev-schema-proof
```

Use a fresh container for each proof run; the test intentionally requires an
empty dev schema. The test writes its disposable invite only into pytest's
private temporary directory. Live operator bootstrap follows the stricter
private invite path and provisioning order in `deploy/k8s/dev/README.md`.
