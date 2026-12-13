#!/usr/bin/env bash
# Queue expensive local gates across this user's Build workspaces on Linux.
set -euo pipefail

usage() {
  echo "usage: scripts/shared-gate.sh {bridge-test|bridge-clippy|spa-test}" >&2
  exit 2
}

[[ $# == 1 ]] || usage
cd "$(dirname "$0")/.."
case "$1" in
  bridge-test) cd bridge; set -- cargo test ;;
  bridge-clippy) cd bridge; set -- cargo clippy --all-targets -- -D warnings ;;
  spa-test) cd spa; set -- npm test -- --maxWorkers=4 ;;
  *) usage ;;
esac

# Respect tighter local limits on small machines.
if [[ $1 == cargo ]]; then
  [[ ${CARGO_BUILD_JOBS:-} =~ ^[1-4]$ ]] || export CARGO_BUILD_JOBS=4
  [[ ${RUST_TEST_THREADS:-} =~ ^[1-4]$ ]] || export RUST_TEST_THREADS=4
fi

# Lock a stable directory outside any checkout. Only flock keeps the descriptor
# so a background process left by a test cannot keep the next gate waiting.
queue="$HOME/.cache/build/shared-gate"
(umask 077 && mkdir -p "$queue")
exec nice -n 10 flock --close "$queue" "$@"
