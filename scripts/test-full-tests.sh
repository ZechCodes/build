#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
exec uv run --no-project --with pyyaml==6.0.3 python scripts/test_full_tests.py "$@"
