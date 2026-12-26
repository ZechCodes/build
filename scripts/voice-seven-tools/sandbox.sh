#!/usr/bin/bash
# sandbox.sh ears|needle — runs one helper on the processor with no network, no graphics card, no home folder and nothing to write to.
# VOICE_MODELS is the folder that setup.sh fills.
set -eu
here=$(cd -- "$(dirname -- "$0")" && pwd); models=$(readlink -f -- "$VOICE_MODELS"); name=$1
python=$(readlink -f -- "$models/$name/bin/python"); base=$(dirname -- "$(dirname -- "$python")")
link=$(dirname -- "$(dirname -- "$(readlink -- "$models/$name/bin/python")")")  # uv's own name for the same Python
case $name in
  ears) model=(--ro-bind "$models/ears.nemo" "$models/ears.nemo") ;;
  needle) model=(--ro-bind "$models/engine" "$models/engine") ;;
  *) echo "ears or needle?" >&2; exit 2 ;;
esac
exec nice -n 5 bwrap --unshare-all --unshare-user --disable-userns --die-with-parent --new-session --cap-drop ALL \
  --clearenv --setenv PATH /usr/bin --setenv HOME /tmp --setenv TMPDIR /tmp --setenv LANG C.UTF-8 \
  --setenv PYTHONDONTWRITEBYTECODE 1 --setenv PYTHONUNBUFFERED 1 --setenv PYTHONNOUSERSITE 1 \
  --setenv CACTUS_TELEMETRY 0 --setenv DO_NOT_TRACK 1 --setenv WANDB_MODE disabled --setenv NO_ALBUMENTATIONS_UPDATE 1 \
  --setenv HF_HUB_DISABLE_TELEMETRY 1 --setenv HF_HUB_OFFLINE 1 --setenv TRANSFORMERS_OFFLINE 1 \
  --setenv CACTUS_LIB_PATH "$models/engine/libcactus.so" --setenv CACTUS_NEEDLE_WEIGHTS "$models/engine/needle3.cact" --setenv USER voice --setenv CUDA_VISIBLE_DEVICES "" --setenv NUMBA_CACHE_DIR /tmp/numba \
  --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib /lib64 \
  --proc /proc --dev /dev --tmpfs /tmp --ro-bind /sys/devices/system/cpu /sys/devices/system/cpu \
  --ro-bind "$base" "$base" --ro-bind "$link" "$link" --ro-bind "$models/$name" "$models/$name" "${model[@]}" \
  --ro-bind "$here/$name.py" "/app/$name.py" --chdir /app \
  "$models/$name/bin/python" -I "/app/$name.py" "$models"
