#!/usr/bin/env bash
# Supply three 1920 × 1080, 24 fps masters in story order.
set -eu
if [[ $# != 3 ]]; then
  echo "Usage: $0 desk.mp4 walk.mp4 cafe.mp4" >&2
  exit 2
fi
for clip in "$@"; do
  size=$(ffprobe -v error -select_streams v:0 -show_entries stream=width,height,r_frame_rate -of csv=p=0 "$clip")
  if [[ $size != 1920,1080,24/1 ]]; then
    echo "Expected 1920x1080 at 24 fps, got $size for $clip" >&2
    exit 1
  fi
done

out=$(dirname "$0")/public
encode() {
  local name=$1 filter=$2 quality=$3
  shift 3
  ffmpeg -nostdin -loglevel error -y -i "$1" -i "$2" -i "$3" -filter_complex \
    "[0:v][1:v][2:v]concat=n=3:v=1:a=0,${filter}[film]" -map '[film]' \
    -an -c:v libx264 -pix_fmt yuv420p -crf "$quality" -threads 4 -preset slow \
    -movflags +faststart "$out/$name.mp4"
}
still() {
  ffmpeg -nostdin -loglevel error -y -ss 1 -i "$1" -vf "$2" -frames:v 1 -quality 86 "$out/$3.webp"
}

# Exact preserves the odd starting row of the approved right-edge crop.
desktop=scale=1440:810
phone=crop=924:1078:996:1:exact=1,scale=804:938
encode day "$desktop" 23 "$@"
encode day-phone "$phone" 25 "$@"
still "$1" "$desktop" day
still "$1" "$phone" day-phone
still "$2" scale=1920:1080 walk
still "$2" "$phone" walk-phone
still "$3" scale=1440:810 cafe
still "$3" "$phone" cafe-phone
