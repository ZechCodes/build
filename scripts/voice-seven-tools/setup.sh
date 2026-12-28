#!/usr/bin/bash
# setup.sh — puts the program, its helpers and their models in one folder, ready for switch-over.sh.
# Needs uv, curl, unzip, bwrap and about 11 GB. Can be run again; what is already there and right is kept. It doesn't touch the live voice.
# VOICE_PROMPTS is the folder with Dory's prompts, if they are edited somewhere else. It is remembered, and nothing in it is changed here.
# Dory and its llama.cpp are made beforehand, as the README says, and copied from DORY_FROM.
set -euo pipefail
here=$(cd -- "$(dirname -- "$0")" && pwd); kit=$(cd -- "$here/../../voice-kit/service" && pwd)
ours() { if [[ -e $here/$1 ]]; then echo "$here/$1"; else echo "$kit/$1"; fi; }  # The Dory service's files are the kit's.
into=${VOICE_MODELS:-$HOME/.local/share/build-voice-seven-tools}
dory_from=${DORY_FROM:-$HOME/.cache/build-voice-seven-tools/dory}
prompts=${VOICE_PROMPTS:-}
[[ -z $prompts || -d $prompts ]] || { echo "VOICE_PROMPTS isn't a folder: $prompts" >&2; exit 1; }
mkdir -p "$into/engine" "$into/speech-model" "$into/program/profiles" "$into/state"; into=$(readlink -f -- "$into"); chmod 700 "$into/state"

fetch() {  # fetch FILE SHA256 ADDRESS
  if [[ -f $1 ]] && echo "$2  $1" | sha256sum -c --status; then return; fi
  curl -fL --proto =https --proto-redir =https --retry 3 -sS -o "$1.new" "$3"
  echo "$2  $1.new" | sha256sum -c --status || { rm -f "$1.new"; echo "$3 isn't the file it was. Nothing was kept." >&2; exit 1; }
  mv "$1.new" "$1"
}
hub=https://huggingface.co

