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

# Shims. findmnt answers in its -P pair format, one line per filesystem
# mounted at the path, lowest first, as real findmnt -T does for stacked
# mounts. Each line of $WORK/uuid is one layer (an empty line is a layer with
# no UUID, such as a tmpfs). Paths under $WORK/elsewhere are another drive.
# It logs the path it was asked about. df answers the heavy or the source free
# space by which tree the path is in.
mkdir -p "$WORK/bin"
cat > "$WORK/bin/findmnt" <<EOF
#!/bin/sh
for arg do last=\$arg; done
printf '%s\n' "\$last" >> "$WORK/findmnt.log"
case "\$last" in
    "$WORK/elsewhere"*) printf 'UUID="%s"\n' "$OTHER_UUID" ;;
    *) while IFS= read -r layer; do printf 'UUID="%s"\n' "\$layer"; done < "$WORK/uuid" ;;
esac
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
        "$WORK/ran" "$WORK/env.out" "$WORK/elsewhere"
    mkdir -p "$WORK/heavy-real" "$WORK/source/checkout" "$WORK/elsewhere"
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
    printf 'touch "%s"; env > "%s"' "$WORK/ran" "$WORK/env.out"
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
printf '%s\n\n' "$GOOD_UUID" > "$WORK/uuid"
status=0; run_gate sh -c "$(record_command)" || status=$?
expect_refused "a stale lower mount does not vouch for a tmpfs stacked on it" "$status" 78 "is not on the policy drive"

reset_machine
printf '%s\n%s\n' "$GOOD_UUID" "$OTHER_UUID" > "$WORK/uuid"
status=0; run_gate sh -c "$(record_command)" || status=$?
expect_refused "a stale lower mount does not vouch for another drive stacked on it" "$status" 78 "is not on the policy drive"

reset_machine
printf '%s\n%s\n' "$GOOD_UUID" "$GOOD_UUID" > "$WORK/uuid"
status=0; run_gate sh -c "$(record_command)" || status=$?
if [ "$status" -eq 0 ] && [ -e "$WORK/ran" ]; then
    pass "the policy drive mounted twice at the same place still passes"
else
    fail "the policy drive mounted twice at the same place still passes" "exit $status: $(cat "$WORK/out")"
fi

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

# The Cargo job count is the machine's to choose; without the setting it is 1
# (checked above), and it never comes from the caller's environment.
reset_machine
printf 'HEAVY_CARGO_JOBS=4\n' >> "$WORK/policy.conf"
status=0; CARGO_BUILD_JOBS=9 run_gate sh -c "$(record_command)" || status=$?
if [ "$status" -eq 0 ] && [ "$(env_value CARGO_BUILD_JOBS)" = 4 ]; then
    pass "HEAVY_CARGO_JOBS sets the cargo job count"
else
    fail "HEAVY_CARGO_JOBS sets the cargo job count" "exit $status, jobs=$(env_value CARGO_BUILD_JOBS): $(cat "$WORK/out")"
fi
status=0; run_gate --check || status=$?
if [ "$status" -eq 0 ] && grep -qx "CARGO_BUILD_JOBS=4" "$WORK/out"; then
    pass "--check reports HEAVY_CARGO_JOBS"
else
    fail "--check reports HEAVY_CARGO_JOBS" "exit $status: $(cat "$WORK/out")"
fi

for bad_jobs in 0 00 -1 four "4 "; do
    reset_machine
    printf 'HEAVY_CARGO_JOBS=%s\n' "$bad_jobs" >> "$WORK/policy.conf"
    status=0; run_gate sh -c "$(record_command)" || status=$?
    expect_refused "HEAVY_CARGO_JOBS '$bad_jobs' fails closed" "$status" 78 "HEAVY_CARGO_JOBS"
done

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

# --- inherited variables and redirected outputs -----------------------------------

reset_machine
: > "$WORK/heavy-real/heavy.lock"
flock "$WORK/heavy-real/heavy.lock" sleep 3 &
holder=$!
sleep 0.3
status=0
BUILD_HEAVY_ACTIVE=1 BUILD_HEAVY_LOCKED=1 BUILD_HEAVY_LOCK_WAIT_SECONDS=0 \
    run_gate sh -c "$(record_command)" || status=$?
