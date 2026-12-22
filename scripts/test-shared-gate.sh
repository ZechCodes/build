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
queue="$HOME/.cache/build/shared-gate"
test "${NICE_REQUESTED:-}" = 1
test "$(/usr/bin/nice)" -ge 10
if [[ -n ${STUB_WAIT:-} ]]; then
  # Record start and end under a lock, then hold the slot until released.
  flock "$STUB_WAIT/events" sh -c 'echo start >> "$0"' "$STUB_WAIT/events"
  for _ in $(seq 300); do [[ -e $STUB_WAIT/go ]] && break; sleep 0.1; done
  flock "$STUB_WAIT/events" sh -c 'echo end >> "$0"' "$STUB_WAIT/events"
  exit 0
fi
# With a heavy-build policy every command holds that lock for its entire run,
# and no slot.
if [[ -n ${TEST_LOCK:-} ]]; then
  status=0
  flock -n -E 77 "$TEST_LOCK" true || status=$?
  if [[ $status != 77 ]]; then
    echo "gate was not locked" >&2
    exit 1
  fi
  STUB_HELD=0
fi
# Otherwise every command holds a slot for its entire run, and with no other
# gate running it is the only one held. Slot 1 is the queue directory itself, as
# before slots existed, and the others are files in it.
held=0
for slot in "$queue" "$queue"/slot-*; do
  [[ -e $slot ]] || continue
  status=0
  flock -n -E 77 "$slot" true || status=$?
  if [[ $status == 77 ]]; then held=$((held + 1)); fi
done
if [[ $held != "${STUB_HELD:-1}" ]]; then
  echo "gate held $held slots" >&2
  exit 1
fi
if [[ -n ${STUB_ORPHAN:-} ]]; then
  # A background process left behind must not keep the slot.
  sleep 60 > /dev/null 2>&1 < /dev/null &
  echo $! > "$STUB_ORPHAN"
