#!/bin/sh
# Behaviour tests for heavy-build.sh, run without cargo, npm or a real drive.
#
# `findmnt` and `df` are shimmed in front of PATH and read their answers from
# files each case writes, so a wrong drive, an unmounted drive and a nearly
# full disk are exercised on any machine. The shims can change their answer
# while a case waits on the lock, which is how the post-lock re-check is
# proven: a holder swaps the drive or the free space before releasing, and the
# waiting job must refuse.
#
# Usage: scripts/test-heavy-build.sh   (0 every case passed, 1 otherwise)
set -eu

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
GATE="$SCRIPT_DIR/heavy-build.sh"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT INT TERM
FAILURES=0

GOOD_UUID="11111111-2222-3333-4444-555555555555"
OTHER_UUID="99999999-8888-7777-6666-555555555555"
PLENTY_KIB=104857600   # 100 GiB
SCARCE_KIB=1048576     # 1 GiB

pass() { printf 'ok   %s\n' "$1"; }
fail() {
    printf 'FAIL %s: %s\n' "$1" "$2"
    FAILURES=$((FAILURES + 1))
}

# Shims. findmnt answers the UUID in $WORK/uuid for every path and logs the
# path it was asked about; df answers the heavy or the source free space by
# which tree the path is in.
mkdir -p "$WORK/bin"
cat > "$WORK/bin/findmnt" <<EOF
#!/bin/sh
for arg do last=\$arg; done
printf '%s\n' "\$last" >> "$WORK/findmnt.log"
cat "$WORK/uuid"
EOF
cat > "$WORK/bin/df" <<EOF
#!/bin/sh
for arg do last=\$arg; done
case "\$last" in
    "$WORK/heavy-real"*) avail=\$(cat "$WORK/heavy-avail") ;;
    *) avail=\$(cat "$WORK/source-avail") ;;
esac
printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\n'
printf 'fake 999999999 1 %s 1%% /\n' "\$avail"
EOF
chmod +x "$WORK/bin/findmnt" "$WORK/bin/df"

# A fresh machine per case: heavy root (reached through a symlink, so the
# gate must resolve it), a source checkout to run from, and a policy file.
reset_machine() {
    rm -rf "$WORK/heavy-real" "$WORK/heavy" "$WORK/source" "$WORK/findmnt.log" \
        "$WORK/ran" "$WORK/env.out"
    mkdir -p "$WORK/heavy-real" "$WORK/source/checkout"
    ln -s "$WORK/heavy-real" "$WORK/heavy"
    printf '%s\n' "$GOOD_UUID" > "$WORK/uuid"
    printf '%s\n' "$PLENTY_KIB" > "$WORK/heavy-avail"
    printf '%s\n' "$PLENTY_KIB" > "$WORK/source-avail"
    write_policy "$GOOD_UUID"
}

write_policy() {
    cat > "$WORK/policy.conf" <<EOF
# heavy-build policy under test
HEAVY_ROOT=$WORK/heavy
HEAVY_FS_UUID=$1
HEAVY_MIN_FREE_GIB=20
SOURCE_MIN_FREE_GIB=2
HEAVY_LOCK_WAIT_SECONDS=10
EOF
}

# Run the gate from the source checkout with the shims first on PATH. The
# command under test records that it ran and what it saw.
run_gate() {
    (
        cd "$WORK/source/checkout"
        PATH="$WORK/bin:$PATH" BUILD_HEAVY_POLICY="$WORK/policy.conf" \
            "$GATE" "$@"
    ) > "$WORK/out" 2>&1
}

record_command() {
    printf 'touch %s; env > %s' "$WORK/ran" "$WORK/env.out"
}

expect_refused() {
    er_name=$1; er_status=$2; er_want=$3; er_text=$4
    if [ "$er_status" -ne "$er_want" ]; then
        fail "$er_name" "exit $er_status, want $er_want: $(cat "$WORK/out")"
    elif [ -e "$WORK/ran" ]; then
        fail "$er_name" "the command ran"
    elif ! grep -q -- "$er_text" "$WORK/out"; then
        fail "$er_name" "missing '$er_text' in: $(cat "$WORK/out")"
    else
        pass "$er_name"
    fi
}