expect_refused "inherited nesting variables do not bypass a held lock" "$status" 75 "another heavy job"
kill "$holder" 2>/dev/null || true
wait "$holder" 2>/dev/null || true

for redirected in cargo-target cargo-target/source tmp npm-cache; do
    reset_machine
    mkdir -p "$WORK/heavy-real/$(dirname -- "$redirected")"
    ln -s "$WORK/elsewhere" "$WORK/heavy-real/$redirected"
    status=0; run_gate sh -c "$(record_command)" || status=$?
    expect_refused "$redirected linked off the drive fails closed" "$status" 78 "is not on the policy drive"
    if [ -n "$(ls -A "$WORK/elsewhere")" ]; then
        fail "$redirected linked off the drive writes nothing there" "$(ls -A "$WORK/elsewhere")"
    fi
done

reset_machine
mkdir -p "$WORK/heavy-real/cargo-target/source"
ln -s "$WORK/elsewhere/missing" "$WORK/heavy-real/cargo-target/source/checkout"
status=0; run_gate sh -c "$(record_command)" || status=$?
expect_refused "a dangling output link fails closed" "$status" 78 "dangling link"

reset_machine
status=0; run_gate sh -c "$(record_command)" || status=$?
if [ "$(env_value BUILD_HEAVY_CARGO_TARGET_DIR)" = "$WORK/heavy-real/cargo-target/source/checkout" ]; then
    pass "scripts with their own --target-dir get the gated target"
else
    fail "scripts with their own --target-dir get the gated target" "got $(env_value BUILD_HEAVY_CARGO_TARGET_DIR)"
fi

# build-bridge.sh names its own --target-dir; under the gate it must be the
# gated one. Stand-in toolchain: cargo records its arguments.
mkdir -p "$WORK/toolchain"
for tool in cc cmake pkg-config; do
    printf '#!/bin/sh\n' > "$WORK/toolchain/$tool"
done
printf '#!/bin/sh\necho host: x86_64-test\n' > "$WORK/toolchain/rustc"
cat > "$WORK/toolchain/cargo" <<EOF
#!/bin/sh
printf '%s\n' "\$@" > "$WORK/cargo.args"
EOF
chmod +x "$WORK/toolchain/"*
build_bridge_target() {
    rm -f "$WORK/cargo.args"
    PATH="$WORK/toolchain:$PATH" "$@" "$SCRIPT_DIR/build-bridge.sh" > "$WORK/out" 2>&1 || true
    sed -n '/^--target-dir$/{n;p;}' "$WORK/cargo.args" 2>/dev/null
}

reset_machine
got=$(build_bridge_target run_gate)
if [ "$got" = "$WORK/heavy-real/cargo-target/source/checkout" ]; then
    pass "build-bridge.sh builds into the gated target"
else
    fail "build-bridge.sh builds into the gated target" "got '$got': $(cat "$WORK/out")"
fi
got=$(build_bridge_target env -u BUILD_HEAVY_CARGO_TARGET_DIR)
if [ "$got" = "$(CDPATH='' cd -- "$SCRIPT_DIR/.." && pwd)/bridge/target" ]; then
    pass "build-bridge.sh keeps bridge/target outside the gate"
else
    fail "build-bridge.sh keeps bridge/target outside the gate" "got '$got': $(cat "$WORK/out")"
fi

# Cargo's own build-directory settings would move intermediate output off the
# gated target; the gate drops them so build-dir follows the target.
reset_machine
status=0
CARGO_BUILD_TARGET_DIR="$WORK/elsewhere/t" CARGO_BUILD_BUILD_DIR="$WORK/elsewhere/b" \
    run_gate sh -c "$(record_command)" || status=$?
if [ "$status" -eq 0 ] && ! grep -q '^CARGO_BUILD_TARGET_DIR=\|^CARGO_BUILD_BUILD_DIR=' "$WORK/env.out"; then
    pass "inherited cargo target and build-dir overrides are dropped"
