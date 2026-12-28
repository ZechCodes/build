import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startVoiceAudio } from "../src/core/voiceAgent/audio.js";
import { createVoiceController } from "../src/core/voiceAgent/controller.js";

const RATE = 24_000;
const NOTE_FRAMES = 0.13 * RATE;

/** How much of `pitch` is in the samples. */
function strength(samples, pitch) {
  let sine = 0, cosine = 0;
  samples.forEach((sample, index) => {
    sine += sample * Math.sin(2 * Math.PI * pitch * index / RATE);
    cosine += sample * Math.cos(2 * Math.PI * pitch * index / RATE);
  });
  return Math.hypot(sine, cosine);
}
const note = (samples) => strength(samples, 659.3) > strength(samples, 494) ? "high" : "low";

let sounds, context, nodes, audio, onCapture, onFailure, track;

class FakeContext extends EventTarget {
  sampleRate = RATE;
  currentTime = 1;
  state = "suspended";
  destination = {};
  audioWorklet = { addModule: async () => {} };
  constructor() { super(); context = this; }
  async resume() { this.state = "running"; }
  close = vi.fn(async () => { this.state = "closed"; });
  createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
  createGain() { return { gain: { setTargetAtTime: vi.fn() }, connect: vi.fn((to) => to), disconnect() {} }; }
  createBuffer(_channels, length) {
    const samples = new Float32Array(length);
    return { samples, getChannelData: () => samples };
  }
  createBufferSource() {
    const source = Object.assign(new EventTarget(), {
      connect: vi.fn((to) => to), disconnect() {}, stop: vi.fn(),
      start: () => {
        const { samples } = source.buffer;
        sounds.push({ source, samples, notes: [note(samples.slice(0, NOTE_FRAMES)), note(samples.slice(NOTE_FRAMES))] });
      },
    });
    return source;
  }
}

class FakeNode extends EventTarget {
  port = { postMessage: (data) => { if (data.kind === "gate") generation = data.generation; }, close() {}, onmessage: null };
  constructor(_context, name) { super(); nodes[name] = this; }
  connect() {}
  disconnect() {}
}

const heard = () => sounds.map(({ notes }) => notes.join("-"));
let generation;
function captured(level = 0.01) {
  nodes["build-voice-capture"].port.onmessage?.({ data: {
    kind: "capture", buffer: new ArrayBuffer(1920), capturedAt: 1, generation, level,
  } });
}
/** Enough sound to check that nobody was speaking as the microphone opened. */
const sent = () => { for (let block = 0; block < 5; block += 1) captured(); };
const replying = (level) => nodes["build-voice-playback"].port.onmessage({ data: { kind: "rendered", generation: 0, level, spans: [] } });
function open(enabled) {
  audio.setCapture(enabled);
  audio.chime(enabled);
}

async function start(options = {}) {
  audio = startVoiceAudio({
    Context: FakeContext, WorkletNode: FakeNode, documentRef: new EventTarget(), windowRef: new EventTarget(),
    mediaDevices: { getUserMedia: async () => ({ getTracks: () => [track], getAudioTracks: () => [track] }) },
    onCapture, onFailure, ...options,
  });
  await audio.ready;
}

beforeEach(() => {
  sounds = [];
  nodes = {};
  generation = 0;
  onCapture = vi.fn(() => true);
  onFailure = vi.fn();
  track = Object.assign(new EventTarget(), { stop() {}, readyState: "live" });
});
afterEach(() => { audio?.stop(); audio = null; vi.useRealTimers(); });

