// What is heard as a microphone opens may be from before it did (#1939).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startVoiceAudio } from "../src/core/voiceAgent/audio.js";
import { createSpeechStart } from "../src/core/voiceAgent/speechStart.js";

const RATE = 24_000;
const BLOCK = 960;

let nodes, context, track, tracks, media, onCapture, onOpening, onHeld, onFailure, audio;

class FakeContext extends EventTarget {
  sampleRate = RATE;
  currentTime = 1;
  state = "suspended";
  destination = {};
  audioWorklet = { addModule: async () => {} };
  constructor() { super(); context = this; }
  async resume() { this.state = "running"; }
  async close() {}
  createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
}
class FakeNode extends EventTarget {
  port = { postMessage: vi.fn(), close() {}, onmessage: null };
  constructor(_context, name) { super(); nodes[name] = this; }
  connect() {}
  disconnect() {}
}

const gates = () => nodes["build-voice-capture"].port.postMessage.mock.calls
  .map(([message]) => message).filter(({ kind }) => kind === "gate");
/** A voice, as its throat makes it: a click 120 times a second that rings. */
const voice = (peak = 0.3) => new Int16Array(BLOCK).map((_, index) => {
  const since = index % (RATE / 120);
  return 32767 * peak * Math.exp(-since / 40) * Math.cos(2 * Math.PI * 600 * since / RATE);
});
const quiet = () => new Int16Array(BLOCK);
let random;
const noise = (peak) => new Int16Array(BLOCK).map(() => {
  random = (random * 48_271) % 2_147_483_647;
  return 32767 * peak * (2 * random / 2_147_483_647 - 1);
});
const typing = () => new Int16Array(BLOCK).map((_, index) => 32767 * 0.6 * Math.exp(-index / 30) * (index % 2 ? 1 : -1));
const levelOf = (samples) => Math.sqrt(samples.reduce((sum, value) => sum + (value / 32767) ** 2, 0) / samples.length);

/** A block that ends `at` seconds after the first opening. */
function hears(samples, at = 0.44) {
  context.currentTime = 1 + at;
  nodes["build-voice-capture"].port.onmessage?.({ data: {
    kind: "capture", buffer: samples.slice().buffer, capturedAt: context.currentTime,
    generation: gates().at(-1).generation, level: levelOf(samples),
  } });
}
const missed = () => onCapture.mock.calls.map(([, , recorded]) => recorded.missed);

async function reopen() {
  audio?.stop();
  audio = startVoiceAudio({
    Context: FakeContext, WorkletNode: FakeNode, documentRef: new EventTarget(), windowRef: new EventTarget(),
    mediaDevices: media, onCapture, onOpening, onHeld, onFailure,
  });
  await audio.ready;
}

beforeEach(async () => {
  random = 7;
  nodes = {};
  onCapture = vi.fn(() => true);
  onOpening = vi.fn();
  onHeld = vi.fn();
  onFailure = vi.fn();
  track = Object.assign(new EventTarget(), { stop() {}, readyState: "live" });
  tracks = [track];
  media = Object.assign(new EventTarget(), {
    getUserMedia: async () => ({ getTracks: () => tracks, getAudioTracks: () => tracks }),
  });
  await reopen();
});
afterEach(() => audio.stop());

describe("how long an opening microphone's sound is discarded", () => {
  it("is 0.4 s when the browser says nothing", () => {
    audio.setCapture(true);
    expect(gates()).toEqual([{ kind: "gate", enabled: true, generation: 1, wait: 0.4 }]);
  });

  it.each([[600, 0.7], [20, 0.4], [0, 0.4], [NaN, 0.4], [undefined, 0.4]])("for a reported delay of %s ms is %s s", (maximumLatency, wait) => {
    track.stats = { maximumLatency };
    audio.setCapture(true);
    expect(gates()[0].wait).toBeCloseTo(wait);
  });

  it.each([5000, Infinity])("is never more than 2 s, for a delay of %s ms", (maximumLatency) => {
    track.stats = { maximumLatency };
    audio.setCapture(true);
    expect(gates()[0].wait).toBe(2);
  });

  it("goes by the longest delay reported so far", () => {
    track.stats = { maximumLatency: 0, resetLatency: vi.fn() };
    audio.setCapture(true);
    track.stats.maximumLatency = 600;
    audio.setCapture(false);
    audio.setCapture(true);
    expect(gates().map(({ wait }) => wait)).toEqual([0.4, 0, 0.7]);
    expect(track.stats.resetLatency).not.toHaveBeenCalled();
  });

  it("is fixed as the microphone opens, whatever is reported or connected later", () => {
    track.stats = { maximumLatency: 0 };
    audio.setCapture(true);
    track.stats.maximumLatency = 5000;
    for (let block = 1; block <= 20; block += 1) {
      hears(voice(), 0.4 + block * 0.04);
      if (block === 10) media.dispatchEvent(new Event("devicechange"));
    }
    expect(onCapture).toHaveBeenCalledTimes(20);
    expect(missed().filter(Boolean)).toEqual([0.4]);
    expect(gates()).toHaveLength(1);
    expect(onHeld).not.toHaveBeenCalled();
    expect(onFailure).not.toHaveBeenCalled();
  });
});

