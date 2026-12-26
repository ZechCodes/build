import { describe, expect, it, vi } from "vitest";
import { streamTranscription } from "../src/core/liveTranscription.js";
import { recordingTextFor } from "../src/core/recordingText.js";
import { fakeRecorder, READY, RECORDING, voiceFile } from "./voiceRecorderFake.js";

const PREVIEW = { settled: "Start.", partial: "Check", done: false };
const FINAL = { settled: "Start. Check this.", partial: "", done: true };
const chunk = new Uint8Array([1, 2, 3, 4]).buffer;
const opened = { session_id: "one" };

function setup(call) {
  const show = vi.fn();
  const capture = { start: vi.fn(), finish: async () => {}, close: vi.fn() };
  const session = streamTranscription(call, show, (send) => {
    capture.send = send;
    return capture;
  });
  session.start({});
  return { capture, show, session };
}

describe("live dictation", () => {
  it("serializes PCM, waits for a final answer and releases the capture", async () => {
    const call = vi.fn().mockResolvedValueOnce(opened).mockResolvedValueOnce(PREVIEW)
      .mockResolvedValueOnce(PREVIEW).mockResolvedValueOnce(FINAL);
    const { session, show, capture } = setup(call);
    capture.send(chunk, 0.5);
    await vi.waitFor(() => expect(show).toHaveBeenCalledWith(PREVIEW));
    expect(await session.finish()).toBe(FINAL.settled);
    expect(call.mock.calls.map(([method, params]) => [method, params])).toEqual([
      ["transcription.live_start", {}],
      ["transcription.live_append", { ...opened, sequence: 0, audio_b64: "AQIDBA==", finish: false }],
      ["transcription.live_append", { ...opened, sequence: 1, audio_b64: "", finish: true }],
      ["transcription.live_status", opened],
    ]);
    expect(capture.close).toHaveBeenCalled();
  });

  it("cancels a start that returns after discard, without uploading audio", async () => {
    const { resolve, promise } = Promise.withResolvers();
    const call = vi.fn().mockReturnValueOnce(promise).mockResolvedValue({});
    const { session, capture } = setup(call);
    capture.send(chunk, 0.1);
    session.cancel();
    resolve(opened);
    await vi.waitFor(() => expect(call).toHaveBeenCalledWith("transcription.live_cancel", opened));
    expect(call).toHaveBeenCalledTimes(2);
  });

  it("abandons a backed up connection instead of dropping a phrase", async () => {
    const call = vi.fn().mockResolvedValueOnce(opened).mockReturnValue(new Promise(() => {}));
    const { session, capture } = setup(call);
    capture.send(chunk);
    await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(2));
    for (let i = 0; i < 12; i++) capture.send(new ArrayBuffer(8000));
    expect(await session.finish()).toBe("");
    expect(call).toHaveBeenCalledWith("transcription.live_cancel", opened);
  });

  it("keeps the whole recording on failure and pins both fallback and retry to the original device", async () => {
    const recorder = fakeRecorder();
    const transcribe = vi.fn().mockRejectedValueOnce(new Error("Offline")).mockResolvedValue("Recovered.");
    const session = { start: vi.fn(), finish: async () => "", cancel: vi.fn() };
    const text = recordingTextFor(recorder, transcribe, () => session);
    const original = vi.fn();
    const choice = { live: () => true, call: original };
    text.listen(choice);
    recorder.move(RECORDING);
    expect(text.state().live).toBe(true);
    choice.call = vi.fn();
    recorder.move(READY);
    expect(text.state().phase).toBe("working");
    await vi.waitFor(() => expect(text.state().phase).toBe("failed"));
    expect(recorder.state().recording.file).toBe(voiceFile);
    await text.start(choice.call);
    for (const [file, call] of transcribe.mock.calls) expect([file, call]).toEqual([voiceFile, original]);
    expect(transcribe).toHaveBeenCalledTimes(2);
    expect(text.take()).toBe("Recovered.");
    expect(text.take()).toBe("");
  });

  it("drops the late result of a discarded dictation", async () => {
    const recorder = fakeRecorder();
    const late = Promise.withResolvers();
    const session = { start: vi.fn(), finish: () => late.promise, cancel: vi.fn() };
    const fallback = vi.fn();
    const text = recordingTextFor(recorder, fallback, () => session);
    text.listen({ live: () => true, call: vi.fn() });
    recorder.move(RECORDING);
    recorder.move(READY);
    recorder.discard();
    late.resolve("Discarded.");
    await late.promise;
    expect(session.cancel).toHaveBeenCalled();
    expect(text.state().phase).toBe("none");
    expect(text.take()).toBe("");
    expect(fallback).not.toHaveBeenCalled();
  });
});

