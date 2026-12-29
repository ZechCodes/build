import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openVoiceWebSocket } from "../src/core/voiceAgent/wss.js";
import tools from "../../fixtures/api/voice/tools.json";
import map from "../../fixtures/api/voice/starting-map.json";
import contract from "../../voice-service/vectors.json";
import { voiceWebSocketUrl } from "../src/core/voiceAgent/descriptor.js";
import { createBuildVoiceDispatch } from "../src/core/voiceAgent/buildDispatch.js";
import { voiceErrorMessage } from "../src/core/voiceAgent/status.js";
import { createToolDispatch } from "../src/core/voiceAgent/toolDispatch.js";

const ticket = "A".repeat(43);
const streamId = "c95a77b5-fe48-4e52-820e-0e11c58acb01";
const frame = (seq, body) => ({ v: 1, stream: streamId, seq, ...body });
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const silenceDelta = btoa(String.fromCharCode(...new Uint8Array(1920)));
const outputFrame = (block) => frame(block + 1, {
  kind: "response.output_audio.delta", block, turn: 1, start: block * 960, delta: silenceDelta,
});
const vector = (name) => contract.vectors.find((trace) => trace.name === name);

it.each([false, true])("sends fixed debug events only after an opted-in Start (%s)", async (localDebug) => {
  const f = fixture({ localDebug, voiceMode: "ptt", tools: tools.definitions,
    onToolCall: (call) => {
      call.onPermission("asked");
      call.onPermission("private prompt text");
      call.onPermission("declined");
      return { error: "declined" };
    },
  });
  const stream = await handshake(f);
  f.socket.receive(frame(1, { kind: "response.function_call_arguments.done", response_id: "response-a",
    call_id: "call-a", name: "find_tasks", arguments: {}, remaining_ms: 12000 }));
  await vi.waitFor(() => expect(f.socket.sent.some(({ kind }) => kind === "conversation.item.create")).toBe(true));
  const debug = f.socket.sent.filter(({ kind }) => kind.startsWith("build.debug."));
  if (localDebug) {
    expect(debug).toMatchObject([
      { kind: "build.debug.client", version: expect.any(String), mode: "ptt" },
      { kind: "build.debug.permission", call_id: "call-a", decision: "asked" },
      { kind: "build.debug.permission", call_id: "call-a", decision: "declined" },
    ]);
  } else expect(debug).toEqual([]);
  stream.close();
});

const waitingLists = (f) => f.socket.sent.filter(({ kind }) => kind === "build.approvals").map(({ waiting }) => waiting);

describe("which calls wait for the user on the screen", () => {
  /** Two calls, each of which the test asks about and answers when it likes. */
  async function twoCalls(options) {
    const calls = {};
    const f = fixture({ tools: tools.definitions, ...options,
      onToolCall: (call) => new Promise((answer) => { calls[call.id] = { ask: call.onPermission, answer }; }) });
    const stream = await handshake(f);
    ["call-a", "call-b"].forEach((id, index) => f.socket.receive(frame(index + 1, { kind: "response.function_call_arguments.done",
      response_id: "response-a", call_id: id, name: "find_tasks", arguments: {}, remaining_ms: 12000 })));
    return { f, stream, a: calls["call-a"], b: calls["call-b"] };
  }

  it("tells a bridge that takes it at the start and at every change, without how it was answered", async () => {
    const { f, stream, a, b } = await twoCalls({ approvals: true });
    expect(waitingLists(f)).toEqual([[]]);
    a.ask("asked");
    b.ask("asked");
    a.ask("approved");
    b.ask("declined");
    expect(waitingLists(f)).toEqual([[], ["call-a"], ["call-a", "call-b"], ["call-b"], []]);
    for (const { kind, ...told } of f.socket.sent) {
      if (kind === "build.approvals") expect(Object.keys(told).sort()).toEqual(["seq", "stream", "v", "waiting"]);
    }
    stream.close();
  });

  it("says that a call has stopped waiting before the call is answered", async () => {
    const { f, stream, a } = await twoCalls({ approvals: true });
    a.ask("asked");
    a.ask("approved");
    a.answer({ status: "sent" });
    await vi.waitFor(() => expect(f.socket.sent.slice(-3)).toMatchObject([
      { kind: "build.approvals", waiting: ["call-a"] }, { kind: "build.approvals", waiting: [] },
      { kind: "conversation.item.create", item: { call_id: "call-a" } }]));
    stream.close();
  });

  it("no longer names a call that was withdrawn, once its question has closed", async () => {
    const { f, stream, a, b } = await twoCalls({ approvals: true });
    a.ask("asked");
    f.socket.receive(frame(3, { kind: "build.call_retired", call_id: "call-a", reason: "cancelled" }));
    f.socket.receive(frame(4, { kind: "build.call_retired", call_id: "call-b", reason: "cancelled" }));
    a.ask("withdrawn");
    b.ask("asked");
    b.ask("withdrawn");
    expect(waitingLists(f)).toEqual([[], ["call-a"], []]);
    stream.close();
  });

  it("sends nothing to an earlier bridge, or after voice has ended", async () => {
    const earlier = await twoCalls();
    expect(earlier.a.ask).toBeUndefined();
    earlier.a.answer({ status: "sent" });
    await vi.waitFor(() => expect(earlier.f.socket.sent.at(-1).kind).toBe("conversation.item.create"));
    expect(waitingLists(earlier.f)).toEqual([]);
    earlier.stream.close();
    const ended = await twoCalls({ approvals: true });
    ended.a.ask("asked");
    ended.stream.close();
    ended.a.ask("withdrawn");
    expect(waitingLists(ended.f)).toEqual([[], ["call-a"]]);
  });
});

