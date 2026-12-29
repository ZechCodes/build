import map from "../../fixtures/api/voice/starting-map.json";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDesktopHttpEndpoint } from "../src/core/httpDesktopEndpoint.js";
import services from "../../fixtures/api/voice/services.json";
import voiceTools from "../../fixtures/api/voice/tools.json";

const streamId = "c95a77b5-fe48-4e52-820e-0e11c58acb01";
const handle = "0b7d3c1e-6b0a-4c53-9a77-1f3f6f4c2a10";
const silence = btoa(String.fromCharCode(...new Uint8Array(1920)));
const ok = (value) => ({ ok: true, value });
const refused = (code, extra) => ({ ok: false, error: { code, message: `Bridge HTTP ${code}`, ...extra } });
const opening = ({ capabilities = [], transport = { voice_websocket: { version: 1, protocol: "build.voice.v1" } }, controls } = {}) => ({
  session_id: "session", opening_generation: "generation", transport,
  greeting: { bridge_epoch: "epoch", capabilities: ["voice.duplex.v1", ...capabilities],
    voice: { adapter: "edgeinstant", model: "EdgeIn-Omni-2B-INT8", ...(controls && { controls }) } },
});
const oldBridge = () => ({ session_id: "session", opening_generation: "generation", transport: {},
  greeting: { bridge_epoch: "epoch", capabilities: [] } });

/** The preload as a page sees it, with main's side played by the test. */
function nativeApi(held) {
  const listeners = new Set();
  const answers = [];
  const quiet = () => vi.fn(async () => ok());
  const api = {
    open: vi.fn(async () => ok(held)), close: quiet(), onEvent: () => () => {},
    voiceOpen: vi.fn(() => new Promise((resolve) => { answers.push(resolve); })),
    voiceSend: quiet(), voiceConsume: quiet(), voiceClose: quiet(),
    onVoiceEvent(listener) { listeners.add(listener); return () => listeners.delete(listener); },
  };
  const id = () => api.voiceOpen.mock.lastCall[1];
  const emit = (event) => { for (const listener of listeners) listener({ voice: id(), ...event }); };
  let sequence = 0;
  return {
    api, listeners, id, emit,
    answer: (value) => answers.shift()(value),
    sent: () => JSON.parse(new TextDecoder().decode(api.voiceSend.mock.lastCall[1])),
    frame(body, seq = sequence) {
      const data = new TextEncoder().encode(JSON.stringify({ v: 1, stream: streamId, seq, ...body }));
      sequence = seq + 1;
      emit({ type: "message", sequence, data });
    },
  };
}

async function setup(held = opening()) {
  const native = nativeApi(held);
  const endpoint = createDesktopHttpEndpoint({ api: native.api, identity: { handle, deviceId: "beast" } });
  await endpoint.open("range");
  const stop = new AbortController();
  const events = { onAudio: vi.fn(() => true), onCut: vi.fn(), onEnd: vi.fn() };
  const start = (options) => {
    const ready = endpoint.openVoice(held, { deviceId: "beast", signal: stop.signal, ...events, ...options });
    void ready.catch(() => {});
    return ready;
  };
  async function talk(options) {
    const before = native.api.voiceOpen.mock.calls.length;
    const ready = start(options);
    await vi.waitFor(() => expect(native.api.voiceOpen).toHaveBeenCalledTimes(before + 1));
    native.answer(ok());
    native.frame({ kind: "session.created" }, 0);
    return ready;
  }
  return { ...native, held, endpoint, stop, start, talk, ...events };
}

beforeEach(() => vi.stubGlobal("window", undefined));
afterEach(() => vi.unstubAllGlobals());

