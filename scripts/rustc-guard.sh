#!/bin/sh
# Cargo rustc-wrapper (see .cargo/config.toml). On a machine without a
# heavy-build policy this only runs rustc. With one, it refuses any compile
# that is not running under scripts/heavy-build.sh, so a bare `cargo build`
# cannot fill the system disk. See docs/heavy-builds.md.
exec sh "$(dirname -- "$0")/heavy-build.sh" --rustc-guard "$@"