describe("a microphone that the system holds, as in a phone call", () => {
  const taken = () => { track.muted = true; track.dispatchEvent(new Event("mute")); };
  const returned = () => { track.muted = false; track.dispatchEvent(new Event("unmute")); };
  const quietFrom = (at) => { for (let block = 1; block <= 5; block += 1) hears(quiet(), at + block * 0.04); };
  const cues = () => onOpening.mock.calls.flat();

  it.each([
    ["when the user opens it", () => { track.muted = true; audio.setCapture(true); }],
    ["before the wait ends", () => { audio.setCapture(true); taken(); }],
  ])("%s, starts the wait when it comes back", (_, holds) => {
    holds();
    expect(onHeld.mock.calls).toEqual([[true]]);
    quietFrom(0.4);
    expect(onCapture).not.toHaveBeenCalled();
    expect(cues()).not.toContain(false);
    returned();
    expect(onHeld.mock.calls).toEqual([[true], [false]]);
    expect(gates().at(-1)).toEqual({ kind: "gate", enabled: true, generation: 2, wait: 0.4 });
    quietFrom(1.4);
    expect(onCapture).toHaveBeenCalledTimes(5);
    expect(cues().at(-1)).toBe(false);
  });

  it("does not end voice while it is held", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      track.muted = true;
      audio.setCapture(true);
      for (let block = 1; block <= 10; block += 1) { vi.advanceTimersByTime(1000); hears(quiet(), block); }
      expect(onFailure).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it("waits for every track to come back", async () => {
    const other = Object.assign(new EventTarget(), { stop() {}, readyState: "live", muted: true });
    tracks.push(other);
    track.muted = true;
    await reopen();
    audio.setCapture(true);
    returned();
    expect(gates()).toHaveLength(1);
    other.muted = false;
    other.dispatchEvent(new Event("unmute"));
    expect(gates()).toHaveLength(2);
  });

  it("restarts nothing once sound was taken, and gives no cue while it is held", () => {
    audio.setCapture(true);
    hears(quiet(), 0.44);
    taken();
    quietFrom(0.44);
    expect(onCapture).toHaveBeenCalledTimes(6);
    expect(cues()).toEqual([true]);
    returned();
    hears(quiet(), 0.7);
    expect(cues()).toEqual([true, false]);
    expect(gates()).toHaveLength(1);
    expect(onHeld).not.toHaveBeenCalled();
  });

  it("stays closed when the user closes it meanwhile", () => {
    track.muted = true;
    audio.setCapture(true);
    audio.setCapture(false);
    returned();
    expect(gates()).toHaveLength(2);
    expect(onHeld).toHaveBeenCalledOnce();
    audio.setCapture(true);
    hears(quiet(), 2);
    expect(onCapture).toHaveBeenCalledOnce();
    audio.stop();
    taken();
    expect(onHeld).toHaveBeenCalledOnce();
  });
});

describe("telling that the microphone is on", () => {
  it("comes with sound that is sent, once its start was checked for speech", () => {
    audio.setCapture(true);
    expect(onOpening.mock.calls).toEqual([[true]]);
    for (let block = 1; block <= 4; block += 1) hears(quiet(), 0.4 + block * 0.04);
    expect(onOpening).toHaveBeenCalledOnce();
    hears(quiet(), 0.6);
    expect(onOpening.mock.calls).toEqual([[true], [false]]);
  });

  it("comes at once when the user is speaking", () => {
    audio.setCapture(true);
    hears(voice());
    expect(onOpening).toHaveBeenLastCalledWith(false);
  });

  it("waits for a block that the connection takes", () => {
    onCapture.mockReturnValue(null);
    audio.setCapture(true);
    for (let block = 1; block <= 8; block += 1) hears(voice(), 0.4 + block * 0.04);
    expect(onOpening.mock.calls).toEqual([[true]]);
    expect(onFailure).not.toHaveBeenCalled();
    onCapture.mockReturnValue(true);
    hears(quiet(), 0.76);
    expect(onOpening.mock.calls).toEqual([[true], [false]]);
  });

  it("does not come when voice can't go on", () => {
    onCapture.mockReturnValue(false);
    audio.setCapture(true);
    hears(voice());
    expect(onOpening).not.toHaveBeenCalledWith(false);
    expect(onFailure).toHaveBeenCalledWith("audio_stalled");
  });
});

describe("speech that was under way as the microphone opened", () => {
  it.each([1, 3, 5])("counts the wait as lost when it is heard in block %i, once", (first) => {
    audio.setCapture(true);
    for (let block = 1; block <= 8; block += 1) hears(block < first ? quiet() : voice(), 0.4 + block * 0.04);
    expect(missed().filter(Boolean)).toEqual([0.4]);
    expect(missed()[first - 1]).toBe(0.4);
  });

  it("counts nothing when the user starts later, which is a normal start", () => {
    audio.setCapture(true);
    for (let block = 1; block <= 9; block += 1) hears(block < 6 ? quiet() : voice(), 0.4 + block * 0.04);
    expect(missed()).toEqual(Array(9).fill(0));
  });

  it("is checked for at every opening", () => {
    for (const _ of [1, 2]) {
      audio.setCapture(true);
      hears(voice());
      audio.setCapture(false);
    }
    expect(missed()).toEqual([0.4, 0.4]);
  });

  it.each([
    ["silence", quiet], ["a loud fan", () => noise(0.4)], ["typing", typing], ["a distant television", () => voice(0.05)],
  ])("is not mistaken for %s", (_, sound) => {
    const start = createSpeechStart();
    for (let block = 0; block < 5; block += 1) {
      const samples = sound();
      expect(start.alreadySpeaking(new Uint8Array(samples.buffer), levelOf(samples), 0)).toBe(false);
    }
    expect(start.decided()).toBe(true);
  });

  it("is not mistaken for the reply that the device is playing", () => {
    const samples = voice();
    const heard = (echoLevel) => createSpeechStart().alreadySpeaking(new Uint8Array(samples.buffer), levelOf(samples), echoLevel);
    expect(heard(0)).toBe(true);
    expect(heard(0.2)).toBe(false);
  });
});
