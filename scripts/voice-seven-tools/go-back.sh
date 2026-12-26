#!/usr/bin/bash
# go-back.sh — takes front.py away again and starts EdgeIn as it was before switch-over.sh.
. "$(dirname -- "$0")/live.sh"
quiet
go_back || { echo "EdgeIn doesn't answer. Its log: $log" >&2; exit 1; }
echo "Voice is as it was."
