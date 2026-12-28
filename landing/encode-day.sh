#!/usr/bin/env bash
# Supply the assembled film or three 1920 × 1080, 24 fps masters in story order.
set -eu
if [[ $# != 1 && $# != 3 ]]; then
  echo "Usage: $0 film.mp4 | $0 desk.mp4 walk.mp4 cafe.mp4" >&2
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
inputs=(-i "$1")
source='[0:v]'
if [[ $# == 3 ]]; then
  inputs+=(-i "$2" -i "$3")
  source='[0:v][1:v][2:v]concat=n=3:v=1:a=0,'
fi
encode() {
  local name=$1 filter=$2 quality=$3
  ffmpeg -nostdin -loglevel error -y "${inputs[@]}" -filter_complex \
    "${source}${filter}[film]" -map '[film]' \
    -an -c:v libx264 -pix_fmt yuv420p -crf "$quality" -threads 4 -preset slow \
    -movflags +faststart "$out/$name.mp4"
}
still() {
  # Take the still one second in, using the last frame for shorter clips.
  ffmpeg -nostdin -loglevel error -y -i "$1" \
    -vf "tpad=stop_mode=clone:stop_duration=1,trim=start=1,$2" -frames:v 1 -quality 86 "$out/$3.webp"
}

# Exact preserves the odd starting row of the approved right-edge crop.
desktop=scale=1440:810
phone=crop=924:1078:996:1:exact=1,scale=804:938
encode day "$desktop" 23
encode day-phone "$phone" 25
still "$1" "$desktop" day
still "$1" "$phone" day-phone
if [[ $# == 1 ]]; then
  exit 0
fi
still "$2" scale=1920:1080 walk
still "$2" "$phone" walk-phone
still "$3" scale=1440:810 cafe
still "$3" "$phone" cafe-phone