else
    fail "inherited cargo target and build-dir overrides are dropped" "exit $status: $(grep '^CARGO_BUILD_' "$WORK/env.out" 2>/dev/null)"
fi

# A caller with no git checkout of its own (buildctl's temporary worktree)
# names a stable target instead.
reset_machine
status=0
BUILD_HEAVY_CHECKOUT_KEY=buildctl/dev run_gate sh -c "$(record_command)" || status=$?
if [ "$status" -eq 0 ] && [ "$(env_value CARGO_TARGET_DIR)" = "$WORK/heavy-real/cargo-target/buildctl/dev" ]; then
    pass "BUILD_HEAVY_CHECKOUT_KEY names the gated target"
else
    fail "BUILD_HEAVY_CHECKOUT_KEY names the gated target" "exit $status: $(env_value CARGO_TARGET_DIR)"
fi
for bad_key in ../escape a/../b a/b/c . a/. "a b/c" "/abs/x" ""; do
    reset_machine
    status=0
    BUILD_HEAVY_CHECKOUT_KEY=$bad_key run_gate sh -c "$(record_command)" || status=$?
    expect_refused "BUILD_HEAVY_CHECKOUT_KEY '$bad_key' is refused" "$status" 78 "BUILD_HEAVY_CHECKOUT_KEY"
done

# The cross-transport controls' gated target, job cap and argument checks are
# tested offline, against fakes, by scripts/test-cross-transport-controls.sh.

# --- direct cargo: the repo's rustc-wrapper guard ---------------------------------
# .cargo/config.toml makes cargo run every rustc through rustc-guard.sh. It must
# refuse an ungated compile on a machine with a policy, and stay out of the way
# everywhere else.

GUARD="$SCRIPT_DIR/rustc-guard.sh"
run_guard() {
    rm -f "$WORK/ran"
    (
        cd "$WORK/source/checkout"
        PATH="$WORK/bin:$PATH" BUILD_HEAVY_POLICY="$WORK/policy.conf" \
            "$GUARD" sh -c "touch '$WORK/ran'"
    ) > "$WORK/out" 2>&1
}

reset_machine
status=0; run_guard || status=$?
expect_refused "direct cargo is refused where a policy exists" "$status" 78 "scripts/heavy-build.sh"

reset_machine
BUILD_HEAVY_ACTIVE=1 BUILD_HEAVY_LOCKED=1
export BUILD_HEAVY_ACTIVE BUILD_HEAVY_LOCKED
status=0; run_guard || status=$?
unset BUILD_HEAVY_ACTIVE BUILD_HEAVY_LOCKED
expect_refused "inherited gate variables do not open the rustc guard" "$status" 78 "scripts/heavy-build.sh"

reset_machine
status=0; run_gate "$GUARD" sh -c "touch '$WORK/ran'" || status=$?
if [ "$status" -eq 0 ] && [ -e "$WORK/ran" ]; then
    pass "gated cargo passes the rustc guard"
else
    fail "gated cargo passes the rustc guard" "exit $status: $(cat "$WORK/out")"
fi

reset_machine
write_policy "$OTHER_UUID"
status=0; run_guard || status=$?
expect_refused "the rustc guard fails closed on the wrong drive" "$status" 78 "is not on the policy drive"

# Cargo asks rustc what it is and where its sysroot lives before it compiles
# anything (cargo metadata, IDE project loading); those queries write nothing.
probe_guard() {
    (
        cd "$WORK/source/checkout"
        PATH="$WORK/bin:$PATH" BUILD_HEAVY_POLICY="$WORK/policy.conf" \
            "$GUARD" sh -c "touch '$WORK/ran'" "$@"
    ) > "$WORK/out" 2>&1
}
for query in -vV -V --version "--print=sysroot" "--print sysroot"; do
    reset_machine
    rm -f "$WORK/ran"
    status=0
    # shellcheck disable=SC2086 # "--print sysroot" is two arguments
    probe_guard - --crate-name ___ $query || status=$?
    if [ "$status" -eq 0 ] && [ -e "$WORK/ran" ]; then
        pass "the rustc guard lets cargo's '$query' query through"
    else
        fail "the rustc guard lets cargo's '$query' query through" "exit $status: $(cat "$WORK/out")"
    fi
