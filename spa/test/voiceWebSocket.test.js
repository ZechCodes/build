import { describe, expect, it, vi } from "vitest";
import { openVoiceWebSocket } from "../src/core/voiceAgent/wss.js";
import tools from "../../fixtures/api/voice/tools.json";
import map from "../../fixtures/api/voice/starting-map.json";
import screenFixture from "../../fixtures/api/voice/screen.json";
import { voiceWebSocketUrl } from "../src/core/voiceAgent/descriptor.js";
import { createBuildVoiceDispatch } from "../src/core/voiceAgent/buildDispatch.js";
import { createToolDispatch } from "../src/core/voiceAgent/toolDispatch.js";

const ticket = "A".repeat(43);
const streamId = "c95a77b5-fe48-4e52-820e-0e11c58acb01";
const frame = (seq, body) => ({ v: 1, stream: streamId, seq, ...body });
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const silenceDelta = btoa(String.fromCharCode(...new Uint8Array(1920)));
const outputFrame = (block) => frame(block + 1, {
  kind: "response.output_audio.delta", block, turn: 1, start: block * 960, delta: silenceDelta,
});

class Socket extends EventTarget {
  protocol = "build.voice.v1";
  extensions = "";
  readyState = 0;
  bufferedAmount = 0;
  sent = [];

  send(bytes) { this.sent.push(JSON.parse(new TextDecoder().decode(bytes))); }
  close() { this.readyState = 3; }
  open() { this.readyState = 1; this.dispatchEvent(new Event("open")); }
  receive(value) {
    this.dispatchEvent(new MessageEvent("message", {
      data: new TextEncoder().encode(JSON.stringify(value)).buffer,
    }));
  }
}

function fixture(options = {}) {
  const signal = new AbortController();
  const socket = new Socket();
  const createWebSocket = vi.fn(() => socket);
  const onAudio = vi.fn(() => true);
  const onEnd = vi.fn();
  const onCut = vi.fn();
  const ready = openVoiceWebSocket({
    url: voiceWebSocketUrl("https://bridge.example", "https://app.example"),
    issueTicket: async () => ticket, createWebSocket, signal: signal.signal, isCurrent: () => true,
    onAudio, onCut, onEnd, ...options,
  });
  void ready.catch(() => {});
  return { ready, signal, socket, createWebSocket, onAudio, onCut, onEnd };
}

async function handshake(f, first = frame(0, { kind: "session.created" })) {
  await vi.waitFor(() => expect(f.createWebSocket).toHaveBeenCalledOnce());
  f.socket.open();
  f.socket.receive(first);
  return await f.ready;
}

