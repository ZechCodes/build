import { expect, it, vi } from "vitest";
import { connectVoiceSession } from "../src/core/voiceAgent/session.js";
import contract from "../../voice-service/vectors.json";

function fixture({ prepare, usesServiceV1, schema = async () => [], startingMap = async () => undefined, current = () => true, openStream, onHeard } = {}) {
  const calls = [];
  const audioReady = Promise.withResolvers();
  const audio = {
    ready: audioReady.promise, openingDelay: () => 0.4, setCapture: vi.fn((open) => calls.push(["capture", open])),
    chime: vi.fn(), play: vi.fn(() => true), cut: vi.fn(), heardPrefix: vi.fn(() => 48), stop: vi.fn(),
  };
  const stream = {
    setInputGate: vi.fn((open) => { calls.push(["gate", open]); return true; }), setHold: vi.fn(), interrupt: vi.fn(),
    sendAudio: vi.fn((_pcm, current) => current()), consumed: vi.fn(() => true), endTurn: vi.fn(), close: vi.fn(),
  };
  const audioStart = vi.fn(() => audio);
  const open = vi.fn(() => openStream?.() ?? Promise.resolve(stream));
  const abort = new AbortController();
  let send = false;
  const session = connectVoiceSession({
    authority: { current, open, prepare, usesServiceV1 },
    startAudio: audioStart, canSend: () => send, signal: abort.signal,
    schema, startingMap, onHeard, onFailure: vi.fn(), canPlay: () => true, onToolCall: vi.fn(), onToolRetired: vi.fn(),
  });
  return { audio, audioStart, audioReady, open, stream, session, calls, abort, sending: (value) => { send = value; } };
}

const vector = (name) => contract.vectors.find((item) => item.name === name);

it.each(["stop", "revoke"])("passes %s to the current stream before retiring the app session", async (reason) => {
  const { audio, audioReady, open, stream, session } = fixture();
  audioReady.resolve();
  await session.ready;
  const { isCurrent } = open.mock.lastCall[0];
  stream.close.mockImplementation(() => expect(isCurrent()).toBe(true));
  session.close(reason);
  expect(stream.close).toHaveBeenCalledExactlyOnceWith(reason);
  expect(isCurrent()).toBe(false);
  expect(audio.stop).toHaveBeenCalledOnce();
});

it.each(["setup_before_media", "bad_echo"])("keeps app capture closed during %s", async (name) => {
  const trace = vector(name);
  const setup = Promise.withResolvers();
  const schema = vi.fn(async () => [{ name: "lookup" }]);
  const startingMap = vi.fn(async () => ({ devices: [{ name: "Private" }], complete: true }));
  const { audioStart, audioReady, audio, session, stream, sending, open } = fixture({
    schema, startingMap, usesServiceV1: true, openStream: () => setup.promise,
  });
  let ready = false;
  const appReady = session.ready.then(() => { ready = true; });
  appReady.catch(() => {});
  audioReady.resolve();
  await vi.waitFor(() => expect(open).toHaveBeenCalledOnce());
  const update = trace.steps[1].event;
  expect(update).toMatchObject({ type: "session.update", features: [], tools: [] });
  expect(open.mock.calls[0][0]).toMatchObject({ tools: undefined, startingMap: undefined });
  expect(schema).not.toHaveBeenCalled();
  expect(startingMap).not.toHaveBeenCalled();
  session.capture(true);
  expect(audioStart.mock.calls[0][0].onCapture(new Uint8Array(1920), () => true)).toBeNull();
  expect(ready).toBe(false);
  expect(audio.setCapture).not.toHaveBeenCalled();
  expect(stream.setInputGate).not.toHaveBeenCalled();
  expect(stream.sendAudio).not.toHaveBeenCalled();

  if (trace.steps[2].event.type === "session.updated") {
    setup.reject(new Error("service_incompatible"));
    await expect(appReady).rejects.toThrow("service_incompatible");
    expect(audio.stop).toHaveBeenCalledOnce();
    expect(stream.setInputGate).not.toHaveBeenCalled();
    return;
  }
  setup.resolve(stream);
  await appReady;
  sending(true);
  session.capture(true);
  expect(stream.setInputGate).toHaveBeenCalledExactlyOnceWith(trace.steps[2].event.open, 0.4);
  expect(audioStart.mock.calls[0][0].onCapture(new Uint8Array(1920), () => true)).toBe(true);
  session.close();
});

it("requests audio in the gesture and loads tool definitions before the provider opens", async () => {
  const schema = vi.fn(async () => [{ name: "read" }]);
  const startingMap = async () => ({ devices: [], complete: true });
  const { audioStart, audioReady, open, session } = fixture({ schema, startingMap });
  expect(audioStart).toHaveBeenCalledOnce();
  expect(open).not.toHaveBeenCalled();
  audioReady.resolve();
  await session.ready;
  expect(open.mock.calls[0][0]).toMatchObject({ tools: [{ name: "read" }], startingMap: { devices: [], complete: true },
    onToolCall: expect.any(Function), onToolRetired: expect.any(Function) });
});