done
for compiling in "--print=native-static-libs" "--print=link-args" "--print=sysroot --emit=link" \
    "--print=sysroot=out.txt" "--print sysroot=out.txt"; do
    reset_machine
    rm -f "$WORK/ran"
    status=0
    # shellcheck disable=SC2086 # some cases are two arguments
    probe_guard src/lib.rs $compiling || status=$?
    expect_refused "the rustc guard refuses '$compiling', which compiles" "$status" 78 "scripts/heavy-build.sh"
done

# Inside the gate, holding the lock is not enough: every path rustc would
# write (cargo's --target-dir and build-dir land in --out-dir, -o,
# -C incremental and --emit kind=path) must be on the policy drive too.
gated_rustc() {
    rm -f "$WORK/ran"
    status=0
    run_gate "$GUARD" sh -c "touch '$WORK/ran'" "$@" || status=$?
}
# Each case is one or two rustc arguments, split on '|' so paths may hold spaces.
gated_rustc_case() {
    case $1 in
        *'|'*) gated_rustc src/lib.rs --crate-name demo "${1%%'|'*}" "${1#*'|'}" ;;
        *) gated_rustc src/lib.rs --crate-name demo "$1" ;;
    esac
}
off="$WORK/elsewhere"
for redirect in "--out-dir|$off/deps" "--out-dir=$off/deps" "-o|$off/bin" "-o$off/bin" \
    "-C|incremental=$off/inc" "-Cincremental=$off/inc" "--codegen=incremental=$off/inc" \
    "--emit=dep-info,link=$off/bin" "--emit|metadata=$WORK/heavy-real/m,link=$off/bin" \
    "--print|sysroot=$off/sysroot.txt"; do
    reset_machine
    gated_rustc_case "$redirect"
    expect_refused "gated rustc refuses off-drive output '$redirect'" "$status" 78 "is not on the policy drive"
done

reset_machine
printf '%s\n' --crate-name demo --out-dir "$off/deps" > "$WORK/source/checkout/args.txt"
gated_rustc src/lib.rs @args.txt
expect_refused "gated rustc reads @argfiles for off-drive output" "$status" 78 "is not on the policy drive"

on="$WORK/heavy-real/cargo-target/source/checkout"
for redirect in "--out-dir|$on/debug/deps" "-o|$on/debug/demo" "-C|incremental=$on/debug/incremental" \
    "--emit=dep-info,metadata,link" "--emit=link=$on/debug/demo" "-C|opt-level=0"; do
    reset_machine
    gated_rustc_case "$redirect"
    if [ "$status" -eq 0 ] && [ -e "$WORK/ran" ]; then
        pass "gated rustc writes to the policy drive: '$redirect'"
    else
        fail "gated rustc writes to the policy drive: '$redirect'" "exit $status: $(cat "$WORK/out")"
    fi
done

reset_machine
printf '%s\n' --out-dir "$on/debug/deps" > "$WORK/source/checkout/args.txt"
gated_rustc src/lib.rs @args.txt
if [ "$status" -eq 0 ] && [ -e "$WORK/ran" ]; then
    pass "gated rustc accepts an @argfile that stays on the drive"
else
    fail "gated rustc accepts an @argfile that stays on the drive" "exit $status: $(cat "$WORK/out")"
fi

reset_machine
gated_rustc src/lib.rs @missing-args.txt
expect_refused "gated rustc refuses an unreadable @argfile" "$status" 78 "cannot read"

reset_machine
rm -f "$WORK/policy.conf"
status=0; run_guard || status=$?
if [ "$status" -eq 0 ] && [ -e "$WORK/ran" ]; then
    pass "the rustc guard is transparent without a policy"
else
    fail "the rustc guard is transparent without a policy" "exit $status: $(cat "$WORK/out")"
