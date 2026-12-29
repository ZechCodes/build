import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startVoiceAudio } from "../src/core/voiceAgent/audio.js";
import { createPlaybackClock } from "../src/core/voiceAgent/audioClock.js";
import { createVoiceRecorder } from "../src/core/voiceRecorder.js";

class FakeContext extends EventTarget {
  static requested = [];
  static instance;
  destination = {};
  state = "suspended";
  currentTime = 1;
  audioWorklet = { addModule: vi.fn(async () => {}) };
  createMediaStreamSource = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }));
  resume = vi.fn(async () => { this.state = "running"; });
  close = vi.fn(async () => { this.state = "closed"; });

  constructor(options) {
    super();
    FakeContext.requested.push(options);
    FakeContext.instance = this;
    this.sampleRate = 24_000;
  }
}

class FakeNode extends EventTarget {
  static nodes = new Map();
  port = { postMessage: vi.fn(), close: vi.fn(), onmessage: null };
  connect = vi.fn();
  disconnect = vi.fn();

  constructor(_context, name) {
    super();
    FakeNode.nodes.set(name, this);
  }

  send(data) { this.port.onmessage?.({ data }); }
}

let media, track, stream, documentRef, windowRef, audio;

function start(options = {}) {
  return audio = startVoiceAudio({
    Context: FakeContext, WorkletNode: FakeNode, mediaDevices: media, documentRef, windowRef, ...options,
  });
}

const captureNode = () => FakeNode.nodes.get("build-voice-capture");
const playbackNode = () => FakeNode.nodes.get("build-voice-playback");

function captured({ capturedAt = 1, byte = 9, generation = 1, level = 0.1 } = {}) {
  const buffer = new ArrayBuffer(1920);
  new Uint8Array(buffer)[0] = byte;
  captureNode().send({ kind: "capture", buffer, capturedAt, generation, level });
  return buffer;
}

function gateCrossings() {
  const positions = ["closed", "reopened", "stopped", "restarted"];
  return positions.flatMap((muted) => positions.map((oldPress) => ({ muted, oldPress })));
}

beforeEach(() => {
  FakeContext.requested = [];
  FakeNode.nodes.clear();
  track = Object.assign(new EventTarget(), { stop: vi.fn(), readyState: "live" });
  stream = { getTracks: () => [track], getAudioTracks: () => [track] };
  media = { getUserMedia: vi.fn(async () => stream) };
  documentRef = Object.assign(new EventTarget(), { hidden: false });
  windowRef = new EventTarget();
});

afterEach(() => audio?.stop());

it("requests once at Start and holds capture until the voice stream is ready", async () => {
  const onCapture = vi.fn();
  start({ onCapture });
  expect(FakeContext.requested).toEqual([{ latencyHint: "interactive" }]);
  expect(media.getUserMedia).toHaveBeenCalledOnce();
  await audio.ready;
  expect(captureNode().port.postMessage).not.toHaveBeenCalled();
  captured();
  expect(onCapture).not.toHaveBeenCalled();

  audio.startCapture();
  const workletBuffer = captured();
  expect(onCapture).toHaveBeenCalledOnce();
  expect(captureNode().port.postMessage).toHaveBeenLastCalledWith({ kind: "recycle", buffer: workletBuffer }, [workletBuffer]);
  new Uint8Array(workletBuffer)[0] = 253;
  expect(onCapture.mock.calls[0][0][0]).toBe(9);
});

it.each([44_100, 48_000])("opens the native %i Hz audio context", async (sampleRate) => {
  class NativeContext extends FakeContext {
    constructor(options) { super(options); this.sampleRate = sampleRate; }
  }
  await expect(start({ Context: NativeContext }).ready).resolves.toBeUndefined();
  expect(media.getUserMedia).toHaveBeenCalledOnce();
  expect(FakeNode.nodes.size).toBe(2);
});

