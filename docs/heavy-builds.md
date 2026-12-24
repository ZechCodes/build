# Heavy builds on a shared machine

Several agents build this repository at once on one machine, each in its own
worktree. A debug `cargo test` target is several GiB per checkout, so ungated
builds can fill the system disk and run in parallel until they do.
`scripts/heavy-build.sh` runs one heavy command under a per-machine policy:

- **The policy drive or nothing.** Output goes under the policy's heavy root,
  which must already exist on the filesystem whose UUID the policy names. If
  the drive is unmounted or the root resolves elsewhere, the gate refuses
  (exit 78) and does not fall back to the system disk.
- **Enough free space or nothing.** The gate needs `HEAVY_MIN_FREE_GIB` free
  on the heavy drive and `SOURCE_MIN_FREE_GIB` beside the checkout. Otherwise
  it refuses (exit 75).
- **One heavy job at a time, machine-wide.** All checkouts share one lock at
  `<heavy root>/heavy.lock`. The gate checks the drive before taking the lock,
  then checks the drive and free space again once it holds the lock, before it
  creates any output.
- **Every output directory on the policy drive.** Before creating them, and
  again after, the gate resolves each output directory that exists
  (`cargo-target`, the checkout's target, `tmp`, `npm-cache`) and refuses
  (exit 78) if a symlink leads it off the policy drive or nowhere.
- **Every layer of the mount.** `findmnt -T` lists each filesystem stacked at
  the heavy root. All of them must be the policy drive, so a tmpfs or another
  disk mounted over it cannot borrow the UUID of the drive it hides.
- **Output stays on the drive under the lock too.** Holding the lock is not
  enough: inside the gate the rustc guard checks every path rustc would write
  (`--out-dir`, `-o`, `-C incremental`, `--emit` and `--print KIND=PATH`,
  including `@argfiles`) and refuses (exit 78) one off the policy drive. That
  catches `cargo --target-dir` and build-dir overrides. The gate also drops
  inherited `CARGO_BUILD_TARGET_DIR` and `CARGO_BUILD_BUILD_DIR`.
- **The lock is proven, not inherited.** A process counts as inside the gate
  only when one of its ancestors is the `flock` holding this machine's
  `heavy.lock`. Environment variables never count, so a variable leaked into a
  shell cannot let a job skip the queue. A nested gate inside a gated job goes
  straight through instead of deadlocking.
- **Smaller, slower output.** The gate sets `CARGO_TARGET_DIR` to
  `<heavy root>/cargo-target/<parent dir>/<checkout dir>`, plus
  `CARGO_BUILD_JOBS` (the policy's `HEAVY_CARGO_JOBS`, 1 when it is not set),
  `CARGO_INCREMENTAL=0`, line-tables-only debug info for
  `dev`/`test`, and `TMPDIR` and `npm_config_cache` under the heavy root. The
  command runs under `nice -n 10`. `BUILD_HEAVY_CARGO_TARGET_DIR` repeats the
  target for scripts that pass their own `--target-dir`; `scripts/build-bridge.sh`
  uses it. A caller with no checkout of its own (buildctl's deploy worker) sets
  `BUILD_HEAVY_CHECKOUT_KEY=<group>/<name>` to pick a stable target in place of
  the parent and checkout directories.

## Entry points

- `scripts/heavy-build.sh <command>`: the gate itself.
- `scripts/heavy-build.sh --short-test <files>`: a few quick SPA test files, in
  [the short lane](#the-short-lane) when the machine has one.
- `scripts/shared-gate.sh bridge-test|bridge-clippy|spa-test`: where a policy
  is installed it hands its command to the gate (one machine-wide lock, output
  on the policy drive, the policy's Cargo job count). Without one it keeps its own per-user
  queue, unchanged.
- **Bare `cargo`.** The repo's `.cargo/config.toml` sets
  `rustc-wrapper = "scripts/rustc-guard.sh"`. Cargo needs `/bin/bash` to run
  the wrapper, even without a policy. Provide Bash at that path before building
  this checkout on systems that lack it, such as stock Alpine or NixOS.
  Without a policy the guard just runs rustc. With a policy, any rustc
  call that compiles and is not inside the gate is refused with exit 78 before
  it writes anything, so `cargo build` in a checkout cannot fill the system
  disk. Cargo's own questions to rustc (`-vV`, `--print=sysroot` and the like)
  are let through, so `cargo metadata` and IDE project loading still work; an
  IDE's `cargo check` on save is refused, as it would build into the checkout.
- **SPA prebuilds.** `npm test` in `spa/` first builds the bridge's test
  binaries with plain `cargo`, which follows the gate's `CARGO_TARGET_DIR` and
  reads back the executables Cargo reports. Run through the gate (or
  `shared-gate.sh spa-test`), the prebuild lands on the policy drive; ungated, the
  guard refuses it.
- **Fixture and browser temp files.** The Pi-extension fixture tests and the
  SPA browser captures use `os.tmpdir()`, which follows the gate's `TMPDIR`.
- **`buildctl bridge deploy`.** With a policy installed, the deploy worker
  builds through `scripts/heavy-build.sh` from the operator checkout it was
  started from, never from the ref being built, so refs that predate the gate
  are confined too. It uses the target key `buildctl/<env>` and copies the
  binary out while it still holds the lock. If that checkout has no gate, the
  deploy is refused before any worktree or install. Without a policy the
  build is unchanged.
- **Scratch-target scripts.** `scripts/bridge-cross-transport-controls.sh` and
  the HTTP qualification harness (`scripts/bridge-http-qualification/`) use
  `BUILD_HEAVY_CARGO_TARGET_DIR` and the gate's job cap when run through the
  gate, and their own scratch target only when ungated.

## Using it

Prefix heavy gate commands with the script. It replaces the leading
`nice -n 10`.

```bash
# from bridge/
../scripts/heavy-build.sh cargo test
../scripts/heavy-build.sh cargo clippy --all-targets -- -D warnings
# from spa/
../scripts/heavy-build.sh npm ci --legacy-peer-deps
../scripts/heavy-build.sh npm test
../scripts/heavy-build.sh npm run build
# from the repo root
scripts/heavy-build.sh npm run --prefix bridge/tests/fixtures typecheck:compaction
```

These count as heavy: anything that compiles Rust (`cargo build/test/clippy/run`,
`scripts/build-bridge.sh`), SPA installs, tests and builds, and the bridge
Pi-extension fixture install, tests and typecheck. `cargo fmt`, lint-only
commands (eslint, ruff, shellcheck) and single-file checks don't need the
gate. `cargo clippy` compiles, so it does.

On a refusal, don't retry around the gate. Exit 78 means the machine is
misconfigured (report it). Exit 75 means it's busy or full (wait, or report
it). Set `BUILD_HEAVY_LOCK_WAIT_SECONDS=0` to fail fast rather than wait for
the lock.

## The short lane

A quick SPA test can wait an hour behind Rust builds it has nothing to do with.
On a machine whose policy sets `SHORT_LANE_SECONDS`, this runs beside them:

```bash
# from spa/
../scripts/heavy-build.sh --short-test test/browser/chatBridgeRestart.test.js
```

- **Test files only.** It takes one or more `*.test.js` files under this
  checkout's `spa/test/`, and no Vitest options, directories or other commands.
  Everything else, including `npm ci` and the SPA build, stays in the main
  queue.
- **Never Rust.** It refuses (exit 78) any suite listed in
  `CARGO_BACKED_SUITES` (`spa/test/bridgeFixture.js`), and refuses everything if
  it cannot read that list. A compile that starts anyway is refused by the rustc
  guard, because the lane does not hold `heavy.lock`, and a test in the lane
  cannot start a gated job. Run those suites with
  `../scripts/heavy-build.sh npx vitest run <file>`.
- **One run at a time**, machine-wide, on its own lock:
  `<heavy root>/short.lock`. A run waits for it as long as for the main lock.
- **A time limit.** A run is stopped `SHORT_LANE_SECONDS` after it starts, not
  counting its wait, and exits 124. Run it through the main queue instead.
- **Few workers.** `SHORT_LANE_WORKERS` Vitest workers, 2 unless set.
- **The same checks.** Drive, output directories and free space are checked
  before and after taking the lock, as for a heavy job.

With `SHORT_LANE_SECONDS` missing or 0 the lane is off, and the same command
waits in the main queue with no time limit, so nothing has to change when a
machine turns the lane on or off. Install the SPA's dependencies first. Don't
start a short test while a heavy job in the same checkout is replacing
`node_modules`.

## Checkouts with different copies of the gate

Each checkout runs its own copy of `scripts/heavy-build.sh`. All copies, old and
new, take the same `<heavy root>/heavy.lock` for heavy jobs, so two of them can
never both hold it. A checkout gets the newer gate when it merges or rebases
onto a `dev` that has it. Until then its copy ignores the settings it doesn't
know, builds with one Cargo job, and has no short lane: given `--short-test`, it
waits in the main queue and then fails with `nice: unrecognized option` (exit
125) without running anything.

## Installing a machine's policy

The policy is per machine and never committed. Its default path is
`${XDG_CONFIG_HOME:-$HOME/.config}/build/heavy-build.conf`, overridable with
`BUILD_HEAVY_POLICY`. The file holds `KEY=VALUE` lines, read literally and never
sourced:

```ini
HEAVY_ROOT=/absolute/path/on/the/big/drive/<project>
HEAVY_FS_UUID=<output of: findmnt -no UUID -T HEAVY_ROOT>
HEAVY_MIN_FREE_GIB=40
SOURCE_MIN_FREE_GIB=5
HEAVY_LOCK_WAIT_SECONDS=3600
HEAVY_CARGO_JOBS=1
SHORT_LANE_SECONDS=300
SHORT_LANE_WORKERS=2
```

`HEAVY_CARGO_JOBS` is optional: how many compile jobs one Rust build may run.
Leave it out, or set 1, for the smallest builds; 0 or anything that isn't a
whole number is refused (exit 78). Each job is a compiler process with its own
memory, and the largest crates here need several GiB each, so raise it by what
the machine has free, not by its CPU count. A job reads the policy once it
holds the lock, so a change applies to the next job to start, including ones
already waiting, and never to a running one. Checkouts whose copy of the gate
predates the setting ignore it and keep using one job.

`SHORT_LANE_SECONDS` and `SHORT_LANE_WORKERS` are optional too, and set up
[the short lane](#the-short-lane). Leave out `SHORT_LANE_SECONDS`, or set 0, to
keep it off. Workers must be at least 1. A bad value in either refuses every
gated job (exit 78), so run `scripts/heavy-build.sh --check` after editing.

To go back to one compile job and no short lane, delete the `HEAVY_CARGO_JOBS`,
`SHORT_LANE_SECONDS` and `SHORT_LANE_WORKERS` lines. Running jobs finish as they
started.

Create `HEAVY_ROOT` yourself; the gate never creates it. That way a missing
mount can't turn into a fresh directory on the system disk.

### Smoke test after installing (no compiler runs)

```bash
# 1. The installed policy holds and reports where output would go.
scripts/heavy-build.sh --check; echo "exit=$?"            # exit=0
# 2. A wrong drive fails closed before anything runs.
sed 's/^HEAVY_FS_UUID=.*/HEAVY_FS_UUID=00000000-0000-0000-0000-000000000000/' \
  "${XDG_CONFIG_HOME:-$HOME/.config}/build/heavy-build.conf" > /tmp/heavy-wrong.conf
BUILD_HEAVY_POLICY=/tmp/heavy-wrong.conf scripts/heavy-build.sh true; echo "exit=$?"   # exit=78
# 3. Too little space fails closed before anything runs.
sed 's/^HEAVY_MIN_FREE_GIB=.*/HEAVY_MIN_FREE_GIB=999999/' \
  "${XDG_CONFIG_HOME:-$HOME/.config}/build/heavy-build.conf" > /tmp/heavy-full.conf
BUILD_HEAVY_POLICY=/tmp/heavy-full.conf scripts/heavy-build.sh true; echo "exit=$?"    # exit=75
# 4. A busy lock refuses a second job, even with inherited gate variables.
flock "$(sed -n 's/^HEAVY_ROOT=//p' "${XDG_CONFIG_HOME:-$HOME/.config}/build/heavy-build.conf")/heavy.lock" sleep 5 &
BUILD_HEAVY_ACTIVE=1 BUILD_HEAVY_LOCKED=1 BUILD_HEAVY_LOCK_WAIT_SECONDS=0 \
  scripts/heavy-build.sh true; echo "exit=$?"                                         # exit=75
wait
rm -f /tmp/heavy-wrong.conf /tmp/heavy-full.conf
# 5. Real Cargo on a tiny offline fixture crate (never the bridge): ungated is
#    refused, gated output lands only in the gated target, an off-drive
#    --target-dir is refused, an inherited CARGO_BUILD_TARGET_DIR is ignored.
mkdir -p "$(sed -n 's/^HEAVY_ROOT=//p' "${XDG_CONFIG_HOME:-$HOME/.config}/build/heavy-build.conf")/smoke"
bash scripts/test-heavy-build-cargo.sh \
  "$(sed -n 's/^HEAVY_ROOT=//p' "${XDG_CONFIG_HOME:-$HOME/.config}/build/heavy-build.conf")/smoke"; echo "exit=$?"  # exit=0
```

Step 5 builds one dependency-free `hello` crate, with no registry or network,
in fresh fixtures under the directory you name, each with its own private test
policy. It refuses a directory on the root filesystem, so a broken guard
cannot put even that crate on the system disk, and it removes its fixtures
when it ends. Never smoke-test with a bridge build: if the guard were broken,
that build is exactly the one this policy exists to stop.

A refused Cargo build still leaves Cargo's own metadata in the target it was
given: its rustc probe cache, `CACHEDIR.TAG`, lock files, fingerprints and
empty `out` directories, a few KiB. With an off-drive `--target-dir` that
metadata lands off the drive. No compiler output does: the guard refuses
before rustc writes anything.

`scripts/test-heavy-build.sh` covers the same rules offline, using shimmed
`findmnt` and `df`, and `scripts/test-shared-gate.sh` covers the delegation.
`scripts/test-cross-transport-controls.sh` checks the controls script's
argument handling and gated target against fake `cargo`, `python` and `rg`,
with no bridge sources.

## Remaining gaps

These are the known ways a heavy build can still reach the system disk or skip
the queue on a machine with a policy, with the proposed project-scoped fix.

- **`cargo -j N` overrides the job cap.** The gate sets `CARGO_BUILD_JOBS`
  from the policy, but an explicit `-j`/`--jobs` on the command line wins. Output still stays
  on the drive and the run is still serialized; only its parallelism (and
  peak memory) grows. Nothing in this repository passes `-j` under the gate.
- **`RUSTC_WRAPPER` in the environment** overrides the config's wrapper, and
  `--config build.rustc-wrapper=...` does too. Nothing in this repository sets
  either, except the short lane, which names the guard itself. A deliberate bypass
  is out of scope.
- **Old refs deployed by an old buildctl.** The deploy worker is confined only
  when the operator checkout it runs from carries this change. Run deploys
  from an up-to-date checkout (the AGENTS.md pre-rollout checks already
  require `tools/buildctl` to match `origin/dev`).
- **Cargo run from outside the checkout.** Cargo looks for
  `.cargo/config.toml` from the working directory up, not from
  `--manifest-path`, so `cargo build --manifest-path <repo>/bridge/Cargo.toml`
  run from `$HOME` skips the guard. The repo's scripts `cd` into the checkout
  first (`scripts/build-bridge.sh` does).
- **Container builds.** The bridge image build context is `bridge/`, so the
  root `.cargo/config.toml` is not in it. Image builds don't run on a policy
  machine today.
- **Ungated scratch-target scripts.** Run ungated, the controls script and
  the qualification harness still default to their own scratch target (and
  the controls script to eight jobs). On a policy machine the guard refuses
  those compiles; run them through the gate.
- **Nothing reclaims the heavy root.** Bridge reclaim cleans `target`,
  `node_modules`, `.venv` and `dist` inside workspaces only. One target per
  checkout accumulates under `<heavy root>/cargo-target/` after its workspace
  is deleted; the free-space floor turns that into a refusal (exit 75), not a
  full disk. Proposed fix: teach reclaim to remove
  `cargo-target/<workspace dir>/<source dir>` for workspaces that no longer
  exist, read from the same policy.
- **In-checkout outputs.** `node_modules`, the SPA build output
  (`skriftapp/buildapp/static`) and Vite's cache stay in the checkout: hundreds
  of MiB, not GiB, per checkout. They move only when the checkout itself does.
- **The lock proof is by process name.** A process whose ancestor is any
  `flock` on this machine's `heavy.lock` counts as inside the gate. That is
  exactly what holding the lock means; a process that fakes it is a deliberate
  bypass.
