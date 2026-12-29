// What voice does while the speakers report nothing, or the connection takes
// nothing, for a few seconds on a busy computer (#2092).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearConnectionDiagnosticHistory, connectionDiagnosticHistory,
} from "../src/core/connectionDiagnostics.js";
import { attachVoiceSocket } from "../src/core/voiceAgent/wss.js";

const streamId = "c95a77b5-fe48-4e52-820e-0e11c58acb01";
const FULL = 13 * 1024;
const delta = btoa(String.fromCharCode(...new Uint8Array(1920)));

class Socket extends EventTarget {
  protocol = "build.voice.v1";
  extensions = "";
  readyState = 1;
  bufferedAmount = 0;
  sent = [];
  seq = 0;

  send(bytes) { this.sent.push(JSON.parse(new TextDecoder().decode(bytes))); }
  close() { this.readyState = 3; }
  receive(body) {
    const frame = { v: 1, stream: streamId, seq: this.seq++, ...body };
    this.dispatchEvent(new MessageEvent("message", { data: new TextEncoder().encode(JSON.stringify(frame)).buffer }));
  }
}

async function talking(options = {}) {
  const socket = new Socket();
  const onAudio = vi.fn(() => true);
  const onEnd = vi.fn();
  const played = { samples: 0 };
  const ready = attachVoiceSocket(socket, {
    isCurrent: () => true, controls: true, clock: true, onAudio, onEnd, onCut: () => played.samples, ...options,
  });
  socket.receive({ kind: "session.created" });
  const stream = await ready;
  stream.setInputGate(true);
  socket.sent.length = 0;
  const reply = { block: 0, turn: 0, start: 0 };
  const say = (turn) => {
    if (turn !== reply.turn) Object.assign(reply, { turn, start: 0 });
    socket.receive({ kind: "response.output_audio.delta", block: reply.block, turn, start: reply.start, delta });
    reply.block += 1;
    reply.start += 960;
  };
  const kinds = () => socket.sent.map(({ kind }) => kind);
  const speak = (block = 0) =>
    stream.sendAudio(new Uint8Array(1920), () => true, { at: performance.now(), end: 7 + block * 0.04 });
  /** The bridge's sign of life, for as long as the test is about something else. */
  const wait = async (ms) => {
    for (let left = ms; left > 0; left -= 1000) {
      await vi.advanceTimersByTimeAsync(Math.min(left, 1000));
      if (socket.readyState === 1) socket.receive({ kind: "heartbeat" });
    }
  };
  return { socket, stream, onAudio, onEnd, played, say, kinds, speak, wait };
}

const endings = () => connectionDiagnosticHistory().filter(({ connection }) => connection === "voice")
  .map(({ at, connection, ...entry }) => entry);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  clearConnectionDiagnosticHistory();
});
afterEach(() => { vi.useRealTimers(); });

