#!/bin/sh
# Run one heavy build or test command under this machine's heavy-build policy.
#
#   scripts/heavy-build.sh <command> [args...]   e.g. scripts/heavy-build.sh cargo test
#   scripts/heavy-build.sh --check               verify the policy, report, run nothing
#
# The policy file (BUILD_HEAVY_POLICY, default
# ${XDG_CONFIG_HOME:-$HOME/.config}/build/heavy-build.conf) is per machine and
# never committed. It names a heavy root, the UUID of the filesystem that root
# must live on, and the free space a job needs. KEY=VALUE lines; values are
# read literally, never sourced:
#
#   HEAVY_ROOT=/absolute/path/on/the/big/drive   (must already exist)
#   HEAVY_FS_UUID=<findmnt -no UUID -T HEAVY_ROOT>
#   HEAVY_MIN_FREE_GIB=40                        (free on the heavy drive)
#   SOURCE_MIN_FREE_GIB=5                        (free beside the checkout)
#   HEAVY_LOCK_WAIT_SECONDS=3600                 (wait for other heavy jobs)
#
# Every refusal happens before the command starts. 78: the policy or drive is
# wrong or missing (fix the machine). 75: the drive is too full or another
# heavy job held the lock for too long (retry later). The drive is checked
# before the lock is taken (so the lock never lands on the wrong disk), and the
# drive and free space are checked again once it is held, before any output
# directory is created. One lock on the heavy root serializes heavy jobs across
# every checkout and workspace on the machine. A gated job that runs the gate
# again is already holding the lock and goes straight through.
#
# The command runs under `nice -n 10` with Cargo output, temp files and the npm
# cache on the heavy root: CARGO_TARGET_DIR is one directory per checkout
# (cargo-target/<parent dir>/<checkout dir>), one job at a time, no incremental
# cache, line-tables-only debug info.
set -eu

EX_TEMPFAIL=75
EX_CONFIG=78
LOCK_TIMEOUT_STATUS=200
GIB_IN_KIB=1048576

refuse() {
    refuse_status=$1
    shift
    printf 'heavy-build: refused: %s\n' "$*" >&2
    exit "$refuse_status"
}

policy_path() {
    printf '%s\n' "${BUILD_HEAVY_POLICY:-${XDG_CONFIG_HOME:-$HOME/.config}/build/heavy-build.conf}"
}

policy_value() {
    sed -n "s/^[[:space:]]*$1=//p" "$POLICY" | tail -n 1
}

require_whole_number() {
    case "$2" in
        '' | *[!0-9]*) refuse "$EX_CONFIG" "$1 must be a whole number in $POLICY, got '$2'" ;;
    esac
}