fi

# Cargo names these variables after the binary target. Launch the guard
# directly with env so no shell can strip the hyphen before it is tested.
bin_exe="CARGO_BIN_EXE_build-bridge=$WORK/bin/build-bridge"
if env -i PATH="$PATH" BUILD_HEAVY_POLICY="$WORK/policy.conf" "$bin_exe" \
        "$GUARD" env > "$WORK/out" 2>&1 &&
    grep -qxF "$bin_exe" "$WORK/out"; then
    pass "the rustc guard preserves Cargo's hyphenated binary variable"
else
    fail "the rustc guard preserves Cargo's hyphenated binary variable" "CARGO_BIN_EXE_build-bridge did not reach the command"
fi

# The interpreter change must not turn the compiler wrapper into a caller
# of Bash startup files. The compiler should still inherit the variable.
printf 'exit 42\n' > "$WORK/bash-env"
if env -i PATH="$PATH" BUILD_HEAVY_POLICY="$WORK/policy.conf" BASH_ENV="$WORK/bash-env" \
        "$GUARD" env > "$WORK/out" 2>&1 &&
    grep -qxF "BASH_ENV=$WORK/bash-env" "$WORK/out"; then
    pass "the rustc guard passes BASH_ENV without sourcing it"
else
    fail "the rustc guard passes BASH_ENV without sourcing it" "the compiler environment did not arrive"
fi

if grep -qx 'rustc-wrapper = "scripts/rustc-guard.sh"' "$SCRIPT_DIR/../.cargo/config.toml" 2>/dev/null; then
    pass "the repo's cargo config routes rustc through the guard"
else
    fail "the repo's cargo config routes rustc through the guard" ".cargo/config.toml lacks the rustc-wrapper line"
fi

# --- the short lane -----------------------------------------------------------
# --short-test runs named SPA test files under a second lock, beside a heavy
# job. These cases use a stand-in checkout whose vitest is a script, with the
# repo's real list of Rust-backed suites.

SPA_SUITE_LIST="$SCRIPT_DIR/../spa/test/bridgeFixture.js"
LANE_CHECKOUT="$WORK/source/checkout"

reset_lane() {
    reset_machine
    rm -f "$WORK/vitest.args" "$WORK/outlived" "$WORK/compiled"
    mkdir -p "$LANE_CHECKOUT/scripts" "$LANE_CHECKOUT/spa/test/browser" "$LANE_CHECKOUT/spa/node_modules/.bin"
    git -C "$LANE_CHECKOUT" init -q
    cp "$GATE" "$SCRIPT_DIR/rustc-guard.sh" "$LANE_CHECKOUT/scripts/"
    cp "$SPA_SUITE_LIST" "$LANE_CHECKOUT/spa/test/bridgeFixture.js"
    touch "$LANE_CHECKOUT/spa/test/quick.test.js" "$LANE_CHECKOUT/spa/test/browser/view.test.js"
    stub_vitest ''
    lane_policy "$@"
}

lane_policy() {
    write_policy "$GOOD_UUID"
    for lp_line do printf '%s\n' "$lp_line" >> "$WORK/policy.conf"; done
}

# A vitest that records what it was given, then runs the case's own body.
stub_vitest() {
    cat > "$LANE_CHECKOUT/spa/node_modules/.bin/vitest" <<EOF
#!/bin/sh
touch "$WORK/ran"
env > "$WORK/env.out"
{ pwd -P; printf '%s\n' "\$@"; } > "$WORK/vitest.args"
$1
EOF
    chmod +x "$LANE_CHECKOUT/spa/node_modules/.bin/vitest"
}

run_lane_from() {
    rl_from=$1; shift
    (
        cd "$rl_from"
        PATH="$WORK/bin:$PATH" BUILD_HEAVY_POLICY="$WORK/policy.conf" \
            "$LANE_CHECKOUT/scripts/heavy-build.sh" "$@"
    ) > "$WORK/out" 2>&1
}
run_lane() { run_lane_from "$LANE_CHECKOUT/spa" "$@"; }