describe("when the speakers report nothing for a while", () => {
  it.each([1000, 3000, 7900])("goes on after %i ms", async (stalled) => {
    const f = await talking();
    f.say(1);
    f.say(1);
    await f.wait(stalled);
    expect(f.onEnd).not.toHaveBeenCalled();
    expect(f.stream.consumed(0, true)).toBe(true);
    expect(f.stream.consumed(1, true)).toBe(true);
    f.say(1);
    expect(f.onAudio).toHaveBeenCalledTimes(3);
    f.stream.close();
  });

  it("ends voice after eight seconds and says which limit it was", async () => {
    const f = await talking();
    f.say(1);
    await f.wait(7999);
    expect(f.onEnd).not.toHaveBeenCalled();
    await f.wait(1);
    expect(f.onEnd).toHaveBeenCalledExactlyOnceWith("slow_peer");
    expect(endings()).toEqual([{ event: "voice-ended", code: "slow_peer", limit: "playback" }]);
  });

  it("keeps no more of the reply than the player takes", async () => {
    const f = await talking();
    for (let block = 0; block < 200; block += 1) f.say(1);
    await f.wait(3000);
    expect(f.onAudio).toHaveBeenCalledTimes(11);
    expect(f.onEnd).not.toHaveBeenCalled();
    f.stream.close();
  });

  it.each([
    ["the user talks over the reply", (f) => f.stream.interrupt(), { kind: "playback.interrupt", turn: 1, samples: 480 }],
    ["the user holds", (f) => f.stream.setHold(true), { kind: "build.hold", held: true, turn: 1, samples: 480 }],
    ["the bridge cuts it", (f) => f.socket.receive({ kind: "output_audio_buffer.cleared", turn: 1 }),
      { kind: "playback.cut_ack", turn: 1, samples: 480 }],
  ])("stops the reply at once when %s, and reports only what was played", async (_, stop, told) => {
    const f = await talking();
    for (let block = 0; block < 5; block += 1) f.say(1);
    f.played.samples = 480;
    await f.wait(2000);
    stop(f);
    expect(f.socket.sent).toMatchObject([told]);
    if (told.kind !== "playback.cut_ack") f.say(1);
    expect(f.onAudio).toHaveBeenCalledTimes(5);
    await f.wait(2000);
    expect(f.onEnd).not.toHaveBeenCalled();
    f.stream.close();
  });

  it("plays the next reply after only the current one was cut", async () => {
    let stream;
    const onCut = vi.fn(() => { stream.consumed(0, false, 480); return 480; });
    const f = await talking({ targetedCuts: true, onCut });
    stream = f.stream;
    f.say(1);
    f.say(2);
    await f.wait(2000);
    expect(stream.interrupt(1)).toBe(true);
    expect(f.socket.sent).toMatchObject([{ kind: "playback.interrupt", turn: 1, samples: 480 }]);
    await f.wait(3000);
    expect(stream.consumed(1, true)).toBe(true);
    expect(f.onEnd).not.toHaveBeenCalled();
    stream.close();
  });

  it("mutes and ends at once", async () => {
    const f = await talking();
    f.say(1);
    await f.wait(2000);
    expect(f.stream.setInputGate(false)).toBe(true);
    expect(f.speak()).toBe(null);
    expect(f.kinds()).toEqual(["build.input_gate"]);
    f.stream.close();
    expect(f.socket.readyState).toBe(3);
    await f.wait(9000);
    expect(f.onEnd).not.toHaveBeenCalled();
    expect(endings()).toEqual([]);
  });
});

