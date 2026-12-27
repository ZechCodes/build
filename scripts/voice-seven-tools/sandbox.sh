#!/usr/bin/bash
# sandbox.sh ears parakeet|nemotron, sandbox.sh needle|speech — runs one helper on the processor with no network, no graphics card, no home folder and nothing to write to.
# sandbox.sh dory FOLDER [option...] — runs Dory's model server, with the graphics card. It is reached only through a socket in FOLDER.
# VOICE_MODELS is the folder that setup.sh fills.
set -eu
here=$(cd -- "$(dirname -- "$0")" && pwd); models=$(readlink -f -- "$VOICE_MODELS"); name=$1; shift
jail=(nice -n 5 bwrap --unshare-all --unshare-user --disable-userns --die-with-parent --new-session --cap-drop ALL
  --clearenv --setenv PATH /usr/bin --setenv HOME /tmp --setenv TMPDIR /tmp --setenv LANG C.UTF-8 --setenv USER voice
  --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib /lib64
  --proc /proc --dev /dev --tmpfs /tmp --ro-bind /sys/devices/system/cpu /sys/devices/system/cpu)

if [[ $name == dory ]]; then
  folder=$(readlink -f -- "$1"); shift
  # A request's words are never logged. The loops' settings and the flags that Dory needs come from NVIDIA's own instructions.
  exec "${jail[@]}" --setenv LD_LIBRARY_PATH "$models/dory/lib" --setenv LLAMA_ARG_OFFLINE 1 \
    --dev-bind /dev/nvidia0 /dev/nvidia0 --dev-bind /dev/nvidiactl /dev/nvidiactl --dev-bind /dev/nvidia-uvm /dev/nvidia-uvm \
    --ro-bind /sys/module/nvidia /sys/module/nvidia --ro-bind /sys/module/nvidia_uvm /sys/module/nvidia_uvm \
    --ro-bind "$models/dory" "$models/dory" --bind "$folder" /run/dory --chdir /tmp \
    "$models/dory/lib/llama-server" -m "$models/dory/dory.gguf" --alias dory --host /run/dory/dory.sock --no-ui --no-slots --log-disable \
    -ngl 999 --batch-size 512 --ubatch-size 512 --flash-attn on --no-context-shift --jinja "$@"
fi

python=$(readlink -f -- "$models/$name/bin/python"); base=$(dirname -- "$(dirname -- "$python")")
link=$(dirname -- "$(dirname -- "$(readlink -- "$models/$name/bin/python")")")  # uv's own name for the same Python
case $name in
  ears)
    case ${1:?parakeet or nemotron?} in parakeet) file=ears.nemo ;; nemotron) file=nemotron.nemo ;; *) echo "parakeet or nemotron?" >&2; exit 2 ;; esac
    model=(--ro-bind "$models/$file" "$models/$file") ;;
  needle) model=(--ro-bind "$models/engine" "$models/engine") ;;
  speech) model=(--ro-bind "$models/speech-model" "$models/speech-model") ;;
  *) echo "ears, needle, speech or dory?" >&2; exit 2 ;;
esac
exec "${jail[@]}" \
  --setenv PYTHONDONTWRITEBYTECODE 1 --setenv PYTHONUNBUFFERED 1 --setenv PYTHONNOUSERSITE 1 \
  --setenv CACTUS_TELEMETRY 0 --setenv DO_NOT_TRACK 1 --setenv WANDB_MODE disabled --setenv NO_ALBUMENTATIONS_UPDATE 1 \
  --setenv HF_HUB_DISABLE_TELEMETRY 1 --setenv HF_HUB_OFFLINE 1 --setenv TRANSFORMERS_OFFLINE 1 \
  --setenv CACTUS_LIB_PATH "$models/engine/libcactus.so" --setenv CACTUS_NEEDLE_WEIGHTS "$models/engine/needle3.cact" \
  --setenv CUDA_VISIBLE_DEVICES "" --setenv NUMBA_CACHE_DIR /tmp/numba \
  --ro-bind "$base" "$base" --ro-bind "$link" "$link" --ro-bind "$models/$name" "$models/$name" "${model[@]}" \
  --ro-bind "$here/$name.py" "/app/$name.py" --chdir /app \
  "$models/$name/bin/python" -I "/app/$name.py" "$models" "$@"