describe("Voice WSS", () => {
  it("dials only a distinct HTTPS authority and offers the voice protocol and ticket", async () => {
    expect(() => voiceWebSocketUrl("http://bridge.example", "https://app.example")).toThrow();
    expect(() => voiceWebSocketUrl("https://app.example:1234", "https://app.example")).toThrow();
    const f = fixture();
    await vi.waitFor(() => expect(f.createWebSocket).toHaveBeenCalledWith(
      "wss://bridge.example/v1/voice", ["build.voice.v1", `ticket.${ticket}`],
    ));
    f.signal.abort();
    await expect(f.ready).rejects.toThrow("scope_ended");
    expect(f.socket.sent).toHaveLength(0);
    expect(f.socket.readyState).toBe(3);
  });

  it.each([[4001, "taken_over"], [1000, "connection_lost"], [1006, "connection_lost"]])(
    "reports a socket closed with %i as %s", async (code, reason) => {
      const f = fixture();
      await handshake(f);
      f.socket.dispatchEvent(Object.assign(new Event("close"), { code }));
      expect(f.onEnd).toHaveBeenCalledExactlyOnceWith(reason);
    },
  );

  it("sends the starting map before anything else", async () => {
    const f = fixture({ controls: true, startingMap: map });
    const stream = await handshake(f);
    stream.setInputGate(true);
    expect(f.socket.sent.map(({ seq, kind }) => [seq, kind])).toEqual([[0, "build.context"], [1, "build.input_gate"]]);
    expect(f.socket.sent[0]).toEqual(frame(0, { kind: "build.context", ...map }));
  });

  it.each([[true, ["build.notices", "build.context", "build.input_gate"]], [false, ["build.context", "build.input_gate"]]])(
    "says that it takes notices only to a bridge that offers them: %s", async (notices, kinds) => {
      const f = fixture({ controls: true, startingMap: map, notices });
      const stream = await handshake(f);
      stream.setInputGate(true);
      expect(f.socket.sent.map(({ kind }) => kind)).toEqual(kinds);
      expect(f.socket.sent[0]).toEqual(frame(0, notices ? { kind: "build.notices" } : { kind: "build.context", ...map }));
    },
  );

  it.each([[true, [{ kind: "build.screen", screen: screenFixture }, { kind: "build.screen", screen: null }]], [false, []]])(
    "tells what is on screen only to a bridge that keeps it: %s", async (screen, bodies) => {
      const f = fixture({ controls: true, screen });
      const stream = await handshake(f);
      stream.showScreen(screenFixture);
      stream.showScreen(null);
      expect(f.socket.sent).toEqual(bodies.map((body, seq) => frame(seq, body)));
    },
  );

  it("waits for the reason while the socket is closing", async () => {
    const f = fixture();
    const stream = await handshake(f);
    f.socket.readyState = 2;
    expect(stream.sendAudio(new Uint8Array(1920))).toBe(true);
    expect(f.onEnd).not.toHaveBeenCalled();
    expect(f.socket.sent).toHaveLength(0);
    f.socket.dispatchEvent(Object.assign(new Event("close"), { code: 4001 }));
    expect(f.onEnd).toHaveBeenCalledExactlyOnceWith("taken_over");
  });

  it("fails when the bridge sends media before readiness", async () => {
    const f = fixture();
    await expect(handshake(f, frame(0, { kind: "response.output_audio.delta" }))).rejects.toThrow("protocol");
    expect(f.socket.sent).toHaveLength(0);
  });

  it("keeps input and output independent and closes on replay", async () => {
    const f = fixture();
    const stream = await handshake(f);
    const pcm = new Uint8Array(1920).fill(41);
    const output = frame(1, { kind: "response.output_audio.delta", block: 0, turn: 1, start: 0, delta: btoa(String.fromCharCode(...pcm)) });
    f.socket.receive(output);
    expect(stream.sendAudio(pcm)).toBe(true);
    expect(f.onAudio).toHaveBeenCalledWith(pcm, 0);
    expect(stream.consumed(0, true)).toBe(true);
    f.socket.receive(frame(2, { kind: "output_audio_buffer.cleared", turn: 1 }));
    expect(f.onCut).toHaveBeenCalledOnce();
    expect(f.socket.sent).toMatchObject([
      { seq: 0, kind: "input_audio_buffer.append", start: 0 },
      { seq: 1, kind: "playback.cut_ack", turn: 1, samples: 960 },
    ]);
    f.socket.receive(output);
    expect(f.onEnd).toHaveBeenCalledWith("protocol");
    expect(f.onAudio).toHaveBeenCalledOnce();
    expect(stream.sendAudio(pcm)).toBe(false);
  });

  it("drops captured audio during a 300 ms send stall and resumes at the next wire offset", async () => {
    const f = fixture();
    const stream = await handshake(f);
    const pcm = new Uint8Array(1920);
    f.socket.bufferedAmount = 13 * 1024;
    expect(stream.sendAudio(pcm)).toBe(true);
    await pause(300);
    f.socket.bufferedAmount = 0;
    expect(stream.sendAudio(pcm)).toBe(true);
    expect(f.socket.sent).toMatchObject([{ seq: 0, kind: "input_audio_buffer.append", start: 0 }]);
    expect(f.onEnd).not.toHaveBeenCalled();
    stream.close();
  });

  it("closes when physical output stays blocked", async () => {
    const f = fixture();
    const stream = await handshake(f);
    f.socket.bufferedAmount = 13 * 1024;
    expect(stream.sendAudio(new Uint8Array(1920))).toBe(true);
    await pause(1050);
    expect(stream.sendAudio(new Uint8Array(1920))).toBe(false);
    expect(f.onEnd).toHaveBeenCalledWith("slow_peer");
    expect(f.socket.sent).toHaveLength(0);
  });

  it("plays every delayed block after a 300 ms downlink pause", async () => {
    const f = fixture();
    const stream = await handshake(f);
    await pause(300);
    for (let block = 0; block < 8; block++) f.socket.receive(outputFrame(block));
    expect(f.onAudio.mock.calls.map(([, block]) => block)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    for (let block = 0; block < 8; block++) expect(stream.consumed(block, true)).toBe(true);
    f.socket.receive(frame(9, { kind: "output_audio_buffer.cleared", turn: 1 }));
    expect(f.socket.sent[0]).toMatchObject({ kind: "playback.cut_ack", turn: 1, samples: 7680 });
    expect(f.onEnd).not.toHaveBeenCalled();
    stream.close();
  });

  it("bounds playback and excludes a dropped block from the rendered prefix", async () => {
    const f = fixture();
    const stream = await handshake(f);
    for (let block = 0; block < 12; block++) f.socket.receive(outputFrame(block));
    expect(f.onAudio).toHaveBeenCalledTimes(11);
    for (let block = 0; block < 11; block++) expect(stream.consumed(block, true)).toBe(true);
    f.socket.receive(outputFrame(12));
    expect(stream.consumed(12, true)).toBe(true);
    f.socket.receive(frame(14, { kind: "output_audio_buffer.cleared", turn: 1 }));
    expect(f.socket.sent[0]).toMatchObject({ kind: "playback.cut_ack", turn: 1, samples: 10560 });
    expect(f.onEnd).not.toHaveBeenCalled();
    stream.close();
  });

  it("closes when queued playback never reports progress", async () => {
    const f = fixture();
    const stream = await handshake(f);
    f.socket.receive(outputFrame(0));
    await vi.waitFor(() => expect(f.onEnd).toHaveBeenCalledWith("slow_peer"), { timeout: 1600 });
    expect(stream.consumed(0, true)).toBe(false);
  });

  it("reports zero before any render and accepts a fresh reply after the cut", async () => {
    const f = fixture();
    const stream = await handshake(f);
    const pcm = new Uint8Array(1920).fill(42);
    const delta = btoa(String.fromCharCode(...pcm));
    f.socket.receive(frame(1, { kind: "response.output_audio.delta", block: 0, turn: 1, start: 0, delta }));
    f.socket.receive(frame(2, { kind: "output_audio_buffer.cleared", turn: 1 }));
    expect(f.socket.sent[0]).toMatchObject({ kind: "playback.cut_ack", turn: 1, samples: 0 });
    expect(stream.consumed(0, false)).toBe(true);
    f.socket.receive(frame(3, { kind: "response.output_audio.delta", block: 1, turn: 2, start: 0, delta }));
    expect(f.onAudio.mock.calls).toEqual([[pcm, 0], [pcm, 1]]);
    stream.close();
    f.socket.receive(frame(4, { kind: "response.output_audio.delta", block: 2, turn: 2, start: 960, delta }));
    expect(f.onAudio).toHaveBeenCalledTimes(2);
  });

  it("closes if a cut reply hands off any more audio", async () => {
    const f = fixture();
    await handshake(f);
    const delta = btoa(String.fromCharCode(...new Uint8Array(1920)));
    f.socket.receive(frame(1, { kind: "response.output_audio.delta", block: 0, turn: 1, start: 0, delta }));
    f.socket.receive(frame(2, { kind: "output_audio_buffer.cleared", turn: 1 }));
    f.socket.receive(frame(3, { kind: "response.output_audio.delta", block: 1, turn: 1, start: 960, delta }));
    expect(f.onAudio).toHaveBeenCalledOnce();
    expect(f.onEnd).toHaveBeenCalledWith("protocol");
  });

  it("requires the current input gate immediately before socket handoff", async () => {
    const f = fixture({ controls: true });
    const stream = await handshake(f);
    const pcm = new Uint8Array(1920);
    expect(stream.sendAudio(pcm)).toBe(true);
    expect(f.socket.sent).toHaveLength(0);
    expect(stream.setInputGate(true)).toBe(true);
    const stillCurrent = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(false);
    expect(stream.sendAudio(pcm, stillCurrent)).toBe(true);
    expect(f.socket.sent).toHaveLength(1);
    expect(stream.sendAudio(pcm, () => true)).toBe(true);
    expect(stream.setInputGate(false)).toBe(true);
    expect(stream.sendAudio(pcm, () => true)).toBe(true);
    expect(f.socket.sent).toMatchObject([
      { seq: 0, kind: "build.input_gate", open: true },
      { seq: 1, kind: "input_audio_buffer.append", start: 0 },
      { seq: 2, kind: "build.input_gate", open: false },
    ]);
    stream.close();
  });

  it("halts local output immediately, reports the actual prefix and skips held and late output", async () => {
    const heard = vi.fn(() => 240);
    const f = fixture({ controls: true, onCut: heard });
    const stream = await handshake(f);
    const pcm = new Uint8Array(1920).fill(42);
    const delta = btoa(String.fromCharCode(...pcm));
    f.socket.receive(frame(1, { kind: "response.output_audio.delta", block: 0, turn: 1, start: 0, delta }));
    expect(f.onAudio).toHaveBeenLastCalledWith(pcm, 0, { turn: 1, start: 0 });
    expect(stream.setHold(true)).toBe(true);
    expect(heard).toHaveBeenCalledWith(1);
    f.socket.receive(frame(2, { kind: "response.output_audio.delta", block: 1, turn: 1, start: 960, delta }));
    f.socket.receive(frame(3, { kind: "output_audio_buffer.cleared", turn: 1 }));
    f.socket.receive(frame(4, { kind: "response.output_audio.delta", block: 2, turn: 2, start: 0, delta }));
    expect(stream.setHold(false)).toBe(true);
    f.socket.receive(frame(5, { kind: "response.output_audio.delta", block: 3, turn: 2, start: 960, delta }));
    f.socket.receive(frame(6, { kind: "build.resumed", generation: 2, turn: 2 }));
    f.socket.receive(frame(7, { kind: "response.output_audio.delta", block: 4, turn: 3, start: 0, delta }));
    expect(f.onAudio.mock.calls).toEqual([[pcm, 0, { turn: 1, start: 0 }], [pcm, 4, { turn: 3, start: 0 }]]);
    expect(heard).toHaveBeenCalledOnce();
    expect(f.socket.sent).toMatchObject([
      { seq: 0, kind: "build.hold", held: true, turn: 1, samples: 240, generation: 1 },
      { seq: 1, kind: "playback.cut_ack", turn: 1, samples: 240 },
      { seq: 2, kind: "build.hold", held: false, turn: 0, samples: 0, generation: 2 },
    ]);
    stream.close();
  });

  it("releases cut worklet credits and can interrupt again on a fresh response", async () => {
    const consumed = vi.fn();
    const f = fixture({ controls: true, onCut: consumed });
    const stream = await handshake(f);
    consumed.mockImplementation(() => { expect(stream.consumed(0, false, 48)).toBe(true); return 48; });
    const delta = btoa(String.fromCharCode(...new Uint8Array(1920)));
    f.socket.receive(frame(1, { kind: "response.output_audio.delta", block: 0, turn: 1, start: 0, delta }));
    expect(stream.interrupt()).toBe(true);
    expect(stream.interrupt()).toBe(true);
    f.socket.receive(frame(2, { kind: "response.output_audio.delta", block: 1, turn: 2, start: 0, delta }));
    consumed.mockImplementation(() => { expect(stream.consumed(1, false, 16)).toBe(true); return 16; });
    expect(stream.interrupt()).toBe(true);
    expect(f.socket.sent).toMatchObject([
      { seq: 0, kind: "playback.interrupt", turn: 1, samples: 48 },
      { seq: 1, kind: "playback.interrupt", turn: 2, samples: 16 },
    ]);
    stream.close();
  });

});

describe("Voice announcements", () => {
  const delta = btoa(String.fromCharCode(...new Uint8Array(1920)));
  const output = (seq, block, turn, start = 0) =>
    frame(seq, { kind: "response.output_audio.delta", block, turn, start, delta });
  const line = (text) => ({ kind: "conversation.item.create", item: {
    type: "message", role: "user", content: [{ type: "input_text", text }],
  } });

  it("sends one line of text, and none during Hold or without bridge support", async () => {
    const f = fixture({ controls: true, announcements: true });
    const stream = await handshake(f);
    expect(stream.announce("Task 7 is finished.")).toBe(true);
    stream.setHold(true);
    expect(stream.announce("Task 8 is finished.")).toBe(false);
    expect(f.socket.sent.map(({ v, stream: id, seq, ...body }) => body)).toEqual([
      line("Task 7 is finished."), expect.objectContaining({ kind: "build.hold" }),
    ]);
    stream.close();
    expect(stream.announce("Task 9 is finished.")).toBe(false);

    const older = fixture({ controls: true });
    const oldStream = await handshake(older);
    expect(oldStream.announce("Task 7 is finished.")).toBe(false);
    expect(older.socket.sent).toHaveLength(0);
    oldStream.close();
  });

  it("cuts an announcement that is playing when the user starts to talk, but not their own reply", async () => {
    const f = fixture({ controls: true, announcements: true, onCut: () => 48 });
    const stream = await handshake(f);
    stream.announce("Task 7 is finished.");
    f.socket.receive(output(1, 0, 1));
    expect(f.onAudio).toHaveBeenCalledOnce();
    stream.setTalking(true);
    f.socket.receive(output(2, 1, 1, 960));
    expect(f.onAudio).toHaveBeenCalledOnce();
    f.socket.receive(output(3, 2, 2));
    expect(f.onAudio).toHaveBeenCalledTimes(2);
    stream.setTalking(false);
    stream.setTalking(true);
    f.socket.receive(output(4, 3, 2, 960));
    expect(f.onAudio).toHaveBeenCalledTimes(3);
    expect(f.socket.sent.slice(1)).toMatchObject([{ kind: "playback.interrupt", turn: 1, samples: 48 }]);
    stream.close();
  });

  it("cuts an announcement the moment the user starts to talk, before any more of it arrives", async () => {
    const onCut = vi.fn(() => 48);
    const f = fixture({ controls: true, announcements: true, onCut });
    const stream = await handshake(f);
    stream.announce("Task 7 is finished.");
    f.socket.receive(output(1, 0, 1));
    stream.setTalking(true);
    expect(onCut).toHaveBeenCalledExactlyOnceWith(1);
    expect(f.socket.sent.at(-1)).toMatchObject({ kind: "playback.interrupt", turn: 1, samples: 48 });
    stream.close();
  });

  it("cuts an announcement that would start while the user is talking", async () => {
    const f = fixture({ controls: true, announcements: true, onCut: () => 0 });
    const stream = await handshake(f);
    stream.announce("Task 7 is finished.");
    stream.setTalking(true);
    f.socket.receive(output(1, 0, 1));
    f.socket.receive(output(2, 1, 1, 960));
    expect(f.onAudio).not.toHaveBeenCalled();
    expect(f.socket.sent.slice(1)).toMatchObject([{ kind: "playback.interrupt", turn: 1, samples: 0 }]);
    expect(f.onEnd).not.toHaveBeenCalled();
    stream.close();
  });
});

describe("Voice tool frames", () => {
  it("tells the dispatcher which calls nobody asked for", async () => {
    const onToolCall = vi.fn(async () => ({ ok: true }));
    const f = fixture({ tools: tools.definitions, onToolCall });
    const stream = await handshake(f);
    f.socket.receive(frame(1, { ...tools.call, call_id: "one", unprompted: true }));
    f.socket.receive(frame(2, { ...tools.call, call_id: "two" }));
    expect(onToolCall.mock.calls.map(([call]) => call.unprompted)).toEqual([true, undefined]);
    f.socket.receive(frame(3, { ...tools.call, call_id: "three", unprompted: false }));
    expect(f.onEnd).toHaveBeenCalledWith("protocol");
    stream.close();
  });

  it("returns one bounded result for the matching call", async () => {
    const onToolCall = vi.fn(async () => ({ tasks: [] }));
    const f = fixture({ tools: tools.definitions, onToolCall });
    const stream = await handshake(f);
    f.socket.receive(frame(1, tools.call));
    await vi.waitFor(() => expect(f.socket.sent).toEqual([frame(0, tools.result)]));
    expect(onToolCall).toHaveBeenCalledWith({
      id: "call_1", responseId: "resp_1", name: "find_tasks", arguments: { query: "Layout" }, remainingMs: 12000,
    });
    f.socket.receive(frame(2, tools.call));
    expect(f.onEnd).toHaveBeenCalledWith("protocol");
    expect(onToolCall).toHaveBeenCalledTimes(1);
    stream.close();
  });

  it.each([
    ["cancelled", "interrupted"], ["expired", "expired"],
  ])("invalidates a pending call the bridge reports as %s before its result returns", async (reason, told) => {
    const answer = Promise.withResolvers();
    const onToolRetired = vi.fn();
    const f = fixture({ tools: tools.definitions, onToolCall: () => answer.promise, onToolRetired });
    const stream = await handshake(f);
    f.socket.receive(frame(1, tools.call));
    f.socket.receive(frame(2, { ...tools.retired, reason }));
    answer.resolve({ tasks: [] });
    await Promise.resolve();
    await Promise.resolve();
    expect(onToolRetired).toHaveBeenCalledExactlyOnceWith("call_1", told);
    expect(f.socket.sent).toEqual([]);
    stream.close();
  });

  it("never reports the end of the session as an interruption", async () => {
    const onToolRetired = vi.fn();
    const f = fixture({ tools: tools.definitions, onToolCall: () => new Promise(() => {}), onToolRetired });
    const stream = await handshake(f);
    f.socket.receive(frame(1, tools.call));
    stream.close();
    expect(onToolRetired).toHaveBeenCalledExactlyOnceWith("call_1", "cancelled");
  });

  it.each(["approve", "decline", "stop"])("preserves the final provider result when the user chooses %s after 30 seconds", async (answer) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const decision = Promise.withResolvers();
    const tasks = [{ number: 42, title: "Layout" }];
    const lookup = vi.fn(() => ({ tasks }));
    const handler = createBuildVoiceDispatch({
      policy: () => ({ check: async () => ({ choice: "ask", revision: 2 }), dispatch: async (_name, run, approval) =>
        approval === 2 ? { status: "ran", value: await run({ revision: 2 }) } : { status: "denied" } }),
      prepare: async () => ({ execute: (commit) => commit(lookup) }),
      preview: (_plan, lifetime) => lifetime.waitForUser(() => decision.promise), report: vi.fn(), revision: () => 1,
    });
    const session = new AbortController();
    const tool = createToolDispatch({ handler, signal: session.signal,
      isLive: () => !session.signal.aborted, isHeld: () => false, isRegistered: () => true });
    const f = fixture({ controls: true, tools: tools.definitions, onToolCall: tool.dispatch, onToolRetired: tool.retire });
    let stream;
    try {
      stream = await handshake(f);
      f.socket.receive(frame(1, tools.call));
      await vi.advanceTimersByTimeAsync(0);
      for (let seq = 2; seq < 17; seq++) {
        await vi.advanceTimersByTimeAsync(2_000);
        f.socket.receive(frame(seq, { kind: "heartbeat" }));
      }
      expect(lookup).not.toHaveBeenCalled();
      expect(f.socket.sent).toEqual([]);
      if (answer === "stop") {
        session.abort();
        tool.cancelAll("cancelled");
        stream.close();
      }
      decision.resolve(answer !== "decline");
      await vi.advanceTimersByTimeAsync(0);
      const output = JSON.stringify(answer === "approve" ? { tasks } : { error: "declined" });
      expect(f.socket.sent).toEqual(answer === "stop" ? [] : [frame(0, { ...tools.result,
        item: { ...tools.result.item, output },
      })]);
      expect(lookup).toHaveBeenCalledTimes(answer === "approve" ? 1 : 0);
    } finally {
      stream?.close();
      vi.useRealTimers();
    }
  });

  it("ends the turn of a call it doesn't answer, and answers the next one", async () => {
    const onToolCall = vi.fn().mockResolvedValueOnce(undefined).mockResolvedValueOnce({ tasks: [] });
    const f = fixture({ tools: tools.definitions, onToolCall, notices: true });
    const voice = await handshake(f);
    f.socket.receive(frame(1, tools.call));
    await vi.waitFor(() => expect(onToolCall).toHaveBeenCalledOnce());
    voice.endTurn("call_1");
    f.socket.receive(frame(2, tools.retired));
    f.socket.receive(frame(3, { ...tools.call, call_id: "call_2" }));
    await vi.waitFor(() => expect(f.socket.sent).toHaveLength(3));
    expect(f.socket.sent).toEqual([frame(0, { kind: "build.notices" }), frame(1, tools.end_turn),
      frame(2, { ...tools.result, item: { ...tools.result.item, call_id: "call_2" } })]);
    expect(f.onEnd).not.toHaveBeenCalled();
  });

  it("leaves a call unanswered on an earlier bridge, which would end voice on the frame that ends its turn", async () => {
    const onToolCall = vi.fn().mockResolvedValueOnce(undefined).mockResolvedValueOnce({ tasks: [] });
    const f = fixture({ tools: tools.definitions, onToolCall });
    const voice = await handshake(f);
    f.socket.receive(frame(1, tools.call));
    await vi.waitFor(() => expect(onToolCall).toHaveBeenCalledOnce());
    expect(voice.endTurn("call_1")).toBe(false);
    f.socket.receive(frame(2, { ...tools.call, call_id: "call_2" }));
    await vi.waitFor(() => expect(f.socket.sent).toHaveLength(1));
    expect(f.socket.sent[0]).toMatchObject({ seq: 0, item: { call_id: "call_2" } });
    expect(f.onEnd).not.toHaveBeenCalled();
  });

  it.each([{}, { tools: tools.definitions }])("refuses an unoffered call", async (options) => {
    const onToolCall = vi.fn();
    const f = fixture({ ...options, onToolCall });
    await handshake(f);
    f.socket.receive(frame(1, { ...tools.call, name: "set_voice_settings" }));
    expect(onToolCall).not.toHaveBeenCalled();
    expect(f.onEnd).toHaveBeenCalledWith("protocol");
  });
});

