import { expect, it, onTestFinished } from "vitest";
import { createBuildVoiceDispatch } from "../src/core/voiceAgent/buildDispatch.js";
import { createVoiceController } from "../src/core/voiceAgent/controller.js";
import { REQUEST_LIMITS } from "../src/core/voiceAgent/requestLimits.js";
import { connectVoiceSession } from "../src/core/voiceAgent/session.js";

async function fixture(firstOutcome, mode = "ptt") {
  let audio;
  let wire;
  let effects = 0;
  let at = 0;
  let turn = 0;
  let id = 0;
  const ended = [];
  const stream = {
    setTalking() {}, setInputGate: () => true, sendAudio: () => true, close() {},
    endTurn: (callId) => ended.push(callId),
  };
  const authority = {
    current: () => true, serviceOptions: true, usesServiceV1: true,
    async open(options) { wire = options; return stream; },
  };
  const startAudio = (options) => {
    audio = options;
    return { openingDelay: () => 0, ready: Promise.resolve(), setCapture() {}, chime() {}, stop() {} };
  };
  const settings = { enabled: true, revision: 1 };
  const policy = () => ({
    check: async () => ({ choice: "always", revision: settings.revision, settings }),
    dispatch: async (_, run) => ({ status: "ran", value: await run(settings) }),
  });
  const controller = createVoiceController({
    connect: (options) => connectVoiceSession({ ...options, authority, startAudio, policyRevision: () => settings.revision }),
  });
  onTestFinished(() => controller.stop());
  controller.configure({ enabled: true, providerDeviceId: "device" });
  controller.setMode(mode);
  controller.setToolCallHandler(createBuildVoiceDispatch({
    revision: () => settings.revision, policy, report() {}, reportLate() {},
    prepare: async (_, args, _settings, lifetime) => ({
      change: ["project", args.title],
      execute: (commit) => commit(() => {
        effects += 1;
        lifetime.sent();
        return { status: effects === 1 ? firstOutcome : "filed" };
      }),
    }),
  }));
  await controller.start();

  function capture(voiced, count, step = 40) {
    for (let block = 0; block < count; block += 1) {
      at += step;
      if (voiced) audio.onHeard();
      audio.onCapture(new Uint8Array(1920), () => true, { at });
    }
  }
  function beginTurn(continues = false) {
    turn += 1;
    wire.onVoiceTurn({ turn, inputAt: at, inputClosed: mode === "ptt", continues });
  }
  async function request() {
    if (mode === "ptt") controller.press("fixture");
    capture(true, 15);
    if (mode === "ptt") controller.release("fixture");
    beginTurn();
    expect(await call()).toMatchObject({ status: firstOutcome });
  }
  function call(title = "Example task") {
    id += 1;
    return wire.onToolCall({ id: `call_${id}`, name: "create_task", responseId: `v1-${turn}`, arguments: { title } });
  }
  function pressSilently() {
    controller.press("fixture");
    capture(false, 1, 600);
  }
  return {
    request, call, pressSilently, capture, beginTurn, ended, effects: () => effects,
    release: () => controller.release("fixture"),
  };
}

it.each([
  ["filed", false, "already_done"],
  ["filed", true, "already_done"],
  ["unknown", false, "unknown"],
  ["unknown", true, "unknown"],
])("preserves a %s outcome in the same response with a second press set to %s", async (first, pressAgain, repeat) => {
  const f = await fixture(first);
  await f.request();
  if (pressAgain) f.pressSilently();
  expect(await f.call()).toMatchObject({ status: repeat, repeated: true });
  expect(f.effects()).toBe(1);
});

it("keeps the original action record and budget on a continuation after a silent press", async () => {
  const f = await fixture("unknown");
  await f.request();
  f.pressSilently();
  f.release();
  f.beginTurn(true);
  expect(await f.call()).toMatchObject({ status: "unknown", repeated: true });
  for (let index = 1; index < REQUEST_LIMITS.changes; index += 1) {
    expect(await f.call(`Different task ${index}`)).toMatchObject({ status: "filed" });
  }
  await f.call("One over the limit");
  expect(f.ended).toEqual([`call_${REQUEST_LIMITS.changes + 2}`]);
  expect(f.effects()).toBe(REQUEST_LIMITS.changes);
});

it("allows the same action on a fresh independently captured request", async () => {
  const f = await fixture("filed");
  await f.request();
  f.pressSilently();
  f.capture(true, 15);
  f.release();
  f.beginTurn();
  expect(await f.call()).toMatchObject({ status: "filed" });
  expect(f.effects()).toBe(2);
});

it.each([["filed", "already_done"], ["unknown", "unknown"]])(
  "keeps a %s result on its own turn when an open mic captures a new reply",
  async (first, repeated) => {
    const f = await fixture(first, "open");
    await f.request();
    f.capture(true, 4);
    expect(await f.call()).toMatchObject({ status: repeated, repeated: true });
    expect(f.effects()).toBe(1);
    f.beginTurn();
    expect(await f.call()).toMatchObject({ status: "filed" });
    expect(f.effects()).toBe(2);
  },
);
