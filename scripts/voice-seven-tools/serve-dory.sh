#!/usr/bin/bash
# serve-dory.sh JAIL FOLDER [option...] — runs Dory's model server in the jail (the kit's `jail.sh`), with the graphics card. It is reached
# only through a socket in FOLDER. VOICE_MODELS is the folder that setup.sh fills.
set -eu
jail=$1; models=$(readlink -f -- "$VOICE_MODELS"); folder=$(readlink -f -- "$2"); shift 2
# A request's words are never logged. The loops' settings and the flags that Dory needs come from NVIDIA's own instructions.
exec "$jail" --setenv LD_LIBRARY_PATH "$models/dory/lib" --setenv LLAMA_ARG_OFFLINE 1 \
  --dev-bind /dev/nvidia0 /dev/nvidia0 --dev-bind /dev/nvidiactl /dev/nvidiactl --dev-bind /dev/nvidia-uvm /dev/nvidia-uvm \
  --ro-bind /sys/module/nvidia /sys/module/nvidia --ro-bind /sys/module/nvidia_uvm /sys/module/nvidia_uvm \
  --ro-bind "$models/dory" "$models/dory" --bind "$folder" /run/dory --chdir /tmp \
  "$models/dory/lib/llama-server" -m "$models/dory/dory.gguf" --alias dory --host /run/dory/dory.sock --no-ui --no-slots --log-disable \
  -ngl 999 --batch-size 512 --ubatch-size 512 --flash-attn on --no-context-shift --jinja "$@"