describe("the sounds", () => {
  it("falls at once when the microphone goes off, and rises once its sound is sent again", async () => {
    await start();
    audio.setCapture(true);
    sent();
    expect(heard()).toEqual([]);

    open(false);
    expect(heard()).toEqual(["high-low"]);
    open(true);
    for (let block = 0; block < 4; block += 1) captured();
    expect(heard()).toEqual(["high-low"]);
    captured();
    expect(heard()).toEqual(["high-low", "low-high"]);
    captured();
    expect(heard()).toHaveLength(2);
  });

  it("is short and quiet, and ends in silence", async () => {
    await start();
    open(false);
    const [{ samples }] = sounds;
    expect(samples.length / RATE).toBeCloseTo(0.32);
    expect(Math.max(...samples.map(Math.abs))).toBeLessThan(0.2);
    expect(Math.abs(samples.at(-1))).toBeLessThan(0.001);
  });

  it("plays only the last of a quick mute and unmute", async () => {
    await start();
    open(false);
    open(true);
    sent();
    expect(heard()).toEqual(["high-low", "low-high"]);
    expect(sounds[0].source.stop).toHaveBeenCalledOnce();
    expect(sounds[1].source.stop).not.toHaveBeenCalled();
  });

  it("does not rise for a microphone that went off again before its sound was sent", async () => {
    await start();
    open(true);
    audio.setCapture(false);
    audio.setCapture(true);
    sent();
    expect(heard()).toEqual([]);
  });

  it("does not take its own sound in the microphone for the user", async () => {
    const onHeard = vi.fn(), onBargeIn = vi.fn();
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    await start({ onHeard, onBargeIn });
    open(true);
    sent();
    audio.play(new Uint8Array(1920), 1, { turn: 1 });
    replying(0.05);
    for (let i = 0; i < 4; i++) captured(0.1);
    expect(onHeard).not.toHaveBeenCalled();
    expect(onBargeIn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1000);
    for (let i = 0; i < 8; i++) captured(0.1);
    expect(onHeard).toHaveBeenCalled();
    expect(onBargeIn).toHaveBeenCalledOnce();
  });

  it("is heard to its end when voice ends with it", async () => {
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    onFailure.mockImplementation(() => audio.chime(false));
    await start();
    audio.setCapture(true);
    track.dispatchEvent(new Event("ended"));
    expect(onFailure).toHaveBeenCalledWith("mic_lost");
    expect(heard()).toEqual(["high-low"]);
    vi.advanceTimersByTime(250);
    expect(context.close).not.toHaveBeenCalled();
    vi.advanceTimersByTime(250);
    expect(context.close).toHaveBeenCalledOnce();
  });
});

describe("when they play", () => {
  async function live({ mode = "open", muted = false } = {}) {
    const ready = Promise.withResolvers();
    const chime = vi.fn();
    let attempt;
    const voice = createVoiceController({ connect: (options) => {
      attempt = options;
      return { ready: ready.promise, capture() {}, chime, close() {}, hold() {}, setTalking() {} };
    } });
    voice.configure({ enabled: true, providerDeviceId: "provider" });
    voice.setMode(mode);
    if (muted) voice.setMuted(true);
    const started = voice.start();
    ready.resolve();
    await started;
    expect(chime).not.toHaveBeenCalled();
    return { voice, chime, attempt, played: () => chime.mock.calls.flat() };
  }

  it("plays for every change of the microphone, once", async () => {
    const { voice, played } = await live();
    voice.setMuted(true);
    voice.setMuted(true);
    expect(played()).toEqual([false]);
    voice.setMuted(false);
    voice.setMuted(false);
    expect(played()).toEqual([false, true]);
  });

  it("rises for a user who was muted when voice started", async () => {
    const { voice, played } = await live({ muted: true });
    voice.setMuted(false);
    expect(played()).toEqual([true]);
  });

  it("falls when a fault turns the microphone off, and rises when the user turns it on in the next session", async () => {
    const { voice, attempt, played } = await live();
    attempt.onFailure("mic_lost");
    expect(played()).toEqual([false]);
    await voice.start();
    expect(voice.state().mic).toBe("muted");
    expect(played()).toEqual([false]);
    voice.setMuted(false);
    expect(played()).toEqual([false, true]);
  });

  it("stays quiet when a fault comes while muted, and when the user stops voice", async () => {
    const muted = await live({ muted: true });
    muted.attempt.onFailure("connection_lost");
    expect(muted.played()).toEqual([]);
    const stopped = await live();
    stopped.voice.stop();
    expect(stopped.played()).toEqual([]);
  });

  it("rises for each press of Hold to talk, and stays quiet as it is let go", async () => {
    const { voice, played } = await live({ mode: "ptt" });
    voice.press("button");
    expect(played()).toEqual([true]);
    voice.press("button");
    voice.release("button");
    expect(played()).toEqual([true]);
  });

  it.each([true, false])("falls when the user mutes in Hold to talk, with the button held: %s", async (held) => {
    const { voice, chime, played } = await live({ mode: "ptt" });
    if (held) voice.press("button");
    chime.mockClear();
    voice.setMuted(true);
    voice.setMuted(true);
    voice.press("button");
    expect(played()).toEqual([false]);
    // Nothing is heard until the next press, which has the sound for that.
    voice.setMuted(false);
    expect(played()).toEqual([false]);
    voice.press("button");
    expect(played()).toEqual([false, true]);
  });

  it("stays quiet when the user changes to Hold to talk and back", async () => {
    const { voice, played } = await live({ mode: "ptt" });
    voice.setMode("open");
    voice.setMode("ptt");
    expect(played()).toEqual([]);
  });

  it("stays quiet when a reply is held", async () => {
    const { voice, played } = await live();
    voice.setHold(true);
    voice.setHold(false);
    expect(played()).toEqual([]);
  });
});