hold_lock() {
    : > "$WORK/heavy-real/$1"
    flock "$WORK/heavy-real/$1" sleep 5 &
    holder=$!
    sleep 0.3
}
release_lock() {
    kill "$holder" 2>/dev/null || true
    wait "$holder" 2>/dev/null || true
}

expect_ran() {
    if [ "$2" -eq 0 ] && [ -e "$WORK/ran" ]; then
        pass "$1"
    else
        fail "$1" "exit $2: $(cat "$WORK/out")"
    fi
}

reset_lane SHORT_LANE_SECONDS=60 SHORT_LANE_WORKERS=3
hold_lock heavy.lock
status=0; BUILD_HEAVY_LOCK_WAIT_SECONDS=0 run_lane --short-test test/quick.test.js test/browser/view.test.js || status=$?
release_lock
expect_ran "the short lane runs beside a heavy job" "$status"
if [ "$(cat "$WORK/vitest.args" 2>/dev/null)" = "$(printf '%s\n' "$LANE_CHECKOUT/spa" run --maxWorkers=3 \
    "$LANE_CHECKOUT/spa/test/quick.test.js" "$LANE_CHECKOUT/spa/test/browser/view.test.js")" ]; then
    pass "the short lane passes only its worker limit and the named files"
else
    fail "the short lane passes only its worker limit and the named files" "$(cat "$WORK/vitest.args" 2>/dev/null)"
fi
if [ "$(env_value TMPDIR)" = "$WORK/heavy-real/tmp" ] &&
    [ "$(env_value CARGO_TARGET_DIR)" = "$WORK/heavy-real/cargo-target/source/checkout" ] &&
    [ "$(env_value RUSTC_WRAPPER)" = "$LANE_CHECKOUT/scripts/rustc-guard.sh" ]; then
    pass "the short lane keeps the heavy-build environment and names the rustc guard"
else
    fail "the short lane keeps the heavy-build environment and names the rustc guard" "$(grep 'TMPDIR\|CARGO\|RUSTC' "$WORK/env.out" 2>/dev/null)"
fi

reset_lane SHORT_LANE_SECONDS=60
status=0; run_lane_from "$LANE_CHECKOUT" --short-test spa/test/quick.test.js || status=$?
expect_ran "a test file is found from the directory the caller is in" "$status"
if grep -qx -- --maxWorkers=2 "$WORK/vitest.args" 2>/dev/null; then
    pass "the short lane uses two workers unless told otherwise"
else
    fail "the short lane uses two workers unless told otherwise" "$(cat "$WORK/vitest.args" 2>/dev/null)"
fi

for off in "" SHORT_LANE_SECONDS=0; do
    reset_lane "$off"
    hold_lock heavy.lock
    status=0; BUILD_HEAVY_LOCK_WAIT_SECONDS=0 run_lane --short-test test/quick.test.js || status=$?
    release_lock
    expect_refused "with the lane off ('$off') a short test waits in the main queue" "$status" 75 "another heavy job"
    status=0; run_lane --short-test test/quick.test.js || status=$?
    expect_ran "with the lane off ('$off') a short test still runs in the main queue" "$status"
done

for bad in SHORT_LANE_SECONDS=-1 SHORT_LANE_SECONDS=5m SHORT_LANE_WORKERS=0 SHORT_LANE_WORKERS=two; do
    reset_lane SHORT_LANE_SECONDS=60 "$bad"
    status=0; run_lane --short-test test/quick.test.js || status=$?
    expect_refused "$bad fails closed" "$status" 78 "${bad%%=*}"
done

reset_lane SHORT_LANE_SECONDS=60
hold_lock short.lock
status=0; BUILD_HEAVY_LOCK_WAIT_SECONDS=0 run_lane --short-test test/quick.test.js || status=$?
expect_refused "the short lane runs one job at a time" "$status" 75 "another short test"
status=0; BUILD_HEAVY_LOCK_WAIT_SECONDS=0 run_lane sh -c "$(record_command)" || status=$?
release_lock
expect_ran "a short test does not hold up a heavy job" "$status"

