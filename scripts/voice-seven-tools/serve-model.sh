#!/usr/bin/bash
# serve-model.sh LAB — runs EdgeIn's server as the voice lab's own serve.sh does, on the lab's socket only, so that front.py can have
# the port. It holds the same lock, so the two never run at once.
set -eu
lab=$(cd -- "$1" && pwd)
# shellcheck disable=SC2174
mkdir -m 700 -p "$lab/run/home" "$lab/run/tmp" "$lab/kernels"
exec 9>"$lab/run/server.lock"
flock -w 10 9 || { echo "The voice lab is already running" >&2; exit 1; }
rm -f "$lab/run/edge.sock"
echo "$$" > "$lab/run/server.pid"
sandbox=
cleanup() {
  trap '' TERM INT
  if [[ -n $sandbox ]]; then kill -TERM "$sandbox" 2>/dev/null || :; fi
  wait || :
  rm -f "$lab/run/edge.sock" "$lab/run/server.pid"
}
trap cleanup EXIT
trap 'exit 0' TERM INT
# shellcheck disable=SC2016
"$lab/sandbox.sh" /usr/bin/bash -c '
  set -eu
  socat "UNIX-LISTEN:$1/run/edge.sock,fork,mode=0600" TCP4:127.0.0.1:18611 &
  exec "$1/runtime/bin/python" -m edgeinstant.server --bundle "$1/model" --device cuda:0 --host 127.0.0.1 --port 18611 --channels 1
' edge-lab "$lab" 9>&- &
sandbox=$!
wait "$sandbox"
