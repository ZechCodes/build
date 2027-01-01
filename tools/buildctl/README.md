# buildctl

One explicit environment for local bridges and hosted app/relay deployments.

Agent sessions also have a checkout-independent `buildctl` in the private
`.build-runtime/` directory beside their installed bridge, with that absolute
directory first on agent PATH only. Its `secrets` commands forward to the
installed bridge via `../build-bridge`. The management facade accepts the same
commands and execs the launch-supplied bridge path. Both use the launch-supplied
identity and require a matching explicit `--env dev` or `--env prod`. Missing
or stale agent authority fails closed. `secrets get --id sec_…` prints exact
value bytes without an added newline. `secrets stage-task --stdin` and
`secrets stage-status` return task-stage metadata on a compatible bridge. See
[the runtime contract](../../docs/device-secret-release.md#stage-a-task-secret)
for their flags and replay outcomes. Plain user terminal tabs receive no secret
capability. Production deployment restrictions still apply.
Its `pages` commands (`skill`, `init <folder>`, `preview <folder>`) are the kit
for writing a project page. They only touch the folder and preview file you name, need
no agent authority, and publish nothing; publishing is the `publish_page` MCP
tool. The management facade does not have them.
Installers and updates leave global `buildctl` commands untouched. An unrelated
file or symlink at the private runtime destination skips launcher installation
with a warning; the bridge installation and update still succeed, and agents do
not add that foreign runtime directory to PATH.
The standalone installer extracts the wrapper through the verified candidate
before replacing the installed bridge. Helper or wrapper publication failures
leave the previous binary and provenance intact; a failed final provenance
publication restores that binary, or removes an unrecorded fresh candidate.
From the repository checkout:

```bash
uv run --frozen --project tools/buildctl buildctl --env dev status
scripts/buildctl --env dev bridge status
```

The wrapper runs the same locked uv project. Requires Python 3.11+, uv, Linux
and a systemd user manager. Deploy and rollback need `systemd-run` 254 or
newer for literal argument handling (`--expand-environment=no`).
Bridge builds also need Git, Cargo and `nice`; hosted
status needs `gh` authenticated to the repository. Runtime has no third-party
Python dependencies. A `ServiceManager` protocol isolates systemd; launchd is
not implemented yet and unsupported platforms refuse bridge management.

## Environments and authorization

`environments.toml` is the single registry: channel, service name/manager,
state/log/binary paths, API/web/relay origins, deployment branch and workflow,
repository and its default branch, minimum supported bridge commit, and mutation policy. No environment
is implicit, even for reads. The cutover command below names both environments
with `--from prod --to dev` instead of `--env`. Both dev and prod are seeded.
Production management includes status, bridge logs and the operator-only
[account policy commands](#hosted-account-policy). Prod bridge rolls and prod
deployments still require Zech's authorization and use their existing paths
outside this CLI. Registry loading rejects a mutable environment
whose deployment branch is `main` or the registered repository `default_branch`
(default `main`). Keep that metadata in sync when the repository default changes;
the guard also runs before mutation so `app deploy` cannot target either branch.

Adding an environment requires a registry entry **and matching bridge channel
support**. Today the bridge accepts only `dev` and `prod`. `registry.py` validates
those channels' actual state roots, log paths and service names; extend those
checks alongside bridge support for a future channel. `CHANNELS` is deliberately
fixed to the channels implemented by the bridge: adding a TOML entry alone does
not add channel support; update both the bridge and `registry.py`'s table. Registry origins must be
public HTTPS/WSS URLs without credentials. Environment roots must be disjoint;
managed paths must remain inside their own root. Symlink aliases and paths into
another environment are refused. The systemd unit remains in systemd's normal
user configuration directory.

Dev state and logs live in `~/.local/state/build-dev/`, with builds under
`builds/<full-commit>/build-bridge`, verification records in `buildctl.json`,
a pairing candidate in `buildctl-candidate`, an unverified attempt marker in
`buildctl-pending`, and a management lock in
`buildctl.lock`. No identity contents are read or printed. Known secret fields
and inherited credential values are redacted from public output. Failed Cargo
builds, failed service installs, and unexpected deployment worker failures
show up to 40 redacted lines of stderr. Buildctl checks the entire capture for
credentials and private locations before choosing the tail. Installer and
unexpected-worker diagnostics mask URLs and paths. Cargo masks URLs and
paths within configured bridge state roots, including home-relative forms.
For the temporary Cargo source and target directories, it masks the staging
prefix and keeps the file suffix and line and column numbers. Compiler paths
outside the bridge state roots stay readable. Other subprocess failure
diagnostics are suppressed. Pairing emits only the expected public
approve link while the bridge waits for approval. All inherited `BRIDGE_*`
variables are removed from both Cargo build and bridge invocations; channel and origins are
set from the registry. The parent shell's environment stays unchanged.

## Bridge commands

```bash
scripts/buildctl --env dev bridge deploy             # origin/dev; fetch first
scripts/buildctl --env dev bridge deploy <ref>
scripts/buildctl --env dev bridge pair
scripts/buildctl --env dev bridge status
scripts/buildctl --env dev bridge logs
scripts/buildctl --env dev bridge logs -f
scripts/buildctl --env dev bridge rollback
scripts/buildctl --env dev bridge prune --keep 3
scripts/buildctl --env dev bridge workspace-location <project-id> <path>
scripts/buildctl --env dev bridge workspace-location <project-id> --default
```

Deploy and rollback run in a transient systemd user service. It owns the
migration and management locks for the entire operation, including verification
and the record write. If systemd cannot launch it, the CLI fails before changing
the bridge. The service uses the same Python environment and the caller’s
`PATH`, `HOME`, and any configured `CARGO_HOME`, `RUSTUP_HOME` and
`RUSTUP_TOOLCHAIN`. Other environment settings come from the user manager.

The CLI waits for the service and reports its result. Stopping the bridge can
end the calling agent session, but the service continues independently. After
reconnecting, check `bridge status` for the expected `current` commit, an active
unit and `activation_pending: false`. Check `bridge logs` if verification failed.
A second mutation while the worker holds the locks fails immediately.

Deploy resolves the ref to a full commit, refuses commits predating the required
dev isolation fixes, builds in a temporary detached worktree with
`nice -n 10 cargo build --release --locked --bin build-bridge`, stages the binary
atomically, and removes the worktree. Successful builds stay quiet; failed builds
show the last 40 sanitized stderr lines so compiler errors can be diagnosed.
Individual lines over 4 KiB are omitted from the displayed tail.
Staged binaries are immutable and reused for the same commit. The service
installer runs quietly on success. On failure buildctl reports its exit code
and redacted stderr. Undecodable bytes that remain after redaction appear as
replacement characters. Before writing the unit, the installer makes a
read-only pairing status request. It retries a transient request failure once.
If the API asks for more than two seconds before retrying, the installer
reports the failure immediately. A definitive pairing response ends the
check. The installer runs its unit activation steps once after approval.

After installation,
systemd is reloaded, the dev unit is stopped, log positions are sampled, and the
unit starts again. Up to 60 seconds are allowed for an active unit, the running
executable's SHA-256 matching the staged binary, and fresh transport evidence.
This is a new `relay: authenticated` log entry for WebRTC or a ready HTTPS
marker for the new PID and systemd invocation. Rotation or truncation resets
the log position.
Only then does one atomic record advance current/previous. Mutating bridge
operations are serialized with a nonblocking lock.

On an unpaired machine, the first deploy stages a candidate and fails the install
gate. Run pair, approve the link on dev, then deploy the same ref again. The
candidate remains available after install/verification failure. `paired` in
status means identity-file existence, not confirmed server approval.

Status reports the real `/proc/<pid>/exe` path and digest even when it is a
legacy binary outside the managed tree. Such a process is marked unmanaged,
with no invented commit. Taking over the legacy service records the first
verified current commit with previous unset; neither deploy nor prune deletes
its externally staged binary.

An activation attempt sets `activation_pending` before installation. It clears
only after verification and the atomic record write. Older deployments with a
candidate different from `current` also count as pending. A failed verification
leaves the records unchanged even if the service or unit has changed.

- With a pending attempt, `rollback` reinstalls and verifies `current`, preserving
  `previous`. This works with just one verified build. A failed recovery can be
  retried. Without any verified build, use pair and deploy instead.
- Otherwise, `rollback` needs a verified `previous`. Success swaps the two
  records so the change can be reversed.

Rollback replaces the pairing candidate
with its target before installation, so even a failed attempt cannot leave pair
pointing at a stale deployment candidate. It preserves any launcher already
beside that staged build; rollback to a bridge predating secrets does not require
the newer runtime installation command. Deploying a pre-secrets ref or pinning
an older release also permits its missing runtime command; other launcher
installation errors remain fatal. There is no automatic rollback. Prune
keeps current, previous, any running managed build, and N newest build directories
(default 3); it removes only directories inside the environment's binary root.

## Workspace location

`bridge workspace-location` chooses where one project's **new** workspaces are
stored, for example on a larger drive. It takes the project id (such as
`proj-1`) and an absolute path without symlinks. The path's parent must exist;
the last directory is created, or may be an empty directory you own. The command
marks the directory with an id and records it in
`worktrees/workspaces/.workspace-locations.json`. It moves nothing, mounts
nothing and does not restart the bridge: the setting applies at the next bridge
start.

- Existing workspaces keep their paths, branches and reviews. Other projects are
  unaffected. `--default` sends new workspaces back to the standard directory;
  workspaces already in the location stay there and keep loading.
- If the drive is missing, the bridge refuses new workspaces for that project and
  never falls back. Workspaces on other drives stay usable. Mount the drive before
  the bridge starts; if it was missing at start, restart the bridge once it is back.
- A bridge from before this setting ignores it. After a rollback to one,
  workspaces in the location are not listed until a newer bridge runs again;
  their files are untouched.
- Refused: paths overlapping a bridge state directory or another location,
  directories others can write to, and a known location whose marker is gone.
- Checkouts still share the source repository's Git data where it already is.
  Only working files and build output move.

To verify after an authorized deploy (examples use `proj-1` and `~/Projects` on
XFS):

1. Save the workspace list and `git worktree list --porcelain`.
2. Run `bridge workspace-location proj-1 "$HOME/Projects/.build-workspaces"`,
   then restart the bridge from a local terminal as described in `AGENTS.md`.
3. Create one test workspace. `findmnt -no FSTYPE -T <its path>` prints `xfs`,
   and a workspace in another project still lands in the standard directory.
4. Restart the bridge. Every saved workspace is listed with the same path and
   branch, an old one opens, and the test workspace is still there.
5. Delete the test workspace. The saved list and worktree list are unchanged.

## Optional dev HTTPS listener

Dev can pass initial or legacy HTTPS settings to the bridge installer from
`~/.local/state/build-dev/http.toml`. Keep this file out of git, owned by the
current user and mode **0600**. Example (replace the paths with absolute paths
under your own dev state root):

```toml
bind = "127.0.0.1:9443"
origin = "https://bridge.example:9443"
tls_cert = "/home/you/.local/state/build-dev/tls/cert.pem"
tls_key = "/home/you/.local/state/build-dev/tls/key.pem"
allowed_origins = ["https://dev.getbuild.ing"] # optional, 1..16 exact HTTPS origins
```

`bind`, `origin`, `tls_cert` and `tls_key` are required; unknown keys are refused.
Bind must be an explicit IPv4 address or bracketed IPv6 address and a nonzero
port. Origins must use HTTPS with no path (including a trailing slash), query,
fragment, credentials, wildcard or port 0. The optional allowlist accepts one
trailing slash per entry and is passed as comma-separated
`BRIDGE_HTTP_ALLOWED_ORIGINS`. The bridge canonicalizes allowlist entries by
normalizing case, removing the default HTTPS port and removing the trailing slash.
Origins and allowlist entries must be ASCII-only; Unicode and `xn--` punycode
labels are refused. DNS names have at most 253 characters, with 1..63-character
labels that start and end alphanumeric and contain only alphanumerics or hyphens. Trailing dots
and IPv4 aliases such as `127.1` are refused; bracketed IPv6 is accepted.
Origins are limited to 2048 UTF-8 bytes and cannot contain whitespace or controls.
Certificate and key paths must name existing regular files inside the state
root, with no symlinks in any component. The key must also be owned by the
current user and mode **0600**. buildctl checks metadata only; it never opens
certificate or key contents. The bridge loads TLS material.

When present and valid, `http.toml` supplies `BRIDGE_HTTP_ENABLED=true`,
`BRIDGE_HTTP_BIND`, `BRIDGE_HTTP_ORIGIN`, `BRIDGE_HTTP_TLS_CERT` and
`BRIDGE_HTTP_TLS_KEY` to bridge invocations. Invalid settings fail before a
bridge operation creates locks, stages a binary or changes the service. Prod
mutations remain refused. buildctl strips inherited `BRIDGE_*` variables.
Mutation errors name `http.toml` and explain how to fix it or move it aside
to omit the legacy HTTPS environment.
State-root containment for TLS paths is enforced by the environment path guard.

The bridge imports the service environment on first startup and saves its
connection settings in `connections.json` under the bridge state root. Once
saved, those settings control HTTPS across restarts. Use
`build-bridge connections` to change saved HTTPS settings. Deploy and rollback
still pass `http.toml` settings so releases that read the legacy environment can
use them. For those releases, removing `http.toml` removes the HTTP settings at the
next authorized deploy or rollback. An installed unit receives updated
environment settings when buildctl installs it again.

`bridge status` reports `http.configured`, plus `origin` and `bind` for an
enabled saved address. When several addresses are enabled, each has its own
`origin` and `bind` in `http.addresses`. Status reads `http.toml` before `connections.json`
exists. An invalid or unreadable saved file produces `http.configured=false`
and an `http.error` naming `connections.json`. The fields describe the
configuration. Check the bridge logs for listener health. Status is read-only
and exposes no TLS paths or contents.

## Optional dev OpenCode harness

To opt a dev device in, create `~/.local/state/build-dev/opencode.toml` as a
mode `0600` file owned by the bridge service user. Give it one key, `binary`.
Use the absolute path to select a specific native Linux OpenCode executable,
or use `binary = "auto"` to discover an existing installation. The bridge
checks absolute `PATH` directories and their npm installations, the native
OpenCode user install, `~/.local/bin`, and mise's `opencode/latest` install.
An absolute selection always takes precedence. Build skips shims and wrapper
scripts, then checks the first native candidate for stable OpenCode 2.x
starting at 2.6.7. Use an absolute path to select a different installation.
Discovery runs once per bridge startup. Keep the device-specific file out of Git.

The next authorized dev `bridge deploy` sets `BRIDGE_OPENCODE_BIN` in the
installed service. buildctl refuses malformed settings before deployment work
and ignores any inherited value of the variable. To disable the offer, move
`opencode.toml` aside and deploy the current verified SHA again. A same-SHA
deploy reuses the staged bridge binary, rewrites the service without the
setting and restarts it. Use the deployment procedure in `AGENTS.md` from a
separate local or SSH terminal because this restarts the dev agent sessions.

## Optional dev Pi RPC harness

To offer Pi in the Linux dev app and through authenticated Build MCP, create `~/.local/state/build-dev/pi.toml`
as a mode `0600` file owned by the bridge service user. Set its only key,
`binary`, to the absolute path of the installed native Linux ELF executable.
Build requires stable Pi 1.x starting at 1.4.0. Pi uses its normal provider
configuration. Select **Pi** for the RPC harness. Existing **Pi TUI** agents
keep their terminal and saved identity.

```toml
binary = "/absolute/path/to/pi"
```

The next authorized dev `bridge deploy` applies the setting. Invalid settings
stop the deployment before service changes. To withdraw Pi RPC, move `pi.toml`
aside and deploy the current verified SHA again. The dev service is rewritten
and restarted on a same-SHA deploy. Pi TUI remains available and OpenCode uses
its own setting. The next catalog refresh and MCP discovery omit Pi RPC.
Saved Pi RPC agents keep their selection and refuse to start while disabled.
Follow the bridge restart procedure in `AGENTS.md`.

## Prod to dev state cutover

`buildctl migrate --from prod --to dev` is a reversible state migration. It
never starts or stops a unit. **Run the live cutover only in a window Zech picks.**
These commands are an operator runbook, not authorization for an agent to access
live state or services. Do not test against live roots; pytest uses temporary
homes and the separately authorized snapshot is for offline rehearsal only.

The source is `~/.build`; the target is `~/.local/state/build-dev`. Dev keeps its
own identity and pairing, including `tasks/http-endpoint.json` and its sibling
`http-endpoint.json.lock`. These device-owned files retain the target's bytes
and permissions; source endpoint records and locks are excluded even when the
target has none. Migration copies config, projects, provider recovery,
review receivers, task state and attachments, resume rosters and local harness
sessions. It uses SQLite's online backup API, rewrites prod state paths, verifies
table counts/record IDs, worktree references and attachment hashes, and retains
a backup for rollback. Logs, builds, deployments, rollouts, backups and project
scratch and the device-local `secrets/` vault (key and encrypted values) are
excluded, except exact database-referenced project scratch directories
whose names match `<Project>-<12hex>`; those referenced directories are copied.
Secret metadata in SQLite/history may survive migration or a database-only
backup while its values remain unavailable. A target containing a `secrets/`
entry is refused even with `--force`: migration cannot copy its vault into
staging or retain it in a rollback backup alongside a replaced metadata DB.
Rollback also refuses a `secrets/` entry in either its current target or its
backup, before changing shared remotes or renaming either state tree. It checks
again at restore admission, including entries created after rollback preflight.
Missing references needed by live registered workspaces are a hard verification
failure. Deleted workspace and receiver exceptions are described below. Rehearsal reads
the supplied snapshot and checks existence of shared worktree directories;
it never edits shared repository configuration. Review receiver Git URLs in shared repositories also need
the reversible migration update. Source repositories and worktrees under
`~/Projects` and `~/Projects/.build-worktrees` stay in place.

Real migration reads only stopped state: database, WAL and shared-memory files
are copied through nofollow descriptors into a private 0700 directory, then
stdlib SQLite performs online backup and integrity checks there. A dry-run with
active units instead takes a stdlib online snapshot after nofollow/type checks
and reports `preview: source was live`. It never writes dev state, and its
snapshot and output are never accepted as cutover input; a real run always
checks stopped units and reads the source again.

The migration writes `migration-roots.json` in dev state. Subsequent buildctl
bridge installation reads it to set `BRIDGE_PROJECTS_DIR` and `BRIDGE_WORKTREES`.
Shared roots must be absolute paths without symlink aliases and outside either
state root. An existing installed unit does not acquire these settings until
`bridge deploy` installs it again.

At the selected window, from a checkout containing this command:

1. Inspect the dry-run counts and refusals. Dry-run changes no persistent state
   (SQLite may update transient WAL shared-memory reader marks):

   ```bash
   scripts/buildctl migrate --from prod --to dev --dry-run
   ```

2. The operator stops both bridges and confirms both report `inactive` or
   `failed`, the two states accepted by the tool. `systemctl is-active` returns
   exit 3 for these stopped states; any other state needs investigation before
   continuing. Neither bridge may manage the shared roots
   during the final copy:

   ```bash
   systemctl --user stop build-bridge.service build-bridge-dev.service
   systemctl --user is-active build-bridge.service
   systemctl --user is-active build-bridge-dev.service
   ```

3. Apply and save the printed backup path and verification report. Keep the
   sibling `<backup-path>.json` rollback manifest with the backup directory. A non-fresh
   target is refused unless its replacement is intentional; add `--force` only
   after reviewing what will be replaced. Target Unix sockets (including
   `mcp.sock` and `mcp.sock.secrets`) are skipped during staging because the
   bridge recreates them; the rollback backup retains the original target.
   Source sockets and all other unsupported file types still fail copying. `--prod-stopped` is an assertion in
   addition to the checked service states:

   ```bash
   scripts/buildctl migrate --from prod --to dev --prod-stopped
   ```

4. Keep prod stopped. Deploy the reviewed dev ref through buildctl, which installs
   the shared roots in the unit before starting dev. Replace `<validated-ref>`
   with the selected commit. Do not directly start the old dev unit:

   ```bash
   scripts/buildctl --env dev bridge deploy <validated-ref>
   scripts/buildctl --env dev bridge status
   scripts/buildctl --env dev bridge logs
   ```

   Open dev and check projects, tasks, attachments, workspaces and resumed agents.
   Harness session IDs and the resume roster are preserved. Pi sessions under
   the state root are copied; external Claude/Codex session stores are never
   copied or rewritten. Project conversations use their shared source repository
   as the process CWD even though their scratch checkout address moves. Keeping
   those source repositories in place preserves directory-scoped session lookup.
   Historical session IDs alone do not guarantee that a
   provider can resume a session; confirm important in-flight agents manually.

If publishing fails, the error reports the retained backup path. Keep that
backup and its sibling JSON manifest; the same rollback command recovers a
partially published migration and mixed old/new review remote values. A durable
marker distinguishes Git validation failures with no edits, so those cannot
prevent restoring dev state. After a killed process, Git may retain `config.lock`
files: inspect the affected repositories and confirm no Git process owns a lock
before the operator removes it and retries rollback. The tool never removes
another process’s Git locks.

The report separates missing roots of terminal operations, finished runs, closed
tasks, reclaimed workspaces, archived worktrees, historical session lineage and
cancelled deliveries, with counts and samples. `historical_worktrees` also
reports `deleted_workspaces` and `review_receivers`. The live workspace manifests
are authoritative; stale database workspace rows do not make a workspace live.
A checkout reference below `workspaces/<project>/<workspace>` is historical
when that whole workspace folder is missing and no live manifest requires it,
even when linked tasks remain open. A missing child checkout inside an existing
workspace still fails. Persisted run/task/reclaim evidence continues to apply;
reclaim eligibility alone is not deletion. Live workspace paths always remain
mandatory. Historical records are preserved and their structured paths are
still rewritten.

The report includes `review_receiver_policy`: a missing receiver below the
source state’s `review-receivers/<name>.git` is historical if no live workspace
uses it, or all linked PRs are merged. This follows the bridge’s receiver
retention rules: closed/rejected PRs with live workspaces can still need their
receivers; legacy snapshot reviews and nonterminal/unknown PR statuses also
retain them when linked to a live workspace. Reviews, bindings and task workspace
links establish live use. Pending/failed/interrupted openings on live workspaces
retain their recovery receiver. Pending capture candidates also retain it;
non-succeeded merge intents are conservatively treated as unsettled, and
succeeded intents with requested external pushes need matching successful push
steps before their receiver can be historical. Any direct receiver reference in a live manifest
is mandatory, and any live use wins when several reviews share a receiver.
Existing receivers still verify normally. Missing attachments and paths outside
these checkout/receiver exceptions remain strict failures. Queued/uncertain
operations and retryable failed intents whose target workspace has gone are
listed as undeliverable stale records with IDs and targets, without changing
statuses. Missing roots for live or unknown targets fail verification.

The first dev bridge startup creates a device-local `secrets/` vault, even if
no secret was uploaded. Once that entry exists, this state rollback is refused;
`--force` cannot bypass the vault boundary. Keep both bridges stopped while
choosing recovery, and keep the existing vault at its original location: its
key is needed for any retained values. Do not delete it or move it into a
`.retired-…` directory or rollback backup to make this command pass.

Prefer a forward fix in the current dev state. Preserve the migration backup
and its manifest, obtain a reviewed fix ref, then intentionally deploy that ref
with `scripts/buildctl --env dev bridge deploy <forward-fix-ref>` and validate
dev as above while prod stays stopped. This retains the current state and vault.
If a forward fix is unsuitable, arrange an operator-reviewed metadata-only
restore to a newly provisioned, clean device-state destination using the
supported backup/migration procedure, with the vault excluded. This CLI has no
arbitrary-destination or vault-retirement option; coordinate that procedure
before changing state paths or retiring a vault. If startup refuses a foreign
or unregistered key, stop the bridge, preserve the vault and metadata together,
and arrange an operator-reviewed restore of matching state or the fresh-state
procedure above; never delete the key to force startup. Normal Build backups do not
contain secret values; a user-managed value backup is a separate recovery input.

When neither the target nor the backup has a vault entry, to roll back first
have the operator stop dev and confirm both bridges are
`inactive` or `failed`. Restore using the exact backup path printed by migration, then have
the operator restart prod:

```bash
systemctl --user stop build-bridge-dev.service
systemctl --user is-active build-bridge-dev.service
systemctl --user is-active build-bridge.service
scripts/buildctl migrate --from prod --to dev --rollback <backup-path>
systemctl --user start build-bridge.service
```

Rollback restores the previous dev state and shared Git URL changes; it keeps
the migrated state in the reported `.retired-…` directory and marks the backup
manifest `rolled_back`. It does not
merge work created after cutover back into prod. Inspect/export such work before
rollback. Leave dev stopped; before using restored dev state again, deploy its
intended ref through buildctl to refresh its unit environment. Never run both
bridges against the adopted repositories and worktrees at once.

## Hosted app and relay

```bash
scripts/buildctl --env dev app deploy <ref>
scripts/buildctl --env dev app deploy <ref> --force
scripts/buildctl --env dev app status
scripts/buildctl --env dev status
```

App deploy resolves a commit, fetches the environment's branch, checks ancestry,
and pushes that commit to the branch. A non-fast-forward is refused unless
`--force` is explicit; that path uses an exact `--force-with-lease` against the
fetched tip. Concurrent branch changes refuse the forced push. No tags,
workflow dispatches or other branches are touched. The target ref must include
the dev deployment workflow; moving `dev` triggers its deploy-only hosted flow
([dev deployment contract](../../deploy/k8s/dev/README.md#automatic-deployment-and-branch-ownership)).

App status reads `/app/static/version.json` and the latest deployment workflow
run with `gh` by workflow name. Dev's deploy workflow runs from `dev`. The reported public version and workflow run can differ
while a deployment is pending, failed, or superseded; status reports both rather
than asserting they are the same revision. Endpoint and workflow failures are
reported independently, preserving whichever status is available. The combined
status command includes both local bridge and hosted status.

## Dev TURN usage

From a private operator terminal with permission to exec in the `build-dev`
app pod, set `DEV_CONTEXT` to the verified Kubernetes context or pass it with
`--context`. The command reads stored usage from the dev app database. It
requires no Cloudflare credentials on the operator machine.

```bash
scripts/buildctl --env dev turn report
scripts/buildctl --env dev turn report --context "$DEV_CONTEXT" --month 2026-12
```

The default is the current UTC month. The JSON report identifies accounts by
UUID and gives their estimated TURN egress in bytes, the median and maximum,
untagged and unknown usage, and reporting delay. Check when the collector last
polled before interpreting a low total. Cloudflare data can be sampled or
late. See the [dev deployment guide](../../deploy/k8s/dev/README.md) for setup.

## Hosted account policy

`account set` changes a Build role (`--type member` or `--type admin`),
connection grants, plan or individual allowances independently. It returns the old
and new policy and writes an audit row for each committed change. `--dry-run`
returns the proposed policy without writing it. Dev uses an explicit `--context`
or `DEV_CONTEXT` and the `build-dev` namespace.

Use `--build-webrtc on|off` and `--build-tunnel on|off` for independent
grants. Each has its own revision and changes only when the policy changes.
An inherited (`null`) tunnel grant follows existing access or the invite
default on a compatible pairing. On migration an existing false tunnel policy
stays denied until reviewed. Granting a tunnel leaves legacy setup disabled
where it was disabled. Withdrawing it also clears legacy access. A WebRTC
withdrawal can cut off a device's only working route. Check for another
route before withdrawing either grant.

The legacy `--tunnel-access on` enables old provisioning and returns the
tunnel grant to inheritance. Either tunnel flag set to `off` explicitly
denies the grant, even for an account with no legacy access. Supply only
one tunnel flag per command. Upgrade all issuer and worker instances before
changing grants. Keep grant-aware versions during rollback once independent
connections are active. Old versions can ignore denials, create tunnels
automatically or retire assignments that depend on the new policy.

The **Invite-only alpha** plan includes 10 GB of TURN egress per UTC month
and three hosted tunnel slots. These alpha allowances are reported only.
Changing a role or plan grants no access to Skrift administration or tunnels.
Override one field or several, keeping any omitted values. Use `default` on
each field to remove the override and inherit the plan or its allowances.
The audit records `null` for an inherited field. Changing the plan alone
keeps any explicit limit overrides.

```bash
scripts/buildctl --env dev account set --user-id "$USER_ID" --plan invite_preview --turn-limit-bytes 25000000000 --tunnel-limit 4 --dry-run
scripts/buildctl --env dev account set --user-id "$USER_ID" --plan default --turn-limit-bytes default --tunnel-limit default --dry-run
```

Check the target UUID and proposed policy before omitting `--dry-run`.
During upgrades, wait for the new app image before changing account policy.
Downgrading the plan migration removes overrides and retains the audit trail.

A Zech-authorized production operator runs `account lookup` and `account set`
with `--env prod --context do-nyc1-production-hosting`, which targets `8ly`.
`lookup` reads one exact email from stdin and returns its UUID and active state
on stdout. Keep both in a private operator terminal. `set` requires
`--authorize-prod` and a `--confirm-user-id` equal to `--user-id`, including in
dry runs. The flag asserts authorization the operator already has. Kubernetes
credentials must permit exec on the app deployment and, for `set`, an identity
lookup for the audit record. The pod verifies the issuer and database identity
before accessing account rows. Follow the [production rollout runbook](../../deploy/README.md#production-hosted-tunnels)
for the commands and rollback procedure.

## Offline gates

```bash
nice -n 10 uv sync --frozen --project tools/buildctl
nice -n 10 uv run --frozen --project tools/buildctl pytest tools/buildctl/tests -q
nice -n 10 uv run --frozen --project tools/buildctl ruff check tools/buildctl
nice -n 10 shellcheck scripts/buildctl
```

CI runs these in the `buildctl` job, required by both hosted image-build gates.
Tests use temporary homes and injected git/cargo/bridge/systemd runners, process
executable links and HTTP responses. They build no real bridge, touch no real
service, and make no network calls. Do not use a live environment to run tests.
