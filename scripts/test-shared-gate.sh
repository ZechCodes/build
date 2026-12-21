#!/usr/bin/env bash
# Exercise the real queue and priority with stand-ins for the heavy commands.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
gate="$root/scripts/shared-gate.sh"
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
export HOME="$scratch" PATH="$scratch:$PATH"
# Ordinary runs have no heavy-build policy; the delegation cases add one.
unset BUILD_HEAVY_POLICY XDG_CONFIG_HOME
cd "$scratch"
# At priority 19 the process can't be niced any further. Verify the
# adjustment was requested as well as the resulting priority.
cat > ./nice <<'STUB'
#!/usr/bin/env bash
[[ $1 == -n && $2 == 10 ]] || exit 1
export NICE_REQUESTED=1
exec /usr/bin/nice "$@"
STUB
cat > nproc <<'STUB'
#!/usr/bin/env bash
echo "${TEST_CPUS:-32}"
STUB
chmod +x nice nproc
unset NICE_REQUESTED TEST_CPUS
# The SPA gate runs on the Node spa/.nvmrc pins. PATH offers this stand-in,
# which is the pinned version unless a case says otherwise.
pinned=$(tr -d 'v[:space:]' < "$root/spa/.nvmrc")
cat > node <<STUB
#!/usr/bin/env bash
echo "\${TEST_NODE:-v$pinned}"
STUB
chmod +x node
unset TEST_NODE MISE_DATA_DIR XDG_DATA_HOME NVM_DIR
cat > cargo <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
# Every command must hold the same lock for its entire run: the per-user
# queue, or the heavy-build lock when a policy routes the gate there.
status=0
flock -n -E 77 "${TEST_LOCK:-$HOME/.cache/build/shared-gate}" true || status=$?
if [[ $status != 77 ]]; then
  echo "gate was not locked" >&2
  exit 1