fi
echo "${PWD##*/} ${0##*/} $*"
if [[ ${0##*/} == cargo ]]; then
  echo "jobs=$CARGO_BUILD_JOBS threads=$RUST_TEST_THREADS"
fi
if [[ -n ${TEST_LOCK:-} ]]; then echo "target=$CARGO_TARGET_DIR"; fi
exit "${STUB_EXIT:-0}"
STUB
chmod +x cargo
ln -s cargo npm
unset CARGO_BUILD_JOBS RUST_TEST_THREADS SHARED_GATE_SLOTS STUB_WAIT STUB_ORPHAN STUB_HELD
queue="$HOME/.cache/build/shared-gate"
"$gate" bridge-test > actual
diff -u <(printf '%s\n' 'bridge cargo test' 'jobs=4 threads=4') actual
CARGO_BUILD_JOBS=2 RUST_TEST_THREADS=32 "$gate" bridge-clippy > actual
diff -u <(printf '%s\n' 'bridge cargo clippy --all-targets -- -D warnings' 'jobs=2 threads=4') actual
status=0
STUB_EXIT=23 "$gate" spa-test > actual || status=$?
test "$status" -eq 23
diff -u <(echo 'spa npm test -- --maxWorkers=4') actual
SHARED_GATE_SLOTS=1 TEST_CPUS=4 "$gate" spa-test > actual
diff -u <(echo 'spa npm test -- --maxWorkers=2') actual
TEST_CPUS=1 "$gate" spa-test > actual
diff -u <(echo 'spa npm test -- --maxWorkers=1') actual
SHARED_GATE_SLOTS=1 TEST_CPUS=2 "$gate" bridge-test > actual
diff -u <(printf '%s\n' 'bridge cargo test' 'jobs=2 threads=2') actual
# Each of the default three slots gets at most a third of the CPUs.
TEST_CPUS=6 "$gate" bridge-test > actual
diff -u <(printf '%s\n' 'bridge cargo test' 'jobs=2 threads=2') actual
TEST_CPUS=6 "$gate" spa-test > actual
diff -u <(echo 'spa npm test -- --maxWorkers=2') actual
TEST_CPUS=2 "$gate" bridge-test > actual
diff -u <(printf '%s\n' 'bridge cargo test' 'jobs=1 threads=1') actual
SHARED_GATE_SLOTS=2 TEST_CPUS=6 RUST_TEST_THREADS=4 "$gate" bridge-test > actual
diff -u <(printf '%s\n' 'bridge cargo test' 'jobs=3 threads=3') actual
SHARED_GATE_SLOTS=1 TEST_CPUS=6 "$gate" spa-test > actual
diff -u <(echo 'spa npm test -- --maxWorkers=3') actual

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
flock -n "$queue" true

# The slot count is a small whole number; anything else stops before a run.
for bad in 0 10 -1 2x ' 2' abc; do
  status=0
  SHARED_GATE_SLOTS=$bad "$gate" bridge-test > actual 2> refusal || status=$?
  test "$status" -eq 2
  test ! -s actual
  diff -u <(echo "SHARED_GATE_SLOTS must be a whole number from 1 to 9, not '$bad'.") refusal
done

# Wait up to ten seconds for a file to reach a line count.
wait_lines() {
  for _ in $(seq 100); do
    [[ -e $1 && $(grep -c "${3:-}" "$1") -ge $2 ]] && return 0
    sleep 0.1
  done
  echo "$1 never reached $2 lines" >&2
  return 1
}
max_running() {
  awk '/start/ { n++; if (n > max) max = n } /end/ { n-- } END { print max }' "$1"
}

# With two slots, two gates run at once while a third and a fourth wait, and
# those two start as slots free.
run="$scratch/run-two"
mkdir "$run"
touch "$run/events"
rm -f "$queue"/slot-*
pids=()
for _ in 1 2 3 4; do
  SHARED_GATE_SLOTS=2 STUB_WAIT="$run" "$gate" bridge-test & pids+=($!)
done
wait_lines "$run/events" 2 start
sleep 1.5
test "$(grep -c start "$run/events")" -eq 2
test ! -e "$queue/slot-3"
touch "$run/go"
for pid in "${pids[@]}"; do wait "$pid"; done
test "$(grep -c start "$run/events")" -eq 4
test "$(grep -c end "$run/events")" -eq 4
test "$(max_running "$run/events")" -eq 2

# Three slots by default.
run="$scratch/run-default"
mkdir "$run"
touch "$run/events"
pids=()
for _ in 1 2 3 4; do
  STUB_WAIT="$run" "$gate" bridge-test & pids+=($!)
done
wait_lines "$run/events" 3 start
sleep 1.5
test "$(grep -c start "$run/events")" -eq 3
touch "$run/go"
for pid in "${pids[@]}"; do wait "$pid"; done
test "$(max_running "$run/events")" -eq 3
test "$(grep -c end "$run/events")" -eq 4

# A gate exits with the gate's own status even when it is the status flock
# uses for a busy slot.
status=0
STUB_EXIT=75 SHARED_GATE_SLOTS=2 "$gate" bridge-test > actual || status=$?
test "$status" -eq 75
status=0
STUB_EXIT=1 SHARED_GATE_SLOTS=2 "$gate" bridge-test > actual || status=$?
test "$status" -eq 1

# Slot 1 is the lock older copies of this helper take, so a gate holding it
# from another workspace's older checkout still counts against the slots.
# The holder also lets go once the scratch directory is gone, so a failed run
# leaves nothing behind.
hold() {
  # shellcheck disable=SC2016 # expanded by sh
  flock "$queue" sh -c 'touch "$0/held"
    while [ -d "$0" ] && [ ! -e "$0/release" ]; do sleep 0.1; done' "$1" &
  holder=$!
  wait_lines "$1/held" 0
}
run="$scratch/run-old"
mkdir "$run"
hold "$run"
STUB_HELD=2 SHARED_GATE_SLOTS=2 "$gate" bridge-test > actual
diff -u <(printf '%s\n' 'bridge cargo test' 'jobs=4 threads=4') actual
# With it held, two slots run one gate at a time.
touch "$run/events"
pids=()
for _ in 1 2; do
  SHARED_GATE_SLOTS=2 STUB_WAIT="$run" "$gate" bridge-test & pids+=($!)
done
wait_lines "$run/events" 1 start
sleep 1.5
test "$(grep -c start "$run/events")" -eq 1
touch "$run/go"
for pid in "${pids[@]}"; do wait "$pid"; done
test "$(grep -c end "$run/events")" -eq 2
test "$(max_running "$run/events")" -eq 1
# One slot behaves as before: the gate waits for that lock.
SHARED_GATE_SLOTS=1 "$gate" bridge-test > actual & gated=$!
sleep 1.5
test ! -s actual
kill -0 "$gated"
touch "$run/release"
wait "$holder"
wait "$gated"
diff -u <(printf '%s\n' 'bridge cargo test' 'jobs=4 threads=4') actual

# A background process a gate leaves behind does not hold its slot.
for slots in 1 2; do
  orphan="$scratch/orphan-$slots"
  SHARED_GATE_SLOTS=$slots STUB_ORPHAN="$orphan" timeout 10 "$gate" bridge-test > /dev/null
  status=0
  SHARED_GATE_SLOTS=1 timeout 10 "$gate" bridge-test > actual || status=$?
  kill "$(cat "$orphan")"
  test "$status" -eq 0
done
flock -n "$queue" true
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
# That lock runs one job at a time, so a job isn't held to a slot's share of the
# CPUs, whatever the slot count.
BUILD_HEAVY_POLICY="$scratch/heavy.conf" TEST_LOCK="$heavy/heavy.lock" TEST_CPUS=6 \
  "$gate" bridge-test > actual
diff -u <(printf '%s\n' 'bridge cargo test' 'jobs=1 threads=4' "target=$heavy_target") actual
BUILD_HEAVY_POLICY="$scratch/heavy.conf" TEST_LOCK="$heavy/heavy.lock" TEST_CPUS=6 \
  SHARED_GATE_SLOTS=3 "$gate" spa-test > actual
diff -u <(printf '%s\n' 'spa npm test -- --maxWorkers=3' "target=$heavy_target") actual
# Slots never let two heavy jobs run at once.
run="$scratch/run-heavy"
mkdir "$run"
touch "$run/events"
pids=()
for _ in 1 2; do
  BUILD_HEAVY_POLICY="$scratch/heavy.conf" SHARED_GATE_SLOTS=3 STUB_WAIT="$run" \
    "$gate" bridge-test & pids+=($!)
done
wait_lines "$run/events" 1 start
sleep 1.5
test "$(grep -c start "$run/events")" -eq 1
touch "$run/go"
for pid in "${pids[@]}"; do wait "$pid"; done
test "$(grep -c end "$run/events")" -eq 2
test "$(max_running "$run/events")" -eq 1
# A policy whose drive is missing refuses before anything runs.
sed -i "s|^HEAVY_ROOT=.*|HEAVY_ROOT=$scratch/unmounted|" "$scratch/heavy.conf"
status=0
BUILD_HEAVY_POLICY="$scratch/heavy.conf" "$gate" bridge-test > actual 2> refusal || status=$?
test "$status" -eq 78
test ! -s actual
grep -q 'does not exist' refusal
echo "shared gate checks passed"
