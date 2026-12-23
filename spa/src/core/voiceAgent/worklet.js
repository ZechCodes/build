const BLOCK_SAMPLES = 960;
const CAPTURE_BLOCKS = 3;
const PLAYBACK_BLOCKS = 11;
const SAMPLE_BYTES = 2;
const CAPTURE_STALL_SECONDS = 1;

class VoiceCapture extends AudioWorkletProcessor {
  active = false;
  cursor = 0;
  block = null;
  lastPostedAt = 0;
  free = Array.from({ length: CAPTURE_BLOCKS }, () => new ArrayBuffer(BLOCK_SAMPLES * SAMPLE_BYTES));

  constructor() {
    super();
    this.port.onmessage = ({ data }) => {
      if (data.kind === "start") {
        this.active = true;
        this.lastPostedAt = currentTime;
      }
      if (data.kind === "recycle") this.free.push(data.buffer);
    };
  }

  writeSample(sample) {
    if (!this.block) {
      const buffer = this.free.pop();
      if (!buffer) {
        // Drop the rest of this quantum and try again when a buffer returns.
        if (currentTime - this.lastPostedAt >= CAPTURE_STALL_SECONDS) {
          this.active = false;
          this.port.postMessage({ kind: "stalled" });
        }
        return false;
      }
      this.block = new DataView(buffer);
    }
    const value = Math.max(-1, Math.min(1, sample));
    this.block.setInt16(this.cursor * SAMPLE_BYTES, Math.round(value * (value < 0 ? 32768 : 32767)), true);
    this.cursor += 1;
    if (this.cursor !== BLOCK_SAMPLES) return true;
    const buffer = this.block.buffer;
    this.block = null;
    this.cursor = 0;
    this.lastPostedAt = currentTime;
    this.port.postMessage({ kind: "capture", buffer, capturedAt: currentTime }, [buffer]);
    return true;
  }

  process([[input]]) {
    if (!this.active || !input) return true;
    for (let frame = 0; frame < input.length; frame++) {
      if (!this.writeSample(input[frame])) break;
    }
    // The node's output stays silent. Capture never routes to the speakers.
    return true;
  }
}

class VoicePlayback extends AudioWorkletProcessor {
  queued = [];
  cursor = 0;

  constructor() {
    super();
    this.port.onmessage = ({ data }) => {
      if (data.kind === "play") this.enqueue(data);
      if (data.kind === "cut") this.cut();
    };
  }

  enqueue({ id, buffer }) {
    if (this.queued.length === PLAYBACK_BLOCKS) {
      this.port.postMessage({ kind: "stalled" });
      return;
    }
    this.queued.push({ id, samples: new DataView(buffer), count: buffer.byteLength / SAMPLE_BYTES });
  }

  release(played) {
    const { id } = this.queued.shift();
    this.cursor = 0;
    this.port.postMessage({ kind: "consumed", id, played });
  }

  cut() {
    while (this.queued.length) this.release(false);
  }

  process(_inputs, [[output]]) {
    for (let frame = 0; this.queued.length && frame < output.length; frame++) {
      const { samples, count } = this.queued[0];
      output[frame] = samples.getInt16(this.cursor * SAMPLE_BYTES, true) / 32768;
      this.cursor += 1;
      if (this.cursor === count) this.release(true);
    }
    return true;
  }
}

registerProcessor("build-voice-capture", VoiceCapture);
registerProcessor("build-voice-playback", VoicePlayback);