load_policy() {
    POLICY=$(policy_path)
    [ -r "$POLICY" ] || refuse "$EX_CONFIG" "no heavy-build policy at $POLICY (see docs/heavy-builds.md)"
    HEAVY_ROOT=$(policy_value HEAVY_ROOT)
    HEAVY_FS_UUID=$(policy_value HEAVY_FS_UUID)
    HEAVY_MIN_FREE_GIB=$(policy_value HEAVY_MIN_FREE_GIB)
    SOURCE_MIN_FREE_GIB=$(policy_value SOURCE_MIN_FREE_GIB)
    LOCK_WAIT=${BUILD_HEAVY_LOCK_WAIT_SECONDS:-$(policy_value HEAVY_LOCK_WAIT_SECONDS)}
    case "$HEAVY_ROOT" in
        /*) ;;
        *) refuse "$EX_CONFIG" "HEAVY_ROOT must be an absolute path in $POLICY" ;;
    esac
    [ -n "$HEAVY_FS_UUID" ] || refuse "$EX_CONFIG" "HEAVY_FS_UUID is missing from $POLICY"
    require_whole_number HEAVY_MIN_FREE_GIB "$HEAVY_MIN_FREE_GIB"
    require_whole_number SOURCE_MIN_FREE_GIB "$SOURCE_MIN_FREE_GIB"
    require_whole_number HEAVY_LOCK_WAIT_SECONDS "$LOCK_WAIT"
}

# The drive is judged on the resolved root, so a symlinked root counts as the
# filesystem it actually lands on, and an unmounted drive (an empty mount point
# with no root inside, or a different filesystem) is never written to.
verify_drive() {
    [ -d "$HEAVY_ROOT" ] || refuse "$EX_CONFIG" "HEAVY_ROOT $HEAVY_ROOT does not exist (is the drive mounted?)"
    RESOLVED_ROOT=$(realpath -e -- "$HEAVY_ROOT")
    found_uuid=$(findmnt -n -o UUID -T "$RESOLVED_ROOT" 2>/dev/null || true)
    [ "$found_uuid" = "$HEAVY_FS_UUID" ] ||
        refuse "$EX_CONFIG" "$RESOLVED_ROOT is not on the policy drive (UUID '${found_uuid}', want '$HEAVY_FS_UUID')"
}

free_kib() {
    df -Pk -- "$1" | awk 'NR == 2 { print $4 }'
}

require_free() {
    rf_path=$1; rf_min_gib=$2; rf_where=$3
    rf_free=$(free_kib "$rf_path")
    require_whole_number "free space for $rf_path" "$rf_free"
    [ "$rf_free" -ge $((rf_min_gib * GIB_IN_KIB)) ] ||
        refuse "$EX_TEMPFAIL" "only $((rf_free / GIB_IN_KIB)) GiB free $rf_where ($rf_path), policy needs $rf_min_gib GiB"
}

verify_headroom() {
    require_free "$RESOLVED_ROOT" "$HEAVY_MIN_FREE_GIB" "on the heavy drive"
    require_free "$PWD" "$SOURCE_MIN_FREE_GIB" "beside the source"
}

# One Cargo target per checkout, named by its parent and its own directory so
# a Build workspace (<workspace dir>/<source dir>) maps to a stable,
# human-readable path. Two checkouts that share both names share a target,
# which is safe because the lock serializes them.
checkout_key() {
    ck_top=$(git rev-parse --show-toplevel 2>/dev/null || pwd -P)
    printf '%s/%s\n' "$(basename -- "$(dirname -- "$ck_top")")" "$(basename -- "$ck_top")"
}

describe_environment() {
    printf 'CARGO_TARGET_DIR=%s\n' "$RESOLVED_ROOT/cargo-target/$(checkout_key)"
    printf 'CARGO_BUILD_JOBS=1\n'
    printf 'CARGO_INCREMENTAL=0\n'
    printf 'CARGO_PROFILE_DEV_DEBUG=line-tables-only\n'
    printf 'CARGO_PROFILE_TEST_DEBUG=line-tables-only\n'
    printf 'TMPDIR=%s\n' "$RESOLVED_ROOT/tmp"
    printf 'npm_config_cache=%s\n' "$RESOLVED_ROOT/npm-cache"
}

export_environment() {
    CARGO_TARGET_DIR="$RESOLVED_ROOT/cargo-target/$(checkout_key)"
    TMPDIR="$RESOLVED_ROOT/tmp"
    npm_config_cache="$RESOLVED_ROOT/npm-cache"
    mkdir -p -- "$CARGO_TARGET_DIR" "$TMPDIR" "$npm_config_cache"
    CARGO_BUILD_JOBS=1
    CARGO_INCREMENTAL=0
    CARGO_PROFILE_DEV_DEBUG=line-tables-only
    CARGO_PROFILE_TEST_DEBUG=line-tables-only
    BUILD_HEAVY_ACTIVE=1
    export CARGO_TARGET_DIR TMPDIR npm_config_cache CARGO_BUILD_JOBS CARGO_INCREMENTAL \
        CARGO_PROFILE_DEV_DEBUG CARGO_PROFILE_TEST_DEBUG BUILD_HEAVY_ACTIVE
}

# Holding the lock: re-check what may have changed while waiting, then run.
run_locked() {
    verify_drive
    verify_headroom
    if [ "$1" = --check ]; then
        printf 'heavy-build: policy %s holds; a job here would run with:\n' "$POLICY"
        describe_environment
        exit 0
    fi
    export_environment
    exec nice -n 10 "$@"
}

# Wait for the machine-wide lock, then re-enter this script holding it. flock
# keeps the lock itself and closes it in the child (-o), so a daemon the build
# leaves behind cannot hold it after the job ends.
acquire_lock_and_rerun() {
    command -v flock >/dev/null 2>&1 || refuse "$EX_CONFIG" "flock (util-linux) is required"
    lock_status=0
    BUILD_HEAVY_LOCKED=1 flock -o -w "$LOCK_WAIT" -E "$LOCK_TIMEOUT_STATUS" \
        "$RESOLVED_ROOT/heavy.lock" sh "$0" "$@" || lock_status=$?
    [ "$lock_status" -ne "$LOCK_TIMEOUT_STATUS" ] ||
        refuse "$EX_TEMPFAIL" "another heavy job held $RESOLVED_ROOT/heavy.lock for ${LOCK_WAIT}s"
    exit "$lock_status"
}

main() {
    [ "$#" -gt 0 ] || { sed -n '2,6p' "$0" >&2; exit 64; }
    load_policy
    if [ "${BUILD_HEAVY_LOCKED-}" = 1 ] || [ "${BUILD_HEAVY_ACTIVE-}" = 1 ]; then
        unset BUILD_HEAVY_LOCKED
        run_locked "$@"
    fi
    verify_drive
    acquire_lock_and_rerun "$@"
}

main "$@"
