const REAL_SPEECH_MS = 500;
const NOISE_GAP_MS = 1_500;
const STILL_SPEAKING_MS = 500;
const UNHEARD_LOOKBACK_MS = 15_000;
const LONGEST_LOOKBACK_MS = 60_000;

/** When the user began saying what a call answers. It errs early: a start that
 * is too early only makes Build ask, one that is too late could miss that the
 * user switched chats while speaking. */
export function createSpeechClock(now = () => performance.now()) {
  let started = null;
  let last = null;
  let answered = true;
  let certain = false;

  function begin(time, sure) {
    started = time;
    answered = false;
    certain = sure;
  }

  return {
    /** A moment of sound loud enough to be the user. */
    heard() {
      const time = now();
      const strayNoise = !certain && time - last > NOISE_GAP_MS;
      if (answered || strayNoise) begin(time, false);
      certain ||= time - started >= REAL_SPEECH_MS;
      last = time;
    },
    pressed() {
      if (answered) begin(now(), true);
    },
    /** The model answered, by speaking or with a call. */
    replied() {
      const stillSpeaking = last !== null && now() - last < STILL_SPEAKING_MS;
      if (!stillSpeaking) answered = true;
    },
    began() {
      const time = now();
      return Math.max(started ?? time - UNHEARD_LOOKBACK_MS, time - LONGEST_LOOKBACK_MS);
    },
  };
}
