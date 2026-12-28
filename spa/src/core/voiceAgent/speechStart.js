// Fits what a user who heard the microphone open can't do: they answer its
// sound, which comes after this.
const CHECKED_BLOCKS = 5;
// The level of a quiet speaker, and far above a television across the room.
const SPEAKING = 0.025;
const ECHO_SHARE = 0.6;
// Voices repeat 75 to 400 times a second. Typing and most fans don't.
const VOICED = 0.6;
const STEP = 4;
const RATE = 24_000 / STEP;
const SHORTEST = Math.floor(RATE / 400);
const LONGEST = Math.ceil(RATE / 75);

/** Every fourth sample, which is enough to find the pitch of a voice. */
function coarse(pcm) {
  const samples = new Int16Array(pcm.buffer, pcm.byteOffset, pcm.byteLength / 2);
  const short = new Float32Array(Math.floor(samples.length / STEP));
  short.forEach((_, index) => {
    for (let part = 0; part < STEP; part += 1) short[index] += samples[index * STEP + part] / STEP;
  });
  const mean = short.reduce((sum, value) => sum + value, 0) / short.length;
  return short.map((value) => value - mean);
}

/** 1 when the sound is the same again after `lag` samples. */
function likeness(samples, lag) {
  let both = 0, early = 0, late = 0;
  for (let index = lag; index < samples.length; index += 1) {
    both += samples[index] * samples[index - lag];
    early += samples[index - lag] ** 2;
    late += samples[index] ** 2;
  }
  return both / (Math.sqrt(early * late) || 1);
}

function isVoiced(pcm) {
  const samples = coarse(pcm);
  for (let lag = SHORTEST; lag <= LONGEST; lag += 1) {
    if (likeness(samples, lag) > VOICED) return true;
  }
  return false;
}

/** Tells from the first sound of an open microphone whether someone was already
 * speaking, so that the start of their request was not heard. */
export function createSpeechStart() {
  let left = CHECKED_BLOCKS;
  return {
    /** True once, if this block shows it. */
    alreadySpeaking(pcm, level, echoLevel) {
      if (!left) return false;
      left -= 1;
      const speaking = level > SPEAKING + ECHO_SHARE * echoLevel && isVoiced(pcm);
      if (speaking) left = 0;
      return speaking;
    },
    decided: () => left === 0,
  };
}