environment() {  # environment NAME, with the versions that requirements-NAME.txt pins
  local made="$into/$1/made-from" want python="$into/$1/bin/python"
  want=$(ours "requirements-$1.txt")
  if [[ -x $python ]] && cmp -s "$want" "$made"; then return; fi
  uv venv -q --clear --python 3.12 "$into/$1"
  # Read by every start of this Python, and before anything is installed: usage counts stay off.
  echo 'import os; os.environ.update(CACTUS_TELEMETRY="0", DO_NOT_TRACK="1", HF_HUB_DISABLE_TELEMETRY="1")' \
    > "$("$python" -c 'import sysconfig; print(sysconfig.get_path("purelib"))')/aa_no_tracking.pth"
  local cpu; mapfile -t cpu < <(grep '+cpu$' "$want")
  (( ${#cpu[@]} == 0 )) || uv pip install -q --compile-bytecode --python "$python" --no-deps --default-index https://download.pytorch.org/whl/cpu "${cpu[@]}"
  uv pip install -q --compile-bytecode --python "$python" --no-deps -r <(grep -v '+cpu$' "$want")
  cp "$want" "$made"
}

dory() {  # The model and llama.cpp, if they are the ones that dory.sha256 names
  local sums=$here/dory.sha256 new=$into/dory.new
  if [[ -d $into/dory ]] && (cd "$into/dory" && sha256sum -c --status "$sums" 2>/dev/null); then return; fi
  [[ -f $dory_from/dory.gguf ]] || { echo "Dory isn't in $dory_from. The README says how to make it." >&2; exit 1; }
  rm -rf "$new"; mkdir -p "$new"
  cp -L --reflink=auto "$dory_from/dory.gguf" "$new/"
  cp -a --reflink=auto "$dory_from/lib" "$new/"
  (cd "$new" && sha256sum -c --quiet "$sums") || { rm -rf "$new"; echo "Dory in $dory_from isn't the one it was. Nothing was kept." >&2; exit 1; }
  rm -rf "$into/dory"; mv "$new" "$into/dory"
}

pids=()
environment needle & pids+=($!)
environment ears & pids+=($!)
environment speech & pids+=($!)
dory & pids+=($!)
fetch "$into/engine/needle3.cact" c9d915eca282ed42d1a09b143b592adb4cc6744ffe2d294adf5cfc5548170c38 \
  $hub/Cactus-Compute/needle3/resolve/d6c7d6a2e9655505e0f8e23339356dd1705900eb/needle3.cact & pids+=($!)
fetch "$into/engine/engine.whl" b4dd0d35c755825046cb35590f340d55acdae2b1521dccc571349049446a5944 \
  $hub/Cactus-Compute/cactus/resolve/7a7cdaecce37d83bea9060a1b8be81daba02c00c/releases/4.2.2/python/cactus_runtime-4.2.2-py3-none-manylinux2014_x86_64.whl & pids+=($!)
fetch "$into/ears.nemo" 6603a22a53b7c1a4bac4736cb24628fb568a7102ba931a28c799e2e72f109893 \
  $hub/nvidia/parakeet_realtime_eou_120m-v1/resolve/a7e2b4629593dce0ec19f600e00e9904353fda2d/parakeet_realtime_eou_120m-v1.nemo & pids+=($!)
fetch "$into/nemotron.nemo" 283638054c44f6794e74fe9af9048d78a6d9d6c058c12131856c7859a62ac9cd \
  $hub/nvidia/nemotron-speech-streaming-en-0.6b/resolve/ebe59e5a817142986528bbbee5dba8db7b38ed50/nemotron-speech-streaming-en-0.6b.nemo & pids+=($!)
speech=$hub/kyutai/pocket-tts-without-voice-cloning/resolve/0fc18535ef60b43603130f82832a2b6dbbe6b04b/languages/english
fetch "$into/speech-model/model.safetensors" 4c56cbd171c63e8a26ea61f5d48b8a0cd8f3c51f4652c0ab9a19bfcced8c931d $speech/model.safetensors & pids+=($!)
fetch "$into/speech-model/tokenizer.json" f498428e1eafee50492f7be13dc9bfafcfc12e508cd0eb1b01c92ecd5d8c6687 $speech/tokenizer.json & pids+=($!)
fetch "$into/speech-model/alba.safetensors" 5850f417028fb2bf6de31e5e395e56ee7a21ac0e52ef31aebd4a6a2847d72e9c $speech/embeddings/alba.safetensors & pids+=($!)
for pid in "${pids[@]}"; do wait "$pid"; done
unzip -p "$into/engine/engine.whl" '*/libcactus.so' > "$into/engine/libcactus.so"
echo "239f2e5d2b7b58c82a6b2a6b2d226847db05b526394b5abe2fa732f798f7f1c9  $into/engine/libcactus.so" | sha256sum -c --status

# The live voice runs from this copy, so changing the branch doesn't change it.
for file in front.py shared.py page.html seven_tools.py needle_mode.py needle_words.py needle.py own_dory.py transcript.py conversation serve-dory.sh serve-model.sh \
    asks_again.py began.py build_side.py by_ear.py carry_on.py chime.py chosen.py cut_off.py dory_calls.py dory_helpers.py dory_memory.py dory_mode.py dory_words.py doubt.py ears.py echo.py far.py gaps.py hearing.py helpers.py lag.py line.py listing.py lone_no.py lost_verb.py near.py no_choice.py notes.py on_screen.py overheard.py own_words.py pointing.py prompt_folder.py prompts.py questions.py raw_text.py remembered.py settles.py several.py speech.py split_number.py status_change.py status_grammar.py status_names.py status_told.py status_words.py taken.py talk.py tells.py unclear.py voice.py which.py who_has.py whole_list.py whom.py withdrawal.py wording.py profiles/standard.json jail.sh sandbox.sh; do
  install -m "$([[ $file == *.sh || $file == conversation ]] && echo 755 || echo 644)" "$(ours "$file")" "$into/program/$file"
done

[[ -z $prompts ]] || readlink -f -- "$prompts" > "$into/state/prompts"
if [[ -s $into/state/prompts ]]; then
  prompts=$(< "$into/state/prompts")
  if [[ -d $prompts ]]; then echo "Dory's prompts come from $prompts"
  else echo "Dory uses its own prompt, because this folder is gone: $prompts"; fi
fi

echo "Trying the helpers..."
cd "$into/program"
try=(needle_mode)
# The live voice may have its own Dory loaded, so there has to be room for a second one.
if (( $(nvidia-smi --query-gpu=memory.free --format=csv,noheader,nounits | head -n 1) > 4500 )); then try+=(own_dory)
else echo "The graphics card is too full to try Dory now. Everything for it is there."; fi
VOICE_MODELS=$into PYTHONDONTWRITEBYTECODE=1 "$into/needle/bin/python" - "${try[@]}" <<'P'
import asyncio, importlib, os, pathlib, sys, time
sys.path.insert(0, ".")
state = pathlib.Path(os.environ["VOICE_MODELS"], "state")  # What the user listens with is set there.
async def main(module):
    helpers, begun = importlib.import_module(module).Helpers(lambda *a, **k: None, state), time.monotonic()
    try:
        await helpers.start()
        assert helpers.alive()
        print(f"{module} was ready in {time.monotonic() - begun:.0f} s")
    finally: await helpers.stop()
for module in sys.argv[1:]: asyncio.run(main(module))
P
echo "Ready in $into"
