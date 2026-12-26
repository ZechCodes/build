#!/usr/bin/bash
# setup.sh — puts the program, its two helpers and their models in one folder, ready for switch-over.sh.
# Needs uv, curl, unzip, bwrap and about 2.5 GB. Can be run again; what is already there and right is kept. It doesn't touch the live voice.
set -euo pipefail
here=$(cd -- "$(dirname -- "$0")" && pwd)
into=${VOICE_MODELS:-$HOME/.local/share/build-voice-seven-tools}
mkdir -p "$into/engine" "$into/program" "$into/state"; into=$(readlink -f -- "$into"); chmod 700 "$into/state"

fetch() {  # fetch FILE SHA256 ADDRESS
  if [[ -f $1 ]] && echo "$2  $1" | sha256sum -c --status; then return; fi
  curl -fL --proto =https --proto-redir =https --retry 3 -sS -o "$1.new" "$3"
  echo "$2  $1.new" | sha256sum -c --status || { rm -f "$1.new"; echo "$3 isn't the file it was. Nothing was kept." >&2; exit 1; }
  mv "$1.new" "$1"
}
hub=https://huggingface.co

environment() {  # environment NAME, with the versions that requirements-NAME.txt pins
  local made="$into/$1/made-from" want="$here/requirements-$1.txt" python="$into/$1/bin/python"
  if [[ -x $python ]] && cmp -s "$want" "$made"; then return; fi
  uv venv -q --clear --python 3.12 "$into/$1"
  # Read by every start of this Python, and before anything is installed: usage counts stay off.
  echo 'import os; os.environ.update(CACTUS_TELEMETRY="0", DO_NOT_TRACK="1", HF_HUB_DISABLE_TELEMETRY="1")' \
    > "$("$python" -c 'import sysconfig; print(sysconfig.get_path("purelib"))')/aa_no_tracking.pth"
  local cpu; cpu=$(grep '+cpu$' "$want" || :)
  [[ -z $cpu ]] || uv pip install -q --compile-bytecode --python "$python" --no-deps --default-index https://download.pytorch.org/whl/cpu $cpu
  uv pip install -q --compile-bytecode --python "$python" --no-deps -r <(grep -v '+cpu$' "$want")
  cp "$want" "$made"
}

pids=()
environment needle & pids+=($!)
environment ears & pids+=($!)
fetch "$into/engine/needle3.cact" c9d915eca282ed42d1a09b143b592adb4cc6744ffe2d294adf5cfc5548170c38 \
  $hub/Cactus-Compute/needle3/resolve/d6c7d6a2e9655505e0f8e23339356dd1705900eb/needle3.cact & pids+=($!)
fetch "$into/engine/engine.whl" b4dd0d35c755825046cb35590f340d55acdae2b1521dccc571349049446a5944 \
  $hub/Cactus-Compute/cactus/resolve/7a7cdaecce37d83bea9060a1b8be81daba02c00c/releases/4.2.2/python/cactus_runtime-4.2.2-py3-none-manylinux2014_x86_64.whl & pids+=($!)
fetch "$into/ears.nemo" 6603a22a53b7c1a4bac4736cb24628fb568a7102ba931a28c799e2e72f109893 \
  $hub/nvidia/parakeet_realtime_eou_120m-v1/resolve/a7e2b4629593dce0ec19f600e00e9904353fda2d/parakeet_realtime_eou_120m-v1.nemo & pids+=($!)
for pid in "${pids[@]}"; do wait "$pid"; done
unzip -p "$into/engine/engine.whl" '*/libcactus.so' > "$into/engine/libcactus.so"
echo "239f2e5d2b7b58c82a6b2a6b2d226847db05b526394b5abe2fa732f798f7f1c9  $into/engine/libcactus.so" | sha256sum -c --status

# The live voice runs from this copy, so changing the branch doesn't change it.
for file in front.py page.html seven_tools.py build_side.py needle_mode.py needle_words.py needle.py ears.py sandbox.sh serve-model.sh; do
  install -m "$([[ $file == *.sh ]] && echo 755 || echo 644)" "$here/$file" "$into/program/$file"
done

echo "Trying the helpers..."
cd "$into/program"
VOICE_MODELS=$into PYTHONDONTWRITEBYTECODE=1 "$into/needle/bin/python" - <<'P'
import asyncio, sys
sys.path.insert(0, ".")
from needle_mode import Helpers
async def main():
    helpers = Helpers(lambda *a, **k: None)
    try:
        await helpers.start()
        assert helpers.alive()
    finally: await helpers.stop()
asyncio.run(main())
P
echo "Ready in $into"