describe("when the connection takes nothing for a while", () => {
  it("sends what was asked meanwhile, in order, once it goes on", async () => {
    const f = await talking();
    f.say(1);
    f.stream.consumed(0, true);
    f.socket.bufferedAmount = FULL;
    f.played.samples = 960;
    expect(f.stream.interrupt()).toBe(true);
    expect(f.stream.setInputGate(false)).toBe(true);
    expect(f.speak()).toBe(null);
    await f.wait(3000);
    expect(f.socket.sent).toEqual([]);
    f.socket.bufferedAmount = 0;
    await f.wait(100);
    expect(f.kinds()).toEqual(["playback.interrupt", "build.input_gate"]);
    expect(f.socket.sent[0]).toMatchObject({ turn: 1, samples: 960 });
    const [first, second] = f.socket.sent.map(({ seq }) => seq);
    expect(second).toBe(first + 1);
    f.stream.setInputGate(true);
    expect(f.speak()).toBe(true);
    expect(f.socket.sent.at(-1).seq).toBe(first + 3);
    expect(f.onEnd).not.toHaveBeenCalled();
    f.stream.close();
  });

  it("sends no sound ahead of a mute that is still waiting", async () => {
    const f = await talking();
    f.socket.bufferedAmount = 12 * 1024;
    f.stream.setInputGate(false);
    f.stream.setInputGate(true);
    // Room for the sound, had nothing been waiting.
    f.socket.bufferedAmount = 0;
    expect(f.speak()).toBe(true);
    expect(f.kinds()).toEqual(["build.input_gate", "build.input_gate", "input_audio_buffer.append"]);
    expect(f.socket.sent.map(({ open }) => open)).toEqual([false, true, undefined]);
    f.stream.close();
  });

  it("keeps sound behind what the user pressed, and goes on in order", async () => {
    const f = await talking();
    f.socket.bufferedAmount = FULL;
    f.stream.setHold(true);
    for (const block of [0, 1, 2]) expect(f.speak(block)).toBe(null);
    f.socket.bufferedAmount = 0;
    expect(f.speak(3)).toBe(true);
    expect(f.kinds()).toEqual(["build.hold", ...Array(4).fill("input_audio_buffer.append")]);
    expect(f.socket.sent.slice(1).map(({ start }) => start)).toEqual([0, 960, 1920, 2880]);
    f.stream.close();
  });

  it("never sends sound from before a mute that had to wait", async () => {
    const f = await talking();
    f.socket.bufferedAmount = FULL;
    for (const block of [0, 1, 2]) f.speak(block);
    f.stream.setInputGate(false);
    f.stream.setInputGate(true);
    f.socket.bufferedAmount = 0;
    await f.wait(100);
    expect(f.speak(9)).toBe(true);
    expect(f.kinds()).toEqual(["build.input_gate", "build.input_gate", "input_audio_buffer.append"]);
    f.stream.close();
  });

  it.each([
    ["eight seconds on a bridge that measures delay", { clock: true }, 8000],
    ["one second on an earlier bridge", { clock: undefined }, 1000],
  ])("ends voice after %s and says which limit it was", async (_, options, limit) => {
    const f = await talking(options);
    f.socket.bufferedAmount = FULL;
    f.stream.setInputGate(false);
    await f.wait(limit - 1);
    expect(f.onEnd).not.toHaveBeenCalled();
    await f.wait(1);
    expect(f.onEnd).toHaveBeenCalledExactlyOnceWith("slow_peer");
    expect(f.socket.sent).toEqual([]);
    expect(endings()).toEqual([{ event: "voice-ended", code: "slow_peer", limit: "held_time" }]);
  });

  it("keeps a bounded amount", async () => {
    const f = await talking({ announcements: true });
    f.socket.bufferedAmount = FULL;
    const line = "a".repeat(1000);
    let kept = 0;
    while (kept < 1000 && f.stream.announce(line)) kept += 1;
    expect(kept).toBeGreaterThan(50);
    expect(kept).toBeLessThan(65);
    expect(f.onEnd).toHaveBeenCalledExactlyOnceWith("slow_peer");
    expect(endings()).toEqual([{ event: "voice-ended", code: "slow_peer", limit: "held_size" }]);
  });

  it("ends at once when the user ends voice", async () => {
    const f = await talking();
    f.socket.bufferedAmount = FULL;
    f.stream.setHold(true);
    f.stream.close();
    f.socket.bufferedAmount = 0;
    await f.wait(9000);
    expect(f.socket.sent).toEqual([]);
    expect(f.onEnd).not.toHaveBeenCalled();
  });
});

describe("why voice ended", () => {
  it.each([
    ["microphone sound that never got out", async (f) => {
      f.socket.bufferedAmount = FULL;
      f.speak();
      await f.wait(8000);
    }, { code: "slow_peer", limit: "microphone_send" }],
    ["a player that takes no more", (f) => {
      f.onAudio.mockReturnValue(false);
      f.say(1);
    }, { code: "slow_peer", limit: "playback_queue" }],
    ["the bridge's own limit", (f) => f.socket.receive({ kind: "error", code: "slow_peer" }), { code: "slow_peer", limit: "bridge" }],
    ["silence", () => vi.advanceTimersByTimeAsync(10_000), { code: "connection_lost", limit: "silence" }],
    ["a closed socket", (f) => f.socket.dispatchEvent(Object.assign(new Event("close"), { code: 1006 })),
      { code: "connection_lost", limit: 1006 }],
    ["the desktop app", (f) => {
      f.socket.closeCode = "slow_peer";
      f.socket.dispatchEvent(new Event("close"));
    }, { code: "connection_lost", limit: "slow_peer" }],
  ])("records %s", async (_, end, expected) => {
    const f = await talking();
    await end(f);
    expect(f.onEnd).toHaveBeenCalledExactlyOnceWith(expected.code);
    expect(endings()).toEqual([{ event: "voice-ended", ...expected }]);
  });
});
