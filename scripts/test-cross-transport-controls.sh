#!/usr/bin/env bash
# Offline test for scripts/bridge-cross-transport-controls.sh.
#
# The script under test is copied into a disposable fixture repo whose
# bridge/ holds placeholder files, never real bridge sources. Its scratch is
# private to this run, and PATH starts with fake cargo, python and rg that
# only record their calls; the real cargo is not on PATH at all. So even a
# regressed argument check edits fixture files and calls a fake, and the
# call log shows it.
#
#   bash scripts/test-cross-transport-controls.sh
set -euo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
REAL_REPO=$(cd -- "$SCRIPT_DIR/.." && pwd)
TMP_ROOT=$(realpath -e -- "${TMPDIR:-/tmp}")
WORK=$(mktemp -d "$TMP_ROOT/cross-transport-controls-test.XXXXXX")
# Every path this test creates, changes or removes lies under WORK. Refuse to
# go on unless WORK is the fresh mktemp directory it should be.
case "$WORK" in
    "$TMP_ROOT"/cross-transport-controls-test.??????) ;;
    *) printf 'unexpected scratch root %s\n' "${WORK:-<empty>}" >&2; exit 2 ;;
esac
if [ ! -d "$WORK" ] || [ -L "$WORK" ]; then
    printf 'scratch root %s is not a directory\n' "$WORK" >&2
    exit 2
fi
# Removes only paths strictly inside WORK.
remove_in_work() {
    for target in "$@"; do
        case "$target" in
            "$WORK"/?*) rm -rf -- "$target" ;;
            *) printf 'refusing to remove %s outside %s\n' "${target:-<empty>}" "$WORK" >&2; exit 2 ;;
        esac
    done
}
cleanup() {
    case "$WORK" in
        "$TMP_ROOT"/cross-transport-controls-test.??????) rm -rf -- "$WORK" ;;
    esac
}
trap cleanup EXIT

FIXTURE="$WORK/repo"
SCRATCH="$WORK/scratch"
CALLS="$WORK/calls"
CONTROLS="$FIXTURE/scripts/bridge-cross-transport-controls.sh"
failures=0
passes=0
pass() { passes=$((passes + 1)); printf 'ok   %s\n' "$1"; }
fail() { failures=$((failures + 1)); printf 'FAIL %s\n     %s\n' "$1" "$2"; }

SOURCES="bridge/src/carrier.rs bridge/src/http/limits.rs bridge/src/execution/session.rs
bridge/src/http/listener.rs bridge/src/http/runtime.rs bridge/src/liveness.rs
bridge/src/http/sse_stream.rs bridge/src/http/runtime/tests/subscriptions/cross_transport/load.rs"

mkdir -p "$FIXTURE/scripts" "$WORK/bin"
cp -- "$SCRIPT_DIR/bridge-cross-transport-controls.sh" "$CONTROLS"
for source in $SOURCES; do
    mkdir -p "$FIXTURE/$(dirname "$source")"
    printf 'placeholder for %s\n' "$source" > "$FIXTURE/$source"
done

# Fake cargo: records the call and reports the named test as an executed
# failure (exit 101) carrying every expected-failure message.
cat > "$WORK/bin/cargo" <<EOF
#!/bin/sh
printf 'cargo %s\n' "\$*" >> '$CALLS'
for arg in "\$@"; do
    case "\$arg" in cross_transport_*|buffer_reservation_*) name=\$arg ;; esac
done
printf 'test %s ... FAILED\n' "\$name"
printf '%s\n' 'REST must return 200 while all four RTC handlers remain pending' \\
    'SSE pushes preserve exact sequence without duplicates' \\
    'exactly three pushes: no trailing duplicate remains queued'
exit 101
EOF
# Fake python: records the call and "mutates" the named fixture file.
cat > "$WORK/bin/python" <<EOF
#!/bin/sh
cat > /dev/null
printf 'python %s\n' "\$*" >> '$CALLS'
printf 'mutated %s\n' "\$3" >> "\$2"
EOF
printf '#!/bin/sh\nexec grep "$@"\n' > "$WORK/bin/rg"
# Invocation cap, owned by the fixture rather than the script under test:
# every bash the controls start (their own re-runs included) passes through
# this shim, which refuses once a run has started BASH_CAP of them. A broken
# --one or a recursion then stops after a few fake calls, not at the timeout.
# The script needs 14 (itself and 13 controls).
BASH_CAP=16
BASH_COUNT="$WORK/bash-count"
REAL_BASH=$(command -v bash)
cat > "$WORK/bin/bash" <<SHIM
#!/bin/sh
count=\$(cat '$BASH_COUNT' 2>/dev/null || echo 0)
count=\$((count + 1))
echo "\$count" > '$BASH_COUNT'
if [ "\$count" -gt $BASH_CAP ]; then
    echo "fixture: bash invocation cap $BASH_CAP reached" >&2
    exit 97
