#!/bin/sh
# Run one heavy build or test command under this machine's heavy-build policy.
#
#   scripts/heavy-build.sh <command> [args...]   e.g. scripts/heavy-build.sh cargo test
#   scripts/heavy-build.sh --short-test <file.test.js...>   a few quick SPA test files
#   scripts/heavy-build.sh --check               verify the policy, report, run nothing
#   scripts/heavy-build.sh --rustc-guard <rustc> [args...]   (used by .cargo/config.toml)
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
#   HEAVY_CARGO_JOBS=1                           (optional; Cargo jobs per build)
#   SHORT_LANE_SECONDS=300                       (optional; turns the short lane on)
#   SHORT_LANE_WORKERS=2                         (optional; test workers in it)
#
# Every refusal happens before the command starts. 78: the policy or drive is
# wrong or missing (fix the machine). 75: the drive is too full or another
# heavy job held the lock for too long (retry later). The drive is checked
# before the lock is taken (so the lock never lands on the wrong disk), and the
# drive, every output directory and free space are checked again once it is
# held, before any output directory is created. One lock on the heavy root
# serializes heavy jobs across every checkout and workspace on the machine.
#
# Whether a job holds the lock is never taken from the environment: a process
# runs as "inside the gate" only when one of its ancestors is the flock holding
# this machine's heavy.lock. A nested gate inside a gated job, and rustc under
# a gated cargo, go straight through; an inherited variable proves nothing.
#
# --short-test runs named SPA test files, and nothing else, under a second lock
# (short.lock), so they need not wait for a Rust build. One such run at a time,
# stopped after SHORT_LANE_SECONDS, with every drive and space check above. A
# suite the repo lists as Rust-backed is refused before anything starts, and
# the rustc guard refuses any compile that starts anyway, because short.lock is
# not heavy.lock. Without SHORT_LANE_SECONDS (or with 0) the lane is off and
# the same command waits its turn in the main queue.
#
# The command runs under `nice -n 10` with Cargo output, temp files and the npm
# cache on the heavy root: CARGO_TARGET_DIR is one directory per checkout
# (cargo-target/<parent dir>/<checkout dir>), HEAVY_CARGO_JOBS compile jobs (1
# unless the policy says otherwise), no incremental cache, line-tables-only
# debug info. BUILD_HEAVY_CARGO_TARGET_DIR repeats the
# target for scripts that otherwise pass their own --target-dir.
set -eu

EX_TEMPFAIL=75
EX_CONFIG=78
LOCK_TIMEOUT_STATUS=200
TIME_LIMIT_STATUS=124
STOP_GRACE_SECONDS=15
GIB_IN_KIB=1048576
SCRIPTS_DIR=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P)
SELF="$SCRIPTS_DIR/$(basename -- "$0")"
SPA_DIR="$(dirname -- "$SCRIPTS_DIR")/spa"

refuse() {
    refuse_status=$1
    shift
    printf 'heavy-build: refused: %s\n' "$*" >&2
    exit "$refuse_status"
}

diagnostic_path() {
    printf '"%s"' "$(printf '%s' "$1" | sed 's/[\\"]/\\&/g')"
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

require_positive_number() {
    require_whole_number "$1" "$2"
    [ "$2" -ge 1 ] || refuse "$EX_CONFIG" "$1 must be at least 1 in $POLICY, got '$2'"
}

