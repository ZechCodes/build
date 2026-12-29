import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { createVoiceRecorder, isVoiceMessage, recordingMimeType } from "../src/core/voiceRecorder.js";

// Shared with bridge/src/voice_message.rs, so both sides agree.
const files = JSON.parse(readFileSync(new URL("../../fixtures/voice/recorder-files.json", import.meta.url), "utf8"));

class FakeRecorder extends EventTarget {
  static made = [];
  static isTypeSupported = (type) => type === "audio/webm;codecs=opus";
  constructor(stream, options) {
    super();
    Object.assign(this, { stream, mimeType: options?.mimeType || "", state: "inactive" });
    FakeRecorder.made.push(this);
  }
  start() { this.state = "recording"; }
  stop() {
    if (this.state === "inactive") throw new Error("already stopped");
    this.state = "inactive";
    queueMicrotask(() => {
      this.dispatchEvent(Object.assign(new Event("dataavailable"), { data: new Blob(["sound"]) }));
      this.dispatchEvent(new Event("stop"));
    });
  }
}

const fakeStream = () => {
  const track = Object.assign(new EventTarget(), { stop: vi.fn() });
  return { track, getTracks: () => [track], getAudioTracks: () => [track] };
};
const flush = () => new Promise((resolve) => setTimeout(resolve));

let stream;
let clock;
let states;
const recorderWith = (getUserMedia = async () => stream, extra = {}) => createVoiceRecorder({
  mediaDevices: { getUserMedia },
  Recorder: FakeRecorder,
  now: () => clock,
  onChange: (state) => states.push(state.phase),
  ...extra,
});

beforeEach(() => {
  FakeRecorder.made = [];
  stream = fakeStream();
  clock = 1000;
  states = [];
});
afterEach(() => vi.restoreAllMocks());

describe("telling a voice message from an ordinary file", () => {
  it.each(files.recorded)("takes $name ($mime) as spoken", (file) => {
    expect(isVoiceMessage(file)).toBe(true);
  });

  it("treats an oversized audio attachment as a file even with a recorder name", () => {
    expect(isVoiceMessage({ ...files.recorded[0], size: 5 * 1024 * 1024 + 1 })).toBe(false);
  });

  it.each(files.ordinary)("takes $name ($mime) as a file", (file) => {
    expect(isVoiceMessage(file)).toBe(false);
  });

  it.each([
    ["audio/webm;codecs=opus", "webm", "audio/webm"],
    ["audio/webm", "webm", "audio/webm"],
    ["audio/mp4", "m4a", "audio/mp4"],
    ["audio/ogg;codecs=opus", "ogg", "audio/ogg"],
  ])("knows its own recording in %s", async (format, extension, mime) => {
    class Recorder extends FakeRecorder {
      static isTypeSupported = (type) => type === format;
    }
    clock = Date.UTC(2026, 11, 22, 10, 0, 0);
    const recorder = recorderWith(undefined, { Recorder });
    await recorder.start();
    await recorder.stop();
    const { file } = recorder.state().recording;
    expect([file.name, file.type]).toEqual([`voice-message-2026-12-22-10-00-00.${extension}`, mime]);
    expect(isVoiceMessage({ name: file.name, mime: file.type })).toBe(true);
  });
});