it("leaves the microphone closed if the session stops during service preparation", async () => {
  const preparation = Promise.withResolvers();
  const { audioStart, audioReady, open, session } = fixture({ prepare: () => preparation.promise });
  expect(audioStart).not.toHaveBeenCalled();
  session.close();
  audioReady.resolve();
  preparation.resolve();
  await expect(session.ready).rejects.toThrow("scope_ended");
  expect(audioStart).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();
});

it("closes capture first and rechecks controller intent at the final audio send", async () => {
  const { audioStart, audioReady, stream, session, calls, sending } = fixture();
  audioReady.resolve();
  await session.ready;
  const { onCapture } = audioStart.mock.calls[0][0];
  const current = () => true;
  expect(onCapture(new Uint8Array(), current)).toBe(null);
  expect(stream.sendAudio).not.toHaveBeenCalled();
  sending(true);
  session.capture(true);
  onCapture(new Uint8Array(), current);
  const pending = stream.sendAudio.mock.calls[0][1];
  expect(pending()).toBe(true);
  sending(false);
  session.capture(false);
  expect(pending()).toBe(false);
  expect(calls).toEqual([["gate", true], ["capture", true], ["capture", false], ["gate", false]]);
  // The bridge is told when the sound starts, not when the microphone was opened.
  expect(stream.setInputGate.mock.calls).toEqual([[true, 0.4], [false]]);
});

it("passes on whether the sound was handed over", async () => {
  const { audioStart, audioReady, stream, session, sending } = fixture();
  const { onCapture } = audioStart.mock.calls[0][0];
  sending(true);
  expect(onCapture(new Uint8Array(), () => true)).toBe(false);
  audioReady.resolve();
  await session.ready;
  for (const handedOver of [true, null, false]) {
    stream.sendAudio.mockReturnValueOnce(handedOver);
    expect(onCapture(new Uint8Array(), () => true)).toBe(handedOver);
  }
});

it("tells the bridge that the microphone is closed while the system holds it", async () => {
  const { audioStart, audioReady, stream, session } = fixture();
  const { onHeld } = audioStart.mock.calls[0][0];
  audioReady.resolve();
  await session.ready;
  onHeld(true);
  onHeld(false);
  expect(stream.setInputGate.mock.calls).toEqual([[false], [true, 0.4]]);
});

it("does not open voice if Stop wins while the tool schema is being read", async () => {
  const schema = Promise.withResolvers();
  const { abort, audio, audioReady, open, session } = fixture({ schema: () => schema.promise });
  audioReady.resolve();
  abort.abort();
  session.close();
  schema.resolve([]);
  await expect(session.ready).rejects.toThrow();
  expect(open).not.toHaveBeenCalled();
  expect(audio.stop).toHaveBeenCalledOnce();
});

it("does not request a microphone without current provider authority", () => {
  expect(() => fixture({ current: () => false })).toThrow("scope_ended");
});

it("releases a late stream after authority ends during admission", async () => {
  const opened = Promise.withResolvers();
  let active = true;
  const { audioReady, session, stream, open } = fixture({
    current: () => active, openStream: () => opened.promise,
  });
  audioReady.resolve();
  await vi.waitFor(() => expect(open).toHaveBeenCalledOnce());
  active = false;
  opened.resolve(stream);
  await session.ready;
  expect(stream.close).toHaveBeenCalledOnce();
});

it("keeps input live during playback and forwards the played prefix at a cut", async () => {
  const onHeard = vi.fn();
  const { audio, audioStart, audioReady, open, session, stream, sending } = fixture({ onHeard });
  audioReady.resolve();
  await session.ready;
  sending(true);
  const incoming = open.mock.calls[0][0];
  const outgoing = audioStart.mock.calls[0][0];
  const pcm = new Uint8Array(1920);
  expect(incoming.onAudio(pcm, 3, { turn: 2, start: 0 })).toBe(true);
  expect(outgoing.onCapture(pcm, () => true)).toBe(true);
  expect(audio.play).toHaveBeenCalledWith(pcm, 3, { turn: 2, start: 0 });
  expect(incoming.onCut(2)).toBe(48);
  expect(audio.cut).toHaveBeenCalledOnce();
  expect(outgoing.onConsumed(3, false, 48)).toBe(true);
  expect(stream.consumed).toHaveBeenCalledWith(3, false, 48);
  outgoing.onBargeIn();
  expect(stream.interrupt).toHaveBeenCalledOnce();
  outgoing.onHeard();
  expect(onHeard).toHaveBeenCalledOnce();
});

it("ends a turn on the open stream, and does nothing before there is one", async () => {
  const { audioReady, stream, session } = fixture();
  session.endTurn("call_0");
  audioReady.resolve();
  await session.ready;
  session.endTurn("call_1");
  expect(stream.endTurn).toHaveBeenCalledExactlyOnceWith("call_1");
});