it("closes the renderer capture gate synchronously and ignores worklet messages from earlier presses", async () => {
  const onCapture = vi.fn();
  const onMicLevel = vi.fn();
  const onFailure = vi.fn();
  await start({ onCapture, onMicLevel, onFailure }).ready;
  audio.setCapture(true);
  captured();
  expect(onCapture).toHaveBeenCalledOnce();
  expect(onMicLevel).toHaveBeenLastCalledWith(0.1);
  const current = onCapture.mock.calls[0][1];
  expect(current()).toBe(true);

  audio.setCapture(false);
  expect(current()).toBe(false);
  expect(onMicLevel).toHaveBeenLastCalledWith(0);
  const workletBuffer = captured();
  expect(captureNode().port.postMessage).toHaveBeenLastCalledWith({ kind: "recycle", buffer: workletBuffer }, [workletBuffer]);
  audio.setCapture(true);
  captured({ generation: 1, capturedAt: 0 });
  expect(onFailure).not.toHaveBeenCalled();
  expect(onCapture).toHaveBeenCalledOnce();
  expect(current()).toBe(false);
  captured({ generation: 3 });
  expect(onCapture).toHaveBeenCalledTimes(2);
});

it.each(gateCrossings())("drops muted audio at $muted and old-press audio at $oldPress", async ({ muted, oldPress }) => {
  const sent = [];
  const onCapture = (pcm, current) => { if (current()) sent.push(pcm[0]); return true; };
  await start({ onCapture }).ready;
  audio.setCapture(true);
  captured({ byte: 11 });
  const firstNode = captureNode();
  audio.setCapture(false);
  function deliver(phase) {
    if (muted === phase) sendMarker(firstNode, 2, 72);
    if (oldPress === phase) sendMarker(firstNode, 1, 73);
  }
  deliver("closed");
  audio.setCapture(true);
  deliver("reopened");
  captured({ byte: 12, generation: 3 });
  audio.stop();
  deliver("stopped");
  await start({ onCapture }).ready;
  audio.setCapture(true);
  deliver("restarted");
  captured({ byte: 13 });
  expect(sent).toEqual([11, 12, 13]);
});

function sendMarker(node, generation, marker) {
  const bytes = new Uint8Array(1920);
  bytes.fill(marker);
  node.send({ kind: "capture", buffer: bytes.buffer, capturedAt: 1, generation, level: 0.1 });
}

it("keeps one microphone source and silences its track whenever capture is closed", async () => {
  track.enabled = true;
  await start().ready;
  const { createMediaStreamSource } = FakeContext.instance;
  expect(createMediaStreamSource).toHaveBeenCalledExactlyOnceWith(stream);
  const [{ value: source }] = createMediaStreamSource.mock.results;
  expect(source.connect).toHaveBeenCalledExactlyOnceWith(captureNode());
  expect(track.enabled).toBe(false);

  for (let i = 0; i < 3; i++) {
    audio.setCapture(true);
    expect(track.enabled).toBe(true);
    audio.setCapture(false);
    expect(track.enabled).toBe(false);
  }
  expect(createMediaStreamSource).toHaveBeenCalledOnce();
  expect(source.disconnect).not.toHaveBeenCalled();
  audio.stop();
  expect(source.disconnect).toHaveBeenCalledOnce();
  expect(track.stop).toHaveBeenCalledOnce();
});

it("releases the microphone when it cannot be connected", async () => {
  class RefusingContext extends FakeContext {
    createMediaStreamSource = () => { throw new Error("refused"); };
  }
  await expect(start({ Context: RefusingContext }).ready).rejects.toThrow("audio_unavailable");
  expect(track.stop).toHaveBeenCalledOnce();
});

