import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createVoiceController } from "../src/core/voiceAgent/controller.js";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

/** A live session, with what the page told the bridge in order. */
async function live(mode = "open", run = null) {
  const sent = [];
  const session = {
    ready: Promise.resolve(), close() {}, hold: (held) => sent.push(["hold", held]), setTalking() {},
    capture: (open) => sent.push(["microphone", open]),
    chime: (open) => sent.push(["sound", open]),
    announce: () => { sent.push(["announce"]); return true; },
    answer: (id) => { sent.push(["answer", id]); return true; },
  };
  let bridge;
  const voice = createVoiceController({ connect: (options) => { bridge = options; return session; } });
  voice.configure({ enabled: true, providerDeviceId: "provider" });
  voice.setMode(mode);
  if (run) voice.setToolCallHandler(run);
  await voice.start();
  return { voice, bridge, sent, answers: () => sent.filter(([kind]) => kind === "answer").map(([, id]) => id) };
}

const speech = (id) => ({ id, spoken: true });
const noise = (id) => ({ id, spoken: false });

it("offers an answer to speech ignored on an open microphone, and gives it once", async () => {
  const { voice, bridge, answers } = await live();
  bridge.onIgnored(speech(1));
  expect(voice.state().ignored).toBe(true);
  expect(answers()).toEqual([]);
  voice.answerIgnored();
  voice.answerIgnored();
  expect(voice.state().ignored).toBe(false);
  expect(answers()).toEqual([1]);
});

it("offers only the latest speech and never a noise", async () => {
  const { voice, bridge, answers } = await live();
  bridge.onIgnored(noise(1));
  expect(voice.state().ignored).toBe(false);
  bridge.onIgnored(speech(2));
  bridge.onIgnored(speech(3));
  voice.answerIgnored();
  expect(answers()).toEqual([3]);
});

it("counts Answer as the user asking", async () => {
  const heard = [];
  const { voice, bridge } = await live("open", async ({ unheard = false }) => { heard.push(unheard); return { ok: true }; });
  const call = (id) => bridge.onToolCall({ id, name: "test", arguments: {} });
  voice.announce("Task 7 is finished.");
  await call("before");
  bridge.onIgnored(speech(1));
  await call("during");
  bridge.onIgnored(speech(2));
  voice.answerIgnored();
  await call("after");
  expect(heard).toEqual([true, true, false]);
});

it.each([
  ["the user speaks again", ({ bridge }) => bridge.onSpeechResumed()],
  ["voice replies", ({ bridge }) => bridge.onPlaybackLevel(0.4)],
  ["voice calls a function", ({ bridge }) => { void bridge.onToolCall({ id: "call", name: "test", arguments: {} }); }],
  ["a while passes", () => vi.advanceTimersByTime(12_000)],
  ["Mute", ({ voice }) => voice.setMuted(true)],
  ["Mute and unmute", ({ voice }) => { voice.setMuted(true); voice.setMuted(false); }],
  ["Hold", ({ voice }) => voice.setHold(true)],
  ["Push to talk is chosen", ({ voice }) => voice.setMode("ptt")],
  ["Stop", ({ voice }) => voice.stop()],
])("withdraws the offer when %s", async (_reason, act) => {
  const session = await live();
  session.bridge.onIgnored(speech(1));
  expect(session.voice.state().ignored).toBe(true);
  act(session);
  expect(session.voice.state().ignored).toBe(false);
  session.voice.answerIgnored();
  expect(session.answers()).toEqual([]);
});

it("offers nothing while the microphone is closed, held, or voice is busy", async () => {
  let finish;
  const { voice, bridge } = await live("open", () => new Promise((resolve) => { finish = () => resolve({ ok: true }); }));
  voice.setMuted(true);
  bridge.onIgnored(speech(1));
  expect(voice.state().ignored).toBe(false);
  voice.setMuted(false);
  voice.setHold(true);
  bridge.onIgnored(speech(2));
  expect(voice.state().ignored).toBe(false);
  voice.setHold(false);
  vi.advanceTimersByTime(400);
  bridge.onPlaybackLevel(0.4);
  bridge.onIgnored(speech(3));
  expect(voice.state().ignored).toBe(false);
  bridge.onPlaybackLevel(0);
  const lookup = bridge.onToolCall({ id: "call", name: "test", arguments: {} });
  bridge.onIgnored(speech(4));
  expect(voice.state().ignored).toBe(false);
  finish();
  await lookup;
  bridge.onIgnored(speech(5));
  expect(voice.state().ignored).toBe(true);
  voice.stop();
  bridge.onIgnored(speech(6));
  expect(voice.state().ignored).toBe(false);
});