it.each([
  [true, "stop", "build.debug.stop"], [true, "revoke", "build.debug.revoke"],
  [true, undefined, null], [false, "stop", null], [false, "revoke", null],
])("only sends an empty terminal frame on an opted-in deliberate close (%s, %s)", async (localDebug, reason, kind) => {
  const f = fixture({ localDebug, voiceMode: "open" });
  const stream = await handshake(f);
  const before = f.socket.sent.length;
  stream.close(reason);
  expect(f.socket.sent.slice(before)).toEqual(kind ? [frame(before, { kind })] : []);
  expect(f.socket.readyState).toBe(3);
});

it("drops the terminal debug frame instead of passing queued voice controls", async () => {
  const f = fixture({ localDebug: true, voiceMode: "open", controls: true });
  const stream = await handshake(f);
  const before = f.socket.sent.length;
  f.socket.bufferedAmount = 64 * 1024;
  stream.setInputGate(true);
  f.socket.bufferedAmount = 0;
  stream.close("stop");
  expect(f.socket.sent).toHaveLength(before);
  expect(f.socket.readyState).toBe(3);
});

it("uses the shared v1 tool trace and binds proposals to the turn's input boundary", async () => {
  const { event: update } = contract.setups.tool_session[1];
  const trace = vector("reverse_results").steps;
  const onToolCall = vi.fn(() => ({ error: "declined" }));
  const onVoiceTurn = vi.fn();
  const f = fixture({ tools: update.tools, buildOptions: true, onVoiceTurn, onToolCall });
  await pause(0);
  f.socket.open();
  f.socket.receive(frame(0, { kind: "session.created", features: update.features }));
  const stream = await f.ready;
  f.socket.receive(frame(1, { kind: "build.turn", turn: trace[2].event.turn, input_at: 960, input_closed: false, continues: false }));
  const { name, arguments: args, call_id } = trace[4].event;
  f.socket.receive(frame(2, { kind: trace[4].event.type, response_id: "v1-1",
    call_id, name, arguments: args, remaining_ms: 12000 }));
  expect(onVoiceTurn).toHaveBeenCalledExactlyOnceWith({ turn: 1, inputAt: 960, inputClosed: false, continues: false });
  expect(onToolCall).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: call_id, responseId: "v1-1" }));
  await vi.waitFor(() => expect(f.socket.sent).toContainEqual(expect.objectContaining({
    kind: trace[5].event.type, item: trace[5].event.item,
  })));
  stream.close();
});

it("acknowledges a completed Build turn's cut while preserving the next reply", async () => {
  const f = fixture({ controls: true, targetedCuts: true, onCut: () => 960 });
  const stream = await handshake(f);
  const audio = vector("cut_during_and_after").steps.filter(({ pcm, from }) => pcm && from === "service");
  const send = ({ event }, block, seq = block + 1) => f.socket.receive(frame(seq, {
    kind: "response.output_audio.delta", block, turn: event.turn, start: event.start, delta: silenceDelta,
  }));
  // The second reply has reached the app while the previous turn is audible.
  for (const [block, step] of audio.slice(0, 3).entries()) send(step, block);
  f.socket.receive(frame(4, { kind: "output_audio_buffer.cleared", turn: 1 }));
  expect(f.socket.sent).toMatchObject([{ seq: 0, kind: "playback.cut_ack", turn: 1, samples: 960 }]);
  f.socket.receive(frame(5, { kind: "output_audio_buffer.cleared", turn: 1 }));
  send(audio[3], 3, 6);
  expect(f.socket.sent).toHaveLength(1);
  expect(f.onAudio.mock.calls.map(([, , span]) => span.turn)).toEqual([1, 1, 2, 3]);
  expect(f.onEnd).not.toHaveBeenCalled();
  stream.close();
});