fi
exec '$REAL_BASH' "\$@"
SHIM
chmod +x "$WORK/bin/cargo" "$WORK/bin/python" "$WORK/bin/rg" "$WORK/bin/bash"

tree_digest() { (cd "$FIXTURE" && find bridge -type f -print0 | sort -z | xargs -0 sha256sum); }
real_bridge_digest() { git -C "$REAL_REPO" status --porcelain -- bridge; }
PRISTINE=$(tree_digest)
REAL_BEFORE=$(real_bridge_digest)

run_controls() {
    remove_in_work "$CALLS" "$BASH_COUNT" "$SCRATCH"
    : > "$WORK/out"
    status=0
    # The timeout is only a backup for the fixture's invocation cap.
    timeout --signal=TERM --kill-after=5 60 env -i HOME="$WORK/home" PATH="$WORK/bin:/usr/bin:/bin" \
        TMPDIR="$WORK" BUILD_CONTROLS_SCRATCH="$SCRATCH" "$@" > "$WORK/out" 2>&1 || status=$?
}
calls() { cat -- "$CALLS" 2>/dev/null || true; }
untouched() { [ ! -e "$CALLS" ] && [ ! -e "$SCRATCH" ] && [ "$(tree_digest)" = "$PRISTINE" ]; }

# The cap itself, with a fake that only re-runs itself: it must stop at the
# cap within seconds, well before the backup timeout.
# shellcheck disable=SC2016 # The generated script expands TMPDIR and $0 when it runs.
printf '%s\n' 'printf "depth\n" >> "$TMPDIR/recursions"' 'bash "$0"' > "$WORK/recurse.sh"
started=$(date +%s)
run_controls bash "$WORK/recurse.sh"
elapsed=$(($(date +%s) - started))
runs=$(wc -l < "$WORK/recursions" 2>/dev/null || echo 0)
if [ "$status" -eq 97 ] && [ "$runs" -eq "$BASH_CAP" ] && [ "$elapsed" -lt 10 ] &&
    grep -q 'invocation cap' "$WORK/out"; then
    pass "fixture cap stops a self-recursing fake after $BASH_CAP bash runs (${elapsed}s)"
else
    fail "fixture cap stops a self-recursing fake" "exit $status after ${elapsed}s and $runs runs"
fi
remove_in_work "$WORK/recurse.sh" "$WORK/recursions"

# Malformed and unknown arguments: refused with usage before any side effect.
while IFS= read -r case_args; do
    # shellcheck disable=SC2086 # each line is a word list; '' marks an empty argument
    eval "set -- $case_args"
    run_controls bash "$CONTROLS" "$@"
    if [ "$status" -eq 2 ] && grep -q '^usage:' "$WORK/out" && untouched; then
        pass "refused before side effects: $case_args"
    else
        fail "refused before side effects: $case_args" \
            "exit $status; calls: $(calls); scratch: $([ -e "$SCRATCH" ] && echo created || echo none); out: $(cat "$WORK/out")"
    fi
done <<'CASES'
--bogus
''
-x
--cargo-env extra
--cargo-env=1
--CARGO-ENV
--one
--one ''
--one nope
--one rtc_admission extra
--ONE rtc_admission
rtc_admission
--one --cargo-env
--cargo-env --one rtc_admission
CASES

# --cargo-env prints only an allowlist of build settings. Synthetic,
# credential-shaped inherited values (never real ones) must not appear.
SENTINEL=fixture-sentinel-not-a-secret
SENTINEL_ENV=(CARGO_REGISTRY_TOKEN="$SENTINEL" CARGO_REGISTRIES_FIXTURE_TOKEN="$SENTINEL"
    CARGO_HTTP_PROXY="$SENTINEL" CARGO_FIXTURE_UNRELATED="$SENTINEL")
EXPECTED_KEYS='CARGO_BUILD_JOBS CARGO_INCREMENTAL CARGO_PROFILE_DEV_DEBUG CARGO_PROFILE_TEST_DEBUG CARGO_TARGET_DIR'
printed_keys() { sed 's/=.*//' "$WORK/out" | sort | tr '\n' ' ' | sed 's/ $//'; }
only_allowlisted() { [ "$(printed_keys)" = "$EXPECTED_KEYS" ] && ! grep -qF "$SENTINEL" "$WORK/out"; }

