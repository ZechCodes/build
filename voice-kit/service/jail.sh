#!/usr/bin/bash
# jail.sh OPTION... COMMAND... — runs a command with no network, no home folder, no graphics card and nothing to write to. The options are
# bwrap's own, for what this command may see besides.
links=()
for name in bin lib lib64; do links+=(--symlink "$(readlink -- "/$name")" "/$name"); done  # Not the same on every Linux.
exec nice -n 5 bwrap --unshare-all --unshare-user --disable-userns --die-with-parent --new-session --cap-drop ALL \
  --clearenv --setenv PATH /usr/bin --setenv HOME /tmp --setenv TMPDIR /tmp --setenv LANG C.UTF-8 --setenv USER voice \
  --ro-bind /usr /usr "${links[@]}" \
  --proc /proc --dev /dev --tmpfs /tmp --ro-bind /sys/devices/system/cpu /sys/devices/system/cpu "$@"
