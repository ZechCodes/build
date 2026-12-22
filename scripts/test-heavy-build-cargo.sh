#!/usr/bin/env bash
# Bounded end-to-end check of the heavy-build guard with real Cargo.
#
#   bash scripts/test-heavy-build-cargo.sh <existing directory on the heavy drive>
#
# It builds one dependency-free, offline "hello" crate (no bridge, no
# registry, no network). Each case gets a fresh disposable fixture under the
# given directory: a repo with this checkout's .cargo/config.toml,
# rustc-guard.sh and heavy-build.sh, the crate, and a private test policy whose
# heavy root is inside that fixture. From a subdirectory of the crate:
#   1. an ungated cargo build is refused by the guard Cargo discovered;
#   2. a gated build writes its output only to the gated target;
#   3. a gated build with --target-dir off the drive is refused;
#   4. a gated build ignores an inherited CARGO_BUILD_TARGET_DIR off the drive.
# Refused cases must leave no compiler artifacts anywhere. Cargo itself writes
# a little metadata before it calls rustc (see is_cargo_metadata); the test
# lists that and its size. Every scratch directory is a fresh mktemp directory
# that is checked before use and removed by exact path. A directory on the
# root filesystem is refused, so a broken guard cannot put even this crate on
# the system disk.
set -euo pipefail

usage() { printf 'usage: %s <existing directory on the heavy drive>\n' "$0" >&2; exit 2; }
if [ "$#" -ne 1 ] || [ ! -d "$1" ]; then
    usage
