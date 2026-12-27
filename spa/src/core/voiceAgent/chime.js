// The same two notes as the voice server's own sounds, so they are known as one family.
const LOW = 494;
const HIGH = 659.3;
const STEP = 0.13;
const LASTS = 0.32;
const PEAK = 0.16;
const RISE = 0.008;
const FADE = 0.06;
// A device plays the end of a sound a little after it was asked to.
const TAIL = 0.15;
/** At least as loud as the loudest 40 ms of a sound, on the scale of the microphone level. */
const LEVEL = 0.12;

function note(pitch, at) {
  if (at < 0) return 0;
  const turn = 2 * Math.PI * pitch * at;
  return Math.min(1, at / RISE) * Math.exp(-at / FADE) * (Math.sin(turn) + 0.2 * Math.sin(2 * turn));
}

function render(context, [first, second]) {
  const buffer = context.createBuffer(1, Math.round(LASTS * context.sampleRate), context.sampleRate);
  const samples = buffer.getChannelData(0);
  samples.forEach((_, index) => {
    const at = index / context.sampleRate;
    samples[index] = PEAK * Math.min(1, (LASTS - at) / RISE) * (note(first, at) + note(second, at - STEP));
  });
  return buffer;
}

/** Two short notes, rising or falling, beside the reply and never part of it. A new sound replaces the last. */
export function createChime(context) {
  let sounding = null;
  let until = 0;
  const remaining = () => Math.max(0, until - performance.now());

  function silence() {
    if (!sounding || !remaining()) return;
    sounding.volume.gain.setTargetAtTime(0, context.currentTime, 0.003);
    sounding.source.stop(context.currentTime + 0.02);
  }

  return {
    play(rising) {
      if (context.state !== "running") return;
      silence();
      const source = context.createBufferSource();
      const volume = context.createGain();
      source.buffer = render(context, rising ? [LOW, HIGH] : [HIGH, LOW]);
      source.connect(volume);
      volume.connect(context.destination);
      source.start();
      sounding = { source, volume };
      until = performance.now() + (LASTS + TAIL) * 1000;
    },
    /** How long until the last sound has been heard, in milliseconds. */
    remaining,
    level: () => remaining() ? LEVEL : 0,
  };
}
