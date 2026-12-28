#!/usr/bin/bash
# sandbox.sh PROGRAM.py MODEL [option...] — runs one helper on the processor, in the jail. It sees itself, its Python and its model.
# VOICE_MODELS is the folder with the models, and with a Python environment for each program, under the program's name.
set -eu
here=$(cd -- "$(dirname -- "$0")" && pwd); models=$(readlink -f -- "$VOICE_MODELS")
program=$(readlink -f -- "$1"); name=$(basename -- "$1" .py); model=$models/$2; shift 2

python=$(readlink -f -- "$models/$name/bin/python"); base=$(dirname -- "$(dirname -- "$python")")
link=$(dirname -- "$(dirname -- "$(readlink -- "$models/$name/bin/python")")")  # uv's own name for the same Python
exec "$here/jail.sh" \
  --setenv PYTHONDONTWRITEBYTECODE 1 --setenv PYTHONUNBUFFERED 1 --setenv PYTHONNOUSERSITE 1 \
  --setenv DO_NOT_TRACK 1 --setenv WANDB_MODE disabled --setenv NO_ALBUMENTATIONS_UPDATE 1 \
  --setenv HF_HUB_DISABLE_TELEMETRY 1 --setenv HF_HUB_OFFLINE 1 --setenv TRANSFORMERS_OFFLINE 1 \
  --setenv CUDA_VISIBLE_DEVICES "" --setenv NUMBA_CACHE_DIR /tmp/numba \
  --ro-bind "$base" "$base" --ro-bind "$link" "$link" --ro-bind "$models/$name" "$models/$name" --ro-bind "$model" "$model" \
  --ro-bind "$program" "/app/$name.py" --chdir /app \
  "$models/$name/bin/python" -I "/app/$name.py" "$models" "$@"