reset_lane SHORT_LANE_SECONDS=1
stub_vitest "(sleep 3; touch '$WORK/outlived') & wait"
status=0; run_lane --short-test test/quick.test.js || status=$?
if [ "$status" -eq 124 ] && grep -q "SHORT_LANE_SECONDS" "$WORK/out"; then
    pass "a short test over the time limit is stopped"
else
    fail "a short test over the time limit is stopped" "exit $status: $(cat "$WORK/out")"
fi
sleep 2.5
if [ -e "$WORK/outlived" ]; then
    fail "the time limit stops the test's own children" "a child outlived it"
else
    pass "the time limit stops the test's own children"
fi

# The limit belongs to the job, not to its place in the queue.
reset_lane SHORT_LANE_SECONDS=2
: > "$WORK/heavy-real/short.lock"
flock "$WORK/heavy-real/short.lock" sleep 3 &
holder=$!
sleep 0.3
status=0; run_lane --short-test test/quick.test.js || status=$?
wait "$holder" 2>/dev/null || true
expect_ran "waiting for the lane does not use up the time limit" "$status"

# If the lock's holder dies, its test must not run on beside the next one.
reset_lane SHORT_LANE_SECONDS=60
stub_vitest "sleep 3; touch '$WORK/outlived'"
run_lane --short-test test/quick.test.js &
lane=$!
sleep 1
pkill -KILL -f "^flock .*$WORK/heavy-real/short.lock" || true
wait "$lane" 2>/dev/null || true
sleep 3
if [ -e "$WORK/ran" ] && [ ! -e "$WORK/outlived" ]; then
    pass "a short test ends with the lock that covers it"
else
    fail "a short test ends with the lock that covers it" "$(cat "$WORK/out")"
fi

reset_lane SHORT_LANE_SECONDS=60
stub_vitest 'exit 3'
status=0; run_lane --short-test test/quick.test.js || status=$?
if [ "$status" -eq 3 ]; then
    pass "the short lane returns the tests' exit status"
else
    fail "the short lane returns the tests' exit status" "exit $status"
fi

# --- the short lane never compiles Rust ---------------------------------------

rust_suites=$(sed -n '/CARGO_BACKED_SUITES = /,/\]/s/^ *"\(.*\)",$/\1/p' "$SPA_SUITE_LIST")
[ -n "$rust_suites" ] || fail "the repo lists its Rust-backed suites" "none found in $SPA_SUITE_LIST"
for suite in $rust_suites; do
    reset_lane SHORT_LANE_SECONDS=60
    touch "$LANE_CHECKOUT/spa/$suite"
    status=0; run_lane --short-test test/quick.test.js "$suite" || status=$?
    expect_refused "the short lane refuses $suite" "$status" 78 "compiles Rust"
done

reset_lane SHORT_LANE_SECONDS=60
touch "$LANE_CHECKOUT/spa/test/voiceOfferWire.test.js"
ln -s voiceOfferWire.test.js "$LANE_CHECKOUT/spa/test/alias.test.js"
status=0; run_lane --short-test test/alias.test.js || status=$?
expect_refused "a link to a Rust-backed suite is refused as that suite" "$status" 78 "compiles Rust"

reset_lane SHORT_LANE_SECONDS=60
printf 'export const CARGO_BACKED_SUITES = elsewhere;\n' > "$LANE_CHECKOUT/spa/test/bridgeFixture.js"
status=0; run_lane --short-test test/quick.test.js || status=$?
expect_refused "an unreadable list of Rust-backed suites fails closed" "$status" 78 "CARGO_BACKED_SUITES"
rm "$LANE_CHECKOUT/spa/test/bridgeFixture.js"
status=0; run_lane --short-test test/quick.test.js || status=$?
expect_refused "a missing list of Rust-backed suites fails closed" "$status" 78 "CARGO_BACKED_SUITES"

