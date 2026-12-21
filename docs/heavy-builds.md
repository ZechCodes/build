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
- **The lock is proven, not inherited.** A process counts as inside the gate
  only when one of its ancestors is the `flock` holding this machine's
  `heavy.lock`. Environment variables never count, so a variable leaked into a
  shell cannot let a job skip the queue. A nested gate inside a gated job goes
  straight through instead of deadlocking.
- **Smaller, slower output.** The gate sets `CARGO_TARGET_DIR` to
  `<heavy root>/cargo-target/<parent dir>/<checkout dir>`, plus
  `CARGO_BUILD_JOBS=1`, `CARGO_INCREMENTAL=0`, line-tables-only debug info for
  `dev`/`test`, and `TMPDIR` and `npm_config_cache` under the heavy root. The
  command runs under `nice -n 10`. `BUILD_HEAVY_CARGO_TARGET_DIR` repeats the
  target for scripts that pass their own `--target-dir`; `scripts/build-bridge.sh`
  uses it.

## Entry points

- `scripts/heavy-build.sh <command>`: the gate itself.
- `scripts/shared-gate.sh bridge-test|bridge-clippy|spa-test`: where a policy
  is installed it hands its command to the gate (one machine-wide lock, output
  on the policy drive, one Cargo job). Without one it keeps its own per-user
  queue, unchanged.
- **Bare `cargo`.** The repo's `.cargo/config.toml` sets
  `rustc-wrapper = "scripts/rustc-guard.sh"`. Without a policy the guard just
  runs rustc, so CI and other machines see no change. With a policy, any rustc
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
```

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
# 5. Bare cargo is refused before it compiles (rustc's version query passes).
(cd bridge && cargo build; echo "exit=$?")                                            # exit=101, "run cargo through scripts/heavy-build.sh"
```

Step 5 compiles nothing: the guard refuses the first crate with exit 78 and
Cargo stops with its own status. Cargo may create `bridge/target/debug` with its
lock files, but no build output appears there.

`scripts/test-heavy-build.sh` covers the same rules offline, using shimmed
`findmnt` and `df`, and `scripts/test-shared-gate.sh` covers the delegation.

## Remaining gaps

These are the known ways a heavy build can still reach the system disk or skip
the queue on a machine with a policy, with the proposed project-scoped fix.

- **`buildctl bridge deploy`.** It builds a release binary in a fresh worktree
  of the deploy ref, with its own `CARGO_TARGET_DIR` under
  `~/.local/state/build-dev/builds/`, inside a systemd worker that no gate
  is an ancestor of. For a ref that contains `.cargo/config.toml`, the guard
  refuses that build: the deploy stops before installing anything, and the
  running bridge is untouched. For an older ref, the build bypasses the
  guard and writes to the system disk as before. Proposed fix: when a policy is
  installed, buildctl's worker runs its cargo through the deploy worktree's
  `scripts/heavy-build.sh`, with a stable per-environment target (a
  checkout-key override such as `buildctl/<env>`), and stages the binary from
  `BUILD_HEAVY_CARGO_TARGET_DIR`. Until that lands, deploy refs with this change
  only from a machine without a policy, or after that fix.
- **`RUSTC_WRAPPER` in the environment** overrides the config's wrapper, and
  `--config build.rustc-wrapper=...` does too. Nothing in this repository sets
  either. A deliberate bypass is out of scope, but the gate already replaces
  both with its own environment.
- **Cargo run from outside the checkout.** Cargo looks for
  `.cargo/config.toml` from the working directory up, not from
  `--manifest-path`, so `cargo build --manifest-path <repo>/bridge/Cargo.toml`
  run from `$HOME` skips the guard. The repo's scripts `cd` into the checkout
  first (`scripts/build-bridge.sh` does).
- **Container builds.** The bridge image build context is `bridge/`, so the
  root `.cargo/config.toml` is not in it. Image builds don't run on a policy
  machine today.
- **Scripts with a fixed scratch target.** `scripts/bridge-cross-transport-controls.sh`
  and the HTTP qualification harness (`scripts/bridge-http-qualification/`) set
  `CARGO_TARGET_DIR` under `~/Projects/.agent-scratch/<task>` and the harness
  sets `CARGO_BUILD_JOBS=8` for its child. Run through the gate, they are
  queued and space-checked, but their output lands there, not in the gated
  target. Proposed fix: take `BUILD_HEAVY_CARGO_TARGET_DIR` when it is set, as
  `scripts/build-bridge.sh` now does.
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
