const PCM_RATE = 24_000;
const BLOCK_SAMPLES = 960;
// One second. The page often needs longer than three blocks to open a project,
// and drops what is too old by then. Any more would only be dropped there.
const CAPTURE_BLOCKS = 25;
const PLAYBACK_BLOCKS = 11;
// Blocks come one per 40 ms, but not evenly. Playing starts, and starts again
// after running dry, once this many are waiting.
const RESERVE_BLOCKS = 3;
// Nothing says that a sound is over, so one too short to fill the reserve
// plays after this long.
const RESERVE_WAIT_FRAMES = Math.round(0.16 * sampleRate);
const SAMPLE_BYTES = 2;
const METER_INTERVAL = Math.round(sampleRate / 100);
const FILTER_TAPS = 31;

// Low-pass the native capture stream before decimating to provider PCM.
function lowPass(rate) {
  const taps = new Float32Array(FILTER_TAPS);
  const center = (FILTER_TAPS - 1) / 2;
  const cutoff = 0.41 * rate / sampleRate;
  let total = 0;
  for (let i = 0; i < taps.length; i++) {
    const x = i - center;
    const sinc = x ? Math.sin(2 * Math.PI * cutoff * x) / (Math.PI * x) : 2 * cutoff;
    taps[i] = sinc * (0.54 - 0.46 * Math.cos(2 * Math.PI * i / (taps.length - 1)));
    total += taps[i];
  }
  return taps.map((tap) => tap / total);
}

class CaptureResampler {
  constructor(rate = PCM_RATE) {
    this.rate = rate;
    this.taps = sampleRate > rate ? lowPass(rate) : null;
  }

  history = new Float32Array(FILTER_TAPS);
  position = 0;
  last = 0;
  phase = 0;

  reset() {
    this.position = 0;
    this.last = 0;
    this.phase = 0;
    this.history.fill(0);
  }

  filter(sample) {
    if (!this.taps) return sample;
    this.history[this.position] = sample;
    let index = this.position;
    let filtered = 0;
    for (const tap of this.taps) {
      filtered += tap * this.history[index];
      index = index === 0 ? this.history.length - 1 : index - 1;
    }
    this.position = (this.position + 1) % this.history.length;
    return filtered;
  }

  append(sample, emit) {
    const next = this.filter(sample);
    this.phase += this.rate;
    while (this.phase >= sampleRate) {
      this.phase -= sampleRate;
      emit(next + (this.last - next) * this.phase / this.rate);
    }
    this.last = next;
  }
}

class VoiceCapture extends AudioWorkletProcessor {
  ended = false;
  active = false;
  generation = 0;
  cursor = 0;
  energy = 0;
  block = null;
  opensAt = 0;
  resampler = new CaptureResampler();
  free = Array.from({ length: CAPTURE_BLOCKS }, () => new ArrayBuffer(BLOCK_SAMPLES * SAMPLE_BYTES));

  constructor() {
    super();
    this.port.onmessage = ({ data }) => {
      if (data.kind === "gate") this.gate(data);
      if (data.kind === "recycle") this.free.push(data.buffer);
      if (data.kind === "end") this.ended = true;
    };
  }

  /** What arrives in the first `wait` seconds can be from before the microphone opened. */
  gate({ enabled, generation, wait }) {
    if (generation <= this.generation) return;
    this.generation = generation;
    this.active = enabled;
    this.opensAt = currentTime + wait;
    this.resampler.reset();
    if (this.block) this.free.push(this.block.buffer);
    this.block = null;
    this.cursor = 0;
    this.energy = 0;
  }

  writeSample = (sample) => {
    if (!this.active) return;
    if (!this.block) {
      const buffer = this.free.pop();
      if (!buffer) return;
      this.block = new DataView(buffer);
    }
    const value = Math.max(-1, Math.min(1, sample));
    this.energy += value * value;
    this.block.setInt16(this.cursor * SAMPLE_BYTES, Math.round(value * (value < 0 ? 32768 : 32767)), true);
    this.cursor += 1;
    if (this.cursor !== BLOCK_SAMPLES) return;
    const buffer = this.block.buffer;
    const level = Math.sqrt(this.energy / BLOCK_SAMPLES);
    this.block = null;
    this.cursor = 0;
    this.energy = 0;
    this.port.postMessage({
      kind: "capture", buffer, level, capturedAt: currentTime, generation: this.generation,
    }, [buffer]);
  };

  isOpen() {
    return this.active && currentTime >= this.opensAt;
  }

  captureHasCredit() {
    if (this.block || this.free.length) return true;
    // The page is busy. Drop this quantum at the source and resume when a
    // buffer returns.
    this.resampler.reset();
    return false;
  }

  process([channels]) {
    if (this.ended) return false;
    if (!this.isOpen() || !channels?.length || !this.captureHasCredit()) return true;
    for (let frame = 0; this.active && frame < channels[0].length; frame++) {
      let mono = 0;
      for (const channel of channels) mono += channel[frame];
      this.resampler.append(mono / channels.length, this.writeSample);
    }
    // The node's output stays silent. Capture never routes to the speakers.
    return true;
  }
}

class VoicePlayback extends AudioWorkletProcessor {
  ended = false;
  queued = [];
  phase = 0;
  generation = 0;
  spans = [];
  energy = 0;
  measuredFrames = 0;
  wasRendering = false;
  filling = true;
  waitedFrames = 0;

