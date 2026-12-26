#!/usr/bin/bash
# switch-over.sh — puts front.py between Build and EdgeIn. EdgeIn restarts, which takes about half a minute; the bridge doesn't.
# The mode starts as "EdgeIn today", or as last chosen. After a restart of the computer, run it again. go-back.sh undoes it.
. "$(dirname -- "$0")/live.sh"

python=$into/needle/bin/python
[[ -x $python && -f $into/program/front.py && -f $into/ears.nemo ]] || { echo "Run setup.sh first." >&2; exit 1; }
[[ -x $lab/sandbox.sh ]] || { echo "There is no voice lab in $lab." >&2; exit 1; }
quiet
if runs "$modes" && runs "$model" && answers "$modes" "$model"; then echo "Already on: http://127.0.0.1:$page/"; exit; fi
stop "$modes"; stop "$model"
if [[ -n $(ss -Htln "( sport = :$page )") ]]; then echo "Another program uses port $page. Nothing was changed." >&2; exit 1; fi

undo() { trap - ERR EXIT; echo "That didn't work. Putting voice back as it was..." >&2; if go_back; then echo "Voice is as it was." >&2; else echo "EdgeIn doesn't answer either. Its log: $log" >&2; fi; exit 1; }
trap undo ERR EXIT
stop "$before"
# Other work on this computer, such as agents' builds, has a weight of 20 to 100.
systemd-run --user -q --unit="$model" --description="EdgeIn for Build's voice modes" --working-directory="$lab" \
  -p CPUWeight=2000 -p KillMode=mixed -p Restart=no -p TimeoutStopSec=90 -p LimitCORE=0 -p StandardOutput="append:$log" -p StandardError="append:$log" \
  "$into/program/serve-model.sh" "$lab"
systemd-run --user -q --unit="$modes" --description="Build's voice modes" --working-directory="$into/program" \
  -p CPUWeight=2000 -p KillMode=mixed -p Restart=on-failure -p RestartSec=1 -p TimeoutStopSec=20 -p LimitCORE=0 -p NoNewPrivileges=yes \
  -E VOICE_MODELS="$into" -E PYTHONDONTWRITEBYTECODE=1 \
  "$python" -I "$into/program/front.py" --upstream "$lab/run/edge.sock" --state "$into/state" --port "$port" --page-port "$page"
answers "$modes" "$model"
trap - ERR EXIT
echo "Voice is ready. Choose the mode at http://127.0.0.1:$page/"
