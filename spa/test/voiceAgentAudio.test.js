import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { startVoiceAudio } from "../src/core/voiceAgent/audio.js";
import { createVoiceRecorder } from "../src/core/voiceRecorder.js";

class FakeContext extends EventTarget {
  static requested = [];
  destination = {};
  state = "suspended";
  currentTime = 1;
  audioWorklet = { addModule: vi.fn(async () => {}) };
  source = { connect: vi.fn(), disconnect: vi.fn() };
  createMediaStreamSource = vi.fn(() => this.source);
  resume = vi.fn(async () => { this.state = "running"; });
  close = vi.fn(async () => { this.state = "closed"; });

  constructor(options) {
    super();
    FakeContext.requested.push(options);
    this.sampleRate = options.sampleRate;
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

function captured({ capturedAt = 1, byte = 9 } = {}) {
  const buffer = new ArrayBuffer(1920);
  new Uint8Array(buffer)[0] = byte;
  captureNode().send({ kind: "capture", buffer, capturedAt });
  return buffer;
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

afterEach(() => {
  audio?.stop();
  vi.useRealTimers();
});

it("requests once at Start and holds capture until the voice stream is ready", async () => {
  const onCapture = vi.fn();
  start({ onCapture });
  expect(FakeContext.requested).toEqual([{ latencyHint: "interactive", sampleRate: 24_000 }]);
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

it("does not prompt or load worklets if the audio context cannot supply 24 kHz", async () => {
  class MismatchedContext extends FakeContext {
    sampleRate = 48_000;
  }
  const unsupported = start({ Context: MismatchedContext });
  await expect(unsupported.ready).rejects.toThrow("audio_unavailable");
  expect(media.getUserMedia).not.toHaveBeenCalled();
  expect(FakeNode.nodes.size).toBe(0);
});

it("keeps input live while output is queued and returns played and discarded credits in order", async () => {
  const onCapture = vi.fn();
  const onConsumed = vi.fn();
  start({ onCapture, onConsumed });
  await audio.ready;
  audio.startCapture();
  const pcm = new Uint8Array(1920);
  const ids = Array.from({ length: 11 }, (_, index) => index + 1);
  expect(ids.every((id) => audio.play(pcm, id))).toBe(true);
  expect(audio.play(pcm, 12)).toBe(false);
  captured();
  expect(onCapture).toHaveBeenCalledOnce();

  playbackNode().send({ kind: "consumed", id: 1, played: true });
  audio.cut();
  expect(playbackNode().port.postMessage).toHaveBeenLastCalledWith({ kind: "cut" });
  for (const id of ids.slice(1)) playbackNode().send({ kind: "consumed", id, played: false });
  expect(onConsumed.mock.calls).toEqual(ids.map((id) => [id, id === 1]));
  expect(audio.play(pcm, 12)).toBe(true);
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

it("drops and recycles expired input, then sends only fresh audio", async () => {
  const onCapture = vi.fn(() => true);
  const onFailure = vi.fn();
  await start({ onCapture, onFailure }).ready;
  audio.startCapture();
  const expired = captured({ capturedAt: 0.8 });
  const [message, transfer] = captureNode().port.postMessage.mock.lastCall;
  expect(message.kind).toBe("recycle");
  expect(message.buffer === expired && transfer[0] === expired).toBe(true);
  expect(onCapture).not.toHaveBeenCalled();
  captured();
  expect(onCapture).toHaveBeenCalledOnce();
  expect(onFailure).not.toHaveBeenCalled();
  expect(track.stop).not.toHaveBeenCalled();
});

it("ends after one second without a fresh capture block", async () => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  const onCapture = vi.fn(() => true);
  const onFailure = vi.fn();
  await start({ onCapture, onFailure }).ready;
  audio.startCapture();
  await vi.advanceTimersByTimeAsync(999);
  expect(onFailure).not.toHaveBeenCalled();
  captured();
  await vi.advanceTimersByTimeAsync(999);
  expect(onFailure).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(onFailure).toHaveBeenCalledExactlyOnceWith("audio_stalled");
  expect(track.stop).toHaveBeenCalledOnce();
});

it.each(["one-second-old capture", "worklet stalled", "backpressure", "track ended", "page exit"])("cleans up on %s", async (cause) => {
  const onFailure = vi.fn();
  const onCapture = vi.fn(() => false);
  await start({ onFailure, onCapture }).ready;
  audio.startCapture();
  if (cause === "one-second-old capture") captured({ capturedAt: 0 });
  if (cause === "worklet stalled") captureNode().send({ kind: "stalled" });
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