fi
test "${NICE_REQUESTED:-}" = 1
test "$(/usr/bin/nice)" -ge 10
echo "${PWD##*/} ${0##*/} $*"
if [[ ${0##*/} == cargo ]]; then
  echo "jobs=$CARGO_BUILD_JOBS threads=$RUST_TEST_THREADS"
fi
if [[ -n ${TEST_LOCK:-} ]]; then echo "target=$CARGO_TARGET_DIR"; fi
exit "${STUB_EXIT:-0}"
STUB
chmod +x cargo
ln -s cargo npm
unset CARGO_BUILD_JOBS RUST_TEST_THREADS
"$gate" bridge-test > actual
diff -u <(printf '%s\n' 'bridge cargo test' 'jobs=4 threads=4') actual
CARGO_BUILD_JOBS=2 RUST_TEST_THREADS=32 "$gate" bridge-clippy > actual
diff -u <(printf '%s\n' 'bridge cargo clippy --all-targets -- -D warnings' 'jobs=2 threads=4') actual
status=0
STUB_EXIT=23 "$gate" spa-test > actual || status=$?
test "$status" -eq 23
diff -u <(echo 'spa npm test -- --maxWorkers=4') actual
TEST_CPUS=4 "$gate" spa-test > actual
diff -u <(echo 'spa npm test -- --maxWorkers=2') actual
TEST_CPUS=1 "$gate" spa-test > actual
diff -u <(echo 'spa npm test -- --maxWorkers=1') actual
TEST_CPUS=2 "$gate" bridge-test > actual
diff -u <(printf '%s\n' 'bridge cargo test' 'jobs=2 threads=2') actual

# With another Node first on PATH, the SPA gate runs the pinned one from where
# a version manager installed it, and the npm beside it.
install_pinned_node() {
  mkdir -p "$1"
  cat > "$1/npm" <<'STUB'
#!/usr/bin/env bash
echo "${PWD##*/} $(command -v node) npm $*"
STUB
  cp "$1/npm" "$1/node"
  chmod +x "$1/npm" "$1/node"
}
mise_node="$HOME/.local/share/mise/installs/node/$pinned/bin"
nvm_node="$HOME/.nvm/versions/node/v$pinned/bin"
moved_mise="$scratch/mise-data"
expect_pinned_run() {
  diff -u <(echo "spa $1/node npm test -- --maxWorkers=4") actual
}
install_pinned_node "$nvm_node"
TEST_NODE=v26.12.1 "$gate" spa-test > actual
expect_pinned_run "$nvm_node"
install_pinned_node "$mise_node"
TEST_NODE=v26.12.1 "$gate" spa-test > actual
expect_pinned_run "$mise_node"
install_pinned_node "$moved_mise/installs/node/$pinned/bin"
TEST_NODE=v26.12.1 MISE_DATA_DIR="$moved_mise" "$gate" spa-test > actual
expect_pinned_run "$moved_mise/installs/node/$pinned/bin"
# The pinned Node on PATH is used as it is, and the bridge gates never ask.
"$gate" spa-test > actual
diff -u <(echo 'spa npm test -- --maxWorkers=4') actual
rm -rf "$HOME/.local" "$HOME/.nvm" "$moved_mise"
TEST_NODE=v26.12.1 "$gate" bridge-test > actual
diff -u <(printf '%s\n' 'bridge cargo test' 'jobs=4 threads=4') actual
# Without the pinned Node anywhere, the gate stops before it queues or runs.
status=0
TEST_NODE=v26.12.1 "$gate" spa-test > actual 2> refusal || status=$?
test "$status" -eq 1
test ! -s actual
diff -u <(echo "SPA tests run on Node $pinned (spa/.nvmrc); this is Node 26.12.1. Install $pinned with mise or nvm.") refusal
flock -n "$HOME/.cache/build/shared-gate" true
if "$gate" unknown 2>/dev/null || "$gate" bridge-test unexpected 2>/dev/null; then
  echo "unexpected gate or arguments accepted" >&2
  exit 1
fi

# With a heavy-build policy the gate hands its command to heavy-build.sh: one
# machine-wide lock on the policy drive, its output there, one Cargo job.
heavy="$scratch/heavy"
mkdir -p "$heavy"
cat > findmnt <<'STUB'
#!/usr/bin/env bash
echo 'UUID="11111111-2222-3333-4444-555555555555"'
STUB
chmod +x findmnt
cat > "$scratch/heavy.conf" <<CONF
HEAVY_ROOT=$heavy
HEAVY_FS_UUID=11111111-2222-3333-4444-555555555555
HEAVY_MIN_FREE_GIB=0
SOURCE_MIN_FREE_GIB=0
HEAVY_LOCK_WAIT_SECONDS=10
CONF
checkout=$(git -C "$root" rev-parse --show-toplevel)
heavy_target="$heavy/cargo-target/$(basename "$(dirname "$checkout")")/$(basename "$checkout")"
BUILD_HEAVY_POLICY="$scratch/heavy.conf" TEST_LOCK="$heavy/heavy.lock" "$gate" bridge-test > actual
diff -u <(printf '%s\n' 'bridge cargo test' 'jobs=1 threads=4' "target=$heavy_target") actual
BUILD_HEAVY_POLICY="$scratch/heavy.conf" TEST_LOCK="$heavy/heavy.lock" "$gate" spa-test > actual
diff -u <(printf '%s\n' 'spa npm test -- --maxWorkers=4' "target=$heavy_target") actual
# A policy whose drive is missing refuses before anything runs.
sed -i "s|^HEAVY_ROOT=.*|HEAVY_ROOT=$scratch/unmounted|" "$scratch/heavy.conf"
status=0
BUILD_HEAVY_POLICY="$scratch/heavy.conf" "$gate" bridge-test > actual 2> refusal || status=$?
test "$status" -eq 78
test ! -s actual
grep -q 'does not exist' refusal
echo "shared gate checks passed"