expect_no_output_created() {
    if [ -e "$WORK/heavy-real/cargo-target" ] || [ -e "$WORK/heavy-real/tmp" ]; then
        fail "$1" "output directories were created before refusing"
    else
        pass "$1"
    fi
}

env_value() {
    sed -n "s/^$1=//p" "$WORK/env.out"
}

# --- policy and drive ---------------------------------------------------------

reset_machine
rm -f "$WORK/policy.conf"
status=0; run_gate sh -c "$(record_command)" || status=$?
expect_refused "missing policy fails closed" "$status" 78 "no heavy-build policy"

reset_machine
write_policy "$OTHER_UUID"
status=0; run_gate sh -c "$(record_command)" || status=$?
expect_refused "wrong drive fails closed" "$status" 78 "is not on the policy drive"
expect_no_output_created "wrong drive creates no output or lock"
if [ -e "$WORK/heavy-real/heavy.lock" ]; then
    fail "wrong drive leaves no lock file" "heavy.lock was created"
else
    pass "wrong drive leaves no lock file"
fi

reset_machine
: > "$WORK/uuid"
status=0; run_gate sh -c "$(record_command)" || status=$?
expect_refused "unmounted drive (no UUID) fails closed" "$status" 78 "is not on the policy drive"

reset_machine
rm "$WORK/heavy"
status=0; run_gate sh -c "$(record_command)" || status=$?
expect_refused "missing heavy root fails closed" "$status" 78 "does not exist"

reset_machine
run_gate true || true
if grep -qx "$WORK/heavy-real" "$WORK/findmnt.log" && ! grep -qx "$WORK/heavy" "$WORK/findmnt.log"; then
    pass "drive is checked on the resolved heavy root"
else
    fail "drive is checked on the resolved heavy root" "findmnt saw: $(cat "$WORK/findmnt.log")"
fi

reset_machine
sed -i 's/^HEAVY_MIN_FREE_GIB=.*/HEAVY_MIN_FREE_GIB=lots/' "$WORK/policy.conf"
status=0; run_gate sh -c "$(record_command)" || status=$?
expect_refused "malformed policy fails closed" "$status" 78 "HEAVY_MIN_FREE_GIB"

# --- headroom -----------------------------------------------------------------

reset_machine
printf '%s\n' "$SCARCE_KIB" > "$WORK/heavy-avail"
status=0; run_gate sh -c "$(record_command)" || status=$?
expect_refused "low heavy-drive space fails closed" "$status" 75 "free on the heavy drive"
expect_no_output_created "low space creates no output"

reset_machine
printf '%s\n' 1024 > "$WORK/source-avail"
status=0; run_gate sh -c "$(record_command)" || status=$?
expect_refused "low source-drive space fails closed" "$status" 75 "free beside the source"

# --- the run itself -----------------------------------------------------------

reset_machine
status=0; run_gate sh -c "$(record_command)" || status=$?
target="$WORK/heavy-real/cargo-target/source/checkout"
if [ "$status" -ne 0 ] || [ ! -e "$WORK/ran" ]; then
    fail "policy run executes the command" "exit $status: $(cat "$WORK/out")"
elif [ "$(env_value CARGO_TARGET_DIR)" != "$target" ]; then
    fail "policy run routes cargo output" "CARGO_TARGET_DIR=$(env_value CARGO_TARGET_DIR)"
elif [ "$(env_value CARGO_BUILD_JOBS)" != 1 ] || [ "$(env_value CARGO_INCREMENTAL)" != 0 ]; then
    fail "policy run caps cargo" "jobs=$(env_value CARGO_BUILD_JOBS) incremental=$(env_value CARGO_INCREMENTAL)"
elif [ "$(env_value CARGO_PROFILE_DEV_DEBUG)" != line-tables-only ] ||
    [ "$(env_value CARGO_PROFILE_TEST_DEBUG)" != line-tables-only ]; then
    fail "policy run reduces debug info" "dev=$(env_value CARGO_PROFILE_DEV_DEBUG) test=$(env_value CARGO_PROFILE_TEST_DEBUG)"
elif [ "$(env_value TMPDIR)" != "$WORK/heavy-real/tmp" ] ||
    [ "$(env_value npm_config_cache)" != "$WORK/heavy-real/npm-cache" ]; then
    fail "policy run routes temp and npm cache" "TMPDIR=$(env_value TMPDIR) npm=$(env_value npm_config_cache)"