load_policy() {
    POLICY=$(policy_path)
    [ -r "$POLICY" ] || refuse "$EX_CONFIG" "no heavy-build policy at $POLICY (see docs/heavy-builds.md)"
    HEAVY_ROOT=$(policy_value HEAVY_ROOT)
    HEAVY_FS_UUID=$(policy_value HEAVY_FS_UUID)
    HEAVY_MIN_FREE_GIB=$(policy_value HEAVY_MIN_FREE_GIB)
    SOURCE_MIN_FREE_GIB=$(policy_value SOURCE_MIN_FREE_GIB)
    LOCK_WAIT=${BUILD_HEAVY_LOCK_WAIT_SECONDS:-$(policy_value HEAVY_LOCK_WAIT_SECONDS)}
    HEAVY_CARGO_JOBS=$(policy_value HEAVY_CARGO_JOBS)
    HEAVY_CARGO_JOBS=${HEAVY_CARGO_JOBS:-1}
    SHORT_LANE_SECONDS=$(policy_value SHORT_LANE_SECONDS)
    SHORT_LANE_SECONDS=${SHORT_LANE_SECONDS:-0}
    SHORT_LANE_WORKERS=$(policy_value SHORT_LANE_WORKERS)
    SHORT_LANE_WORKERS=${SHORT_LANE_WORKERS:-2}
    case "$HEAVY_ROOT" in
        /*) ;;
        *) refuse "$EX_CONFIG" "HEAVY_ROOT must be an absolute path in $POLICY" ;;
    esac
    [ -n "$HEAVY_FS_UUID" ] || refuse "$EX_CONFIG" "HEAVY_FS_UUID is missing from $POLICY"
    require_whole_number HEAVY_MIN_FREE_GIB "$HEAVY_MIN_FREE_GIB"
    require_whole_number SOURCE_MIN_FREE_GIB "$SOURCE_MIN_FREE_GIB"
    require_whole_number HEAVY_LOCK_WAIT_SECONDS "$LOCK_WAIT"
    require_positive_number HEAVY_CARGO_JOBS "$HEAVY_CARGO_JOBS"
    require_whole_number SHORT_LANE_SECONDS "$SHORT_LANE_SECONDS"
    require_positive_number SHORT_LANE_WORKERS "$SHORT_LANE_WORKERS"
}

# A path counts as on the policy drive only by the filesystem it resolves to,
# so a symlink out of the heavy root, or an unmounted drive, is refused.
# findmnt -T lists every filesystem stacked at the mount point, lowest first,
# and only the top one is what the path shows. Every layer must be the policy
# drive, so a stale lower mount never vouches for a tmpfs or another drive
# mounted over it. Pair output (-P) keeps a layer with no UUID as UUID="",
# where plain output's empty last line would vanish in $(...).
require_on_policy_drive() {
    rp_resolved=$(realpath -e -- "$1")
    rp_layers=$(findmnt -n -P -o UUID -T "$rp_resolved" 2>/dev/null || true)
    rp_foreign=$(printf '%s\n' "$rp_layers" | grep -vxF "UUID=\"$HEAVY_FS_UUID\"" || true)
    if [ -z "$rp_layers" ] || [ -n "$rp_foreign" ]; then
        refuse "$EX_CONFIG" "$(diagnostic_path "$rp_resolved") is not on the policy drive (mounted there: $(printf '%s' "$rp_layers" | tr '\n' ' '); want UUID \"$HEAVY_FS_UUID\")"
    fi
}

verify_drive() {
    [ -d "$HEAVY_ROOT" ] || refuse "$EX_CONFIG" "HEAVY_ROOT $(diagnostic_path "$HEAVY_ROOT") does not exist (is the drive mounted?)"
    RESOLVED_ROOT=$(realpath -e -- "$HEAVY_ROOT")
    LOCK_FILE="$RESOLVED_ROOT/heavy.lock"
    SHORT_LOCK_FILE="$RESOLVED_ROOT/short.lock"
    require_on_policy_drive "$RESOLVED_ROOT"
}

free_kib() {
    df -Pk -- "$1" | awk 'NR == 2 { print $4 }'
}

require_free() {
    rf_path=$1; rf_min_gib=$2; rf_where=$3
    rf_free=$(free_kib "$rf_path")
    require_whole_number "free space for $rf_path" "$rf_free"
    [ "$rf_free" -ge $((rf_min_gib * GIB_IN_KIB)) ] ||
        refuse "$EX_TEMPFAIL" "only $((rf_free / GIB_IN_KIB)) GiB free $rf_where ($(diagnostic_path "$rf_path")), policy needs $rf_min_gib GiB"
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
    if [ -n "${BUILD_HEAVY_CHECKOUT_KEY+set}" ]; then
        printf '%s\n' "$BUILD_HEAVY_CHECKOUT_KEY"
        return
    fi
    ck_top=$(git rev-parse --show-toplevel 2>/dev/null || pwd -P)
    printf '%s/%s\n' "$(basename -- "$(dirname -- "$ck_top")")" "$(basename -- "$ck_top")"
}

# A caller without a checkout of its own (buildctl's temporary worktree) names
# its target as <group>/<name>. It must stay one level below cargo-target.
require_valid_checkout_key() {
    [ -n "${BUILD_HEAVY_CHECKOUT_KEY+set}" ] || return 0
    case "$BUILD_HEAVY_CHECKOUT_KEY" in
        . | .. | ./* | ../* | */. | */..) rk_valid=no ;;
        *) rk_valid=yes ;;
    esac
    if [ "$rk_valid" != yes ] ||
        ! printf '%s\n' "$BUILD_HEAVY_CHECKOUT_KEY" | grep -qxE '[A-Za-z0-9._-]+/[A-Za-z0-9._-]+'; then
        refuse "$EX_CONFIG" "BUILD_HEAVY_CHECKOUT_KEY '$BUILD_HEAVY_CHECKOUT_KEY' must be <group>/<name> of letters, digits, '.', '_' or '-'"
    fi
}