reset_lane SHORT_LANE_SECONDS=60
stub_vitest "exec '$LANE_CHECKOUT/scripts/rustc-guard.sh' sh -c 'touch \"$WORK/compiled\"'"
status=0; run_lane --short-test test/quick.test.js || status=$?
if [ "$status" -eq 78 ] && [ ! -e "$WORK/compiled" ]; then
    pass "rustc is refused inside the short lane"
else
    fail "rustc is refused inside the short lane" "exit $status: $(cat "$WORK/out")"
fi
stub_vitest "exec '$LANE_CHECKOUT/scripts/heavy-build.sh' touch '$WORK/compiled'"
status=0; run_lane --short-test test/quick.test.js || status=$?
if [ "$status" -eq 78 ] && [ ! -e "$WORK/compiled" ]; then
    pass "a heavy job cannot be started from the short lane"
else
    fail "a heavy job cannot be started from the short lane" "exit $status: $(cat "$WORK/out")"
fi

reset_lane SHORT_LANE_SECONDS=60
touch "$WORK/source/outside.test.js" "$LANE_CHECKOUT/spa/test/helper.js" "$LANE_CHECKOUT/spa/loose.test.js"
for bad in --config=x test test/helper.js test/missing.test.js ../../outside.test.js loose.test.js; do
    status=0; run_lane --short-test "$bad" || status=$?
    expect_refused "the short lane refuses '$bad'" "$status" 78 "is not a test file"
done
status=0; run_lane --short-test || status=$?
expect_refused "the short lane needs a test file" "$status" 78 "name the test files"

reset_lane SHORT_LANE_SECONDS=60
rm "$LANE_CHECKOUT/spa/node_modules/.bin/vitest"
status=0; run_lane --short-test test/quick.test.js || status=$?
expect_refused "the short lane does not install dependencies" "$status" 78 "npm ci"

# --- the short lane keeps the disk checks -------------------------------------

reset_lane SHORT_LANE_SECONDS=60
printf '%s\n' "$OTHER_UUID" > "$WORK/uuid"
status=0; run_lane --short-test test/quick.test.js || status=$?
expect_refused "the short lane refuses the wrong drive" "$status" 78 "is not on the policy drive"

reset_lane SHORT_LANE_SECONDS=60
printf '%s\n' "$SCARCE_KIB" > "$WORK/heavy-avail"
status=0; run_lane --short-test test/quick.test.js || status=$?
expect_refused "the short lane refuses a full heavy drive" "$status" 75 "free on the heavy drive"

reset_lane SHORT_LANE_SECONDS=60
: > "$WORK/heavy-real/short.lock"
flock "$WORK/heavy-real/short.lock" sh -c "sleep 1; printf '%s\n' '$OTHER_UUID' > '$WORK/uuid'" &
holder=$!
sleep 0.3
status=0; run_lane --short-test test/quick.test.js || status=$?
wait "$holder" 2>/dev/null || true
expect_refused "the short lane re-checks the drive once it holds its lock" "$status" 78 "is not on the policy drive"

reset_lane SHORT_LANE_SECONDS=60
ln -s "$WORK/elsewhere" "$WORK/heavy-real/tmp"
status=0; run_lane --short-test test/quick.test.js || status=$?
expect_refused "the short lane refuses output linked off the drive" "$status" 78 "is not on the policy drive"

reset_lane SHORT_LANE_SECONDS=60
status=0; run_lane "$LANE_CHECKOUT/scripts/heavy-build.sh" --short-test test/quick.test.js || status=$?
expect_ran "a short test nested in a gated job does not deadlock" "$status"

reset_lane SHORT_LANE_SECONDS=60 SHORT_LANE_WORKERS=3
status=0; run_lane --check || status=$?
if [ "$status" -eq 0 ] && grep -qx "short lane: on, 60s and 3 workers per run" "$WORK/out"; then
    pass "--check reports the short lane"
else
    fail "--check reports the short lane" "exit $status: $(cat "$WORK/out")"
fi

if [ "$FAILURES" -ne 0 ]; then
    printf '%s case(s) failed\n' "$FAILURES"
    exit 1
fi
printf 'all heavy-build cases passed\n'