elif [ ! -d "$target" ] || [ ! -d "$WORK/heavy-real/tmp" ]; then
    fail "policy run creates its output directories" "missing under heavy root"
else
    pass "policy run executes the command with the heavy-build environment"
fi

reset_machine
status=0; run_gate sh -c 'exit 3' || status=$?
if [ "$status" -eq 3 ]; then
    pass "the command's exit status is the gate's"
else
    fail "the command's exit status is the gate's" "exit $status"
fi

reset_machine
CARGO_TARGET_DIR=/somewhere/else
export CARGO_TARGET_DIR
status=0; run_gate sh -c "$(record_command)" || status=$?
unset CARGO_TARGET_DIR
if [ "$(env_value CARGO_TARGET_DIR)" = "$WORK/heavy-real/cargo-target/source/checkout" ]; then
    pass "an inherited CARGO_TARGET_DIR is replaced"
else
    fail "an inherited CARGO_TARGET_DIR is replaced" "got $(env_value CARGO_TARGET_DIR)"
fi

reset_machine
status=0; run_gate --check || status=$?
if [ "$status" -eq 0 ] && grep -q "CARGO_TARGET_DIR=$WORK/heavy-real/cargo-target/source/checkout" "$WORK/out" &&
    [ ! -e "$WORK/heavy-real/cargo-target" ]; then
    pass "--check verifies and reports without creating output"
else
    fail "--check verifies and reports without creating output" "exit $status: $(cat "$WORK/out")"
fi

reset_machine
write_policy "$OTHER_UUID"
status=0; run_gate --check || status=$?
expect_refused "--check fails closed on the wrong drive" "$status" 78 "is not on the policy drive"

# --- serialization ------------------------------------------------------------

reset_machine
: > "$WORK/heavy-real/heavy.lock"
flock "$WORK/heavy-real/heavy.lock" sleep 3 &
holder=$!
sleep 0.3
status=0
BUILD_HEAVY_LOCK_WAIT_SECONDS=0 run_gate sh -c "$(record_command)" || status=$?
expect_refused "a held lock refuses a second job" "$status" 75 "another heavy job"
kill "$holder" 2>/dev/null || true
wait "$holder" 2>/dev/null || true

reset_machine
: > "$WORK/heavy-real/heavy.lock"
flock "$WORK/heavy-real/heavy.lock" sh -c "sleep 1; printf '%s\n' '$OTHER_UUID' > '$WORK/uuid'" &
holder=$!
sleep 0.3
status=0; run_gate sh -c "$(record_command)" || status=$?
wait "$holder" 2>/dev/null || true
expect_refused "the drive is re-checked after the lock is acquired" "$status" 78 "is not on the policy drive"

reset_machine
: > "$WORK/heavy-real/heavy.lock"
flock "$WORK/heavy-real/heavy.lock" sh -c "sleep 1; printf '%s\n' '$SCARCE_KIB' > '$WORK/heavy-avail'" &
holder=$!
sleep 0.3
status=0; run_gate sh -c "$(record_command)" || status=$?
wait "$holder" 2>/dev/null || true
expect_refused "free space is re-checked after the lock is acquired" "$status" 75 "free on the heavy drive"

reset_machine
status=0
run_gate sh -c "\"$GATE\" sh -c '$(record_command)'" || status=$?
if [ "$status" -eq 0 ] && [ -e "$WORK/ran" ]; then
    pass "a nested gate inside a gated job does not deadlock"
else
    fail "a nested gate inside a gated job does not deadlock" "exit $status: $(cat "$WORK/out")"
fi

reset_machine
run_gate sh -c "sleep 1; printf 'first\n' >> '$WORK/order'" &
first=$!
sleep 0.3
run_gate sh -c "printf 'second\n' >> '$WORK/order'" || true
wait "$first" || true
if [ "$(cat "$WORK/order")" = "$(printf 'first\nsecond')" ]; then
    pass "two gated jobs run one after the other"
else
    fail "two gated jobs run one after the other" "order: $(cat "$WORK/order")"
fi
rm -f "$WORK/order"

if [ "$FAILURES" -ne 0 ]; then
    printf '%s case(s) failed\n' "$FAILURES"
    exit 1
fi
printf 'all heavy-build cases passed\n'