# --cargo-env, ungated: the scratch target and eight jobs, and nothing else.
run_controls "${SENTINEL_ENV[@]}" bash "$CONTROLS" --cargo-env
if [ "$status" -eq 0 ] && grep -qx "CARGO_TARGET_DIR=$SCRATCH/target" "$WORK/out" &&
    grep -qx 'CARGO_BUILD_JOBS=8' "$WORK/out" && only_allowlisted && untouched; then
    pass "--cargo-env ungated prints only allowlisted settings (scratch target, eight jobs), changes nothing"
else
    fail "--cargo-env ungated prints only allowlisted settings, changes nothing" \
        "exit $status; keys: $(printed_keys); sentinel printed: $(grep -cF "$SENTINEL" "$WORK/out"); calls: $(calls)"
fi

# --cargo-env under the gate: the gated target and the gate's single job.
run_controls "${SENTINEL_ENV[@]}" BUILD_HEAVY_CARGO_TARGET_DIR="$WORK/gated" CARGO_BUILD_JOBS=1 \
    bash "$CONTROLS" --cargo-env
if [ "$status" -eq 0 ] && grep -qx "CARGO_TARGET_DIR=$WORK/gated" "$WORK/out" &&
    grep -qx 'CARGO_BUILD_JOBS=1' "$WORK/out" && only_allowlisted && untouched; then
    pass "--cargo-env gated prints only allowlisted settings (gated target, one job), changes nothing"
else
    fail "--cargo-env gated prints only allowlisted settings, changes nothing" \
        "exit $status; keys: $(printed_keys); sentinel printed: $(grep -cF "$SENTINEL" "$WORK/out"); calls: $(calls)"
fi

# Documented invocations still work, against fakes: one control, then all.
run_controls bash "$CONTROLS" --one rtc_admission
if [ "$status" -eq 0 ] && grep -q 'rtc_admission: restored and cmp verified' "$WORK/out" &&
    [ "$(grep -c '^cargo ' "$CALLS")" -eq 1 ] &&
    grep -q 'cross_transport_rtc_admission_is_bounded_without_starving_rest' "$CALLS" &&
    [ "$(tree_digest)" = "$PRISTINE" ]; then
    pass "--one rtc_admission mutates, runs fake cargo once and restores"
else
    fail "--one rtc_admission mutates, runs fake cargo once and restores" "exit $status; calls: $(calls); out: $(cat "$WORK/out")"
fi

run_controls bash "$CONTROLS"
if [ "$status" -eq 0 ] && [ "$(grep -c 'restored and cmp verified' "$WORK/out")" -eq 13 ] &&
    [ "$(grep -c '^cargo ' "$CALLS")" -eq 13 ] && [ "$(tree_digest)" = "$PRISTINE" ]; then
    pass "no argument runs all thirteen controls against fakes and restores"
else
    fail "no argument runs all thirteen controls against fakes and restores" "exit $status; calls: $(calls); out: $(cat "$WORK/out")"
fi

# Regression drill, the #209 incident: an unknown single argument falls
# through to the full controls. The fixture must catch that, and it must hit
# only fakes and fixture files.
MUTANT="$FIXTURE/scripts/controls-without-validation.sh"
# shellcheck disable=SC2016 # sed must match and emit the literal $1 in the fixture.
sed 's/^  1) \[\[ \$1 == --cargo-env \]\] || usage; mode=cargo-env ;;$/  1) [[ $1 == --cargo-env ]] \&\& mode=cargo-env ;;/' \
    "$CONTROLS" > "$MUTANT"
if cmp -s "$CONTROLS" "$MUTANT"; then
    fail "regression drill disables the argument check" "sed did not match the one-argument case"
else
    run_controls bash "$MUTANT" --bogus
    if ! untouched && [ "$(grep -c '^cargo ' "$CALLS")" -eq 13 ] && [ "$(tree_digest)" = "$PRISTINE" ]; then
        pass "regression drill: a disabled check is caught, and only fakes ran"
    else
        fail "regression drill: a disabled check is caught, and only fakes ran" "exit $status; calls: $(calls)"
    fi
fi
remove_in_work "$MUTANT"

if [ "$(real_bridge_digest)" = "$REAL_BEFORE" ]; then
    pass "the real bridge tree is untouched"
else
    fail "the real bridge tree is untouched" "$(real_bridge_digest)"
fi

printf '%s passed, %s failed\n' "$passes" "$failures"
[ "$failures" -eq 0 ]
