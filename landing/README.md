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

For a finished web delivery like Riverwalk, copy `day.mp4`, `day-phone.mp4`
and the two matching WebP posters into `src/media/` without re-encoding.
For dark mode use `evening.mp4` and `evening-phone.mp4` with posters
`evening.webp` and `evening-phone.webp` from the first decoded frames.
Match the daylight dimensions. The desktop fade to `#14191f` is applied by CSS.
Astro fingerprints each import in `Day.astro`. The server caches those
URLs for one year and supports byte ranges for the MP4s. Keep the films
out of `public/`, where they would also ship under unversioned names.

If starting from 1920 × 1080, 24 fps masters instead, use FFmpeg and
ffprobe from this directory. Keep the masters outside the repository.

- `nice -n 10 ./encode-day.sh desk.mp4 walk.mp4 cafe.mp4` joins the complete
  clips in order.
- `nice -n 10 ./encode-day.sh film.mp4` uses the finished edit as supplied.

Both commands overwrite the two silent H.264 films and their WebP posters
in `src/media/`. Desktop uses the whole frame at 1440 × 810. The 6:7 phone
version takes columns 996–1919 and rows 1–1078 inclusive, then scales to
804 × 938. Playback loops at the end of the file. There are no scene timers.

Repeat the build and browser checks after replacing files. Inspect the first
screen through a full loop on desktop and phone, including the left fade on
desktop and the framing on the phone. With reduced motion or data saver
on, the poster should remain until the visitor presses Play. Check the network
log on a fresh load in each system theme. Only the matching size and theme
should download. Switch themes during playback and again while paused.
The picture should change in both cases and a paused film should stay paused.

## Check the scroll story

With motion enabled, scroll from the hero to the footer at 1440 × 900 and
390 × 844. Stop on the two glass assignments and check the lettering. Follow
#208 from Tasks through the agents’ feedback, the phone answer and resumed work,
then the editor, tests and review. The map answer leads straight into Files.
After the FAQ, scroll through the experimental voice exchange in the roadmap.
Check all four turns and the microphone controls, then continue to signup.
Scrub backwards as well. The chat has a pause and replay control. Later steps
follow the scroll position, and choosing a radio button takes manual control
of that example. Tabbing into an example should bring it into view.

The still page uses the same captures and radio buttons in document order.
Check it with reduced motion, data saver or JavaScript disabled. Short windows
under 650 pixels high also use this layout.

### Replacing app captures

Capture the same frame in both app themes, with identical crops. Save the
light WebPs in `public/app/` and their dark counterparts under
`public/app/dark/` with the same filenames. The atrium is also paired.
Switch the system theme with a view open and check the enlarged image,
the composer and the animated masks. Update the dimensions in
`src/components/Capture.astro` if the crop changes. For new diff frames,
check the percentage bounds in `review()` in `src/scripts/journey.js` and
the desktop and phone masks in `src/styles/journey.css`. They follow the
exact line heights in the captures. Check the red line, all five green lines
and the closing brace at both widths. The comment should open below line 18,
then the final highlight should surround the merged #208 row in Done.