it("does not open an audio context or a session for a batch-only device", () => {
  const recorder = fakeRecorder();
  const open = vi.fn();
  const text = recordingTextFor(recorder, vi.fn(), open);
  text.listen({ live: () => false, call: vi.fn() });
  recorder.move(RECORDING);
  expect(open).not.toHaveBeenCalled();
  expect(text.state().live).toBeFalsy();
});

it("closes a prepared capture if microphone permission is denied", () => {
  const recorder = fakeRecorder();
  const session = { cancel: vi.fn(), start: vi.fn() };
  const text = recordingTextFor(recorder, vi.fn(), () => session);
  text.listen({ live: () => true, call: vi.fn() });
  recorder.move({ phase: "requesting" });
  recorder.move({ phase: "idle", error: "Permission denied" });
  expect(session.cancel).toHaveBeenCalled();
  expect(session.start).not.toHaveBeenCalled();
  expect(text.state().live).toBeFalsy();
});

it("ends capture before giving up a stalled start, even when the RPC is still in flight", async () => {
  const { resolve, promise } = Promise.withResolvers();
  const call = vi.fn().mockReturnValueOnce(promise).mockResolvedValue({});
  const { session, capture } = setup(call);
  capture.send(chunk, 0.4);
  const done = session.finish();
  await vi.waitFor(() => expect(capture.close).toHaveBeenCalled());
  session.cancel();
  resolve(opened);
  expect(await done).toBe("");
  expect(call).toHaveBeenCalledTimes(2);
});

it("closes the context if the browser cannot load worklets", async () => {
  const close = vi.fn(async () => {});
  vi.stubGlobal("AudioWorkletNode", class {});
  vi.stubGlobal("AudioContext", class {
    resume = async () => {};
    close = close;
    removeEventListener() {}
  });
  try {
    expect(streamTranscription(vi.fn(), vi.fn())).toBeNull();
    await vi.waitFor(() => expect(close).toHaveBeenCalled());
  } finally {
    vi.unstubAllGlobals();
  }
});

it("keeps the settled phrase if the whole-file fallback hears its wording differently", async () => {
  const recorder = fakeRecorder();
  const call = vi.fn();
  const transcribe = vi.fn().mockResolvedValueOnce("Changed. Last part.").mockResolvedValueOnce("Last part.");
  const text = recordingTextFor(recorder, transcribe, (_call, show) => ({
    start: () => show({ ...PREVIEW, settled_samples: 32_000 }),
    finish: async () => "",
  }));
  text.listen({ live: () => true, call });
  recorder.move(RECORDING);
  recorder.move(READY);
  await vi.waitFor(() => expect(text.state().phase).toBe("done"));
  expect(text.take()).toBe("Start. Last part.");
  expect(transcribe).toHaveBeenCalledTimes(2);
  expect(transcribe.mock.calls[1][3]).toBe(32_000);
});

it("falls back if the audio clock stopped while MediaRecorder kept recording", async () => {
  const call = vi.fn().mockResolvedValueOnce(opened).mockResolvedValueOnce(PREVIEW).mockResolvedValue(FINAL);
  const { capture, session } = setup(call);
  capture.send(new ArrayBuffer(8000));
  expect(await session.finish(4000)).toBe("");
  expect(call).toHaveBeenCalledWith("transcription.live_cancel", opened);
});

it("never accepts composer phase or live flags from a device reply", async () => {
  const recorder = fakeRecorder();
  const text = recordingTextFor(recorder, vi.fn(), (_call, show) => ({
    start: () => show({ ...PREVIEW, phase: "done", live: false }),
    cancel: vi.fn(),
  }));
  text.listen({ live: () => true, call: vi.fn() });
  recorder.move(RECORDING);
  expect(text.state()).toMatchObject({ live: true, phase: "none", partial: "Check" });
  recorder.discard();
});
