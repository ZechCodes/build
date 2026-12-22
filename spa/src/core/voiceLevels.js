// How loud a recording is, moment by moment: what its waveform is drawn from.
// Levels are 0 to 1. A recording keeps its levels, so its review shows the same
// shape after the composer around it has been rebuilt.

const SAMPLE_MS = 60;
const keptLevels = new WeakMap();

export const keepLevels = (file, levels) => keptLevels.set(file, levels);
export const levelsOf = (file) => keptLevels.get(file) || [];

/** Loudness of one analyser frame. Speech is quiet on a linear scale. */
export function loudness(samples) {
  let sum = 0;
  for (const sample of samples) sum += ((sample - 128) / 128) ** 2;
  return Math.min(1, Math.sqrt(sum / samples.length) * 4);
}

/** `count` bars that stand for the whole of `levels`, each its loudest part. */
export function summarizeLevels(levels, count) {
  if (levels.length <= count) return levels.slice();
  return Array.from({ length: count }, (_, bar) => {
    const start = Math.floor((bar * levels.length) / count);
    const end = Math.max(start + 1, Math.floor(((bar + 1) * levels.length) / count));
    return Math.max(...levels.slice(start, end));
  });
}

/** Measure a live microphone stream. Nothing is played back. */
export function watchLevels(stream, onLevel, AudioContext = globalThis.AudioContext) {
  if (!stream || !AudioContext) return () => {};
  const context = new AudioContext();
  const analyser = context.createAnalyser();
  analyser.fftSize = 512;
  const source = context.createMediaStreamSource(stream);
  source.connect(analyser);
  const samples = new Uint8Array(analyser.fftSize);
  const timer = setInterval(() => {
    analyser.getByteTimeDomainData(samples);
    onLevel(loudness(samples));
  }, SAMPLE_MS);
  return () => {
    clearInterval(timer);
    source.disconnect();
    void context.close();
  };
}

const BAR = 2;
const STEP = 4;
const REST = 0.08;

/** The canvas's context, cleared and sized to its box in device pixels. */
function freshInk(canvas, { width, height }) {
  const context = canvas.getContext?.("2d");
  if (!context || !width || !height) return null;
  const view = canvas.ownerDocument.defaultView;
  const ratio = view.devicePixelRatio || 1;
  canvas.width = Math.round(width * ratio);
  canvas.height = Math.round(height * ratio);
  context.scale(ratio, ratio);
  context.fillStyle = view.getComputedStyle(canvas).color;
  return context;
}

/** The `count` bars to show: a live waveform's newest, ending at the right. */
function barsOf(levels, count, live) {
  const shown = live ? levels.slice(-count) : summarizeLevels(levels, count);
  const blank = Array(count - shown.length).fill(0);
  return live ? [...blank, ...shown] : [...shown, ...blank];
}

/** Draw `levels` in the canvas's own ink. A live waveform keeps the newest at
 *  the right edge; a finished one fills the width, with what has `played`
 *  darker than what is left. */
export function drawLevels(canvas, levels, { live = false, played = 1 } = {}) {
  const { clientWidth: width, clientHeight: height } = canvas;
  const context = freshInk(canvas, { width, height });
  if (!context) return;
  const bars = barsOf(levels, Math.max(1, Math.floor(width / STEP)), live);
  bars.forEach((level, index) => {
    context.globalAlpha = index / bars.length < played ? 1 : 0.35;
    const tall = Math.max(BAR, Math.max(REST, level) * height);
    context.fillRect(index * STEP, (height - tall) / 2, BAR, tall);
  });
}
