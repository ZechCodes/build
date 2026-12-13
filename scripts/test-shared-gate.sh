#!/usr/bin/env bash
# Exercise the real queue and priority with stand-ins for the heavy commands.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
gate="$root/scripts/shared-gate.sh"
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
export HOME="$scratch" PATH="$scratch:$PATH"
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
cat > cargo <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
# Every command must hold the same per-user lock for its entire run.
status=0
flock -n -E 77 "$HOME/.cache/build/shared-gate" true || status=$?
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
flock -n "$HOME/.cache/build/shared-gate" true
if "$gate" unknown 2>/dev/null || "$gate" bridge-test unexpected 2>/dev/null; then
  echo "unexpected gate or arguments accepted" >&2
  exit 1
fi
echo "shared gate checks passed"
