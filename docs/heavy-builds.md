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
- **Smaller, slower output.** The gate sets `CARGO_TARGET_DIR` to
  `<heavy root>/cargo-target/<parent dir>/<checkout dir>`, plus
  `CARGO_BUILD_JOBS=1`, `CARGO_INCREMENTAL=0`, line-tables-only debug info for
  `dev`/`test`, and `TMPDIR` and `npm_config_cache` under the heavy root. The
  command runs under `nice -n 10`.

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
commands and single-file checks don't need the gate.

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
# 4. A busy lock refuses a second job.
flock "$(sed -n 's/^HEAVY_ROOT=//p' "${XDG_CONFIG_HOME:-$HOME/.config}/build/heavy-build.conf")/heavy.lock" sleep 5 &
BUILD_HEAVY_LOCK_WAIT_SECONDS=0 scripts/heavy-build.sh true; echo "exit=$?"            # exit=75
rm -f /tmp/heavy-wrong.conf /tmp/heavy-full.conf
```

`scripts/test-heavy-build.sh` covers the same rules offline, using shimmed
`findmnt` and `df`.

## Limits

- The gate only covers commands run through it. A bare `cargo test` still
  builds into `bridge/target` in the checkout, in parallel. The rule in
  `AGENTS.md` is what makes agents use the gate. A PATH shim that routes bare
  `cargo`/`npm` through the gate would be a per-machine install and is not part
  of this repository.
- Scripts that set their own `CARGO_TARGET_DIR` inside the gated command win
  over the gate's: `scripts/bridge-cross-transport-controls.sh`, the HTTP
  qualification harness, and `buildctl bridge deploy` (which builds release
  binaries under `~/.local/state/build-dev/builds/`). `scripts/build-bridge.sh`
  passes `--target-dir bridge/target` explicitly. All of these are still
  serialized and space-checked when run through the gate, but their output
  lands where they say.
- `node_modules`, the SPA build output (`skriftapp/buildapp/static`) and Vite's
  cache stay in the checkout. They are hundreds of MiB per checkout, not GiB,
  and they move only when the checkout itself does.
