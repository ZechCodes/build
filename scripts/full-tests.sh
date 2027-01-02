#!/bin/sh
# Load the coordinator from the same commit as the workflow and the workers.
set -eu
umask 077
cd "$(dirname "$0")/.."
export GIT_NO_REPLACE_OBJECTS=1
if ! printf '%s\n' "${1:-}" | grep -Eq '^[0-9a-f]{40}$' ||
    [ "${#1}" -ne 40 ] || [ "$(git cat-file -t "$1")" != commit ]; then
    echo "usage: scripts/full-tests.sh <full-sha> [--resume] [--no-publish]" >&2
    exit 2
fi
coordinator=$(mktemp)
trap 'rm -f "$coordinator"' EXIT
git show "$1:scripts/full_tests.py" > "$coordinator"
# Leave no wrapper shell between a stop signal and the coordinator.
exec 3< "$coordinator"
rm -f "$coordinator"
trap - EXIT
exec nice -n 10 uv run --no-project --with pyyaml==6.0.3 python -I - "$@" <&3