it("plays a real v1 reply while talking after a dropped announcement", async () => {
  const f = fixture({ controls: true, targetedCuts: true, buildOptions: true, announcements: true, tools: contract.setups.tool_session[1].event.tools });
  await pause(0);
  f.socket.open();
  f.socket.receive(frame(0, { kind: "session.created", features: ["tools", "announcements"] }));
  const stream = await f.ready;
  expect(stream.announce("Task 7 is finished.")).toBe(true);
  stream.setTalking(true);
  f.socket.receive(frame(1, { kind: "build.turn", turn: 1, input_at: 1000, input_closed: false, continues: false }));
  f.socket.receive({ ...outputFrame(0), seq: 2 });
  expect(f.onAudio).toHaveBeenCalledOnce();
  expect(f.onCut).not.toHaveBeenCalled();
  stream.close();
});

it("accepts discarded newer Build blocks while the preceding response is still rendering", async () => {
  const f = fixture({ controls: true, targetedCuts: true });
  const stream = await handshake(f);
  f.onCut.mockImplementation((turn) => {
    expect(turn).toBe(2);
    expect(stream.consumed(1, false, 0)).toBe(true);
    return 0;
  });
  f.socket.receive(outputFrame(0));
  f.socket.receive(frame(2, { kind: "response.output_audio.delta", block: 1, turn: 2, start: 0, delta: silenceDelta }));
  f.socket.receive(frame(3, { kind: "output_audio_buffer.cleared", turn: 2 }));
  expect(stream.consumed(0, true, 960)).toBe(true);
  expect(f.socket.sent).toMatchObject([{ seq: 0, kind: "playback.cut_ack", turn: 2, samples: 0 }]);
  expect(f.onEnd).not.toHaveBeenCalled();
  stream.close();
});

it("keeps space for the exact Build cut receipt behind buffered microphone frames", async () => {
  const f = fixture({ controls: true, targetedCuts: true });
  const stream = await handshake(f);
  f.onCut.mockImplementation(() => {
    expect(stream.consumed(0, false, 25)).toBe(true);
    return 25;
  });
  f.socket.receive(outputFrame(0));
  stream.setInputGate(true);
  f.socket.bufferedAmount = 10 * 1024 - 2;
  expect(stream.sendAudio(new Uint8Array(1920))).toBe(null);
  f.socket.receive(frame(2, { kind: "output_audio_buffer.cleared", turn: 1 }));
  expect(f.socket.sent).toMatchObject([
    { seq: 0, kind: "build.input_gate", open: true },
    { seq: 1, kind: "playback.cut_ack", turn: 1, samples: 25 },
  ]);
  expect(f.onEnd).not.toHaveBeenCalled();
  stream.close();
});

it("cuts a still-queued earlier Build turn once even after its receipt was evicted", async () => {
  const f = fixture({ controls: true, targetedCuts: true });
  const stream = await handshake(f);
  for (let block = 0; block < 30; block += 1) {
    f.socket.receive(frame(block + 1, { kind: "response.output_audio.delta", block,
      turn: block + 1, start: 0, delta: silenceDelta }));
  }
  expect(f.onAudio).toHaveBeenCalledTimes(11);
  f.onCut.mockImplementation((turn) => {
    expect(turn).toBe(1);
    expect(stream.consumed(0, false, 48)).toBe(true);
    return 48;
  });
  f.socket.receive(frame(31, { kind: "output_audio_buffer.cleared", turn: 1 }));
  f.socket.receive(frame(32, { kind: "output_audio_buffer.cleared", turn: 1 }));
  expect(f.onCut).toHaveBeenCalledOnce();
  expect(f.socket.sent).toMatchObject([{ seq: 0, kind: "playback.cut_ack", turn: 1, samples: 0 }]);
  expect(stream.consumed(1, true, 960)).toBe(true);
  stream.close();
});

