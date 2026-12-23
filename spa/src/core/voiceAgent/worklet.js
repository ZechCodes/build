const PCM_RATE = 24_000;
const BLOCK_SAMPLES = 960;
const QUEUE_BLOCKS = 3;
const SAMPLE_BYTES = 2;

function downmix(channels, frame) {
  let sample = 0;
  for (const channel of channels) sample += channel[frame];
  return sample / channels.length;
}

class VoiceCapture extends AudioWorkletProcessor {
  active = false;
  weight = 0;
  weightedSample = 0;
  cursor = 0;
  block = null;
  free = Array.from({ length: QUEUE_BLOCKS }, () => new ArrayBuffer(BLOCK_SAMPLES * SAMPLE_BYTES));

  constructor() {
    super();
    this.port.onmessage = ({ data }) => {
      if (data.kind === "start") this.active = true;
      if (data.kind === "recycle") this.free.push(data.buffer);
    };
  }

  writeSample(sample) {
    if (!this.block) {
      const buffer = this.free.pop();
      if (!buffer) {
        this.active = false;
        this.port.postMessage({ kind: "stalled" });
        return;
      }
      this.block = new DataView(buffer);
    }
    const value = Math.max(-1, Math.min(1, sample));
    this.block.setInt16(this.cursor * SAMPLE_BYTES, Math.round(value * (value < 0 ? 32768 : 32767)), true);
    this.cursor += 1;
    if (this.cursor !== BLOCK_SAMPLES) return;
    const buffer = this.block.buffer;
    this.block = null;
    this.cursor = 0;
    this.port.postMessage({ kind: "capture", buffer, capturedAt: currentTime }, [buffer]);
  }

  // Average the source over each output sample. Integer weights preserve the
  // fractional boundary across render quanta and rates such as 44.1 kHz.
  resample(sample) {
    let remaining = PCM_RATE;
    while (remaining && this.active) {
      const weight = Math.min(remaining, sampleRate - this.weight);
      this.weight += weight;
      this.weightedSample += weight * sample;
      remaining -= weight;
      if (this.weight === sampleRate) {
        this.writeSample(this.weightedSample / sampleRate);
        this.weight = 0;
        this.weightedSample = 0;
      }
    }
  }

  process([channels]) {
    if (!this.active || !channels?.length) return true;
    for (let frame = 0; this.active && frame < channels[0].length; frame++) {
      this.resample(downmix(channels, frame));
    }
    // The node's output stays silent. Capture never routes to the speakers.
    return true;
  }
}

class VoicePlayback extends AudioWorkletProcessor {
  queued = [];
  phase = 0;

  constructor() {
    super();
    this.port.onmessage = ({ data }) => {
      if (data.kind === "play") this.enqueue(data);
      if (data.kind === "cut") this.cut();
    };
  }

  enqueue({ id, buffer }) {
    if (this.queued.length === QUEUE_BLOCKS) {
      this.port.postMessage({ kind: "stalled" });
      return;
    }
    this.queued.push({ id, samples: new DataView(buffer), count: buffer.byteLength / SAMPLE_BYTES });
  }

  release(played) {
    const { id } = this.queued.shift();
    this.port.postMessage({ kind: "consumed", id, played });
  }

  cut() {
    while (this.queued.length) this.release(false);
    this.phase = 0;
  }

  nextSample(index) {
    const [block, next] = this.queued;
    if (index + 1 < block.count) return block.samples.getInt16((index + 1) * SAMPLE_BYTES, true);
    return next ? next.samples.getInt16(0, true) : block.samples.getInt16(index * SAMPLE_BYTES, true);
  }

  renderSample() {
    const index = Math.floor(this.phase / sampleRate);
    const fraction = (this.phase % sampleRate) / sampleRate;
    const sample = this.queued[0].samples.getInt16(index * SAMPLE_BYTES, true);
    const interpolated = sample + (this.nextSample(index) - sample) * fraction;
    this.phase += PCM_RATE;
    while (this.queued.length && this.phase >= this.queued[0].count * sampleRate) {
      this.phase -= this.queued[0].count * sampleRate;
      this.release(true);
    }
    if (!this.queued.length) this.phase = 0;
    return interpolated / 32768;
  }

  process(_inputs, [[output]]) {
    for (let frame = 0; this.queued.length && frame < output.length; frame++) {
      output[frame] = this.renderSample();
    }
    return true;
  }
}

registerProcessor("build-voice-capture", VoiceCapture);
registerProcessor("build-voice-playback", VoicePlayback);
