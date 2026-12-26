# shellcheck shell=bash disable=SC2034
# live.sh — what switch-over.sh and go-back.sh share. The VOICE_* names are there to try both without the live voice.
set -euo pipefail
lab=${VOICE_LAB:-$HOME/Projects/voice-lab.qcSh}
port=${VOICE_PORT:-18611}; page=${VOICE_PAGE_PORT:-18612}
into=${VOICE_MODELS:-$HOME/.local/share/build-voice-seven-tools}
before=${VOICE_UNITS:-build-voice-}lab.service; model=${VOICE_UNITS:-build-voice-}model.service; modes=${VOICE_UNITS:-build-voice-}modes.service
log=${VOICE_LAB_LOG:-$lab/logs/server-live-20261224.log}

runs() { systemctl --user is-active -q "$1"; }
stop() {
  systemctl --user stop "$1" 2>/dev/null || :
  systemctl --user reset-failed "$1" 2>/dev/null || :
}
quiet() {
  if [[ -n $(ss -Htn state established "( sport = :$port )") ]]; then echo "Somebody is talking. Nothing was changed; try again afterwards." >&2; exit 1; fi
}
answers() {  # Waits until voice can start. EdgeIn takes about half a minute to load.
  local unit
  for ((i = 0; i < ${VOICE_WAIT:-180}; i++)); do
    if curl -fs -m 5 -o /dev/null "http://127.0.0.1:$port/readyz"; then return 0; fi
    for unit in "$@"; do runs "$unit" || return 1; done
    sleep 1
  done
  return 1
}
start_before() {  # The unit as it was: same name, script, folder, log and limits.
  systemd-run --user -q --unit="$before" --description="Voice lab EdgeIn model for the dev bridge" --working-directory="$lab" \
    -p KillMode=mixed -p Restart=no -p TimeoutStopSec=90 -p StandardOutput="append:$log" -p StandardError="append:$log" "$lab/serve.sh"
}
go_back() {
  stop "$modes"; stop "$model"
  runs "$before" || { stop "$before"; start_before; }
  answers "$before"
}