it("reports the audible turn when Build Hold flushes both the current and queued replies", async () => {
  const f = fixture({ controls: true, targetedCuts: true });
  f.onCut.mockReturnValue(80);
  const stream = await handshake(f);
  f.socket.receive(outputFrame(0));
  f.socket.receive(frame(2, { kind: "response.output_audio.delta", block: 1, turn: 2, start: 0, delta: silenceDelta }));
  expect(stream.setHold(true, 1)).toBe(true);
  expect(f.onCut).toHaveBeenCalledExactlyOnceWith(1, true);
  expect(f.socket.sent).toMatchObject([{ seq: 0, kind: "build.hold", held: true, turn: 1, samples: 80, generation: 1 }]);
  expect(stream.setHold(false)).toBe(true);
  f.socket.receive(frame(3, { kind: "build.resumed", generation: 2, turn: 2 }));
  f.socket.receive(frame(4, { kind: "response.output_audio.delta", block: 2, turn: 3, start: 0, delta: silenceDelta }));
  expect(f.onAudio.mock.lastCall[2]).toEqual({ turn: 3, start: 0 });
  stream.close();
});

it.each([1, 2, 3, 4])("drops later Build audio when a local cut crosses block %i", async (afterBlocks) => {
  const f = fixture({ controls: true, targetedCuts: true, onCut: () => 960 });
  const stream = await handshake(f);
  const blocks = vector("cut_race").steps.filter(({ pcm, from }) => pcm && from === "service");
  for (const [block, { event }] of blocks.entries()) {
    f.socket.receive(frame(block + 1, { kind: "response.output_audio.delta", block,
      turn: event.turn, start: event.start, delta: silenceDelta }));
    if (block + 1 === afterBlocks) expect(stream.interrupt(event.turn)).toBe(true);
  }
  f.socket.receive(frame(5, { kind: "output_audio_buffer.cleared", turn: 1 }));
  f.socket.receive(frame(6, { kind: "response.output_audio.delta", block: 4, turn: 2, start: 0, delta: silenceDelta }));
  expect(f.socket.sent).toMatchObject([
    { seq: 0, kind: "playback.interrupt", turn: 1, samples: 960 },
    { seq: 1, kind: "playback.cut_ack", turn: 1, samples: 960 },
  ]);
  expect(f.onAudio.mock.calls.map(([, , span]) => span.turn)).toEqual([...Array(afterBlocks).fill(1), 2]);
  expect(f.onEnd).not.toHaveBeenCalled();
  stream.close();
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

  it("waits for the reason while the socket is closing", async () => {
    const f = fixture();
    const stream = await handshake(f);
    f.socket.readyState = 2;
    expect(stream.sendAudio(new Uint8Array(1920))).toBe(null);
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
    expect(stream.sendAudio(pcm)).toBe(null);
    await pause(300);
    f.socket.bufferedAmount = 0;
    expect(stream.sendAudio(pcm)).toBe(true);
    expect(f.socket.sent).toMatchObject([{ seq: 0, kind: "input_audio_buffer.append", start: 0 }]);
    expect(f.onEnd).not.toHaveBeenCalled();
    stream.close();
  });

  describe("on a connection that stalls", () => {
    const sound = (block) => ({ at: 5000 + block * 40.4, end: 7 + block * 0.04 });
    const speak = (stream, block, current = () => true) => {
      now.mockReturnValue(sound(block).at + 5);
      return stream.sendAudio(new Uint8Array(1920), current, sound(block));
    };
    const starts = ({ socket }) => socket.sent.filter(({ start }) => start !== undefined).map(({ start }) => start);
    /** Takes this many blocks, as a browser does until its connection drains. */
    const roomFor = (socket, blocks) => {
      let left = blocks;
      Object.defineProperty(socket, "bufferedAmount", { configurable: true, get: () => (left > 0 ? 0 : 13 * 1024) });
      const { send } = Socket.prototype;
      socket.send = function (bytes) { left -= 1; send.call(this, bytes); };
    };
    let now;

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      now = vi.spyOn(performance, "now").mockReturnValue(5000);
    });
    afterEach(() => { now.mockRestore(); vi.useRealTimers(); });

    it("holds what a busy page brings at once, and sends it in order as the connection takes it", async () => {
      const f = fixture({ clock: true });
      const stream = await handshake(f);
      now.mockReturnValue(5399);
      const bring = (block) => stream.sendAudio(new Uint8Array(1920), () => true, sound(block));
      roomFor(f.socket, 3);
      for (let block = 0; block < 10; block += 1) bring(block);
      expect(starts(f)).toEqual([0, 960, 1920]);
      for (let block = 10; block < 14; block += 1) {
        roomFor(f.socket, 3);
        now.mockReturnValue(sound(block).at + 5);
        expect(bring(block)).toBe(true);
      }
      expect(starts(f)).toEqual(Array.from({ length: 14 }, (_, block) => block * 960));
      expect(f.onEnd).not.toHaveBeenCalled();
      stream.close();
    });

    it("sends an earlier bridge only the newest three blocks, and keeps none for later", async () => {
      const f = fixture();
      const stream = await handshake(f);
      const bring = (block) => stream.sendAudio(new Uint8Array(1920).fill(block), () => true, sound(block));
      const sent = () => f.socket.sent.filter(({ audio }) => audio).map(({ audio }) => atob(audio).charCodeAt(0));
      now.mockReturnValue(5368);
      for (let block = 0; block < 10; block += 1) bring(block);
      expect(sent()).toEqual([7, 8, 9]);
      now.mockReturnValue(5450);
      f.socket.bufferedAmount = 13 * 1024;
      expect(bring(10)).toBe(null);
      f.socket.bufferedAmount = 0;
      expect(bring(11)).toBe(true);
      expect(sent()).toEqual([7, 8, 9, 11]);
      expect(starts(f)).toEqual([0, 960, 1920, 2880]);
      stream.close();
    });

    it.each(["the gate closed", "a new recording began"])("forgets what waits once %s", async (how) => {
      const f = fixture({ clock: true, controls: true });
      const stream = await handshake(f);
      stream.setInputGate(true);
      f.socket.bufferedAmount = 13 * 1024;
      let recording = 1;
      for (const block of [0, 1, 2]) expect(speak(stream, block, () => recording === 1)).toBe(null);
      f.socket.bufferedAmount = 0;
      if (how === "the gate closed") {
        stream.setInputGate(false);
        stream.setInputGate(true);
      }
      else recording = 2;
      f.socket.sent.length = 0;
      expect(speak(stream, 3)).toBe(true);
      expect(f.socket.sent.map(({ at }) => at)).toEqual([Math.round(sound(3).at)]);
      stream.close();
    });

    it.each([500, 1000, 2000, 3000])("leaves out what is too old after %i ms and goes on", async (stalled) => {
      const f = fixture({ clock: true });
      const stream = await handshake(f);
      f.socket.sent.length = 0;
      expect(speak(stream, 0)).toBe(true);
      f.socket.bufferedAmount = 13 * 1024;
      const blocks = Math.round(stalled / 40);
      for (let block = 1; block <= blocks; block += 1) {
        expect(speak(stream, block)).toBe(null);
        await vi.advanceTimersByTimeAsync(40);
      }
      expect(f.socket.sent).toHaveLength(1);
      f.socket.bufferedAmount = 0;
      expect(speak(stream, blocks + 1)).toBe(true);
      expect(speak(stream, blocks + 2)).toBe(true);
      // The last 400 ms were still waiting. What is older is reported as missing.
      const kept = Array.from({ length: 11 }, (_, block) => (blocks - 8 + block) * 960);
      expect(starts(f)).toEqual([0, ...kept]);
      await vi.advanceTimersByTimeAsync(5000);
      expect(f.onEnd).not.toHaveBeenCalledWith("slow_peer");
      stream.close();
    });

    it.each([
      ["eight seconds on a bridge that measures delay", { clock: true }, 8000],
      ["one second on an earlier bridge", {}, 1000],
    ])("ends voice after %s", async (_name, options, limit) => {
      const f = fixture(options);
      const stream = await handshake(f);
      f.socket.sent.length = 0;
      f.socket.bufferedAmount = 13 * 1024;
      expect(speak(stream, 0)).toBe(null);
      await vi.advanceTimersByTimeAsync(limit - 1);
      expect(f.onEnd).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(speak(stream, 1)).toBe(false);
      expect(f.onEnd).toHaveBeenCalledExactlyOnceWith("slow_peer");
      expect(f.socket.sent).toHaveLength(0);
    });

    it.each([
      ["ten seconds from a bridge that measures delay", { clock: true }, 10_000],
      ["six seconds from an earlier bridge", {}, 6000],
    ])("ends voice after hearing nothing for %s", async (_name, options, limit) => {
      const f = fixture(options);
      await handshake(f);
      await vi.advanceTimersByTimeAsync(limit - 1);
      expect(f.onEnd).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(f.onEnd).toHaveBeenCalledExactlyOnceWith("connection_lost");
    });
  });

  describe("telling the bridge when sound was recorded", () => {
    let now;
    beforeEach(() => { now = vi.spyOn(performance, "now").mockReturnValue(1234.6); });
    afterEach(() => { now.mockRestore(); });

    const timed = async () => {
      const f = fixture({ clock: true, controls: true, notices: true });
      const stream = await handshake(f);
      return { ...f, stream, sound: (at, end) => stream.sendAudio(new Uint8Array(1920), () => true, { at, end }) };
    };

    it("starts with its own time and answers each question once", async () => {
      const f = await timed();
      expect(f.socket.sent).toMatchObject([{ kind: "build.clock", id: 0, at: 1235 }, { kind: "build.notices" }]);
      now.mockReturnValue(3000);
      f.socket.receive(frame(1, { kind: "build.clock", id: 1 }));
      f.socket.receive(frame(2, { kind: "build.clock", id: 4 }));
      expect(f.socket.sent.slice(2)).toMatchObject([
        { kind: "build.clock", id: 1, at: 3000 }, { kind: "build.clock", id: 4, at: 3000 },
      ]);
      f.socket.receive(frame(3, { kind: "build.clock", id: 4 }));
      expect(f.onEnd).toHaveBeenCalledExactlyOnceWith("protocol");
    });

    it("gives the recording time of each block, and the time of opening and closing the microphone", async () => {
      const f = await timed();
      f.stream.setInputGate(true);
      f.sound(1200.4, 7);
      now.mockReturnValue(1300);
      f.stream.setInputGate(false);
      expect(f.socket.sent.slice(2)).toMatchObject([
        { kind: "build.input_gate", open: true, at: 1235 },
        { kind: "input_audio_buffer.append", start: 0, at: 1200 },
        { kind: "build.input_gate", open: false, at: 1300 },
      ]);
    });

    it("counts sound that was left out, but not the time the microphone was closed", async () => {
      const f = await timed();
      const starts = () => f.socket.sent.filter(({ start }) => start !== undefined).map(({ start }) => start);
      f.stream.setInputGate(true);
      f.sound(1000, 7);
      // The audio graph's steps move the end of a block by a few milliseconds.
      f.sound(1040, 7.0453);
      f.sound(1120, 7.12);
      expect(starts()).toEqual([0, 960, 2753]);
      f.stream.setInputGate(false);
      f.stream.setInputGate(true);
      f.sound(9000, 15);
      expect(starts().at(-1)).toBe(2753 + 960);
    });

    it("counts sound that never got out after the microphone opened", async () => {
      const f = await timed();
      f.stream.setInputGate(true);
      f.socket.bufferedAmount = 13 * 1024;
      f.sound(1000, 7);
      f.socket.bufferedAmount = 0;
      now.mockReturnValue(1401);
      f.sound(1040, 7.04);
      expect(f.socket.sent.at(-1)).toMatchObject({ start: 960 });
      f.stream.close();
    });

    describe("when someone was speaking as the microphone opened", () => {
      const opened = async () => {
        const f = await timed();
        f.stream.setInputGate(true, 0.4);
        const sound = (block, missed = 0) =>
          f.stream.sendAudio(new Uint8Array(1920), () => true, { at: 1635 + block * 40, end: 7 + block * 0.04, missed });
        const starts = () => f.socket.sent.filter(({ start }) => start !== undefined).map(({ start }) => start);
        return { ...f, sound, starts };
      };

      it("says when the sound starts, and counts what was discarded before it", async () => {
        const { socket, sound, starts } = await opened();
        expect(socket.sent.at(-1)).toMatchObject({ kind: "build.input_gate", open: true, at: 1635 });
        [0, 0, 0.4, 0].forEach((missed, block) => sound(block, missed));
        expect(starts()).toEqual([0, 960, 1920 + 9600, 2880 + 9600]);
      });

      it("counts it once when the sound has to wait", async () => {
        const { stream, socket, sound, starts } = await opened();
        sound(0);
        socket.bufferedAmount = 13 * 1024;
        sound(1, 0.4);
        socket.bufferedAmount = 0;
        sound(2);
        expect(starts()).toEqual([0, 960 + 9600, 1920 + 9600]);
        stream.close();
      });

      it("forgets it when the microphone closes before any more was sent", async () => {
        const { stream, socket, sound, starts } = await opened();
        socket.bufferedAmount = 13 * 1024;
        sound(0, 0.4);
        socket.bufferedAmount = 0;
        stream.setInputGate(false);
        stream.setInputGate(true, 0.4);
        sound(1);
        expect(starts()).toEqual([0]);
        stream.close();
      });
    });

    it("counts nothing for the time that the system held the microphone", async () => {
      const f = await timed();
      f.stream.setInputGate(true, 0.4);
      now.mockReturnValue(1300);
      f.stream.setInputGate(false);
      now.mockReturnValue(9000);
      f.stream.setInputGate(true, 0.4);
      f.sound(9440, 15);
      expect(f.socket.sent.slice(2)).toMatchObject([
        { kind: "build.input_gate", open: true, at: 1635 },
        { kind: "build.input_gate", open: false, at: 1300 },
        { kind: "build.input_gate", open: true, at: 9400 },
        { kind: "input_audio_buffer.append", start: 0, at: 9440 },
      ]);
    });

    it("sends an earlier bridge only what it knows", async () => {
      const f = fixture({ controls: true });
      const stream = await handshake(f);
      stream.setInputGate(true);
      stream.sendAudio(new Uint8Array(1920), () => true, { at: 1190, end: 7, missed: 0.4 });
      stream.sendAudio(new Uint8Array(1920), () => true, { at: 1230, end: 7.04 });
      const [gate, first, second] = f.socket.sent;
      expect(f.socket.sent).toHaveLength(3);
      expect(gate).not.toHaveProperty("at");
      expect(Object.keys(first)).toEqual(["v", "stream", "seq", "kind", "start", "audio"]);
      expect(second.start).toBe(960);
      f.socket.receive(frame(1, { kind: "build.clock", id: 1 }));
      expect(f.onEnd).toHaveBeenCalledExactlyOnceWith("protocol");
    });

    it("says that the connection is too slow", async () => {
      const f = await timed();
      f.socket.receive(frame(1, { kind: "error", code: "slow_connection" }));
      expect(f.onEnd).toHaveBeenCalledExactlyOnceWith("slow_connection");
      expect(voiceErrorMessage("slow_connection")).toMatch(/too slow/u);
    });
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

  describe("on a page that was busy", () => {
    beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); });
    afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

    const sound = (stream, at, end, late = 0) => {
      vi.spyOn(performance, "now").mockReturnValue(at + late);
      return stream.sendAudio(new Uint8Array(1920), () => true, { at, end });
    };

    it.each([1.5, 3, 6])("tells the bridge that %d s of sound are missing", async (seconds) => {
      const f = fixture({ clock: true, controls: true });
      const stream = await handshake(f);
      stream.setInputGate(true);
      expect(sound(stream, 1000, 7)).toBe(true);
      expect(sound(stream, 1040 + seconds * 1000, 7.04 + seconds)).toBe(true);
      expect(f.socket.sent.at(-1).start).toBe(960 + seconds * 24_000);
      stream.close();
    });

    // It would take the two halves for one sentence.
    it.each(["during a sentence", "as the microphone opened"])("ends voice on an earlier bridge after 1.5 s without sound %s", async (when) => {
      const now = vi.spyOn(performance, "now").mockReturnValue(1000);
      const f = fixture({ controls: true });
      const stream = await handshake(f);
      stream.setInputGate(true);
      expect(sound(stream, 2499, 8.5)).toBe(true);
      if (when === "as the microphone opened") {
        stream.setInputGate(false);
        now.mockReturnValue(2499);
        stream.setInputGate(true);
      }
      f.socket.sent.length = 0;
      expect(sound(stream, 3999, 10)).toBe(false);
      expect(f.socket.sent).toEqual([]);
      stream.close();
    });

    it("takes sound that an earlier bridge never got for missing", async () => {
      const f = fixture();
      const stream = await handshake(f);
      expect(sound(stream, 1000, 7)).toBe(true);
      expect(sound(stream, 1900, 7.9, 300)).toBe(null);
      expect(sound(stream, 2500, 8.5)).toBe(false);
      stream.close();
    });

    it("plays on when the timers come before what was played meanwhile", async () => {
      const f = fixture();
      const stream = await handshake(f);
      f.socket.receive(outputFrame(0));
      await vi.advanceTimersToNextTimerAsync();
      expect(f.onEnd).not.toHaveBeenCalled();
      expect(stream.consumed(0, true)).toBe(true);
      f.socket.receive(outputFrame(1));
      f.socket.receive(frame(3, { kind: "heartbeat" }));
      await vi.advanceTimersByTimeAsync(4000);
      f.socket.receive(frame(4, { kind: "heartbeat" }));
      await vi.advanceTimersByTimeAsync(3999);
      expect(f.onEnd).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(f.onEnd).toHaveBeenCalledExactlyOnceWith("slow_peer");
      expect(stream.consumed(1, true)).toBe(false);
    });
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
    expect(stream.sendAudio(pcm)).toBe(null);
    expect(f.socket.sent).toHaveLength(0);
    expect(stream.setInputGate(true)).toBe(true);
    const stillCurrent = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(false);
    expect(stream.sendAudio(pcm, stillCurrent)).toBe(null);
    expect(f.socket.sent).toHaveLength(1);
    expect(stream.sendAudio(pcm, () => true)).toBe(true);
    expect(stream.setInputGate(false)).toBe(true);
    expect(stream.sendAudio(pcm, () => true)).toBe(null);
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
  const settled = () => new Promise((resolve) => { setTimeout(resolve); });

  it.each(["unprompted", "incomplete"])("tells the dispatcher which calls are marked %s", async (mark) => {
    const onToolCall = vi.fn(async () => ({ ok: true }));
    const f = fixture({ tools: tools.definitions, onToolCall });
    const stream = await handshake(f);
    f.socket.receive(frame(1, { ...tools.call, call_id: "one", [mark]: true }));
    f.socket.receive(frame(2, { ...tools.call, call_id: "two" }));
    expect(onToolCall.mock.calls.map(([call]) => call[mark])).toEqual([true, undefined]);
    f.socket.receive(frame(3, { ...tools.call, call_id: "three", [mark]: false }));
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

  it("invalidates a pending call the bridge reports as expired before its result returns", async () => {
    const answer = Promise.withResolvers();
    const onToolRetired = vi.fn();
    const f = fixture({ tools: tools.definitions, onToolCall: () => answer.promise, onToolRetired });
    const stream = await handshake(f);
    f.socket.receive(frame(1, tools.call));
    f.socket.receive(frame(2, { ...tools.retired, reason: "expired" }));
    answer.resolve({ tasks: [] });
    await settled();
    expect(onToolRetired).toHaveBeenCalledExactlyOnceWith("call_1", "expired");
    expect(f.socket.sent).toEqual([]);
    stream.close();
  });

  describe("withdrawn by the bridge", () => {
    async function withdrawable() {
      const answer = Promise.withResolvers();
      const onToolRetired = vi.fn();
      const f = fixture({ tools: tools.definitions, onToolCall: () => answer.promise, onToolRetired });
      const stream = await handshake(f);
      f.socket.receive(frame(1, tools.call));
      return { ...f, answer, onToolRetired, stream };
    }

    it("says once how the call ended, however often it is withdrawn", async () => {
      const { answer, onEnd, onToolRetired, socket, stream } = await withdrawable();
      socket.receive(frame(2, tools.retired));
      expect(onToolRetired).toHaveBeenCalledExactlyOnceWith("call_1", "interrupted");
      expect(socket.sent).toEqual([]);
      socket.receive(frame(3, tools.retired));
      answer.resolve({ tasks: [] });
      await settled();
      socket.receive(frame(4, tools.retired));
      await settled();
      expect(onToolRetired).toHaveBeenCalledOnce();
      expect(socket.sent).toEqual([frame(0, tools.result)]);
      expect(onEnd).not.toHaveBeenCalled();
      stream.close();
    });

    it("sends nothing more for a call that was answered already", async () => {
      const { answer, onToolRetired, socket, stream } = await withdrawable();
      answer.resolve({ tasks: [] });
      await settled();
      socket.receive(frame(2, tools.retired));
      await settled();
      expect(onToolRetired).not.toHaveBeenCalled();
      expect(socket.sent).toEqual([frame(0, tools.result)]);
      stream.close();
    });

    it.each([
      ["its turn was ended", ({ answer }) => answer.resolve(undefined)],
      ["the session ended", ({ answer, stream }) => { stream.close(); answer.resolve({ tasks: [] }); }],
    ])("sends nothing once %s", async (_when, end) => {
      const call = await withdrawable();
      call.socket.receive(frame(2, tools.retired));
      end(call);
      await settled();
      expect(call.socket.sent).toEqual([]);
      expect(call.onToolRetired).toHaveBeenCalledExactlyOnceWith("call_1", "interrupted");
      call.stream.close();
    });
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
    const onSpeechMissed = vi.fn();
    const f = fixture({ controls: true, onIgnored, onSpeechResumed, onSpeechMissed });
    const voice = await handshake(f);
    expect(voice.answer(1)).toBe(false);
    f.socket.receive(frame(1, { kind: "build.speech_ignored", id: 1, spoken: true }));
    f.socket.receive(frame(2, { kind: "build.speech_ignored", id: 2, spoken: false }));
    f.socket.receive(frame(3, { kind: "build.speech_resumed" }));
    expect(onIgnored.mock.calls).toEqual([[{ id: 1, spoken: true }], [{ id: 2, spoken: false }]]);
    expect(onSpeechResumed).toHaveBeenCalledOnce();
    f.socket.receive(frame(4, { kind: "build.speech_missed" }));
    expect(onSpeechMissed).toHaveBeenCalledOnce();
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
    [{ kind: "build.speech_missed", id: 1 }],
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