output_paths() {
    op_key=$(checkout_key)
    OUT_TARGET="$RESOLVED_ROOT/cargo-target/$op_key"
    OUT_TMP="$RESOLVED_ROOT/tmp"
    OUT_NPM="$RESOLVED_ROOT/npm-cache"
}

# Every output level that may already exist, so a symlink anywhere on the way
# out of the drive is caught before mkdir follows it.
for_each_output() {
    "$1" "$RESOLVED_ROOT/cargo-target"
    "$1" "$(dirname -- "$OUT_TARGET")"
    "$1" "$OUT_TARGET"
    "$1" "$OUT_TMP"
    "$1" "$OUT_NPM"
}

require_existing_on_policy_drive() {
    if [ -e "$1" ] || [ -L "$1" ]; then
        [ -e "$1" ] || refuse "$EX_CONFIG" "$(diagnostic_path "$1") is a dangling link"
        require_on_policy_drive "$1"
    fi
}

describe_environment() {
    printf 'CARGO_TARGET_DIR=%s\n' "$OUT_TARGET"
    printf 'CARGO_BUILD_JOBS=%s\n' "$HEAVY_CARGO_JOBS"
    printf 'CARGO_INCREMENTAL=0\n'
    printf 'CARGO_PROFILE_DEV_DEBUG=line-tables-only\n'
    printf 'CARGO_PROFILE_TEST_DEBUG=line-tables-only\n'
    printf 'TMPDIR=%s\n' "$OUT_TMP"
    printf 'npm_config_cache=%s\n' "$OUT_NPM"
    if short_lane_on; then
        printf 'short lane: on, %ss and %s workers per run\n' "$SHORT_LANE_SECONDS" "$SHORT_LANE_WORKERS"
    else
        printf 'short lane: off\n'
    fi
}