it("lets no spoken update end an offer or take the place of the answer", async () => {
  const { voice, bridge } = await live();
  bridge.onIgnored(speech(1));
  expect(voice.canAnnounce()).toBe(false);
  voice.answerIgnored();
  expect(voice.canAnnounce()).toBe(false);
  vi.advanceTimersByTime(12_000);
  expect(voice.canAnnounce()).toBe(true);
});

it("answers whatever was ignored after a press, without asking", async () => {
  const { voice, bridge, answers } = await live("ptt");
  voice.press("button");
  voice.release("button");
  bridge.onIgnored(speech(1));
  expect(answers()).toEqual([1]);
  expect(voice.state().ignored).toBe(false);
  voice.press("button");
  voice.release("button");
  bridge.onIgnored(noise(2));
  expect(answers()).toEqual([1, 2]);
});

it("waits for the button to be let go and the microphone to close before asking", async () => {
  const { voice, bridge, sent, answers } = await live("ptt");
  voice.press("button");
  bridge.onIgnored(speech(1));
  bridge.onIgnored(speech(2));
  expect(answers()).toEqual([]);
  voice.release("button");
  expect(sent.slice(-2)).toEqual([["microphone", false], ["answer", 2]]);
  voice.press("button");
  voice.release("button");
  expect(answers()).toEqual([2]);
});

it.each([
  ["Mute", ({ voice }) => { voice.setMuted(true); voice.setMuted(false); }],
  ["Hold", ({ voice }) => { voice.setHold(true); voice.setHold(false); }],
  ["a change of microphone mode", ({ voice }) => { voice.setMode("open"); voice.setMode("ptt"); }],
])("never answers what was said before %s", async (_reason, act) => {
  for (const pressed of [true, false]) {
    const session = await live("ptt");
    session.voice.press("button");
    if (pressed) session.bridge.onIgnored(speech(1));
    else session.voice.release("button");
    act(session);
    session.voice.release("button");
    session.bridge.onIgnored(speech(2));
    expect(session.answers()).toEqual([]);
  }
});

it.each([
  ["Mute", ({ voice }) => { voice.setMuted(true); voice.setMuted(false); }],
  ["Hold", ({ voice }) => { voice.setHold(true); voice.setHold(false); }],
  ["a change of microphone mode", ({ voice }) => { voice.setMode("open"); voice.setMode("ptt"); }],
])("takes no late report of what was said before %s for the next press", async (_reason, act) => {
  // The bridge calls that report a noise, as it does a short word.
  for (const reported of ["during", "after"]) {
    const session = await live("ptt");
    const { voice, bridge, answers } = session;
    voice.press("button");
    act(session);
    voice.press("button");
    if (reported === "during") bridge.onIgnored(noise(1));
    voice.release("button");
    if (reported === "after") bridge.onIgnored(noise(1));
    expect(answers()).toEqual([]);

    voice.press("button");
    vi.advanceTimersByTime(400);
    voice.release("button");
    bridge.onIgnored(speech(2));
    expect(answers()).toEqual([2]);
    vi.advanceTimersByTime(5_000);
    voice.press("button");
    voice.release("button");
    bridge.onIgnored(noise(3));
    expect(answers()).toEqual([2, 3]);
  }
});

it("offers and answers nothing that was on its way during a quick Mute", async () => {
  for (const mode of ["open", "ptt"]) {
    const { voice, bridge, answers } = await live(mode);
    voice.setMuted(true);
    voice.setMuted(false);
    voice.press("button");
    vi.advanceTimersByTime(399);
    bridge.onIgnored(speech(1));
    voice.release("button");
    expect(voice.state().ignored).toBe(false);
    expect(answers()).toEqual([]);
    vi.advanceTimersByTime(1);
    bridge.onIgnored(speech(2));
    voice.answerIgnored();
    expect(answers()).toEqual([2]);
  }
});

it("answers nothing in Push to talk that was said with the microphone open", async () => {
  const { voice, bridge, answers } = await live();
  voice.setMode("ptt");
  bridge.onIgnored(speech(1));
  expect(voice.state().ignored).toBe(false);
  expect(answers()).toEqual([]);
});
