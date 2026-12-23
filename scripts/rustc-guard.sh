#!/bin/bash -p
# Cargo rustc-wrapper (see .cargo/config.toml). On a machine without a
# heavy-build policy this only runs rustc. With one, it refuses any compile
# that is not running under scripts/heavy-build.sh, so a bare `cargo build`
# cannot fill the system disk. See docs/heavy-builds.md.
# Run both wrapper steps with Bash. Dash discards Cargo's hyphenated
# environment names, such as CARGO_BIN_EXE_build-bridge. Suppress Bash
# startup files with -p so the guard only runs the requested command.
exec /bin/bash -p "$(dirname -- "$0")/heavy-build.sh" --rustc-guard "$@"