export_environment() {
    mkdir -p -- "$OUT_TARGET" "$OUT_TMP" "$OUT_NPM"
    for_each_output require_on_policy_drive
    CARGO_TARGET_DIR=$OUT_TARGET
    BUILD_HEAVY_CARGO_TARGET_DIR=$OUT_TARGET
    TMPDIR=$OUT_TMP
    npm_config_cache=$OUT_NPM
    CARGO_BUILD_JOBS=$HEAVY_CARGO_JOBS
    CARGO_INCREMENTAL=0
    CARGO_PROFILE_DEV_DEBUG=line-tables-only
    CARGO_PROFILE_TEST_DEBUG=line-tables-only
    export CARGO_TARGET_DIR BUILD_HEAVY_CARGO_TARGET_DIR TMPDIR npm_config_cache \
        CARGO_BUILD_JOBS CARGO_INCREMENTAL CARGO_PROFILE_DEV_DEBUG CARGO_PROFILE_TEST_DEBUG
    # These outrank CARGO_TARGET_DIR's defaults for intermediate output.
    unset CARGO_BUILD_TARGET_DIR CARGO_BUILD_BUILD_DIR
}

process_parent() {
    awk '/^PPid:/ { print $2 }' "/proc/$1/status" 2>/dev/null || echo 0
}

# True when an ancestor of this process is the flock holding lock file $1: the
# only proof that this process runs inside a job that holds the lock.
holds_lock() {
    ig_pid=$(process_parent $$)
    while [ "${ig_pid:-0}" -gt 1 ]; do
        ig_cmd=$(tr '\0' '\n' < "/proc/$ig_pid/cmdline" 2>/dev/null || true)
        ig_first=$(printf '%s\n' "$ig_cmd" | head -n 1)
        if [ "$(basename -- "${ig_first:-x}")" = flock ] &&
            printf '%s\n' "$ig_cmd" | grep -qxF -- "$1"; then
            return 0
        fi
        ig_pid=$(process_parent "$ig_pid")
    done
    return 1
}

inside_gate() {
    holds_lock "$LOCK_FILE"
}

# Holding a lock: check again what may have changed while waiting for it.
verify_outputs() {
    verify_drive
    verify_headroom
    output_paths
    for_each_output require_existing_on_policy_drive
}

run_locked() {
    verify_outputs
    if [ "$1" = --check ]; then
        printf 'heavy-build: policy %s holds; a job here would run with:\n' "$POLICY"
        describe_environment
        exit 0
    fi
    export_environment
    exec nice -n 10 "$@"
}

# Wait for lock file $1, then re-enter this script holding it; $2 names who
# else holds it. flock keeps the lock itself and closes it in the child (-o),
# so a daemon the job leaves behind cannot hold it after the job ends.
acquire_lock_and_rerun() {
    al_lock=$1; al_holder=$2
    shift 2
    command -v flock >/dev/null 2>&1 || refuse "$EX_CONFIG" "flock (util-linux) is required"
    lock_status=0
    flock -o -w "$LOCK_WAIT" -E "$LOCK_TIMEOUT_STATUS" "$al_lock" sh "$SELF" "$@" || lock_status=$?
    [ "$lock_status" -ne "$LOCK_TIMEOUT_STATUS" ] ||
        refuse "$EX_TEMPFAIL" "$al_holder held $al_lock for ${LOCK_WAIT}s"
    return "$lock_status"
}

queue_heavy_job() {
    acquire_lock_and_rerun "$LOCK_FILE" "another heavy job" "$@"
}

short_lane_on() {
    [ "$SHORT_LANE_SECONDS" -gt 0 ]
}

# The suites whose run builds the bridge with Cargo, as the SPA itself lists
# them. A list this cannot read is a refusal, never "none".
rust_backed_suites() {
    sed -n '/CARGO_BACKED_SUITES = /,/\]/p' "$SPA_DIR/test/bridgeFixture.js" 2>/dev/null |
        grep -o '"[^"]*\.test\.js"' | tr -d '"'
}

