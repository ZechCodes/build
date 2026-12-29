export const PCM_RATE = 24_000;

// Retain render spans for the catch-up queue plus samples still in the output device.
const RETAINED_BLOCKS = 24;
const TIMESTAMP_MAX_AGE = 250;

function hardwareFrame(context) {
  const stamp = context.getOutputTimestamp?.();
  if (stamp?.contextTime > 0 && stamp.performanceTime > 0
      && Math.abs(performance.now() - stamp.performanceTime) <= TIMESTAMP_MAX_AGE) {
    return Math.floor(Math.min(stamp.contextTime, context.currentTime) * context.sampleRate);
  }
  const latency = (context.baseLatency ?? 0) + context.outputLatency;
  if (!(latency > 0)) return 0;
  return Math.max(0, Math.floor((context.currentTime - latency) * context.sampleRate) - 128);
}

/** Converts worklet render spans into a conservative contiguous PCM prefix. */
export function createPlaybackClock(context) {
  const blocks = new Map();
  const rendered = new Map();

  function count(block, frame) {
    if (!block.span || block.frozen) return block.played;
    const { startFrame, endFrame, phase } = block.span;
    const frames = Math.max(0, Math.min(frame, endFrame) - startFrame);
    const estimate = Math.floor((phase + frames * PCM_RATE) / context.sampleRate);
    block.played = Math.max(block.played, Math.min(estimate, block.count));
    return block.played;
  }

  function prefix(turn, frame = hardwareFrame(context)) {
    let samples = rendered.get(turn) ?? 0;
    for (const block of blocks.values()) {
      if (block.turn !== turn || block.start > samples) continue;
      samples = Math.max(samples, block.start + count(block, frame));
    }
    if (samples > 0) keepPrefix(turn, samples);
    return samples;
  }

  function keepPrefix(turn, samples) {
    rendered.delete(turn);
    rendered.set(turn, samples);
    if (rendered.size > RETAINED_BLOCKS) rendered.delete(rendered.keys().next().value);
  }

  function add(id, count, { turn = 0, start = 0 } = {}) {
    if (blocks.size >= RETAINED_BLOCKS) {
      const [oldId, old] = blocks.entries().next().value;
      prefix(old.turn);
      blocks.delete(oldId);
    }
    blocks.set(id, { count, turn, start, played: 0, frozen: false, span: null });
  }

  function render(span) {
    const block = blocks.get(span.id);
    if (block && !block.frozen) {
      if (block.span) block.span.endFrame = span.endFrame;
      else block.span = span;
    }
  }

  function freeze(turn) {
    const frame = hardwareFrame(context);
    for (const block of blocks.values()) {
      if (turn !== undefined && block.turn !== turn) continue;
      count(block, frame);
      block.frozen = true;
    }
  }

  return {
    add, render, freeze, prefix,
    played(id) {
      const block = blocks.get(id);
      return block ? count(block, hardwareFrame(context)) : 0;
    },
  };
}