describe("voice recorder", () => {
  it("records, then holds the audio for review and frees the microphone", async () => {
    const recorder = recorderWith();
    await recorder.start();
    expect(recorder.state().phase).toBe("recording");
    clock += 4200;
    await recorder.stop();
    const { phase, recording } = recorder.state();
    expect(phase).toBe("ready");
    expect(recording.durationMs).toBe(4200);
    expect(recording.file.type).toBe("audio/webm");
    expect(recording.file.name).toMatch(/^voice-message-.*\.webm$/);
    expect(recording.file.size).toBeGreaterThan(0);
    expect(stream.track.stop).toHaveBeenCalled();
    expect(states).toEqual(["requesting", "recording", "ready"]);
  });

  it("frees the microphone and keeps nothing when discarded mid-recording", async () => {
    const recorder = recorderWith();
    await recorder.start();
    recorder.discard();
    expect(stream.track.stop).toHaveBeenCalled();
    await flush();
    expect(recorder.state()).toMatchObject({ phase: "idle", recording: null });
  });

  it("frees a microphone granted after the request was discarded", async () => {
    let grant;
    const recorder = recorderWith(() => new Promise((resolve) => { grant = resolve; }));
    const starting = recorder.start();
    recorder.discard();
    grant(stream);
    await starting;
    expect(stream.track.stop).toHaveBeenCalled();
    expect(FakeRecorder.made).toHaveLength(0);
    expect(recorder.state().phase).toBe("idle");
  });

  it("asks for the microphone once however often start is pressed", async () => {
    const getUserMedia = vi.fn(async () => stream);
    const recorder = recorderWith(getUserMedia);
    await Promise.all([recorder.start(), recorder.start()]);
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    await recorder.stop();
  });

  it("keeps what was said when the microphone is taken away", async () => {
    const recorder = recorderWith();
    await recorder.start();
    clock += 900;
    stream.track.dispatchEvent(new Event("ended"));
    await flush();
    expect(recorder.state()).toMatchObject({ phase: "ready", interrupted: true });
    expect(stream.track.stop).toHaveBeenCalled();
  });

  it.each([
    ["NotAllowedError", /microphone access/i],
    ["NotFoundError", /no microphone/i],
    ["NotReadableError", /in use/i],
    ["Odd", /could not start/i],
  ])("explains %s and returns to idle", async (name, message) => {
    const recorder = recorderWith(async () => { throw Object.assign(new Error("x"), { name }); });
    await recorder.start();
    expect(recorder.state().phase).toBe("idle");
    expect(recorder.state().error).toMatch(message);
  });

  it("stops at the size a message can carry", async () => {
    const recorder = recorderWith(undefined, { maxBytes: 8 });
    await recorder.start();
    FakeRecorder.made[0].dispatchEvent(Object.assign(new Event("dataavailable"), { data: new Blob(["12345678"]) }));
    await flush();
    expect(recorder.state()).toMatchObject({ phase: "ready", interrupted: true });
  });

  it("releases everything on dispose", async () => {
    const recorder = recorderWith();
    await recorder.start();
    recorder.dispose();
    await flush();
    expect(stream.track.stop).toHaveBeenCalled();
    expect(states.at(-1)).toBe("recording");
  });

  it("tells each composer that shows it, until that composer leaves", async () => {
    const recorder = recorderWith();
    const heard = [];
    const leave = recorder.subscribe(({ phase }) => heard.push(phase));
    await recorder.start();
    leave();
    await recorder.stop();
    expect(heard).toEqual(["requesting", "recording"]);
    expect(recorder.state().phase).toBe("ready");
  });

  it("says so when the browser cannot record", async () => {
    const recorder = createVoiceRecorder({ mediaDevices: undefined, Recorder: undefined });
    expect(recorder.supported).toBe(false);
    await recorder.start();
    expect(recorder.state().error).toMatch(/cannot record/i);
  });

  it("picks the first format the browser supports", () => {
    expect(recordingMimeType(FakeRecorder)).toBe("audio/webm;codecs=opus");
    expect(recordingMimeType({ isTypeSupported: (type) => type === "audio/mp4" })).toBe("audio/mp4");
  });
});

describe("a recording with a time limit", () => {
  afterEach(() => vi.useRealTimers());

  it("ends by itself, keeps what was recorded and says what the limit was", async () => {
    vi.useFakeTimers();
    const recorder = recorderWith();
    await recorder.start({ maxMs: 5000 });
    expect(recorder.state()).toMatchObject({ phase: "recording", maxMs: 5000 });
    clock += 5000;
    await vi.advanceTimersByTimeAsync(5000);
    expect(recorder.state()).toMatchObject({ phase: "ready", maxMs: 5000, recording: { durationMs: 5000 } });
  });

  it("does not end a later recording", async () => {
    vi.useFakeTimers();
    const recorder = recorderWith();
    await recorder.start({ maxMs: 5000 });
    recorder.discard();
    stream = fakeStream();
    await recorder.start();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(recorder.state().phase).toBe("recording");
  });
});