it("goes quiet at once on Stop, and closes the context after its worklets have ended", async () => {
  vi.useFakeTimers();
  try {
    await start().ready;
    const { instance } = FakeContext;
    audio.stop();
    expect(track.stop).toHaveBeenCalledOnce();
    for (const node of [captureNode(), playbackNode()]) {
      expect(node.port.postMessage).toHaveBeenLastCalledWith({ kind: "end" });
      expect(node.disconnect).toHaveBeenCalledOnce();
    }
    expect(instance.close).not.toHaveBeenCalled();
    vi.advanceTimersByTime(100);
    expect(instance.close).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it("closes the context at once when Stop comes before the worklets exist", async () => {
  media.getUserMedia = vi.fn(() => new Promise(() => {}));
  const { ready } = start();
  audio.stop();
  await expect(ready).rejects.toThrow("audio_stopped");
  expect(FakeContext.instance.close).toHaveBeenCalledOnce();
});

it("stops phone audio when hidden and fences old worklet output", async () => {
  const onCapture = vi.fn();
  const onFailure = vi.fn();
  await start({ onCapture, onFailure, stopWhenHidden: () => true }).ready;
  audio.setCapture(true);
  documentRef.hidden = true;
  documentRef.dispatchEvent(new Event("visibilitychange"));
  captured();
  expect(onCapture).not.toHaveBeenCalled();
  expect(track.stop).toHaveBeenCalledOnce();
  expect(onFailure).toHaveBeenCalledWith("audio_interrupted");
});

it("bounds a partially rendered block by the hardware position and freezes this prefix on cut", async () => {
  let hardwareTime = 0.99;
  const onPlaybackLevel = vi.fn();
  const onConsumed = vi.fn();
  await start({ onPlaybackLevel, onConsumed }).ready;
  const context = FakeContext.instance;
  context.getOutputTimestamp = () => ({ contextTime: hardwareTime, performanceTime: performance.now() });
  const pcm = new Uint8Array(1920).fill(40);
  expect(audio.play(pcm, 0)).toBe(true);
  playbackNode().send({ kind: "rendered", generation: 0, level: 0.08, spans: [
    { id: 0, startFrame: 23_520, endFrame: 24_000, phase: 0, complete: false },
  ] });
  expect(audio.playedSamples(0)).toBe(240);
  expect(onPlaybackLevel).toHaveBeenLastCalledWith(0.08);
  audio.cut();
  expect(onPlaybackLevel).toHaveBeenLastCalledWith(0);
  playbackNode().send({ kind: "rendered", generation: 0, level: 0.3, spans: [
    { id: 0, startFrame: 23_520, endFrame: 24_480, phase: 0, complete: true },
  ] });
  hardwareTime = 1.02;
  expect(audio.playedSamples(0)).toBe(240);
  expect(onConsumed).toHaveBeenCalledWith(0, false, 240);
  expect(onPlaybackLevel).toHaveBeenLastCalledWith(0);
});

it("cuts once per audible response only after sustained voice exceeds the echo reference", async () => {
  const onBargeIn = vi.fn();
  await start({ onBargeIn }).ready;
  audio.setCapture(true);
  const pcm = new Uint8Array(1920).fill(40);
  audio.play(pcm, 0);
  playbackNode().send({ kind: "rendered", generation: 0, level: 0.1, spans: [] });
  captured({ level: 0.025 });
  captured({ level: 0.025 });
  expect(onBargeIn).not.toHaveBeenCalled();
  captured({ level: 0.22 });
  expect(onBargeIn).not.toHaveBeenCalled();
  captured({ level: 0.24 });
  captured({ level: 0.30 });
  expect(onBargeIn).toHaveBeenCalledOnce();
  audio.setCapture(false);
  captured({ level: 1 });
  expect(onBargeIn).toHaveBeenCalledOnce();
});

it("keeps input live while output is queued and returns played and discarded credits in order", async () => {
  const onCapture = vi.fn();
  const onConsumed = vi.fn();
  start({ onCapture, onConsumed });
  await audio.ready;
  audio.startCapture();
  const pcm = new Uint8Array(1920);
  const queued = Array.from({ length: 11 }, (_, index) => index + 1);
  for (const id of queued) expect(audio.play(pcm, id)).toBe(true);
  expect(audio.play(pcm, 12)).toBe(false);
  captured();
  expect(onCapture).toHaveBeenCalledOnce();

  FakeContext.instance.getOutputTimestamp = () => ({ contextTime: 1, performanceTime: performance.now() });
  playbackNode().send({ kind: "rendered", generation: 0, level: 0, spans: [
    { id: 1, startFrame: 23_040, endFrame: 24_000, phase: 0, complete: true },
  ] });
  audio.cut();
  expect(playbackNode().port.postMessage).toHaveBeenLastCalledWith({ kind: "cut", generation: 1 });
  expect(onConsumed.mock.calls).toEqual([[1, true, 960], ...queued.slice(1).map((id) => [id, false, 0])]);
  expect(audio.play(pcm, 12)).toBe(true);
});

it("stops the hardware-clock prefix at a missing block even if later audio reached the device", async () => {
  await start().ready;
  const pcm = new Uint8Array(1920);
  audio.play(pcm, 0, { turn: 1, start: 0 });
  audio.play(pcm, 2, { turn: 1, start: 1920 });
  FakeContext.instance.getOutputTimestamp = () => ({ contextTime: 1, performanceTime: performance.now() });
  playbackNode().send({ kind: "rendered", generation: 0, level: 0, spans: [
    { id: 0, startFrame: 20_160, endFrame: 21_120, phase: 0, complete: true },
    { id: 2, startFrame: 21_120, endFrame: 22_080, phase: 0, complete: true },
  ] });
  audio.cut();
  expect(audio.playedSamples(2)).toBe(960);
  expect(audio.heardPrefix(1)).toBe(960);
});

it("cuts only the named Build turn and keeps later worklet credits and render spans", async () => {
  const onConsumed = vi.fn();
  await start({ targetedCuts: true, onConsumed }).ready;
  const pcm = new Uint8Array(1920);
  expect(audio.play(pcm, 0, { turn: 1, start: 0 })).toBe(true);
  expect(audio.play(pcm, 1, { turn: 2, start: 0 })).toBe(true);
  audio.cut(1);
  expect(playbackNode().port.postMessage).toHaveBeenLastCalledWith({ kind: "cut_turn", generation: 0, turn: 1 });
  expect(onConsumed.mock.calls).toEqual([[0, false, 0]]);
  FakeContext.instance.getOutputTimestamp = () => ({ contextTime: 1, performanceTime: performance.now() });
  playbackNode().send({ kind: "rendered", generation: 0, level: 0.08, spans: [
    { id: 0, startFrame: 20_160, endFrame: 21_120, phase: 0, complete: true },
    { id: 1, startFrame: 21_120, endFrame: 22_080, phase: 0, complete: true },
  ] });
  expect(onConsumed.mock.calls).toEqual([[0, false, 0], [1, true, 960]]);
  expect(audio.heardPrefix(1)).toBe(0);
  expect(audio.heardPrefix(2)).toBe(960);
});

it("keeps the newer turn's contiguous prefix after a late older cut and block history eviction", () => {
  const context = new FakeContext();
  context.currentTime = 2;
  context.getOutputTimestamp = () => ({ contextTime: 2, performanceTime: performance.now() });
  const clock = createPlaybackClock(context);
  clock.add(0, 960, { turn: 1, start: 0 });
  clock.render({ id: 0, startFrame: 0, endFrame: 960, phase: 0 });
  expect(clock.prefix(1)).toBe(960);
  for (let block = 0; block < 30; block += 1) {
    const id = block + 1;
    clock.add(id, 960, { turn: 2, start: block * 960 });
    clock.render({ id, startFrame: id * 960, endFrame: (id + 1) * 960, phase: 0 });
  }
  expect(clock.prefix(2)).toBe(28_800);
  clock.freeze(1);
  expect(clock.prefix(1)).toBe(960);
  expect(clock.prefix(2)).toBe(28_800);
});

it("remembers the last rendered turn if Hold immediately follows a targeted cut", async () => {
  await start({ targetedCuts: true }).ready;
  const pcm = new Uint8Array(1920);
  audio.play(pcm, 0, { turn: 1, start: 0 });
  playbackNode().send({ kind: "rendered", generation: 0, level: 0.12, spans: [
    { id: 0, startFrame: 23_040, endFrame: 23_520, phase: 0, complete: false },
  ] });
  expect(audio.renderedTurn()).toBe(1);
  audio.cut(1);
  audio.play(pcm, 1, { turn: 2, start: 0 });
  expect(audio.renderedTurn()).toBe(1);
  audio.cut();
  expect(audio.renderedTurn()).toBeNull();
});

it("stops a track granted after an abandoned request and releases the lease for the next gesture", async () => {
  const permission = Promise.withResolvers();
  media.getUserMedia.mockReturnValueOnce(permission.promise);
  const controller = new AbortController();
  const stopped = start({ signal: controller.signal });
  const rejected = expect(stopped.ready).rejects.toThrow("audio_stopped");
  controller.abort();
  await rejected;
  await expect(start().ready).resolves.toBeUndefined();
  const oldTrack = { stop: vi.fn() };
  permission.resolve({ getTracks: () => [oldTrack] });
  await Promise.resolve();
  expect(oldTrack.stop).toHaveBeenCalledOnce();
  expect(track.stop).not.toHaveBeenCalled();
});

it("declines an occupied composer microphone before prompting", async () => {
  const composer = createVoiceRecorder({ mediaDevices: media, Recorder: class {} });
  const permission = Promise.withResolvers();
  media.getUserMedia.mockReturnValueOnce(permission.promise);
  const pending = composer.start();
  try {
    await expect(start().ready).rejects.toThrow("mic_busy");
    expect(media.getUserMedia).toHaveBeenCalledOnce();
  } finally {
    composer.dispose();
    permission.resolve(stream);
    await pending;
  }
});

it("declines composer capture until the voice session releases its pending microphone", async () => {
  const composer = createVoiceRecorder({ mediaDevices: media, Recorder: class {} });
  await start().ready;
  await composer.start();
  expect(composer.state()).toMatchObject({ phase: "idle", error: expect.stringMatching(/stop the voice session/i) });
  expect(media.getUserMedia).toHaveBeenCalledOnce();
});

it("clears the lease after a denied request", async () => {
  media.getUserMedia.mockRejectedValueOnce(new DOMException("private error details", "NotAllowedError"));
  await expect(start().ready).rejects.toThrow("mic_denied");
  await expect(start().ready).resolves.toBeUndefined();
});

it("keeps an explicitly started Chromium microphone active when another tab is selected", async () => {
  const onCapture = vi.fn(() => true);
  const onFailure = vi.fn();
  await start({ onCapture, onFailure }).ready;
  audio.startCapture();
  documentRef.hidden = true;
  documentRef.dispatchEvent(new Event("visibilitychange"));
  captured();
  expect(onCapture).toHaveBeenCalledOnce();
  expect(onFailure).not.toHaveBeenCalled();
  expect(track.stop).not.toHaveBeenCalled();
});

it("drops expired capture without sending it or ending a briefly delayed session", async () => {
  const onCapture = vi.fn(() => true);
  const onFailure = vi.fn();
  await start({ onCapture, onFailure }).ready;
  audio.startCapture();
  const expired = captured({ capturedAt: 0.59 });
  expect(captureNode().port.postMessage).toHaveBeenLastCalledWith({ kind: "recycle", buffer: expired }, [expired]);
  expect(onCapture).not.toHaveBeenCalled();
  expect(onFailure).not.toHaveBeenCalled();
  expect(track.stop).not.toHaveBeenCalled();
  captured();
  expect(onCapture).toHaveBeenCalledOnce();
});

describe("while the page is busy", () => {
  let onCapture, onFailure;
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    [onCapture, onFailure] = [vi.fn(), vi.fn()];
    await start({ onCapture, onFailure }).ready;
    audio.startCapture();
  });

  /** Nothing runs for this long, neither timers nor messages. */
  function blockPage(ms) {
    const resumed = performance.now() + ms;
    vi.spyOn(performance, "now").mockReturnValue(resumed);
    FakeContext.instance.currentTime += ms / 1000;
  }

  it("keeps the sound of 400 ms, in order", () => {
    blockPage(400);
    const ends = Array.from({ length: 11 }, (_, block) => 1.0001 + block * 0.04);
    for (const capturedAt of ends) captured({ capturedAt });
    expect(onCapture.mock.calls.map(([, , { end }]) => end)).toEqual(ends);
    expect(onCapture.mock.calls[0][2].at).toBeCloseTo(performance.now() - 399.9);
  });

  it.each([600, 1500, 3000, 6000])("drops what is older than 400 ms after %i ms and goes on", (ms) => {
    captured();
    onCapture.mockClear();
    blockPage(ms);
    for (const capturedAt of [1.04, 1.12, 1 + ms / 1000 - 0.41]) captured({ capturedAt });
    expect(onCapture).not.toHaveBeenCalled();
    const end = 1 + ms / 1000 - 0.03;
    captured({ capturedAt: end });
    expect(onCapture.mock.lastCall[2].at).toBeCloseTo(performance.now() - 30);
    expect(onCapture.mock.lastCall[2].end).toBe(end);
    expect(onFailure).not.toHaveBeenCalled();
  });

  it("takes a late block for a sign that the microphone works", async () => {
    for (let ms = 0; ms < 8000; ms += 1000) {
      await vi.advanceTimersByTimeAsync(1000);
      captured({ capturedAt: 0 });
    }
    expect(onFailure).not.toHaveBeenCalled();
    expect(onCapture).not.toHaveBeenCalled();
  });

  it("sends nothing of it when the microphone was closed meanwhile", () => {
    blockPage(1500);
    audio.setCapture(false);
    for (const capturedAt of [1.04, 2.49]) captured({ capturedAt });
    audio.setCapture(true);
    captured({ capturedAt: 2.49 });
    expect(onCapture).not.toHaveBeenCalled();
    captured({ capturedAt: 2.5, generation: 3 });
    expect(onCapture).toHaveBeenCalledOnce();
  });
});

it("ends when an open microphone brings nothing for seven and a half seconds", async () => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  const onFailure = vi.fn();
  await start({ onFailure }).ready;
  audio.startCapture();
  await vi.advanceTimersByTimeAsync(7499);
  expect(onFailure).not.toHaveBeenCalled();
  audio.setCapture(false);
  await vi.advanceTimersByTimeAsync(7500);
  expect(onFailure).not.toHaveBeenCalled();
  audio.setCapture(true);
  await vi.advanceTimersByTimeAsync(7499);
  expect(onFailure).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(onFailure).toHaveBeenCalledExactlyOnceWith("mic_silent");
  expect(track.stop).toHaveBeenCalledOnce();
});

