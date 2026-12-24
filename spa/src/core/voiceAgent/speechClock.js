const REAL_SPEECH_MS = 500;
const NOISE_GAP_MS = 1_500;
const STILL_SPEAKING_MS = 500;
const UNHEARD_LOOKBACK_MS = 15_000;
const LONGEST_LOOKBACK_MS = 60_000;

/** When the user began saying what a call answers. It errs early: a start that
 * is too early only makes Build ask, one that is too late could miss that the
 * user switched pages while speaking. So a new start needs real speech. A noise,
 * or a press with nothing said, leaves the older one. */
export function createSpeechClock(now = () => performance.now()) {
  let started = null;
  let last = -Infinity;
  let answered = true;
  let stretch;
  let press = null;

  function begin(time) {
    started = time;
    answered = false;
    press = null;
  }

  return {
    /** A moment of sound loud enough to be the user. True when it shows that
     * they have begun to say something new. */
    heard() {
      const time = now();
      const silence = time - last;
      if (silence > NOISE_GAP_MS) stretch = { began: time, speech: 0 };
      else if (silence < STILL_SPEAKING_MS) stretch.speech += silence;
      const begins = answered && stretch.speech >= REAL_SPEECH_MS;
      if (begins) begin(press ?? stretch.began);
      last = time;
      return begins;
    },
    /** Speech after a press counts from the press, for a first word too quiet to
     * notice. Sound from before it is no sign of that speech. */
    pressed() {
      if (!answered) return;
      press = now();
      last = -Infinity;
    },
    /** The model answered, by speaking or with a call. */
    replied() {
      if (now() - last >= STILL_SPEAKING_MS) answered = true;
    },
    began() {
      const time = now();
      return Math.max(started ?? time - UNHEARD_LOOKBACK_MS, time - LONGEST_LOOKBACK_MS);
    },
  };
}