describe("voice in the desktop app", () => {
  it.each([true, false])("uses the opt-in field only with updated preload support (supported %s)", async (nativeDebug) => {
    const offered = services.greetings.opening_with_legacy;
    const f = await setup({ session_id: "session", ...offered, opening_generation: "generation",
      greeting: { ...offered.greeting, capabilities: [...offered.greeting.capabilities, "voice.debug.v1"] } });
    f.api.voiceServiceSelection = 1;
    if (nativeDebug) f.api.voiceDebug = 1;
    const { service_id: serviceId, binding } = services.start.ticket;
    try {
      void f.start({ selection: { serviceId, binding, adapter: "edgeinstant" }, localDebug: true });
      await vi.waitFor(() => expect(f.api.voiceOpen).toHaveBeenCalledWith(handle, f.id(), {
        opening_generation: "generation", service_id: serviceId, binding, ...(nativeDebug && { local_debug: true }),
      }));
    } finally {
      f.stop.abort();
      if (f.api.voiceOpen.mock.calls.length) f.answer(refused("scope_ended"));
    }
  });

  it("starts Build speech by binding only and waits for app readiness", async () => {
    const offered = services.greetings.opening_with_legacy;
    const f = await setup({ session_id: "session", ...offered, opening_generation: "generation",
      greeting: { ...offered.greeting,
        capabilities: offered.greeting.capabilities.filter((name) => name !== "voice.service_options.v1") } });
    f.api.voiceServiceSelection = 1;
    const { service_id: serviceId, binding } = services.start.ticket;
    const ready = f.start({ selection: { serviceId, binding, adapter: "build" }, tools: voiceTools.definitions, startingMap: map });
    await vi.waitFor(() => expect(f.api.voiceOpen).toHaveBeenCalledWith(handle, f.id(), {
      opening_generation: "generation", service_id: serviceId, binding,
    }));
    f.answer(ok());
    expect(f.api.voiceSend).not.toHaveBeenCalled();
    f.frame({ kind: "session.created" });
    const voice = await ready;
    expect(voice.announce("Task 7 is finished.")).toBe(false);
    expect(voice.endTurn("call_0")).toBe(false);
    expect(f.api.voiceSend).toHaveBeenCalledOnce();
    expect(f.sent()).toMatchObject({ kind: "build.clock" });
    voice.close();
  });

  it("opens through the app with only the Opening and an attempt id", async () => {
    const f = await setup();
    expect(f.endpoint.voiceCurrent(f.held)).toBe(true);
    const session = await f.talk({ takeover: null, tools: voiceTools.definitions });
    expect(f.api.voiceOpen).toHaveBeenCalledExactlyOnceWith(handle, f.id(), { opening_generation: "generation" });
    expect(f.api.voiceConsume).toHaveBeenCalledWith(f.id(), 1);

    expect(session.sendAudio(new Uint8Array(1920))).toBe(true);
    const [voice, bytes] = f.api.voiceSend.mock.lastCall;
    expect(voice).toBe(f.id());
    expect(JSON.parse(new TextDecoder().decode(bytes))).toMatchObject({ kind: "input_audio_buffer.append", seq: 0 });

    f.frame({ kind: "response.output_audio.delta", block: 0, turn: 1, start: 0, delta: silence });
    expect(f.onAudio).toHaveBeenCalledOnce();
    expect(f.api.voiceConsume).toHaveBeenLastCalledWith(f.id(), 2);
    session.close();
    expect(f.api.voiceClose).toHaveBeenCalledExactlyOnceWith(f.id());
    expect(f.listeners.size).toBe(0);
    expect(f.api.close).not.toHaveBeenCalled();
  });

  it("carries ignored speech and the answer to it", async () => {
    const f = await setup();
    const onIgnored = vi.fn();
    const onSpeechResumed = vi.fn();
    const session = await f.talk({ onIgnored, onSpeechResumed });
    f.frame({ kind: "build.speech_ignored", id: 1, spoken: true });
    expect(onIgnored).toHaveBeenCalledExactlyOnceWith({ id: 1, spoken: true });
    expect(session.answer(1)).toBe(true);
    expect(JSON.parse(new TextDecoder().decode(f.api.voiceSend.mock.lastCall[1]))).toMatchObject({ kind: "build.answer", id: 1 });
    f.frame({ kind: "build.speech_resumed" });
    expect(onSpeechResumed).toHaveBeenCalledOnce();
  });

  it.each([["results that were too long for the model", "onResultsTooLong", "build.results_too_long"],
    ["speech that was missed", "onSpeechMissed", "build.speech_missed"]])("reports %s", async (_, callback, kind) => {
    const f = await setup();
    const report = vi.fn();
    await f.talk({ [callback]: report });
    f.frame({ kind });
    expect(report).toHaveBeenCalledOnce();
  });

  it("offers tools only to a bridge that takes them", async () => {
    const f = await setup(opening({ capabilities: ["voice.tools.v1"], controls: 2 }));
    await f.talk({ tools: voiceTools.definitions });
    expect(f.api.voiceOpen.mock.lastCall[2]).toEqual({ opening_generation: "generation", tools: voiceTools.definitions });
  });

  it.each([
    ["one that takes it", ["voice.tools.v1", "voice.context.v1"], ["build.context"]],
    ["an older one", ["voice.tools.v1"], []],
    ["one without tools", ["voice.context.v1"], []],
    ["one that sends notices", ["voice.notices.v1"], ["build.notices"]],
    ["one that measures delay", ["voice.clock.v1"], ["build.clock"]],
    ["one that is told of approvals", ["voice.approvals.v1"], ["build.approvals"]],
    ["one that takes both", ["voice.tools.v1", "voice.context.v1", "voice.notices.v1"], ["build.notices", "build.context"]],
  ])("sends the starting map, and takes notices and tells its time, only when the bridge offers it: %s", async (_name, capabilities, kinds) => {
    const f = await setup(opening({ capabilities, controls: 2 }));
    await f.talk({ tools: voiceTools.definitions, startingMap: map });
    const sent = f.api.voiceSend.mock.calls.map(([, bytes]) => JSON.parse(new TextDecoder().decode(bytes)).kind);
    expect(sent).toEqual(kinds);
  });

  it("speaks an update through the app, and passes on the mark on the calls that follow", async () => {
    const f = await setup(opening({ capabilities: ["voice.tools.v1", "voice.announcements.v1"], controls: 2 }));
    const onToolCall = vi.fn(async () => ({ error: "user_must_ask" }));
    const session = await f.talk({ tools: [{ ...voiceTools.definitions[0], name: "create_task" }], onToolCall });
    expect(session.announce("Task 7 is finished.")).toBe(true);
    expect(f.sent()).toMatchObject({ kind: "conversation.item.create", item: {
      type: "message", role: "user", content: [{ type: "input_text", text: "Task 7 is finished." }],
    } });

    const call = { kind: "response.function_call_arguments.done", response_id: "response-1", name: "create_task",
      arguments: {}, remaining_ms: 12_000 };
    f.frame({ ...call, call_id: "call-1", unprompted: true });
    expect(onToolCall.mock.lastCall[0]).toMatchObject({ id: "call-1", unprompted: true });
    await vi.waitFor(() => expect(f.sent().item).toMatchObject({ call_id: "call-1", output: '{"error":"user_must_ask"}' }));
    f.frame({ ...call, call_id: "call-2" });
    expect(onToolCall.mock.lastCall[0]).not.toHaveProperty("unprompted");
  });

  it("sends no update to a bridge that can't speak one", async () => {
    const f = await setup(opening({ controls: 2 }));
    const session = await f.talk();
    expect(session.announce("Task 7 is finished.")).toBe(false);
    expect(f.api.voiceSend).not.toHaveBeenCalled();
  });

  it("keeps frames that arrive before the app says voice is open", async () => {
    const f = await setup();
    const ready = f.start();
    await vi.waitFor(() => expect(f.api.voiceOpen).toHaveBeenCalled());
    f.frame({ kind: "session.created" });
    f.emit({ voice: "another-attempt", type: "close", code: "slow_peer" });
    expect(f.api.voiceConsume).not.toHaveBeenCalled();
    f.answer(ok());
    await ready;
    expect(f.api.voiceConsume).toHaveBeenCalledExactlyOnceWith(f.id(), 1);
  });

  it("passes the app's takeover id back once the user chooses it", async () => {
    const f = await setup();
    const takeover = "5f0c2a34-3f0e-4c7f-8a51-6a6b8f3f0a01";
    const first = f.start();
    await vi.waitFor(() => expect(f.api.voiceOpen).toHaveBeenCalled());
    f.answer(refused("takeover_available", { takeover }));
    await expect(first).rejects.toMatchObject({ code: "takeover_available", takeover });
    await f.talk({ takeover });
    expect(f.api.voiceOpen.mock.lastCall[2]).toEqual({ opening_generation: "generation", takeover });
  });

  it.each(["busy", "voice_forbidden", "authentication", "connection_lost"])("reports %s and can start again", async (code) => {
    const f = await setup();
    const first = f.start();
    await vi.waitFor(() => expect(f.api.voiceOpen).toHaveBeenCalled());
    f.answer(refused(code));
    await expect(first).rejects.toMatchObject({ code });
    expect(f.listeners.size).toBe(0);
    expect(f.endpoint.voiceCurrent(f.held)).toBe(true);
    await f.talk();
  });

  it("stops offering voice when the app says this connection no longer has it", async () => {
    const f = await setup();
    const first = f.start();
    await vi.waitFor(() => expect(f.api.voiceOpen).toHaveBeenCalled());
    f.answer(refused("voice_unavailable"));
    await expect(first).rejects.toMatchObject({ code: "voice_unavailable" });
    expect(f.endpoint.voiceCurrent(f.held)).toBe(false);
  });

  it.each(["slow_peer", "scope_ended", "connection_lost", "taken_over"])("reports why the app ended voice: %s", async (code) => {
    const f = await setup();
    await f.talk();
    f.emit({ type: "close", code });
    expect(f.onEnd).toHaveBeenCalledExactlyOnceWith(code);
    expect(f.api.voiceClose).not.toHaveBeenCalled();
    expect(f.api.close).not.toHaveBeenCalled();
    await f.talk();
  });

  it("ends voice when a send is refused, and counts what is still queued", async () => {
    const f = await setup();
    const session = await f.talk();
    let settle;
    f.api.voiceSend.mockImplementation(() => new Promise((resolve) => { settle = resolve; }));
    for (let block = 0; block < 6; block += 1) session.sendAudio(new Uint8Array(1920));
    // Each 40 ms block is about 2.6 KB, so three fit under the page's 10 KiB limit.
    expect(f.api.voiceSend).toHaveBeenCalledTimes(3);
    settle(refused("invalid_voice_handle"));
    await vi.waitFor(() => expect(f.onEnd).toHaveBeenCalledExactlyOnceWith("connection_lost"));
  });

  it("closes the attempt when it is stopped before voice opens", async () => {
    const f = await setup();
    const ready = f.start();
    await vi.waitFor(() => expect(f.api.voiceOpen).toHaveBeenCalled());
    f.stop.abort();
    expect(f.api.voiceClose).toHaveBeenCalledWith(f.id());
    f.answer(refused("scope_ended"));
    await expect(ready).rejects.toMatchObject({ code: "scope_ended" });
  });

  it("runs one voice session at a time and ends it with the connection", async () => {
    const f = await setup();
    await f.talk();
    await expect(f.start()).rejects.toMatchObject({ code: "busy" });
    f.endpoint.close();
    expect(f.api.voiceClose).toHaveBeenCalledWith(f.id());
    expect(f.endpoint.voiceCurrent(f.held)).toBe(false);
  });

  it("refuses another device or a replaced Opening without asking the app", async () => {
    const f = await setup();
    await expect(f.start({ deviceId: "other" })).rejects.toMatchObject({ code: "voice_unavailable" });
    await expect(f.endpoint.openVoice(opening(), { deviceId: "beast" })).rejects.toMatchObject({ code: "voice_unavailable" });
    expect(f.api.voiceOpen).not.toHaveBeenCalled();
  });
});

describe("older versions", () => {
  it.each(["voiceOpen", "voiceSend", "voiceConsume", "voiceClose", "onVoiceEvent"])("an app without %s offers no voice", async (missing) => {
    const { api } = nativeApi(opening());
    delete api[missing];
    const endpoint = createDesktopHttpEndpoint({ api, identity: { handle, deviceId: "beast" } });
    await endpoint.open("range");
    expect(endpoint.voiceCurrent).toBeUndefined();
    expect(endpoint.openVoice).toBeUndefined();
  });

  it("a bridge without voice offers none", async () => {
    const f = await setup(oldBridge());
    expect(f.endpoint.voiceCurrent(f.held)).toBe(false);
    await expect(f.start()).rejects.toMatchObject({ code: "voice_unavailable" });
    expect(f.api.voiceOpen).not.toHaveBeenCalled();
  });
});