it.each([1000, 5000, 7000])("goes on when the whole audio side stood still for %i ms", async (ms) => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  const onFailure = vi.fn();
  const onCapture = vi.fn(() => true);
  await start({ onFailure, onCapture }).ready;
  audio.startCapture();
  captured();
  const before = onCapture.mock.lastCall[2].at;
  await vi.advanceTimersByTimeAsync(ms);
  captured();
  expect(onFailure).not.toHaveBeenCalled();
  // The audio clock stood still too, so only this time tells the bridge what is missing.
  expect(onCapture.mock.lastCall[2].at - before).toBeCloseTo(ms);
});

it.each(["backpressure", "track ended", "page exit"])("cleans up on %s", async (cause) => {
  const onFailure = vi.fn();
  const onCapture = vi.fn(() => false);
  await start({ onFailure, onCapture }).ready;
  audio.startCapture();
  if (cause === "backpressure") captured();
  if (cause === "track ended") track.dispatchEvent(new Event("ended"));
  if (cause === "page exit") windowRef.dispatchEvent(new Event("pagehide"));
  expect(onFailure).toHaveBeenCalledOnce();
  expect(track.stop).toHaveBeenCalledOnce();
  expect(captureNode().port.close).toHaveBeenCalledOnce();
  expect(playbackNode().port.close).toHaveBeenCalledOnce();
  captured();
  expect(onCapture).toHaveBeenCalledTimes(cause === "backpressure" ? 1 : 0);
  audio.stop();
  expect(track.stop).toHaveBeenCalledOnce();
});

it("hears the user in silence or over playback, but not playback or its fading echo", async () => {
  const onHeard = vi.fn();
  await start({ onHeard }).ready;
  audio.setCapture(true);
  captured({ level: 0.2 });
  captured({ level: 0.02 });
  captured({ level: 0.2 });
  expect(onHeard).not.toHaveBeenCalled();
  captured({ level: 0.2 });
  expect(onHeard).toHaveBeenCalledOnce();
  captured({ level: 0.02 });

  onHeard.mockClear();
  const played = (level) => playbackNode().send({ kind: "rendered", generation: 0, level, spans: [] });
  played(0.3);
  captured({ level: 0.15 });
  captured({ level: 0.15 });
  played(0);
  captured({ level: 0.12 });
  captured({ level: 0.1 });
  expect(onHeard).not.toHaveBeenCalled();
  played(0.3);
  captured({ level: 0.4 });
  captured({ level: 0.4 });
  expect(onHeard).toHaveBeenCalledOnce();

  onHeard.mockClear();
  audio.setCapture(false);
  captured({ level: 1, generation: 2 });
  captured({ level: 1, generation: 2 });
  expect(onHeard).not.toHaveBeenCalled();
});