it("keeps an ordered playback burst and drops only overflow without inventing a heard prefix", async () => {
  const f = fixture({ controls: true });
  const stream = await handshake(f);
  const delta = btoa(String.fromCharCode(...new Uint8Array(1920)));
  const receive = (block) => f.socket.receive(frame(block + 1, {
    kind: "response.output_audio.delta", block, turn: 1, start: block * 960, delta,
  }));
  for (let block = 0; block < 12; block++) receive(block);
  expect(f.onAudio.mock.calls.map(([, block]) => block)).toEqual([...Array(11).keys()]);
  expect(f.onEnd).not.toHaveBeenCalled();
  expect(stream.consumed(0, true, 960)).toBe(true);
  receive(12);
  expect(f.onAudio).toHaveBeenLastCalledWith(expect.any(Uint8Array), 12, { turn: 1, start: 11_520 });
  for (let block = 1; block < 11; block++) expect(stream.consumed(block, true, 960)).toBe(true);
  expect(stream.consumed(12, true, 960)).toBe(true);
  expect(stream.interrupt()).toBe(true);
  expect(f.socket.sent).toMatchObject([{ kind: "playback.interrupt", turn: 1, samples: 10_560 }]);
  stream.close();
});

describe("Speech the model ignored", () => {
  it("reports it, and asks for an answer to the latest only", async () => {
    const onIgnored = vi.fn();
    const onSpeechResumed = vi.fn();
    const f = fixture({ controls: true, onIgnored, onSpeechResumed });
    const voice = await handshake(f);
    expect(voice.answer(1)).toBe(false);
    f.socket.receive(frame(1, { kind: "build.speech_ignored", id: 1, spoken: true }));
    f.socket.receive(frame(2, { kind: "build.speech_ignored", id: 2, spoken: false }));
    f.socket.receive(frame(3, { kind: "build.speech_resumed" }));
    expect(onIgnored.mock.calls).toEqual([[{ id: 1, spoken: true }], [{ id: 2, spoken: false }]]);
    expect(onSpeechResumed).toHaveBeenCalledOnce();
    expect(voice.answer(1)).toBe(false);
    expect(voice.answer(2)).toBe(true);
    expect(f.socket.sent).toEqual([frame(0, { kind: "build.answer", id: 2 })]);
    voice.close();
    expect(voice.answer(2)).toBe(false);
  });

  it.each([
    [{ kind: "build.speech_ignored", id: 0, spoken: true }], [{ kind: "build.speech_ignored", id: 1.5, spoken: true }],
    [{ kind: "build.speech_ignored", id: 1 }], [{ kind: "build.speech_ignored", id: 1, spoken: "yes" }],
    [{ kind: "build.speech_ignored", id: 1, spoken: true, text: "" }], [{ kind: "build.speech_resumed", id: 1 }],
  ])("ends voice on an invalid report: %o", async (body) => {
    const f = fixture({ controls: true });
    await handshake(f);
    f.socket.receive(frame(1, body));
    expect(f.onEnd).toHaveBeenCalledWith("protocol");
  });

  it("ends voice when a report repeats", async () => {
    const f = fixture({ controls: true });
    await handshake(f);
    for (const seq of [1, 2]) f.socket.receive(frame(seq, { kind: "build.speech_ignored", id: 1, spoken: true }));
    expect(f.onEnd).toHaveBeenCalledWith("protocol");
  });
});