  constructor() {
    super();
    this.port.onmessage = ({ data }) => {
      if (data.kind === "cut") this.cut(data.generation);
      if (data.kind === "play" && data.generation === this.generation) this.enqueue(data);
      if (data.kind === "cut_turn" && data.generation === this.generation) this.cutTurn(data.turn);
      if (data.kind === "end") this.ended = true;
    };
  }

  enqueue({ id, turn, buffer }) {
    if (this.queued.length === PLAYBACK_BLOCKS) {
      this.port.postMessage({ kind: "stalled", generation: this.generation });
      return;
    }
    this.queued.push({ id, turn, samples: new DataView(buffer), count: buffer.byteLength / SAMPLE_BYTES });
  }

  cut(generation) {
    if (generation <= this.generation) return;
    this.generation = generation;
    this.queued.length = 0;
    this.phase = 0;
    this.resetMeter();
    this.wasRendering = false;
    this.fillReserve();
  }

  cutTurn(turn) {
    const cutHead = this.queued[0]?.turn === turn;
    this.queued = this.queued.filter((block) => block.turn !== turn);
    this.spans = this.spans.filter((span) => span.turn !== turn);
    if (!cutHead) return;
    this.phase = 0;
    this.energy = 0;
    this.measuredFrames = 0;
    if (!this.queued.length) this.fillReserve();
  }

  fillReserve() {
    this.filling = true;
    this.waitedFrames = 0;
  }

  reserveReady(frames) {
    if (!this.filling) return true;
    if (this.queued.length < RESERVE_BLOCKS && this.waitedFrames < RESERVE_WAIT_FRAMES) {
      if (this.queued.length) this.waitedFrames += frames;
      return false;
    }
    this.filling = false;
    return true;
  }

  resetMeter() {
    this.spans = [];
    this.energy = 0;
    this.measuredFrames = 0;
  }

  read(block) {
    const index = Math.floor(this.phase / sampleRate);
    const sample = block.samples.getInt16(index * SAMPLE_BYTES, true);
    const fractional = (this.phase % sampleRate) / sampleRate;
    if (!fractional) return sample / 32768;
    const next = index + 1 < block.count
      ? block.samples.getInt16((index + 1) * SAMPLE_BYTES, true)
      : (this.queued[1]?.samples.getInt16(0, true) ?? sample);
    return (sample + (next - sample) * fractional) / 32768;
  }

  report() {
    const level = this.measuredFrames ? Math.sqrt(this.energy / this.measuredFrames) : 0;
    this.port.postMessage({ kind: "rendered", generation: this.generation, level, spans: this.spans });
    this.resetMeter();
  }

  recordSpan(span) {
    const last = this.spans.at(-1);
    if (last?.id === span.id) {
      last.endFrame = span.endFrame;
      last.complete = span.complete;
    } else this.spans.push(span);
  }

  render(block, output, frame) {
    const startFrame = currentFrame + frame;
    const phase = this.phase;
    const limit = block.count * sampleRate;
    while (frame < output.length && this.phase < limit) {
      const sample = this.read(block);
      output[frame++] = sample;
      this.energy += sample * sample;
      this.phase += PCM_RATE;
    }
    const complete = this.phase >= limit;
    this.recordSpan({ id: block.id, turn: block.turn, startFrame, endFrame: currentFrame + frame, phase, complete });
    if (complete) {
      this.queued.shift();
      this.phase = this.queued.length ? this.phase - limit : 0;
    }
    return frame;
  }

  process(_inputs, [[output]]) {
    if (this.ended) return false;
    let frame = 0;
    if (this.reserveReady(output.length)) {
      while (this.queued.length && frame < output.length) frame = this.render(this.queued[0], output, frame);
      if (!this.queued.length) this.fillReserve();
    }
    this.measuredFrames += frame;
    if (this.spans.some((span) => span.complete) || this.measuredFrames >= METER_INTERVAL) this.report();
    if (!frame && this.wasRendering) this.report();
    this.wasRendering = frame > 0;
    return true;
  }
}

registerProcessor("build-voice-capture", VoiceCapture);
registerProcessor("build-voice-playback", VoicePlayback);

// Dictation uses the same anti-alias filter as voice chat. The input is mixed
// to mono by the node. Keep the last short block when the user presses Stop.
class DictationCapture extends AudioWorkletProcessor {
  resampler = new CaptureResampler(16_000);
  block = new DataView(new ArrayBuffer(4000 * SAMPLE_BYTES));
  count = 0;
  energy = 0;
  ended = false;

  constructor() {
    super();
    this.port.onmessage = ({ data }) => {
      this.ended = true;
      if (data === "finish") {
        if (this.count) this.flush();
        this.port.postMessage(null);
      }
    };
  }

  flush() {
    const buffer = this.block.buffer.slice(0, this.count * SAMPLE_BYTES);
    const level = Math.min(1, 4 * Math.sqrt(this.energy / this.count));
    this.port.postMessage({ buffer, level }, [buffer]);
    this.count = 0;
    this.energy = 0;
  }

  write = (value) => {
    const sample = Math.max(-1, Math.min(1, value));
    this.block.setInt16(this.count * SAMPLE_BYTES, Math.round(sample * (sample < 0 ? 32768 : 32767)), true);
    this.energy += sample * sample;
    this.count++;
    if (this.count * SAMPLE_BYTES === this.block.byteLength) this.flush();
  };

  process([[mono]]) {
    if (this.ended) return false;
    if (mono) for (const sample of mono) this.resampler.append(sample, this.write);
    return true;
  }
}

registerProcessor("build-dictation", DictationCapture);
