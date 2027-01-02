# Agent instructions

Everything an agent working in this repository needs to follow. `CLAUDE.md`
imports this file and holds nothing else; edit this one.

## Read first

**Read [`ARCHITECTURE.md`](ARCHITECTURE.md) before changing `spa/` or `bridge/`.**
It describes the code as it is on main. Per area:

| You are changing | Read |
| --- | --- |
| anything in `bridge/` | [The bridge](ARCHITECTURE.md#the-bridge), then the subsection for the area |
| an RPC verb or push event | [RPC and push events](ARCHITECTURE.md#rpc-and-push-events), [Wire versioning and capabilities](ARCHITECTURE.md#wire-versioning-and-capabilities) |
| alert delivery, panels, inbox counts or snoozes | [Alerts and levels](ARCHITECTURE.md#alerts-and-levels), [Snoozes](ARCHITECTURE.md#snoozes-344), [Alerts and levels in the app](ARCHITECTURE.md#alerts-and-levels-in-the-app), [contract](<planning/v2/Alerts and Levels Contract.md>) and [clock and routing cases](fixtures/api/alerts/rules.json) |
| harnesses, agents, MCP tools | [Harnesses and the agents' slice](ARCHITECTURE.md#harnesses-and-the-agents-slice), [Messages to agents](ARCHITECTURE.md#messages-to-agents), [MCP tools](ARCHITECTURE.md#mcp-tools) |
| transport, relay, WebRTC | [System topology](ARCHITECTURE.md#system-topology), [Relay and direct connection](ARCHITECTURE.md#relay-and-direct-connection) |
| anything in `spa/` | [The SPA](ARCHITECTURE.md#the-spa), and always [Render from cache](ARCHITECTURE.md#render-from-cache) |
| SPA connection or version handling | [Connection state machine](ARCHITECTURE.md#connection-state-machine), [Capability gating](ARCHITECTURE.md#capability-gating) |
| colours or theme | [Theming](ARCHITECTURE.md#theming) |
| "where does X go?" | [Where to look](ARCHITECTURE.md#where-to-look) |

Keep the full project in mind by reading, for intent,
[`planning/v2/E2EE Platform Scope.md`](<planning/v2/E2EE Platform Scope.md>)
(architecture, task lifecycle) and
[`planning/v2/UI Design Brief for E2EE Platform.md`](<planning/v2/UI Design Brief for E2EE Platform.md>)
(web client UX). The other specs and plans live beside them in
[`planning/v2/`](planning/v2/). They record intent and can lag behind: **where a
spec disagrees with the code or `ARCHITECTURE.md`, the code and
`ARCHITECTURE.md` win.** Build what was asked, then amend the spec to match.

## About this project

Build is an agentic IDE for developers. Manage coding agents on your machines with git-native review.
Use the browser or desktop app to track tasks, review changes and make your own
edits. The bridge runs on the machine that runs your agents.

Design rules:

1. Everything is files + git + agent processes on the user's machine.
2. Enforcement by observation, not permission. Make what the agent did legible
   (the git diff); the human decides.
3. The terminal is the basement: always accessible, never the default view.
4. Review (plan + diff) is the product.
5. The bridge is RPC + push events. Product logic lives in the SPA; logic that
   must run while no client is connected stays in the bridge as a service,
   isolated from the RPC and event layer.
6. Every SPA view paints from the cache and never from connection state. Pulls
   and pushes write to the cache, then the view redraws (see Working rules).

## Working rules

- Always use TDD: write the test first, watch it fail, make it pass.
- Small dev changes get focused checks, a review and a prompt dev rollout, not
  the full suites. See [Validation scope](#validation-scope).
- Always commit your changes as you make them.
- Run gitleaks before every push and semgrep before you post ready (commands below). The roll gate runs both again on every merge.
- Security checklists must be 100/100. The feature checklists live in
  `planning/v2/*Security Checklist.md`.
- One task per branch, branched from `dev`. Nothing merges without a review.
- **SPA rendering draws from the cache, never from connection state.** Every
  view renders from the local cache and assumes it is up to date. Nothing
  draws based on the status of a connection or is aware of the connection
  state machine's status, unless a render state showing that status is truly
  needed (generally never). While a device is connecting, everything renders
  from the local cache as if it were connected. New code follows the rule. The
  places today's code departs from it are listed under "Current exceptions" in
  [Render from cache](ARCHITECTURE.md#render-from-cache). They are not
  precedent.
- SPA and web use Node 22.23.4 and npm 12.0.2 (their `.nvmrc` and
  `packageManager` pins). Their portable `package-lock.json` files are committed.
  From the repo root, first run `nice -n 10 npm ci --prefix transport/js
  --ignore-scripts`, then `cd spa && nice -n 10 npm ci --legacy-peer-deps`
  or `cd web && nice -n 10 npm ci`. SPA `.npmrc` also records
  `legacy-peer-deps=true`; both consumer `.npmrc` files disable install scripts.
  They also require registry versions to be at least seven days old when
  resolving new dependencies; existing locked resolutions remain frozen.
  When changing dependencies, use `npm install --legacy-peer-deps` in SPA or
  `npm install` in web and commit the corresponding lock with the manifest.
  A deliberately reviewed younger release may use a one-command exact-package
  `--min-release-age-exclude=package-name` exception with `--ignore-scripts`;
  the SPA/web READMEs show the command. Never persist an exception or wildcard
  in `.npmrc`; record the reason and exact version in the dependency review.
  Keep transport's own locked dependencies installed: npm links the local
  binding to `transport/js`, whose dependencies resolve from that directory.
  (`landing/` and `desktop/` retain their own committed locks and install policy.)

## Working against dev

Task branches start from `origin/dev` and pass through the serial merge gate
into `dev`, the integration branch. A push to `dev` runs its own deploy-only
workflow: image builds gate the dev rollout, with no CI tests or lint. The merge
gate does not need the full suites for a small change
([Validation scope](#validation-scope)). Once a change is reviewed and merged,
ship it to dev promptly so it gets dogfooded, then check the changed behavior
there; a green rollout alone is not that check. If it fails, fix forward with a
reviewed change or roll back. Validate changes on
`https://dev.getbuild.ing/app/` and `wss://relay-dev.getbuild.ing` before
promotion. Before an authorized fast-forward to `main`, run
[`scripts/full-tests.sh <full-sha>`](docs/full-tests.md) on the exact reviewed
dev commit. A successful run writes its GitHub status. Use `--no-publish`
for local verification without status-write authorization. On push, main's
`CI and deploy` requires that status, hosted platform checks, the secret scan
and the change filter before either image builds. Manual dispatch runs all
checks on GitHub.
See [`deploy/k8s/dev/README.md`](deploy/k8s/dev/README.md#automatic-deployment-and-branch-ownership)
for branch ownership and rollout safety. Push only where your task authorizes.

**`buildctl` is the only supported management entry point for authorized agents
working against non-production environments.** Use `scripts/buildctl --env dev …`
or `uv run --frozen --project tools/buildctl buildctl --env dev …` from this
checkout. Every invocation requires an explicit environment; the offline cutover
command instead names both with `migrate --from prod --to dev`. Production bridge
rolls and production deployments still need Zech's authorization and keep their
current path. Alongside status and bridge logs, `buildctl --env prod` supports
read-only account lookup and explicitly confirmed account policy changes by a
Zech-authorized production operator.

```bash
scripts/buildctl --env dev status
scripts/buildctl --env dev bridge deploy          # origin/dev; fetch first
scripts/buildctl --env dev bridge deploy <ref>
scripts/buildctl --env dev bridge status
scripts/buildctl --env dev bridge logs -f
scripts/buildctl --env dev bridge pair
scripts/buildctl --env dev bridge rollback
scripts/buildctl --env dev bridge prune --keep 3
scripts/buildctl --env dev app deploy <ref>         # fast-forward dev
scripts/buildctl --env dev app status
```

### Deploying or rolling back the dev bridge

`bridge deploy` and `bridge rollback` stop and restart the dev bridge. That
ends every Build agent session and terminal tab served by it. In Build task
#1632 the deploy session returned no exit and the bridge stayed stopped for
nearly 12 hours; the cause of that interruption is unconfirmed.

buildctl now runs the whole operation (build, install, restart, verification
and the record write) in a transient systemd user service, the worker. The user
manager owns it, outside the bridge and its agent scopes. It holds the migration
and management locks until it exits and has no time limit; only verification is
bounded, to 60 seconds after start. The command you run just launches the worker
and waits for it. The worker's output goes only to that caller, through unnamed
temporary files. If the caller dies (with an agent session, a closed terminal,
Ctrl-C or an external `timeout`) the worker keeps running, but its printed
result and diagnostics are lost. systemd removes the unit when it exits. Do not
wrap buildctl in `timeout`, `nohup` or another `systemd-run`; they add nothing,
and a timeout stops only the waiting caller, never the operation.

**Before an authorized rollout**, open a local terminal or SSH session on the
bridge host as the bridge's service user, not a Build agent or Build terminal
tab. Keep it open until verification passes; it is your recovery access while
the bridge is down. `loginctl show-user "$USER" -p Linger` should print
`Linger=yes` so the user manager, and with it the worker, outlives any login.
Be the single writer: one operator runs `bridge deploy`, `rollback`, `pair` and
`prune`, one at a time, and no agent runs them meanwhile. The worker runs the
buildctl and Git repository of the checkout you start it from, with your `PATH`,
so check that checkout and toolchain first:

```bash
cd /absolute/path/to/Build   # keep untouched until the worker exits
git fetch origin
git status --porcelain                    # must print nothing
git diff --quiet HEAD origin/dev -- tools/buildctl scripts/buildctl && echo buildctl current
sha='<approved-full-commit-sha>'
git cat-file -e "$sha^{commit}" && echo target present
uv --version && git --version && cargo --version && rustc --version  # the worker's PATH
systemd-run --version | head -n 1         # systemd 254 or newer
units=$(systemctl --user list-units --type=service --no-legend --plain --full) &&
  ! printf '%s\n' "$units" | grep -F 'buildctl.worker --env dev bridge' &&
  echo no worker running
scripts/buildctl --env dev bridge status
```

Save that status. Note `current`, `previous` and `running.commit`;
`activation_pending` must be `false`, otherwise an earlier attempt is unverified
and needs recovery first. For an app-and-bridge rollout, deploy the app first
and check its workflow, app SHA and health. Then run the deploy with its output
in a file:

```bash
runs="$HOME/.local/state/buildctl-dev-runs"; install -d -m 700 "$runs"
started=$(date '+%Y-%m-%d %H:%M:%S')
log="$runs/$(date -u +%Y%m%dT%H%M%SZ)-deploy.log"
printf 'started=%s\n' "$started" >"$log"
scripts/buildctl --env dev bridge deploy "$sha" >>"$log" 2>&1; echo "exit=$?" >>"$log"
cat "$log"
```

Use `bridge rollback` in place of `bridge deploy "$sha"` for a rollback.
`exit=0` comes with one JSON line holding `current`, `previous` and the
transport evidence. `another buildctl bridge operation is running` means a
worker still holds the locks: watch it, do not retry.

**If the caller was lost** (no `exit=` line, a signal exit of 130, 137 or 143,
or the terminal died), the worker's exit is unknown. Do not launch anything
again until the checks below settle the outcome; while a worker holds the locks
a second deploy or rollback is refused anyway. Set `started` from the log if the
shell is new, then wait and look for the worker:

```bash
until units=$(systemctl --user list-units --type=service --no-legend --plain --full) &&
    ! printf '%s\n' "$units" | grep -F 'buildctl.worker --env dev bridge'; do
  sleep 30   # a worker is listed, or the user manager could not be read
done
found=$(journalctl --user --since "$started" -g 'buildctl\.worker --env dev bridge' \
  -o cat --output-fields=USER_UNIT) || found=
unit=$(printf '%s\n' "$found" | sed '/^$/d' | sort -u)
if [ -z "$unit" ] || [ "$(printf '%s\n' "$unit" | wc -l)" -ne 1 ]; then
  echo "stop: expected one worker unit since $started, found: ${unit:-none}"
elif journalctl --user -u "$unit" -o cat |
    grep -E "Failed with result|status=[1-9][0-9]*/"; then
  echo "worker failed"
elif journalctl --user -u "$unit" -o cat | grep -F 'Deactivated successfully'; then
  echo "worker exited 0"
else
  echo "exit unknown: rely on the completion checks"
fi
```

The loop ends only once the user manager answers with no worker listed; an
error from `systemctl` keeps it waiting, because liveness is then unknown.
`stop` means the journal could not be read, or found no unit or several. Run
`journalctl --user -u <unit> -o short-iso` for each listed unit, match its start
time and command line (`bridge deploy <sha>` or `bridge rollback`) to this
attempt, and assign no exit until one matches. Only an explicit line counts as
the exit. The user manager logs a clean exit at debug level, so `Deactivated
successfully` is usually absent and start lines alone mean unknown, as does a
cut-off or rotated journal. Whatever the journal says, the completion checks
below decide whether the deployment happened. `activation_pending` alone does
not: it stays `false` while the worker builds, before anything is installed.

**Verify actual completion**, after either path:

1. `systemctl --user list-units` succeeds and lists no `buildctl.worker` unit.
2. `bridge status` shows `state: active`, `activation_pending: false`, `current`
   equal to the target and `running.managed: true` with `running.commit` equal
   to the target. `managed` means the live executable's sha256 matches that
   staged build.
3. `bridge logs` shows fresh startup evidence for the new process: `bridge
   transport: <running.pid> <invocation> hosted-ready` (or `personal-ready`), or
   a new `relay: authenticated` on the WebRTC path.
4. `https://dev.getbuild.ing/healthz` and `/readyz` return 200,
   `https://relay-dev.getbuild.ing/health` answers, and the dev app reconnects
   to this bridge.

buildctl only clears `activation_pending` and advances the records after the
unit is active, the live `/proc/<pid>/exe` digest matches the staged binary and
that fresh evidence appeared. A staged binary under
`~/.local/state/build-dev/builds/<sha>/` is only a candidate.

**To recover** after the worker has exited, read `bridge status` and
`bridge logs`, then decide from `activation_pending` and `current`:

- `activation_pending: false` with `current` and `running` unchanged: the
  attempt stopped before installing anything (refused ref, build failure, held
  lock). The bridge was not touched. Run the deploy again from this terminal to
  see the error.
- `activation_pending: true` with `current` set: activation is unverified and
  the unit may be stopped or running the candidate. `bridge rollback` now
  reinstalls and verifies `current` and leaves `previous` as it is. It works
  with a single verified build and can be retried. A reviewed forward fix via
  `bridge deploy` also clears it.
- `activation_pending: false` and the verified `current` is the release to
  leave: `bridge rollback` goes to the verified `previous` and swaps the two
  records, so running it again reverses it. It refuses `no previous verified
  build` when `previous` is unset; deploy a known-good full SHA instead.
- `current: null` (first deployment, or a legacy bridge that status reports as
  unmanaged with no commit): there is no verified build and rollback refuses. On
  an unpaired machine the first deploy fails the install gate: run `bridge
  pair`, approve the printed link on dev, then deploy the same SHA again.
  Otherwise deploy a known-good full SHA.

Read `activation_pending` again before every rollback, because it decides the
target. Run recovery with the same log capture and the same completion checks.

See [`tools/buildctl/README.md`](tools/buildctl/README.md) for recovery,
configuration, requirements and offline checks. Never bypass `buildctl` by
setting inherited `BRIDGE_*` variables or running a bridge binary by hand. The
[prod-to-dev migration runbook](tools/buildctl/README.md#prod-to-dev-state-cutover)
requires a Zech-picked window and operator-stopped bridges. Building/testing the
tool does not authorize a live cutover. After migration, use `bridge deploy` to
install shared-root settings before dev starts; migration never starts/stops
services.

## Code rules

Code must be clean and readable. Names should be descriptive and self
documenting. Everything should be DRY when it makes sense. Polymorphism should
be the preferred approach over conditionals; cyclomatic complexity must be kept
low. Favor deep modules with narrow interfaces for isolation and
understandability, but never let functions, classes, files, etc. become
excessively long.

## Complexity gates

Every tier caps how complex one function may be, and CI runs the cap:

| tier | rule | gate |
| --- | --- | --- |
| `skriftapp/` | ruff `C901`, max-complexity 10 | `uv run --frozen ruff check buildapp` |
| `bridge/` | clippy `cognitive_complexity`, threshold 15 (`bridge/clippy.toml`) | `nice -n 10 cargo clippy --all-targets -- -D warnings` |
| `spa/` | eslint `complexity`, max 10 (`spa/eslint.config.js`) | `nice -n 10 npm run lint` |
| `*.sh` | shellcheck | `git ls-files '*.sh' \| xargs shellcheck` |

The functions that were already over the cap when the gates landed carry a
one-line ratchet annotation — `# noqa: C901`,
`#[allow(clippy::cognitive_complexity)]`,
`// eslint-disable-next-line complexity` — each naming its score and what would
retire it. They are debt, listed so main is green, not permission. The counts
are pinned by `bridge/tests/complexity_ratchet.rs` and
`spa/test/complexityRatchet.test.js`.

**The rule: no PR adds to a ratchet list.** Removing one is welcome in its own
commit. A new function over the cap is split, not annotated.

## Gates

### Validation scope

**Small changes** run only the checks that cover them, before review, in the way
[Running gates](#running-gates) describes:

- **SPA:** the affected unit tests, plus a narrow Chromium test that renders the
  changed view and exercises its interaction. From `spa/`:
  `npx vitest run test/<unit>.test.js test/browser/<view>.test.js`, or on a
  machine with a heavy-build policy
  `../scripts/heavy-build.sh --short-test` with the same files. Also run
  lint and the build.
- **Bridge:** the affected tests, such as `cargo test --test <suite>` or
  `cargo test --lib <module>`, plus `cargo fmt --check` and `cargo build`. After
  the rollout, smoke-test the changed behavior on the live dev bridge and check
  it with `buildctl --env dev bridge status` and `bridge logs`. The rollout
  itself follows
  [Deploying or rolling back the dev bridge](#deploying-or-rolling-back-the-dev-bridge).
- **Other tiers:** the affected tests and that tier's linter.

**Risky changes** run wider checks before merge, up to every affected tier's
full suite. Risky means auth, crypto or other security boundaries, migrations or
stored data, wire protocol or compatibility, concurrency or process lifecycle,
dependencies, build or deploy tooling, and broad refactors. If unsure, treat the
change as risky.

**Full suites** run periodically against `dev`, outside the feature queue: by
default daily, in idle capacity, when `dev` has changed. The project coordinator
schedules them. Don't run them for each small change.

Every change, whatever its size, still needs its review, the scans below, the
security checklists and the heavy-build gate. Production rules don't change:
the exact commit must pass full validation, and production rollouts need
Zech's authorization.

### Running gates

Run every gate under `nice -n 10`: gates run on the same machine as the bridge
and apps they test, and niced they lose to both. **Judge every gate by its exit
code**, never by grepping its summary: a suite can print "passed" and still
exit non-zero.

```bash
cmd > /tmp/gate.log 2>&1; echo "exit=$?"
```

On a busy Linux bridge host, agents can queue the heaviest gates across
workspaces with `scripts/shared-gate.sh bridge-test`, `scripts/shared-gate.sh
bridge-clippy` or `scripts/shared-gate.sh spa-test` from the repo root after
the usual dependency setup. Up to three gates run at once
(`SHARED_GATE_SLOTS`, 1–9, sets how many; 1 is a strict one-at-a-time queue).
Each runs the corresponding niced command below with up to four Cargo jobs,
Rust test threads or Vitest workers, and never more than its share of the CPUs
(`nproc` divided by the slots). `spa-test` runs
on the Node `spa/.nvmrc` pins: the one on `PATH` when it is that version,
otherwise the copy mise or nvm installed, and it stops if there is none. Only
invocations of this helper sharing the same home directory queue behind each
other. The helper uses util-linux `flock` and returns the gate's exit code. Run
`nice -n 10 scripts/test-shared-gate.sh` to check the helper offline.

**On a machine with a heavy-build policy, every heavy command goes through
`scripts/heavy-build.sh`.** Heavy means anything that compiles Rust, SPA
installs, tests and builds, and the bridge Pi-extension fixture commands. Write
`../scripts/heavy-build.sh cargo test` in place of `nice -n 10 cargo test`, and
the same for the rest. `scripts/shared-gate.sh` delegates to it on its own, and
`SHARED_GATE_SLOTS` has no effect there. The gate fails closed when the policy
drive is missing or too full. It runs one heavy job at a time across every
workspace and puts Cargo output, temp files and the npm cache on the policy
drive, with the policy's Cargo job count (`HEAVY_CARGO_JOBS`, one by default),
no incremental cache and reduced debug info. On such a machine the repo's `.cargo/config.toml`
refuses any ungated `cargo` that would compile. Don't work around a refusal:
exit 78 is a machine problem to report, and exit 75 means busy or full.
For a few SPA test files that don't compile Rust, use
`../scripts/heavy-build.sh --short-test test/<file>.test.js ...` from `spa/`:
where the policy turns the short lane on, it runs beside a Rust build instead of
queueing behind it, under a time limit (exit 124).
`cargo fmt`, eslint, ruff, shellcheck and the scans don't need the gate;
`cargo clippy` compiles, so it does. Without a policy (CI, other machines)
nothing changes. `buildctl bridge deploy` builds through the gate of the
checkout you run it from, so deploy from an up-to-date checkout. Never check
the guard with a bridge build: `scripts/test-heavy-build-cargo.sh` uses a tiny
offline crate instead. See [`docs/heavy-builds.md`](docs/heavy-builds.md) for
the policy, how to install and smoke-test it, and its limits.

These are the full commands for each tier. [Validation scope](#validation-scope)
says when to run all of them and when to run a focused subset.

| tier | from | commands |
| --- | --- | --- |
| bridge | `bridge/` | `nice -n 10 cargo test` · `nice -n 10 cargo clippy --all-targets -- -D warnings` · `nice -n 10 cargo fmt --check` |
| bridge vendored webrtc | `bridge/` | `nice -n 10 cargo test --locked --manifest-path vendor/Cargo.toml --lib` (the patched webrtc on the patched rtc, `bridge/vendor/README.md`) |
| bridge Pi extension | repo root, Node 22.23.4 / npm 12.0.2 | `nice -n 10 npm ci --prefix bridge/tests/fixtures --ignore-scripts` · `nice -n 10 npm run --prefix bridge/tests/fixtures test:compaction` · `nice -n 10 npm run --prefix bridge/tests/fixtures typecheck:compaction` (locked test-only compiler and Node types; CI's QA client job runs both for bridge changes) |
| SPA | `spa/` | `nice -n 10 npm ci --legacy-peer-deps` (fresh install; transport first) · `nice -n 10 npm install --legacy-peer-deps` (dependency edits; commit lock) · `nice -n 10 npm run lint` · `nice -n 10 npm test` · `nice -n 10 npm run build` |
| skriftapp | `skriftapp/` | `nice -n 10 uv run --frozen ruff check buildapp` · `nice -n 10 uv run --frozen pytest buildapp -q` |
| landing | `landing/` | `nice -n 10 npm ci` · `nice -n 10 npm test` (builds the Astro page, then reads it back) |
| landing in a browser | repo root | `skriftapp/.venv/bin/python scripts/preview-landing.py`, then `CHROMIUM_PATH=/usr/bin/chromium nice -n 10 node web/landing-check.mjs` |
| sign-in page in a browser (by hand, when `skriftapp/templates/auth/` or `passkey-signin.js` change) | repo root | serve a local dev app whose `auth.methods` is `passkey: {type: passkey}` and whose `redirect_base_url` is its own `http://localhost:<port>` (see `skriftapp/README.md`), seed an open invite on it (`skriftapp/README.md`), then `SIGNIN_URL=http://localhost:<port> INVITE_TOKEN=<raw token> CHROMIUM_PATH=/usr/bin/chromium nice -n 10 node web/passkey-signin-check.mjs`; it creates a throwaway account and spends the invite, so never point it at production |
| desktop | `desktop/` | `nice -n 10 npm test` |
| shell | repo root | `git ls-files '*.sh' \| nice -n 10 xargs shellcheck` |

The [timing workflow](.github/workflows/timing.yml) runs the ignored Git child
cost, daemon under PTY flood, contended maintenance guard drop, terminal
timing tests, and the shared and private owner-commit scale cases at 16 and
32 agents per run in debug. It runs busy app-lock holds, MCP reads, native
reads with the app mutex held, terminal roster replies, cached diffstat and
board replies during refresh, retained task history, long task open, SSE push
latency beside a stalled stream, and bounded-task carrier and aggregate query
latency in release. Default tests keep the virtual-clock pending-admission
join bound and carrier content,
protocol, reporting, and byte checks across all twelve scenarios. The shared and
private owner-commit cases at one and four agents per run also stay in the
default suite. Each timing job builds before its serial timed runs, nightly
and by hand.

Transport is maintained in this checkout; [transport/README.md](transport/README.md)
records ownership, tests and the historical source pin. The dedicated CI job
requires JS/Python and Rust/Python compatibility; missing uv/reference files fail.

The SPA resolves `@build/secure-transport` from `file:../transport/js` within
this checkout. Install that package's locked dependencies before the SPA as
described above. `npm test`
includes the Chromium browser tests (`spa/test/browser/`), which need Chromium
on `PATH` or `CHROMIUM_PATH`. A run that selects a Rust-backed suite
(`CARGO_BACKED_SUITES` in `spa/test/bridgeFixture.js`) first builds the bridge's
test binaries with Cargo, once and outside every test's budget; a cold build
takes minutes, and a build that fails ends the run with Cargo's error. Run
`npx vitest` only from inside `spa/`, so the repo's own vitest runs. It refuses
to start on any Node but the `spa/.nvmrc` pin, with one line naming both
versions.

The scans (gitleaks before each push, semgrep before you post ready):

```bash
nice -n 10 semgrep --config auto --error <changed js/mjs/css files>
nice -n 10 gitleaks git --no-banner --redact --log-opts='origin/dev..HEAD' .
git diff --check origin/dev..HEAD
```

semgrep only scans files git tracks; `git add` a new file before scanning it.

## Orchestration

The primary/top level agent should act as the orchestrator and rely on
sub-agents for planning, implementation, periodic validation, and simple
choreographed tasks.

Astra is the big brains and should only be used for planning and review at
critical junctures.

Sol is the workhorse that does implementation and most review/validation work.
It can even do scoped planning tasks.

Terra is good for quick tasks, lookups, etc. It shouldn't be used for most
implementation tasks. Changing values, scoped refactors, etc. are ok.

Luna is a fast worker that can take a well choreographed job. Use it for
deploying changes, monitoring systems, etc. reporting back with pertinent
information.
