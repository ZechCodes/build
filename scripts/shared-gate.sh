#!/usr/bin/env bash
# Queue expensive local gates across this user's Build workspaces on Linux.
set -euo pipefail

usage() {
  echo "usage: scripts/shared-gate.sh {bridge-test|bridge-clippy|spa-test}" >&2
  exit 2
}

# The SPA suite runs on the Node spa/.nvmrc pins, and vitest refuses any other.
# The one on PATH is used when it is that version. Otherwise the copy a version
# manager installed goes first on PATH, with the npm beside it.
use_pinned_node() {
  local pinned found dir here
  pinned=$(tr -d 'v[:space:]' < .nvmrc)
  found=$(node --version 2>/dev/null || true)
  if [[ $found == "v$pinned" ]]; then return; fi
  for dir in \
    "${MISE_DATA_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/mise}/installs/node/$pinned/bin" \
    "${NVM_DIR:-$HOME/.nvm}/versions/node/v$pinned/bin"; do
    if [[ -x $dir/node ]]; then
      PATH="$dir:$PATH"
      return
    fi
  done
  here="this is Node ${found#v}"
  [[ -n $found ]] || here="no Node is on PATH"
  echo "SPA tests run on Node $pinned (spa/.nvmrc); $here. Install $pinned with mise or nvm." >&2
  exit 1
}

[[ $# == 1 ]] || usage
cd "$(dirname "$0")/.."
root=$PWD
cpus=$(nproc)
case "$1" in
  bridge-test) cd bridge; set -- cargo test ;;
  bridge-clippy) cd bridge; set -- cargo clippy --all-targets -- -D warnings ;;
  spa-test)
    cd spa
    use_pinned_node
    # Match the suite's half-CPU budget on smaller hosts.
    workers=$((cpus / 2))
    if ((workers < 1)); then workers=1; fi
    if ((workers > 4)); then workers=4; fi
    set -- npm test -- "--maxWorkers=$workers"
    ;;
  *) usage ;;
esac

# Respect tighter local limits on small machines.
if [[ $1 == cargo ]]; then
  if ((cpus > 4)); then cpus=4; fi
  [[ ${CARGO_BUILD_JOBS:-} =~ ^[1-$cpus]$ ]] || export CARGO_BUILD_JOBS="$cpus"
  [[ ${RUST_TEST_THREADS:-} =~ ^[1-$cpus]$ ]] || export RUST_TEST_THREADS="$cpus"
fi

# A machine with a heavy-build policy queues every heavy job, from every
# entry point, on the policy drive's lock instead, with its output there.
heavy_policy=${BUILD_HEAVY_POLICY:-${XDG_CONFIG_HOME:-$HOME/.config}/build/heavy-build.conf}
if [[ -e $heavy_policy ]]; then
  exec sh "$root/scripts/heavy-build.sh" "$@"
fi

# Lock a stable directory outside any checkout. Only flock keeps the descriptor
# so a background process left by a test cannot keep the next gate waiting.
queue="$HOME/.cache/build/shared-gate"
(umask 077 && mkdir -p "$queue")
exec nice -n 10 flock --close "$queue" "$@"