# Set TEST_FILE to where $1 really is, if that is a test in this checkout that
# needs no Rust. Links are followed, so an alias is judged as its target.
resolve_short_test() {
    TEST_FILE=$(realpath -e -- "$1" 2>/dev/null || true)
    case "$TEST_FILE" in
        "$SPA_DIR"/test/*.test.js) ;;
        *) refuse "$EX_CONFIG" "$(diagnostic_path "$1") is not a test file under $SPA_DIR/test (--short-test takes files, not options or directories)" ;;
    esac
    [ -f "$TEST_FILE" ] || refuse "$EX_CONFIG" "$(diagnostic_path "$1") is not a test file"
    if printf '%s\n' "$RUST_SUITES" | grep -qxF -- "${TEST_FILE#"$SPA_DIR"/}"; then
        refuse "$EX_CONFIG" "$(diagnostic_path "$1") compiles Rust; run it through the main queue: scripts/heavy-build.sh npx vitest run <file>"
    fi
}

# Runs the tests in place of this shell. timeout stops the whole process group
# at the limit, and gets the same signal if the flock above it dies, so a run
# never carries on without the lock that covers it. A limit of 0 is none.
run_short_test() {
    verify_outputs
    export_environment
    RUSTC_WRAPPER="$SCRIPTS_DIR/rustc-guard.sh"
    export RUSTC_WRAPPER
    exec setpriv --pdeathsig TERM timeout --kill-after="$STOP_GRACE_SECONDS" "$SHORT_LANE_SECONDS" \
        nice -n 10 "$SPA_DIR/node_modules/.bin/vitest" run --maxWorkers="$SHORT_LANE_WORKERS" "$@" </dev/null
}

# In the main lane when this already runs there or the short lane is off;
# otherwise under short.lock.
queue_short_test() {
    if inside_gate; then
        run_short_test "$@"
    elif ! short_lane_on; then
        printf 'heavy-build: the short lane is off here; waiting in the main queue\n' >&2
        queue_heavy_job --short-test "$@"
    elif holds_lock "$SHORT_LOCK_FILE"; then
        run_short_test "$@"
    else
        qs_status=0
        acquire_lock_and_rerun "$SHORT_LOCK_FILE" "another short test" --short-test "$@" || qs_status=$?
        [ "$qs_status" -ne "$TIME_LIMIT_STATUS" ] ||
            printf 'heavy-build: stopped after %ss, the limit for a short test (SHORT_LANE_SECONDS); run it through the main queue instead\n' "$SHORT_LANE_SECONDS" >&2
        return "$qs_status"
    fi
}

short_test() {
    [ "$#" -gt 0 ] || refuse "$EX_CONFIG" "name the test files to run: --short-test <file.test.js...>"
    RUST_SUITES=$(rust_backed_suites) || true
    [ -n "$RUST_SUITES" ] || refuse "$EX_CONFIG" "cannot read CARGO_BACKED_SUITES from $SPA_DIR/test/bridgeFixture.js, so cannot tell which tests compile Rust"
    for st_file do
        shift
        resolve_short_test "$st_file"
        set -- "$@" "$TEST_FILE"
    done
    [ -x "$SPA_DIR/node_modules/.bin/vitest" ] ||
        refuse "$EX_CONFIG" "vitest is not installed in $SPA_DIR; run npm ci through scripts/heavy-build.sh first (AGENTS.md)"
    cd "$SPA_DIR"
    verify_drive
    queue_short_test "$@"
}

# True for the questions cargo asks rustc before compiling anything (its
# version, sysroot, target info). rustc answers those and writes nothing, so
# cargo metadata and IDE project loading work ungated. The two print requests
# that only come from a real link, a print to a file (KIND=PATH), and any
# --emit or -o count as compiling.
rustc_query_only() {
    shift
    rq_query=0
    rq_print_next=0
    for rq_arg do
        if [ "$rq_print_next" = 1 ]; then
            rq_print_next=0
            rq_arg="--print=$rq_arg"
        fi
        case "$rq_arg" in
            -vV | -V | --version) rq_query=1 ;;
            --print) rq_print_next=1 ;;
            --print=native-static-libs* | --print=link-args* | --print=*=*) return 1 ;;
            --print=*) rq_query=1 ;;
            --emit | --emit=* | -o | -o?*) return 1 ;;
        esac
    done
    [ "$rq_query" = 1 ]
}

# A path rustc would write need not exist yet; its nearest existing ancestor
# decides the filesystem.
require_destination_on_policy_drive() {
    rd_path=$1
    case "$rd_path" in
        /*) ;;
        *) rd_path="$PWD/$rd_path" ;;
    esac
    while [ ! -e "$rd_path" ] && [ ! -L "$rd_path" ]; do
        rd_path=$(dirname -- "$rd_path")
    done
    require_existing_on_policy_drive "$rd_path"
}

require_codegen_output() {
    case "$1" in
        incremental=*) require_destination_on_policy_drive "${1#incremental=}" ;;
    esac
}

# --emit kinds may each carry =PATH; --print KIND=PATH writes a file too.
require_emit_outputs() {
    re_rest="$1,"
    while [ -n "$re_rest" ]; do
        re_item=${re_rest%%,*}
        re_rest=${re_rest#*,}
        case "$re_item" in
            *=*) require_destination_on_policy_drive "${re_item#*=}" ;;
        esac
    done
}

# One rustc argument. RO_NEXT carries a flag whose value is the next argument.
require_rustc_arg_on_drive() {
    ra_next=${RO_NEXT:-}
    RO_NEXT=
    case "$ra_next" in
        path) require_destination_on_policy_drive "$1"; return ;;
        codegen) require_codegen_output "$1"; return ;;
        emit) require_emit_outputs "$1"; return ;;
    esac
    case "$1" in
        --out-dir | -o) RO_NEXT=path ;;
        -C | --codegen) RO_NEXT=codegen ;;
        --emit | --print) RO_NEXT=emit ;;
        --out-dir=*) require_destination_on_policy_drive "${1#--out-dir=}" ;;
        -o?*) require_destination_on_policy_drive "${1#-o}" ;;
        --codegen=*) require_codegen_output "${1#--codegen=}" ;;
        -C?*) require_codegen_output "${1#-C}" ;;
        --emit=* | --print=*) require_emit_outputs "${1#*=}" ;;
        @?*) require_rustc_argfile_on_drive "${1#@}" ;;
    esac
}

require_rustc_argfile_on_drive() {
    [ -r "$1" ] || refuse "$EX_CONFIG" "cannot read rustc argument file $1"
    while IFS= read -r rf_arg || [ -n "$rf_arg" ]; do
        require_rustc_arg_on_drive "$rf_arg"
    done < "$1"
}

# Holding the lock does not place output: cargo --target-dir, a build-dir in
# a cargo config, or a script's own flags reach rustc as these paths.
require_rustc_outputs_on_drive() {
    shift
    RO_NEXT=
    for ro_arg do
        require_rustc_arg_on_drive "$ro_arg"
    done
}

# rustc-wrapper mode: without a policy this machine is not managed and rustc
# runs untouched; with one, only a compile inside the gate may run.
guard_rustc() {
    [ -r "$(policy_path)" ] || exec "$@"
    ! rustc_query_only "$@" || exec "$@"
    load_policy
    verify_drive
    if inside_gate; then
        require_rustc_outputs_on_drive "$@"
        exec "$@"
    fi
    refuse "$EX_CONFIG" "this machine has a heavy-build policy; run cargo through scripts/heavy-build.sh (docs/heavy-builds.md)"
}

main() {
    [ "$#" -gt 0 ] || { sed -n '2,7p' "$SELF" >&2; exit 64; }
    if [ "$1" = --rustc-guard ]; then
        shift
        guard_rustc "$@"
    fi
    load_policy
    require_valid_checkout_key
    if [ "$1" = --short-test ]; then
        shift
        short_test "$@"
        return
    fi
    verify_drive
    if inside_gate; then
        run_locked "$@"
    fi
    if holds_lock "$SHORT_LOCK_FILE"; then
        refuse "$EX_CONFIG" "a short test cannot start a heavy job; run it through the main queue instead"
    fi
    queue_heavy_job "$@"
}

main "$@"
