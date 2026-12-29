import { expect, it, onTestFinished, vi } from "vitest";
import { attachVoiceSocket } from "../src/core/voiceAgent/wss.js";
import { connectVoiceSession } from "../src/core/voiceAgent/session.js";
import { createVoiceController } from "../src/core/voiceAgent/controller.js";
import { createVoicePolicy } from "../src/core/voiceAgent/policy.js";
import { createBuildVoiceDispatch } from "../src/core/voiceAgent/buildDispatch.js";

class TimedSocket extends EventTarget {
  readyState = 1;
  bufferedAmount = 0;
  sent = [];
  seq = 0;
  send(bytes) { this.sent.push(JSON.parse(new TextDecoder().decode(bytes))); }
  close() { this.readyState = 3; }
  receive(body) {
    const frame = { v: 1, stream: "c95a77b5-fe48-4e52-820e-0e11c58acb01", seq: this.seq++, ...body };
    const data = new TextEncoder().encode(JSON.stringify(frame)).buffer;
    this.dispatchEvent(new MessageEvent("message", { data }));
  }
}

async function fixture(mode = "ptt") {
  let audio;
  let effects = 0;
  let now = 5000;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
  const socket = new TimedSocket();
  const authority = {
    current: () => true, usesServiceV1: true, serviceOptions: true,
    open(options) {
      const ready = attachVoiceSocket(socket, {
        ...options, buildOptions: true, controls: true, clock: true, tools: [{ name: "create_task" }],
      });
      socket.receive({ kind: "session.created", features: ["tools"] });
      return ready;
    },
  };
  const startAudio = (options) => {
    audio = options;
    return { openingDelay: () => 0, ready: Promise.resolve(), setCapture() {}, chime() {}, stop() {} };
  };
  const settings = { enabled: true, revision: 1, permissions: { create: "always" } };
  const controller = createVoiceController({
    connect: (options) => connectVoiceSession({ ...options, authority, startAudio, policyRevision: () => settings.revision }),
  });
  onTestFinished(() => { controller.stop(); clock.mockRestore(); });
  controller.configure({ enabled: true, providerDeviceId: "fixture" });
  controller.setMode(mode);
  controller.setToolCallHandler(createBuildVoiceDispatch({
    revision: () => 1, policy: (isCurrent) => createVoicePolicy({ isCurrent, read: async () => settings }),
    report() {}, reportLate() {},
    prepare: async (_, args, _settings, lifetime) => ({
      change: ["project", args.title],
      execute: (commit) => commit(() => {
        effects += 1;
        lifetime.sent();
        return { status: "filed" };
      }),
    }),
  }));
  await controller.start();
  let index = 0;
  let turn = 0;
  const frames = () => socket.sent.filter((f) => f.kind === "input_audio_buffer.append");
  const capture = ({ full = false, skip = false } = {}) => {
    now += 40;
    index += 1;
    if (skip) return;
    socket.bufferedAmount = full ? 13 * 1024 : 0;
    audio.onHeard();
    return audio.onCapture(new Uint8Array(1920).fill(index - 1), () => true, { at: now, end: 7 + (index - 1) * 0.04 });
  };
  const begin = (continues = false) => socket.receive({
    kind: "build.turn", turn: ++turn, input_at: frames().at(-1).at, input_closed: mode === "ptt", continues,
  });
  async function call(incomplete = false) {
    const id = `call-${turn}`;
    socket.receive({ kind: "response.function_call_arguments.done", response_id: `v1-${turn}`,
      call_id: id, name: "create_task", arguments: { title: "Fixture task" }, remaining_ms: 12000,
      ...(incomplete && { incomplete }),
    });
    const result = () => socket.sent.find((f) => f.item?.call_id === id)?.item.output;
    await vi.waitFor(() => expect(result()).toBeDefined());
    return JSON.parse(result());
  }
  return {
    capture, frames, begin, call, effects: () => effects,
    press: () => controller.press("fixture"), release: () => controller.release("fixture"),
    loss: () => socket.receive({ kind: "build.input_loss", at: frames().at(-1).at }),
  };
}

it.each([false, true])("applies Always to intact audio with a temporarily full socket: %s", async (stall) => {
  const f = await fixture();
  f.press();
  for (let i = 0; i < 15; i += 1) {
    const full = stall && i >= 4 && i < 7;
    expect(f.capture({ full })).toBe(full ? null : true);
    if (full) expect(f.frames()).toHaveLength(4);
  }
  f.release();
  expect(f.frames().map(({ start, at, audio }) => [start, at, atob(audio).charCodeAt(0)])).toEqual(
    Array.from({ length: 15 }, (_, i) => [i * 960, 5040 + 40 * i, i]),
  );
  // The bridge received every position in order and reports no input loss.
  f.begin();
  expect(await f.call()).toMatchObject({ status: "filed" });
  expect(f.effects()).toBe(1);
});

it("refuses a request with a dropped block, then files the very next request with the mic still open", async () => {
  const f = await fixture("open");
  for (let i = 0; i < 100; i += 1) f.capture({ skip: i === 5 });
  expect(f.frames()).toHaveLength(99);
  expect(f.frames()[5].start - f.frames()[4].start).toBe(1920);
  f.loss();
  f.begin();
  expect(await f.call(true)).toMatchObject({ error: "part_not_heard", hint: expect.stringContaining("say all of it again") });
  expect(f.effects()).toBe(0);
  f.begin(true);
  expect(await f.call(true)).toMatchObject({ error: "part_not_heard" });
  expect(f.effects()).toBe(0);
  for (let i = 0; i < 4; i += 1) f.capture();
  f.begin();
  expect(await f.call()).toMatchObject({ status: "filed" });
  expect(f.effects()).toBe(1);
});
