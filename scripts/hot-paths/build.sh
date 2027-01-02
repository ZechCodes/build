#!/usr/bin/env bash
# Requires an unused private output path and the host's existing shared lock.
# CARGO_TARGET_DIR, TMPDIR and the lock path must be absolute.
# Run from the repo root. This builds a test binary only. Then run
#   taskset -c 0-3,16-19 nice -n 10 python3 scripts/hot-paths/measure.py OUTPUT/probes
# With no case names the runner covers every case, one at a time.
set -euo pipefail
umask 077
unset "${!BRIDGE_@}"
export CARGO_INCREMENTAL=0
out=$(realpath -m "${1:?provide an unused output directory}")
lock=${2:?provide the shared build lock}
for path in "${CARGO_TARGET_DIR:?}" "${TMPDIR:?}" "$lock"; do
    [[ "$path" = /* ]] || { echo 'Use absolute paths' >&2; exit 1; }
done
mkdir "$out"
mkdir "$out/home"
taskset -c 0-3,16-19 nice -n 10 python3 scripts/hot-paths/stage.py "$out/tree"
(
    flock 9
    cd "$out/tree/bridge"
    find src tests -type f -exec touch {} +
    taskset -c 0-3,16-19 nice -n 10 cargo test --release --features testing \
        --locked --lib --no-run --message-format=json -j 6 >"$out/build.json"
    exe=$(python3 -c 'import json, sys
(binary,) = [item["executable"] for item in map(json.loads, sys.stdin) if item.get("executable")]
print(binary)' <"$out/build.json")
    cp "$exe" "$out/probes"
    HOME="$out/home" taskset -c 0-3,16-19 nice -n 10 "$out/probes" --list >"$out/list"
    grep -Fq '::profile_actions: test' "$out/list"
) 9>>"$lock"
