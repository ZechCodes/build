# Build homepage

Run `nice -n 10 npm ci` and `nice -n 10 npm test` here to build and check
the static page. The output goes to `skriftapp/buildapp/landing/generated/`.
Skrift fills the activity and repository slots when serving `/`.

For a local preview, run `skriftapp/.venv/bin/python scripts/preview-landing.py`
from the repository root. In another terminal at the root run
`CHROMIUM_PATH=/usr/bin/chromium nice -n 10 node web/landing-check.mjs`.
The check intercepts waitlist submissions and puts screenshots in
`/tmp/build-landing-review`. For manual signups, add `--waitlist-stub` to the
preview command. It accepts the form and discards the address.

## Replace the film

From this directory, use FFmpeg and ffprobe with 1920 × 1080, 24 fps masters.
Keep the inputs outside `public/`. Choose one command.

- `nice -n 10 ./encode-day.sh desk.mp4 walk.mp4 cafe.mp4` joins the complete
  clips in order and refreshes the walk and café stills used further down.
- `nice -n 10 ./encode-day.sh film.mp4` uses the finished edit as supplied and
  keeps those two sections unchanged.

Both commands overwrite the two silent H.264 films and their WebP posters
in `public/`. Desktop uses the whole frame at 1440 × 810. The 6:7 phone
version takes columns 996–1919 and rows 1–1078 inclusive, then scales to
804 × 938. Playback loops at the end of the file. There are no scene timers.

Repeat the build and browser checks after replacing files. Inspect the first
screen through a full loop on desktop and phone, including the left fade on
desktop and the right edge of the sleeve on the phone. Commit the refreshed
assets. The masters stay out of the repository.
