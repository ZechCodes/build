# Running Build v2

These manifests deploy the maintainers' instance; adapt the namespace, context and hostnames for your own.

> **Production (Kubernetes):** see [`k8s/`](k8s/) — kustomize manifests for the
> `8ly` namespace (app + Rust relay + Postgres), `bootstrap-secrets.sh`, and the
> [`k8s/CUTOVER.md`](k8s/CUTOVER.md) runbook.

## Production hosted tunnels

Run in the window Zech authorizes, with the approved production account,
Cloudflare settings and ceilings. Use a private Bash session with tracing and
session recording off. Start from the reviewed `dev` tip, including a **fresh**
bridge version and dated changelog prepared as described in
[Releasing the bridge](#releasing-the-bridge). The existing `bridge-v0.2.14`
prerelease predates task-secret staging.

Publish the bridge pilot release **before step 1**, while the reviewed commit
is still outside `origin/main`. The release workflow uses the usual
`bridge-vX.Y.Z` tag and classifies it by commit ancestry. Wait for the
prerelease to publish before fast-forwarding `main`.
If notarization times out, [resume it on the same tag](#resuming-macos-notarization) before fast-forwarding `main`, since the resumed run checks ancestry again.

```bash
set +x
set -euo pipefail
git fetch origin
PROD_SHA=$(git rev-parse origin/dev)
BRIDGE_VERSION=$(git show "$PROD_SHA:bridge/Cargo.toml" | sed -n 's/^version = "\(.*\)"$/\1/p')
[[ "$BRIDGE_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
git merge-base --is-ancestor origin/main "$PROD_SHA"
ancestry_status=0
git merge-base --is-ancestor "$PROD_SHA" origin/main || ancestry_status=$?
[[ "$ancestry_status" -eq 1 ]]
BRIDGE_TAG=bridge-v$BRIDGE_VERSION
RELEASES_REPO=ZechCodes/build-releases
PREVIOUS_BRIDGE_LATEST=$(gh api "repos/$RELEASES_REPO/releases/latest" --jq .tag_name)
git tag "$BRIDGE_TAG" "$PROD_SHA"
git push origin "refs/tags/$BRIDGE_TAG"
gh run list --workflow release.yml --commit "$PROD_SHA" --json databaseId,headBranch,status,conclusion
read -rp "Release run ID for $BRIDGE_TAG: " RELEASE_RUN
gh run watch "$RELEASE_RUN" --exit-status
gh release view "$BRIDGE_TAG" -R "$RELEASES_REPO" --json tagName,isDraft,isPrerelease |
  jq -e --arg tag "$BRIDGE_TAG" '.tagName == $tag and .isDraft == false and .isPrerelease == true'
[[ "$(gh api "repos/$RELEASES_REPO/releases/latest" --jq .tag_name)" == "$PREVIOUS_BRIDGE_LATEST" ]]
```

Expect the release run for `BRIDGE_TAG` to succeed, the flag check to print
`true` (published with `isDraft: false` and `isPrerelease: true`), and the latest
tag check to exit 0. Keep this `PROD_SHA` for step 1 and record `BRIDGE_TAG`
in the rollout notes for step 5.

1. Run the [full release checks](../docs/full-tests.md) on the exact candidate.
   Stop on failure. Capture rollback revisions, fast-forward `main`, and watch
   production CI verify the status and remaining hosted checks.

   ```bash
   scripts/full-tests.sh "$PROD_SHA" || exit 1
   PROD_CONTEXT=do-nyc1-production-hosting
   k() { kubectl --context "$PROD_CONTEXT" --namespace 8ly "$@"; }
   revision() { k get deployment "$1" -o jsonpath='{.metadata.annotations.deployment\.kubernetes\.io/revision}'; }
   APP_PREVIOUS=$(revision build-app)
   RELAY_PREVIOUS=$(revision build-relay)
   git fetch origin
   git merge-base --is-ancestor origin/main "$PROD_SHA"
   git push origin "$PROD_SHA:refs/heads/main"
   gh run list --workflow ci.yml --branch main --commit "$PROD_SHA" --json databaseId,status,conclusion
   read -rp 'CI run ID for the promoted commit: ' CI_RUN
   gh run watch "$CI_RUN" --exit-status
   curl -fsS https://getbuild.ing/app/static/version.json | jq -e --arg sha "$PROD_SHA" '.version == $sha'
   ```

   Expect a fast-forward, CI success, `migrations applied`, a successful app
   rollout and `true` from the version check. The relay rolls if
   its source tier changed. Record both previous revision numbers in the
   rollout notes for use from a fresh rollback shell.

2. Before installing the provisioner, verify that the namespace's default
   ServiceAccount and the running app's ServiceAccount each get `no` for reading
   the Cloudflare credential Secret. Use an operator identity that can
   impersonate these ServiceAccounts. An access grant or an inconclusive check
   stops the install.

   ```bash
   APP_SERVICE_ACCOUNT=$(k get deployment build-app -o jsonpath='{.spec.template.spec.serviceAccountName}') || exit 1
   service_accounts=(default)
   if [[ -n "$APP_SERVICE_ACCOUNT" && "$APP_SERVICE_ACCOUNT" != default ]]; then
     service_accounts+=("$APP_SERVICE_ACCOUNT")
   fi
   for service_account in "${service_accounts[@]}"; do
     status=0
     answer=$(k auth can-i get secret/build-hosted-tunnel --as="system:serviceaccount:8ly:$service_account") || status=$?
     if [[ "$answer" != no || "$status" -ne 1 ]]; then
       printf 'Stop: expected a confirmed denial for ServiceAccount %s\n' "$service_account" >&2
       exit 1
     fi
     printf '%s: no\n' "$service_account"
   done
   ```

   Set `CF_ACCOUNT_ID` and `CF_ZONE_ID` to the approved
   IDs and `TUNNEL_CAPACITY` and `TUNNEL_ACCOUNT_LIMIT` to the approved ceilings
   (the template defaults are 10 and 50). Use a distinct production Cloudflare
   token with Tunnel Write and DNS Edit scoped to `builduser.net`. Use the
   [dev secret procedure](k8s/dev/README.md#hosted-tunnel-provisioner) for the
   private file format. Point `PROD_CREDENTIALS_DIR` at the private directory
   holding `api-token` and `wrapping-key`. On retry, reuse the existing verified
   Secret and its key. Keep the key available while assignments use it.

   ```bash
   [[ "$CF_ACCOUNT_ID" =~ ^[[:xdigit:]]{32}$ && "$CF_ZONE_ID" =~ ^[[:xdigit:]]{32}$ ]]
   [[ "$TUNNEL_CAPACITY" =~ ^[1-9][0-9]*$ && "$TUNNEL_ACCOUNT_LIMIT" =~ ^[1-9][0-9]*$ ]]
   k create secret generic build-hosted-tunnel \
     --from-file="api-token=$PROD_CREDENTIALS_DIR/api-token" \
     --from-file="wrapping-key=$PROD_CREDENTIALS_DIR/wrapping-key"
   git show "$PROD_SHA:deploy/k8s/provisioner-config.yaml" | sed \
     -e "s|<REPLACE_WITH_CLOUDFLARE_ACCOUNT_ID>|$CF_ACCOUNT_ID|" \
     -e "s|<REPLACE_WITH_CLOUDFLARE_ZONE_ID>|$CF_ZONE_ID|" \
     -e "s|^  HOSTED_TUNNEL_CAPACITY:.*|  HOSTED_TUNNEL_CAPACITY: \"$TUNNEL_CAPACITY\"|" \
     -e "s|^  HOSTED_TUNNEL_ACCOUNT_LIMIT:.*|  HOSTED_TUNNEL_ACCOUNT_LIMIT: \"$TUNNEL_ACCOUNT_LIMIT\"|" | k apply -f -
   APP_REPO=ghcr.io/zechcodes/build-app
   APP_DIGEST=$(docker buildx imagetools inspect "$APP_REPO:$PROD_SHA" --format '{{json .Manifest}}' | jq -er .digest)
   [[ "$APP_DIGEST" =~ ^sha256:[a-f0-9]{64}$ ]]
   git show "$PROD_SHA:deploy/k8s/provisioner.yaml" |
     kubectl --kubeconfig=/dev/null set image --local -f - "provisioner=$APP_REPO@$APP_DIGEST" -o yaml | k apply -f -
   k rollout status deployment/build-hosted-tunnel --timeout=300s
   k rollout restart deployment/build-app
   k rollout status deployment/build-app --timeout=300s
   k logs deployment/build-hosted-tunnel --since=5m
   ```

   Expect the Secret and ConfigMap to be created, the provisioner to roll
   out, and the app to restart successfully with the account ID and key mount.
   A healthy worker is usually quiet. Investigate startup or reconcile errors
   before promotion. Cloudflare access is verified by the first assignment.

3. Roll the prerelease to the pilot device when it is idle. Use the
   [release verification commands](#what-a-user-does) on `SHA256SUMS` and compare
   both Linux `cloudflared` entries with `bridge/cloudflared.SHA256SUMS` at
   `PROD_SHA`. Device Settings and the unpinned installer follow GitHub's latest
   release. The prerelease is publicly downloadable by tag. On the pilot Linux
   device, set `BRIDGE_VERSION` to the reviewed version and run the pinned
   installer with `cosign` available. Restart the running systemd user unit so
   it loads the new binary.

   ```bash
   set -euo pipefail
   command -v cosign >/dev/null
   curl -fsSL https://getbuild.ing/install.sh | BUILD_BRIDGE_VERSION="$BRIDGE_VERSION" sh
   systemctl --user restart build-bridge.service
   systemctl --user is-active build-bridge.service
   ```

   Expect a verified release signature and `active` from systemd. With stdout
   redirected, the installer also prints `installed build-bridge <path>`.
   Confirm the running version in Device Settings after reconnecting and record
   that time as the start of the 48-hour hold. Validate the pilot from a browser
   on production and start a fresh agent session for task-secret staging.
   For a desktop check during the hold, build locally from `PROD_SHA` with
   `node scripts/build-desktop.mjs` at the repository root. See
   [Build Desktop packaging](../desktop/README.md#package).

4. Use a checkout at `PROD_SHA` for the account change. Compare the lookup's
   `active: true` and `user_id` with the approved production identity. Enter
   the verified UUID twice, inspect the dry-run JSON and record the old policy
   fields in the rollout notes. Apply only after confirming the target and
   proposed `admin` / `true` policy.

   ```bash
   read -rsp 'Approved production account email: ' PROD_EMAIL; printf '\n'
   printf '%s\n' "$PROD_EMAIL" | scripts/buildctl --env prod account lookup --context "$PROD_CONTEXT"
   unset PROD_EMAIL
   read -rsp 'Verified production UUID: ' PROD_USER_ID; printf '\n'
   read -rsp 'Confirm the verified UUID: ' PROD_CONFIRM_ID; printf '\n'
   policy() {
     scripts/buildctl --env prod account set --context "$PROD_CONTEXT" --authorize-prod \
       --user-id "$PROD_USER_ID" --confirm-user-id "$PROD_CONFIRM_ID" "$@"
   }
   policy --type admin --tunnel-access on --dry-run
   read -rp 'Old account type from the verified dry run (member or admin): ' PREVIOUS_ACCOUNT_TYPE
   [[ "$PREVIOUS_ACCOUNT_TYPE" == member || "$PREVIOUS_ACCOUNT_TYPE" == admin ]]
   policy --type admin --tunnel-access on
   ```

   Expect `environment: prod`, `dry_run: false` for the applied update and the
   new policy `admin` / `true`. Confirm an authorized Linux device without a
   personal origin gets a `b-….builduser.net` endpoint and `hosted-ready`.
   Check the wildcard certificate, authenticated REST/SSE/WSS and WebRTC
   for accounts without tunnel access. Keep account identifiers out of rollout notes.

5. After step 4, a successful pilot and the full 48-hour hold, promote the
   existing bridge release from a fresh shell at the root of the pilot's source
   checkout. Promotion replaces the install section using the same renderer as
   the release workflow and keeps the existing signed assets.

   ```bash
   (
     set -euo pipefail
     git fetch origin
     read -rp 'Source tag recorded for the pilot: ' PILOT_TAG
     [[ "$PILOT_TAG" =~ ^bridge-v[0-9]+\.[0-9]+\.[0-9]+$ ]]
     git fetch origin "refs/tags/$PILOT_TAG:refs/tags/$PILOT_TAG"
     PROD_SHA=$(git rev-parse --verify "refs/tags/$PILOT_TAG^{commit}")
     BRIDGE_VERSION=$(git show "$PROD_SHA:bridge/Cargo.toml" | sed -n 's/^version = "\(.*\)"$/\1/p')
     BRIDGE_TAG=bridge-v$BRIDGE_VERSION
     [[ "$BRIDGE_TAG" == "$PILOT_TAG" ]]
     RELEASES_REPO=ZechCodes/build-releases
     git merge-base --is-ancestor "$PROD_SHA" origin/main

     NOTES_FILE=$(mktemp)
     trap 'rm -f "$NOTES_FILE"' EXIT
     gh release view "$BRIDGE_TAG" -R "$RELEASES_REPO" --json body --jq .body |
       python3 scripts/bridge-release-install-notes.py promote > "$NOTES_FILE"
     gh release edit "$BRIDGE_TAG" -R "$RELEASES_REPO" \
       --prerelease=false --latest --notes-file "$NOTES_FILE"
     gh release view "$BRIDGE_TAG" -R "$RELEASES_REPO" --json tagName,isDraft,isPrerelease |
       jq -e --arg tag "$BRIDGE_TAG" '.tagName == $tag and .isDraft == false and .isPrerelease == false'
     [[ "$(gh api "repos/$RELEASES_REPO/releases/latest" --jq .tag_name)" == "$BRIDGE_TAG" ]]
   )
   ```

   Expect `true` from the flag check and exit 0 from the latest-tag assertion.
   Device Settings and unpinned installs now pick up the same build.

If the pilot fails during the hold, skip step 5 so the prerelease stays off latest. Follow the [installation boundary](bridge-updates.md#installation-boundary) if the pilot device needs a downgrade.

To roll back, start a fresh private Bash shell in the checkout used for the
promotion. Use the approved production UUID and the old account type and
revision numbers from the rollout notes. Keep the issuer and worker running
until you confirm `tunnel_access: false`, access is withdrawn and the worker
has removed the CNAME before removing the tunnel. Enter a saved revision only
for a deployment that needs image rollback. Leave the database migrations applied.

```bash
(
  set +x
  set -euo pipefail
  PROD_CONTEXT=do-nyc1-production-hosting
  k() { kubectl --context "$PROD_CONTEXT" --namespace 8ly "$@"; }
  read -rsp 'Verified production UUID: ' PROD_USER_ID; printf '\n'
  read -rsp 'Confirm the verified UUID: ' PROD_CONFIRM_ID; printf '\n'
  read -rp 'Saved account type (member or admin): ' PREVIOUS_ACCOUNT_TYPE
  [[ "$PREVIOUS_ACCOUNT_TYPE" == member || "$PREVIOUS_ACCOUNT_TYPE" == admin ]]
  policy() {
    scripts/buildctl --env prod account set --context "$PROD_CONTEXT" --authorize-prod \
      --user-id "$PROD_USER_ID" --confirm-user-id "$PROD_CONFIRM_ID" "$@"
  }
  policy --tunnel-access off
  read -rp 'Type cleaned after verifying withdrawal and provider cleanup: ' cleanup
  [[ "$cleanup" == cleaned ]]
  policy --type "$PREVIOUS_ACCOUNT_TYPE"
  k scale deployment/build-hosted-tunnel --replicas=0
  for deployment in build-app build-relay; do
    read -rp "Saved revision for $deployment (Enter to skip): " previous_revision
    [[ -n "$previous_revision" ]] || continue
    [[ "$previous_revision" =~ ^[1-9][0-9]*$ ]]
    k rollout undo "deployment/$deployment" --to-revision="$previous_revision"
    k rollout status "deployment/$deployment" --timeout=300s
  done
)
```

Expect each requested Kubernetes rollback to finish successfully. Keep the new
bridge with access off unless a bridge downgrade is required. The managed
updater restores the previous binary and matching store on startup failure.
After a successful update, an explicit downgrade requires a compatible saved
store and verification of the device's vault format floor. See
[Bridge updates](bridge-updates.md#installation-boundary).

## Local stack (compose)

App and QA builds use the repository root as their context, with recipes
[`skriftapp/Containerfile`](../skriftapp/Containerfile) and
[`web/Containerfile`](../web/Containerfile). Both copy `transport/js` beside
their consumer, install transport from its lock with scripts disabled, then
install the committed consumer lock. Node 22.23.4/npm 12.0.2 match local setup;
SPA uses `--legacy-peer-deps`, QA retains `--omit=dev`. For a standalone QA
image build, run `podman build -f web/Containerfile .` from the repo root.
A web-only context cannot supply the in-tree binding. The Build commit pins
transport source; no external clone or transport-commit build argument remains.
Root `.dockerignore` and `.containerignore` exclude dependency trees, Python
environments and generated outputs while retaining the consumer locks. The app
ships the transport BSL notice beside its bundle in `licenses/`; QA keeps it
with the local package. See [license/provenance](../transport/UPSTREAM.md).

`compose.real.yml` runs the production topology locally — **skriftapp**
(auth + device registry + gateway tokens + the SPA), the **Rust relay**
(single broker: `/ws/device` + `/ws/client`), and a **bridge** with the
deterministic QA agent. No gateway, no Redis: browsers talk straight to the
relay with an api-minted gateway token, and the relay validates everything
against the app over `/internal/*` with `X-Internal-Secret`.

The relay is a rendezvous, not a data plane: a client opens it to mint its
sessions and negotiate, then closes it and runs everything over the WebRTC
DataChannels. That works inside compose with no Cloudflare account — see
[ICE servers](#ice-servers-the-webrtc-upgrade) below.

```bash
podman compose -f deploy/compose.real.yml up -d --build
podman compose -f deploy/compose.real.yml --profile qa run --rm qa
open http://localhost:8090/app/        # dummy login (any email)
podman compose -f deploy/compose.real.yml down
```

| Service | What it is | Host port |
|---|---|---|
| `app`   | skriftapp: dummy auth (dev), devices api, gateway tokens, SPA | 8090 |
| `relay` | ciphertext-only broker (`/ws/client`, `/ws/device`, `/health`) | 18090 |
| `bridge`| device daemon on a sample `/repo`, `BRIDGE_QA_AGENT=1` | — |
| `qa`    | one-shot: the harness unit tests, then pairs the bridge, then `e2e.mjs` + `qa.mjs` over the DataChannels | — |

Pairing is the real device-initiated flow: the bridge registers *pending* with
a deterministic code (`BRIDGE_PAIRING_CODE`, default `COMPOSE-PAIR`) and the
qa one-shot — or you, in the SPA under Settings → Devices — approves it. All
state (app sqlite, bridge identity) is container-lifetime: `down` + `up`
resets the world consistently; `restart` keeps it.

No secrets to provision: dev defaults are baked into the compose file and can
be overridden with `BUILD_SECRET_KEY`, `BUILD_INTERNAL_API_SECRET`,
`BUILD_PAIRING_CODE`.

**One stack per machine, not one per checkout.** Compose names the project after
this directory, so every worktree of this repo drives the same `deploy-app-1`,
`deploy-relay-1` and `deploy-bridge-1` containers on the same host ports — two
people (or two agents) bringing the stack up from different checkouts rebuild
and re-pair on top of each other, and the app's sqlite is container-lifetime, so
whoever recreates it takes the other's account with it. Say whose stack it is
with `-p`:

```bash
docker compose -p device-presence -f deploy/compose.real.yml up -d --build
```

That separates the containers, not the host ports — 8090 and 18090 are written
into the compose file — so a second stack still needs those two lines edited
before it can come up beside the first.

### Two bridges on one account

Anything about *which* device — two machines' work in one rail, the device tag
on a project name two machines share, the picker's filter, one bridge going
while the other keeps working — needs a second bridge, which
[`compose.two-bridges.yml`](compose.two-bridges.yml) adds: it names the base
bridge **Laptop** and stands up a **Desktop** with its own identity, repo and
pairing code (`COMPOSE-PAIR-2`).

```bash
docker compose -f deploy/compose.real.yml -f deploy/compose.two-bridges.yml up -d --build
docker compose -f deploy/compose.real.yml -f deploy/compose.two-bridges.yml \
  --profile qa run --rm qa node pair.mjs
API_URL=http://localhost:8090 PAIRING_CODE=COMPOSE-PAIR-2 node web/pair-another.mjs
```

`pair.mjs` stops as soon as the account owns a device, so the second one is
approved by [`../web/pair-another.mjs`](../web/pair-another.mjs) — the same
lookup→approve flow without that guard.

Each machine gets its own rendezvous and its own peer connection, so pin the one
under test with `PREFER_DEVICE_ID` (`GET /api/devices` lists both ids); without
it the harness takes the first device the api reports online. `web/wire-check.mjs`
is the by-hand pass over this stack:

```bash
cd web && PREFER_DEVICE_ID=<id> node wire-check.mjs
```

Two things bite when the stack is not on the default ports. The app image bakes
the SPA, so `VITE_RELAY_URL` is a build arg — a moved relay port needs
`up -d --build app`. And `skriftapp/app.dev.yaml`'s CSP `connect-src` hard-codes
`ws://localhost:18090`, so a browser pass against a moved relay needs that
widened or the socket never opens. Recreating `app` also resets its sqlite while
the bridges keep their identities, so both bridge containers must be
`--force-recreate`d before pairing again.

## ICE servers (the WebRTC upgrade)

A browser reaches its bridge over WebRTC or verified HTTPS. HTTPS devices use
REST for calls, SSE for updates, and WSS for terminals when available.

A WebRTC connection uses DataChannels and can fall back to Cloudflare TURN
when a direct connection fails. The browser fetches the ICE server list from
the API (`POST /api/rtc/ice-servers`, authenticated by the session cookie) and
forwards it to the bridge inside the sealed WebRTC signaling session. The list
includes short-lived TURN credentials when TURN is configured.

| Env key | Where it comes from | What it is |
|---|---|---|
| `CF_TURN_KEY_ID` | `build-app` Secret | Cloudflare TURN key the api mints per-user credentials from; their lifetime is `TTL_SECONDS` in `skriftapp/buildapp/ice_servers.py` |
| `CF_TURN_KEY_API_TOKEN` | `build-app` Secret | That key's API token. Never returned to a browser or a bridge |

Both are optional (`optional: true` in [`k8s/app.yaml`](k8s/app.yaml);
[`k8s/bootstrap-secrets.sh`](k8s/bootstrap-secrets.sh) patches them in when
they are exported and reports their absence instead of failing). With
neither set — which is how `compose.real.yml` runs — the route answers a
STUN-only list, and that is all the local stack needs: every container is on one
compose network, so the pair the browser or the qa harness nominates with the
bridge is **host to host**. That STUN-only list is
`stun:stun.cloudflare.com:3478` — unauthenticated, no account, and
unreachable-tolerant: with it down or the machine offline, host candidates still
carry localhost sessions. Unreachable-tolerant is not unused, though: the bridge
does send a binding request to it and trickles the server-reflexive candidate it
gets back (the public address of the machine the stack runs on). Nothing
nominates that candidate here — plan for the outbound UDP, not against the
pairing, if the deployment is air-gapped or egress-filtered.

A deployment without the key is **not** a deployment that degrades gracefully:
there is no relay underneath the peer connection any more. A browser and a
bridge that can reach each other neither directly nor through TURN show that
machine as blocked, with the reason and a Retry. Over the open internet — the
two behind different NATs — that is what the TURN key is for.

TURN egress is billed, so it has a monthly check in [`OPS.md`](OPS.md).

### LAN / Tailscale

When the browser and the bridge share a network — an office LAN, a Tailnet, a
laptop reaching its own machine — set `BRIDGE_ICE_POLICY=direct-only` on the
bridge. It then strips every `turn:`/`turns:` url out of the list the browser
offers and refuses every relay candidate the browser sends — trickled, or
carried inside the offer — so this bridge allocates no TURN and pairs with none
that it can name. STUN is kept: it is free, and it is how a peer learns the
address it puts in a host candidate. Nothing changes in the browser — it fetches
and forwards the same minted list either way — and nothing changes on the api.

One case the bridge cannot close from its end: the browser is the controlling
agent and still has its own TURN servers, so a browser behind a symmetric NAT
can allocate one and check from it. A check from an address no candidate named
arrives as a *peer-reflexive* candidate the ICE agent creates for itself — the
bridge never sees it as a relay candidate, and cannot refuse it — so that pair
can still carry, and `/admin/transport` will read it as direct. Chrome's own
prioritisation puts a direct pair first where one exists; where none does,
`direct-only` prevents the bridge's half of the egress, not the browser's.

Two knobs go with it. `BRIDGE_ICE_INTERFACES` (e.g. `tailscale0,eth0`) binds
only the named interfaces, which is how a bridge is kept off a network it
should not be reachable on; a name no address answers to refuses the offer
rather than quietly gathering everywhere, so a typo is loud. And
`BRIDGE_ICE_RELAY_MIN_WAIT_MS` (default 1500, `0` to disable) is how long a
TURN pair waits before this agent may accept it — the "prefer direct" margin
on a hosted bridge, irrelevant under `direct-only`, where there is no TURN
pair to wait for.

## Releasing the bridge

The bridge is the one piece that runs on someone else's machine, so it ships as
a GitHub release rather than an image. `.github/workflows/release.yml` builds it
on a `bridge-vX.Y.Z` tag and publishes to a **separate public repo**, so that
downloading a binary never means being handed this repository.

### Prerequisites (one-time, and none of them are created by the pipeline)

| What | Where | Why |
|---|---|---|
| The releases repo, **public, with a default branch and at least one commit** | default `ZechCodes/build-releases` | `gh release create` needs a commit to hang the tag on. The workflow will not create it |
| Secret `RELEASES_TOKEN` | build → Settings → Secrets | Fine-grained PAT with `contents: write` on the releases repo, and nothing else. The only secret the pipeline requires |
| Variable `RELEASES_REPO` | build → Settings → Variables | Optional. Overrides the default owner/name. The api reads the same name from its own environment, and install.sh from `BUILD_RELEASES_REPO` — keep the three in step |
| Secrets `APPLE_CERTIFICATE_P12`, `APPLE_CERTIFICATE_PASSWORD`, `APPLE_TEAM_ID`, `APPLE_ID`, `APPLE_APP_PASSWORD` | build → Settings → Secrets | Optional. All five present ⇒ the macOS binaries are Developer-ID signed and notarized. Any one missing ⇒ a warning is logged, signing is skipped, and the unsigned builds publish anyway |

Until those Apple credentials exist the macOS downloads are unsigned, and a
macOS user gets one Gatekeeper refusal the first time they run the binary —
"Apple could not verify build-bridge is free of malware". They clear it in
System Settings → Privacy & Security → *Open Anyway*, once. Linux is unaffected.

### The procedure

```bash
# 1. bump the one home of the version, and date its CHANGELOG.md entry
$EDITOR bridge/Cargo.toml         # version = "X.Y.Z"
cargo check --manifest-path bridge/Cargo.toml
cargo check --manifest-path bridge/tests/http_runtime_harness/Cargo.toml
$EDITOR CHANGELOG.md              # "## [X.Y.Z] - Unreleased" becomes today's date
git commit -am 'chore(bridge): X.Y.Z'
# 2. for a stable release, promote the release commit to main and tag it
git fetch origin
git tag bridge-vX.Y.Z origin/main
git push origin bridge-vX.Y.Z
```

Release notes come from [`CHANGELOG.md`](../CHANGELOG.md): the workflow puts
the version's entry (`scripts/changelog-section.sh`) above the install and
verification steps. The version check refuses a tag whose entry is missing,
empty, undated or still `Unreleased`, so date it in step 1.

The tag is the trigger and the version check is the first job: if `X.Y.Z` is not
what `bridge/Cargo.toml` declares, nothing is built. Each binary is then made to
print its own `--version` and compared to the tag again before it is packaged.

#### Cutting a dev pre-release

Merge the version bump and dated changelog to `dev`. Fetch, then confirm
that the commit you intend to tag is on `origin/dev` and outside the history
of `origin/main`. For a release from the dev tip, run these checks first.

```bash
git fetch origin
dev_commit=$(git rev-parse origin/dev)
git show "${dev_commit}:bridge/Cargo.toml"  # Confirm version = "X.Y.Z".
git merge-base --is-ancestor "$dev_commit" origin/main  # Must exit 1.
```

Tag that exact commit once the checks agree and allow the pre-release to
publish before promoting the commit to `main`.

```bash
git tag bridge-vX.Y.Z "$dev_commit"
git push origin bridge-vX.Y.Z
```

#### Resuming macOS notarization

Each macOS signing leg waits for Apple's notarization for at most 90 minutes
(`scripts/notarize.sh`). When Apple is slower, the leg fails with its
submission id in the job summary, and nothing is published. Resume it
without re-signing once Apple finishes, by dispatching the workflow on the
same tag with the id or ids that leg printed:

```bash
gh workflow run release.yml --ref bridge-vX.Y.Z \
  -f notarization-id-macos-arm64=<id> -f notarization-id-macos-x86_64=<id>
```

A leg given an id polls that submission and does not resubmit. It still fails
when the ticket does not list the CDHash of the binary it just signed, which
happens when the rebuilt binary differs from the one submitted. Leave that
leg's input empty to submit afresh.

### How it publishes

The assets are staged in the runner's temp directory, never in the checkout
(the repo's own `assets/` holds the brand artwork, and 0.2.4's publish tried to
upload `assets/brand`). Before anything is created, `publish` fails if that
staging directory holds anything but files. A new release is created as a
**draft** and every asset is uploaded before the draft is published. An
interrupted upload leaves a draft that installers and self-updates cannot
see. The `version` job checks whether the tagged commit is reachable from
`origin/main`. A commit on `main` publishes as the latest stable release.
A commit outside that history publishes as a pre-release, with the latest
flag disabled and release notes that identify it as coming from `dev`.
Default installs and self-updates follow the latest stable release. Keep the
`cloudflared` checksums in the signed manifest for older bridges that fetch it
by tag. Current bridges verify the connector against the same pins compiled
into the bridge, including on unpublished builds.

Re-running publication uploads assets with `--clobber`. Once the release is
public, a rerun skips the publication edit and preserves its flags and notes.

### What a release contains

Asset names carry no version, so `releases/latest/download/<name>` is a stable
URL that the api, the web client and install.sh can all hardcode.

| Asset | What it is |
|---|---|
| `build-bridge-macos-arm64.tar.gz` | one entry, `build-bridge`, mode 0755, at the archive root |
| `build-bridge-macos-x86_64.tar.gz` | same |
| `build-bridge-linux-x86_64.tar.gz` | same |
| `build-bridge-linux-aarch64.tar.gz` | same |
| `SHA256SUMS` | `sha256sum` format for the bridge tarballs, `install.sh`, and the pinned upstream `cloudflared` builds |
| `SHA256SUMS.sigstore.json` | keyless Sigstore bundle over `SHA256SUMS` |
| `install.sh` | `scripts/install.sh` verbatim at the tag |

All four are built on native runners — no cross toolchains — which is also what
sets the floor: **Linux needs glibc 2.35 or newer** (Ubuntu 22.04, Debian 12,
Fedora 36) and **macOS 13 or newer**. libgit2 and OpenSSL are compiled into the
binary (`release-portable` in `bridge/Cargo.toml`), so glibc is the only shared
library a download asks of its host.

There is no signing key to rotate or lose: cosign signs with the OIDC token
GitHub mints for the workflow, so the certificate's identity *is*
`…/build-web/.github/workflows/release.yml@refs/tags/bridge-vX.Y.Z` (or
`…/build/…` once the repository is renamed to `build`; both names are
accepted). That identity is what install.sh and the bridge's updater pin,
which is why the workflow file's path may not move without updating them. The
release refuses to build when release.yml and install.sh disagree: the
`version` job greps install.sh for the identity release.yml carries in its own
`COSIGN_IDENTITY_REGEXP`.

### What a user does

```bash
curl -fsSL https://getbuild.ing/install.sh | sh
```

`GET /install.sh` serves the bridge script packaged in the website image, with
the deployment's `RELEASES_REPO` as its default source. The endpoint and downloads
are public and need no login or token. The script maps `uname` to a platform key,
downloads the release tarball from the public releases repository
with `SHA256SUMS` and the bundle, verifies the digest (always) and the signature
(whenever `cosign` is on PATH), installs the binary, then runs `build-bridge
pair` — which prints a code and blocks until the human approves that device in
Build — and `build-bridge install-service`, a launchd LaunchAgent on macOS or a
`systemd --user` unit on Linux.

It prints a short header and one line per step on stderr, styled only when
stderr is a terminal and `NO_COLOR` is unset. URLs and file names appear only
in an error, and every error ends on the one thing to do next. A machine
without `cosign` gets no mention of it; the checksum line still prints. stdout
carries what `build-bridge pair` and `install-service` print there; when it is
not a terminal, a success ends it on `installed build-bridge <path>`, and a
failure adds nothing.

| Env | Default | Effect |
|---|---|---|
| `BUILD_BRIDGE_VERSION` | `latest` | `X.Y.Z` installs that release instead |
| `BUILD_BRIDGE_INSTALL_DIR` | `$HOME/.local/bin` | where the binary lands |
| `BUILD_RELEASES_REPO` | `ZechCodes/build-releases` | where to download from |
| `BUILD_BRIDGE_SKIP_SERVICE` | unset | `1` stops after the binary — no pairing, no service |
| `BRIDGE_WEB_URL`, `BRIDGE_API_URL` | `https://getbuild.ing` | read as the bridge reads them (the web URL, else the api URL); the last line sends the person to `<that>/app` |

Verifying by hand is the same two commands the script runs:

```bash
sha256sum --check --ignore-missing SHA256SUMS
cosign verify-blob \
  --bundle SHA256SUMS.sigstore.json \
  --certificate-identity-regexp '^https://github\.com/ZechCodes/(build-web|build)/\.github/workflows/release\.yml@refs/tags/bridge-v' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  SHA256SUMS
```

### Smoke test after a stable release

```bash
BUILD_BRIDGE_SKIP_SERVICE=1 sh <(curl -fsSL https://getbuild.ing/install.sh)
~/.local/bin/build-bridge --version    # build-bridge X.Y.Z
```

Then pair and install the service for real on one macOS and one Linux machine —
the workflow cannot prove either, and a re-run of `publish` is safe (the release
is created as a draft only if missing, every asset uploads with `--clobber`, and
only a draft is published).

## Releasing and installing the desktop app

`.github/workflows/release-desktop.yml` runs on `desktop-vX.Y.Z` tags matching
`desktop/package.json` and `desktop/package-lock.json`. It builds Linux x86_64
and ARM64 AppImage/DEB packages and macOS Apple Silicon (ARM64) DMG/ZIP packages.
Intel Macs can use the browser client; the desktop installer refuses Intel
macOS before downloading or changing an installation.
Mac signing and notarization are required; use the same Apple secrets and
`RELEASES_TOKEN` as the bridge workflow. Missing credentials fail the release.

The public release also contains stable installer archive names:
`build-desktop-macos-arm64.zip` and
`build-desktop-linux-{x86_64,aarch64}.tar.gz`, plus `SHA256SUMS` and
`SHA256SUMS.sigstore.json`. The checksum signature pins
`…/build-web/.github/workflows/release-desktop.yml@refs/tags/desktop-vX.Y.Z`
(or `…/build/…` after the rename).

After publishing the versioned assets, the workflow updates `version.txt` in
the `desktop-latest` channel release. Both desktop releases and the channel
are marked `--latest=false` so bridge downloads continue to use GitHub's latest
release. Installers read the desktop pointer once and pin the subsequent
downloads to that version.

```sh
curl -fsSL https://getbuild.ing/install-desktop.sh | sh
```

The website serves this script from its image, with the same `RELEASES_REPO`
default as all other download URLs. No `GITHUB_RELEASES_TOKEN` is needed by the
website. Keep its `RELEASES_REPO` environment value aligned with the workflow
variable. `BUILD_RELEASES_REPO` and `BUILD_DESKTOP_VERSION` override the source
and version for an individual install.

The installer uses user-owned locations, never requests sudo, and does not
launch the app. On Linux, install the usual Electron desktop runtime libraries
provided by your distribution (GTK, NSS, X11/Wayland, and audio libraries).
Run the installer again to update. Publishing a release and deploying the
website image are separate operations: both must complete before the new
desktop one-liner works on the production site.

### Publishing desktop 0.1.5

Publish desktop 0.1.5 separately from the hosted-tunnel pilot and only on Zech's
explicit go. Tagging `desktop-v0.1.5` triggers the workflow and moves
`desktop-latest` for every user as soon as that release publishes. There is no hold.

From the source repository, set `DESKTOP_SHA` to the approved desktop release
commit and run:

```bash
(
  set -euo pipefail
  git fetch origin
  git show "$DESKTOP_SHA:desktop/package.json" | jq -e '.version == "0.1.5"'
  git tag desktop-v0.1.5 "$DESKTOP_SHA"
  git push origin refs/tags/desktop-v0.1.5
)
```

## Known-stale harnesses

`web/qa-reconnect.mjs` still speaks the pre-auth gateway protocol (no
`authenticate` first frame) and still calls `openSession` with its pre-peer
signature; it needs updating before it runs against this stack.
`web/e2e.mjs`, `web/qa.mjs`, `web/wire-check.mjs`, `web/pair.mjs`,
`web/pair-another.mjs` and `web/skrift-flow.mjs` are current.

The relay-carried terminal clients — `web/terminal.mjs`, `web/terminal.html` and
their drivers `term-verify.mjs`, `term-browser.mjs`, `term-perf.mjs`,
`term-size-check.mjs` — were **deleted** rather than updated. A terminal stream
over a relay socket is the one thing the strict-P2P rules make impossible, so
there was nothing to port; the terminal now rides the `term` DataChannel, which
`web/qa.mjs` exercises and `spa/` is the real client for.