fi
BASE=$(realpath -e -- "$1")
case "$BASE" in
    /*) ;;
    *) usage ;;
esac
SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)

base_uuid=$(findmnt -n -o UUID -T "$BASE")
root_uuid=$(findmnt -n -o UUID -T /)
if [ -z "$base_uuid" ] || [ "$base_uuid" = "$root_uuid" ]; then
    printf '%s is on the root filesystem (or has no UUID); use a directory on the heavy drive\n' "$BASE" >&2
    exit 2
fi

# The toolchain's own binaries, so rustup is never asked to resolve or
# install anything during the run.
CARGO_BIN=$(rustup which cargo 2>/dev/null || command -v cargo)
RUSTC_BIN=$(rustup which rustc 2>/dev/null || command -v rustc)

FIXTURE_PREFIX="$BASE/heavy-cargo-fixture"
OFF_PREFIX=/tmp/heavy-cargo-off-drive
SCRATCH_DIRS=()

is_scratch_path() {
    case "$1" in
        "$FIXTURE_PREFIX".?????? | "$OFF_PREFIX".??????) return 0 ;;
    esac
    return 1
}
cleanup() {
    for dir in "${SCRATCH_DIRS[@]}"; do
        if is_scratch_path "$dir" && [ -d "$dir" ] && [ ! -L "$dir" ]; then
            rm -rf -- "$dir"
        else
            printf 'not removing unexpected scratch %s\n' "${dir:-<empty>}" >&2
        fi
    done
}
trap cleanup EXIT

# make_scratch VAR PREFIX: a new, empty mktemp directory, or the run stops.
make_scratch() {
    local dir
    dir=$(mktemp -d "$2.XXXXXX")
    if ! is_scratch_path "$dir" || [ ! -d "$dir" ] || [ -L "$dir" ] || [ -n "$(ls -A -- "$dir")" ]; then
        printf 'unexpected scratch root %s\n' "${dir:-<empty>}" >&2
        exit 2
    fi
    SCRATCH_DIRS+=("$dir")
    printf -v "$1" '%s' "$dir"
}

KEY=fixture/crate
# new_fixture: a fresh FIX with REPO, HEAVY, GATED_TARGET and a policy.
new_fixture() {
    make_scratch FIX "$FIXTURE_PREFIX"
    REPO="$FIX/repo"
    HEAVY="$FIX/heavy"
    GATED_TARGET="$HEAVY/cargo-target/$KEY"
    mkdir -p "$REPO/.cargo" "$REPO/scripts" "$REPO/crate/src/nested" "$HEAVY" "$FIX/tmp" "$FIX/home"
    cp -- "$SCRIPT_DIR/../.cargo/config.toml" "$REPO/.cargo/config.toml"
    cp -- "$SCRIPT_DIR/heavy-build.sh" "$SCRIPT_DIR/rustc-guard.sh" "$REPO/scripts/"
    printf '%s\n' '[package]' 'name = "heavy_fixture"' 'version = "0.1.0"' 'edition = "2021"' '' \
        '[dependencies]' > "$REPO/crate/Cargo.toml"
    printf '%s\n' 'fn main() {' '    println!("heavy fixture");' '}' > "$REPO/crate/src/main.rs"
    printf '%s\n' "HEAVY_ROOT=$HEAVY" "HEAVY_FS_UUID=$base_uuid" 'HEAVY_MIN_FREE_GIB=1' \
        'SOURCE_MIN_FREE_GIB=1' 'HEAVY_LOCK_WAIT_SECONDS=30' > "$FIX/policy.conf"
}

failures=0
passes=0
pass() { passes=$((passes + 1)); printf 'ok   %s\n' "$1"; }
fail() { failures=$((failures + 1)); printf 'FAIL %s\n     %s\n' "$1" "$2"; }

# Cargo from a subdirectory of the crate, in a minimal environment: a private
# HOME, CARGO_HOME and TMPDIR inside the fixture.
run_cargo() {
    status=0
    (
        cd "$REPO/crate/src/nested"
        timeout --signal=TERM --kill-after=10 300 env -i PATH="$PATH" HOME="$FIX/home" \
            CARGO_HOME="$FIX/home/.cargo" RUSTC="$RUSTC_BIN" TMPDIR="$FIX/tmp" \
            BUILD_HEAVY_POLICY="$FIX/policy.conf" BUILD_HEAVY_CHECKOUT_KEY="$KEY" "$@"
    ) > "$FIX/out" 2>&1 || status=$?
}

# What Cargo writes itself, before or instead of rustc: its rustc probe cache,
# the target-directory tag, build locks and fingerprints (which record a
# failed compile's message), in both the old .fingerprint layout and the newer
# build/<unit>/<hash>/fingerprint one. Directories don't count.
is_cargo_metadata() {
    case "$1" in
        */.rustc_info.json | */CACHEDIR.TAG | */.cargo-lock | */.cargo-build-lock | \
            */.cargo-artifact-lock | */.fingerprint/* | */build/*/fingerprint/*) return 0 ;;
    esac
    return 1
}
# Files under the given target directories that are not Cargo metadata:
# compiler artifacts (deps, the binary, .d/.rmeta/.o files, incremental
# state). Pass target directories only, never the crate's sources.
artifacts_in() {
    local file
    while IFS= read -r -d '' file; do
        is_cargo_metadata "$file" || printf '%s\n' "$file"
    done < <(find "$@" -type f -print0 2>/dev/null)
}
metadata_in() {
    local file
    while IFS= read -r -d '' file; do
        is_cargo_metadata "$file" && printf '%s\n' "$file"
    done < <(find "$@" -type f -print0 2>/dev/null)
    return 0
}
describe_metadata() {
    local files bytes
    files=$(metadata_in "$@")
    if [ -z "$files" ]; then
        printf 'no Cargo metadata'
        return
    fi
    bytes=$(printf '%s\n' "$files" | tr '\n' '\0' | xargs -0 stat -c %s | awk '{ s += $1 } END { print s }')
    printf '%s Cargo metadata files, %s bytes: %s' "$(printf '%s\n' "$files" | wc -l)" "$bytes" \
        "$(printf '%s\n' "$files" | sed "s|^$1/||" | tr '\n' ' ')"
}

# 1. Ungated: Cargo finds the wrapper from crate/src/nested and is refused.
new_fixture
run_cargo "$CARGO_BIN" build --offline
artifacts=$(artifacts_in "$REPO/crate/target" "$HEAVY/cargo-target")
if [ "$status" -ne 0 ] && grep -q 'scripts/heavy-build.sh' "$FIX/out" && [ -z "$artifacts" ]; then
    pass "ungated cargo build from a subdirectory is refused, no artifacts (exit $status; $(describe_metadata "$REPO/crate/target"))"
else
    fail "ungated cargo build from a subdirectory is refused, no artifacts" \
        "exit $status; artifacts: $artifacts; $(tail -n 5 "$FIX/out")"
fi

# 2. Gated: output only in the gated target; nothing in the crate.
new_fixture
run_cargo sh "$REPO/scripts/heavy-build.sh" "$CARGO_BIN" build --offline
outside=$(find "$FIX" -type f ! -path "$GATED_TARGET/*" ! -path "$HEAVY/heavy.lock" ! -path "$HEAVY/tmp/*" \
    ! -path "$FIX/home/*" ! -path "$FIX/out" ! -path "$FIX/policy.conf" ! -path "$REPO/.cargo/config.toml" \
    ! -path "$REPO/scripts/*" ! -path "$REPO/crate/Cargo.toml" ! -path "$REPO/crate/Cargo.lock" \
    ! -path "$REPO/crate/src/main.rs" -print)
if [ "$status" -eq 0 ] && [ -x "$GATED_TARGET/debug/heavy_fixture" ] && [ ! -e "$REPO/crate/target" ] &&
    [ -z "$outside" ]; then
    pass "gated cargo build writes only to the gated target ($(du -sh "$GATED_TARGET" | cut -f1))"
else
    fail "gated cargo build writes only to the gated target" \
        "exit $status; outside: $outside; crate/target: $([ -e "$REPO/crate/target" ] && echo exists || echo absent); $(tail -n 5 "$FIX/out")"
fi

# 3. Gated with --target-dir off the drive: refused, no artifacts anywhere.
new_fixture
make_scratch OFF_DRIVE "$OFF_PREFIX"
run_cargo sh "$REPO/scripts/heavy-build.sh" "$CARGO_BIN" build --offline --target-dir "$OFF_DRIVE"
artifacts=$(artifacts_in "$OFF_DRIVE" "$REPO/crate/target" "$HEAVY/cargo-target")
if [ "$status" -ne 0 ] && grep -q 'not on the policy drive' "$FIX/out" && [ -z "$artifacts" ]; then
    pass "gated --target-dir off the drive is refused, no artifacts (exit $status; off drive: $(describe_metadata "$OFF_DRIVE"))"
else
    fail "gated --target-dir off the drive is refused, no artifacts" \
        "exit $status; artifacts: $artifacts; $(tail -n 5 "$FIX/out")"
fi

# 4. Gated with an inherited CARGO_BUILD_TARGET_DIR off the drive: ignored.
new_fixture
make_scratch OFF_DRIVE "$OFF_PREFIX"
run_cargo CARGO_BUILD_TARGET_DIR="$OFF_DRIVE" sh "$REPO/scripts/heavy-build.sh" "$CARGO_BIN" build --offline
if [ "$status" -eq 0 ] && [ -z "$(find "$OFF_DRIVE" -mindepth 1 -print)" ] &&
    [ -x "$GATED_TARGET/debug/heavy_fixture" ]; then
    pass "gated build ignores an inherited CARGO_BUILD_TARGET_DIR off the drive (off drive left empty)"
else
    fail "gated build ignores an inherited CARGO_BUILD_TARGET_DIR off the drive" \
        "exit $status; off drive: $(find "$OFF_DRIVE" -mindepth 1 -print | head); $(tail -n 5 "$FIX/out")"
fi

printf '%s passed, %s failed\n' "$passes" "$failures"
[ "$failures" -eq 0 ]
