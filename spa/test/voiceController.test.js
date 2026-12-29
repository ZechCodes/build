import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createBuildVoiceDispatch } from "../src/core/voiceAgent/buildDispatch.js";
import { createVoiceController } from "../src/core/voiceAgent/controller.js";

function fixture() {
  const ready = Promise.withResolvers();
  const capture = vi.fn();
  const hold = vi.fn();
  const close = vi.fn();
  const announce = vi.fn(() => true);
  const setTalking = vi.fn();
  const endTurn = vi.fn();
  let attempt;
  const connect = vi.fn((args) => {
    attempt = args;
    return { ready: ready.promise, capture, chime: vi.fn(), hold, close, announce, setTalking, endTurn, answer: () => true };
  });
  const voice = createVoiceController({ connect });
  voice.configure({ enabled: true, providerDeviceId: "provider" });
  return { voice, connect, ready, capture, hold, close, announce, setTalking, endTurn, attempt: () => attempt };
}

describe("voice session controller", () => {
  it.each([
    ["explicit Stop", (voice) => voice.stop({ deliberate: true }), "stop"],
    ["consent revocation", (voice) => voice.revokeLogging(), "revoke"],
  ])("closes on %s before abort without emitting a cleanup gate", async (_action, stop, reason) => {
    const { voice, ready, capture, close, attempt } = fixture();
    const start = voice.start();
    ready.resolve();
    await start;
    capture.mockClear();
    close.mockImplementation(() => expect(attempt().signal.aborted).toBe(false));
    stop(voice);
    expect(close).toHaveBeenCalledExactlyOnceWith(reason);
    expect(capture).not.toHaveBeenCalled();
    expect(attempt().signal.aborted).toBe(true);
    expect(voice.state().connection).toBe("off");
  });

  it("starts once, publishes from one instance, and fences late readiness on Stop", async () => {
    const { voice, connect, ready, close, attempt } = fixture();
    const listener = vi.fn();
    const unsubscribe = voice.subscribe(listener);
    const start = voice.start();
    await voice.start();
    expect(connect).toHaveBeenCalledTimes(1);
    expect(attempt().providerDeviceId).toBe("provider");
    expect(listener).toHaveBeenLastCalledWith(expect.objectContaining({ connection: "opening" }));
    voice.stop();
    expect(attempt().signal.aborted).toBe(true);
    expect(close).toHaveBeenCalledTimes(1);
    unsubscribe();
    ready.resolve();
    await start;
    expect(voice.state().connection).toBe("off");
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it("only opens PTT for the current press and gives explicit mute precedence", async () => {
    const { voice, ready, capture, attempt } = fixture();
    voice.setMode("ptt");
    const start = voice.start();
    ready.resolve();
    await start;
    const button = Symbol("button");
    expect(attempt().canSend()).toBe(false);
    expect(voice.press(button)).toBe(true);
    expect(attempt().canSend()).toBe(true);
    voice.release(Symbol("other"));
    expect(attempt().canSend()).toBe(true);
    voice.setMuted(true);
    expect(attempt().canSend()).toBe(false);
    expect(capture).toHaveBeenLastCalledWith(false);
    expect(voice.press(button)).toBe(false);
    voice.setMuted(false);
    expect(attempt().canSend()).toBe(false);
    expect(voice.press(button)).toBe(true);
    voice.release();
    expect(attempt().canSend()).toBe(false);
  });

  it("says that the microphone is opening until its sound is sent, and never once voice is off", async () => {
    const { voice, ready, attempt } = fixture();
    const start = voice.start();
    ready.resolve();
    await start;
    attempt().onOpening(true);
    expect(voice.state()).toMatchObject({ mic: "ready", opening: true });
    attempt().onOpening(false);
    expect(voice.state().opening).toBe(false);
    attempt().onOpening(true);
    voice.stop();
    expect(voice.state().opening).toBe(false);
    attempt().onOpening(true);
    expect(voice.state().opening).toBe(false);
  });

  it("aborts tool work during Hold and ignores its late result after release", async () => {
    const { voice, ready, hold, attempt } = fixture();
    const work = Promise.withResolvers();
    const run = vi.fn(() => work.promise);
    voice.setToolCallHandler(run);
    const start = voice.start();
    ready.resolve();
    await start;
    const call = attempt().onToolCall({ id: "one", name: "test", arguments: {} });
    const context = run.mock.calls[0][1];
    voice.setHold(true);
    expect(hold).toHaveBeenLastCalledWith(true);
    expect(context.signal.aborted).toBe(true);
    expect(context.isCurrent()).toBe(false);
    await expect(attempt().onToolCall({ id: "two" })).resolves.toEqual({ error: "held" });
    voice.setHold(false);
    work.resolve({ ok: true });
    await expect(call).resolves.toEqual({ error: "held" });
    expect(attempt().canSend()).toBe(true);
  });
});

it("announces only on a live, free session and lets push to talk silence it", async () => {
  const { voice, ready, announce, setTalking, attempt } = fixture();
  const work = Promise.withResolvers();
  voice.setToolCallHandler(() => work.promise);
  voice.setMode("ptt");
  expect(voice.announce("Task 7 is finished.")).toBe(false);
  const start = voice.start();
  expect(voice.announce("Task 7 is finished.")).toBe(false);
  ready.resolve();
  await start;
  expect(voice.announce("Task 7 is finished.")).toBe(true);
  expect(announce).toHaveBeenCalledExactlyOnceWith("Task 7 is finished.");

  const button = Symbol("button");
  voice.press(button);
  expect(setTalking).toHaveBeenLastCalledWith(true);
  expect(voice.announce("Pressed")).toBe(false);
  voice.release(button);
  expect(setTalking).toHaveBeenLastCalledWith(false);

  voice.setHold(true);
  expect(voice.announce("Held")).toBe(false);
  voice.setHold(false);

  const call = attempt().onToolCall({ id: "one", name: "test", arguments: {} });
  expect(voice.announce("Working")).toBe(false);
  work.resolve({ ok: true });
  await call;
  voice.setMuted(true);
  expect(voice.announce("Muted input still hears updates.")).toBe(true);
  voice.stop();
  expect(voice.announce("Off")).toBe(false);
  expect(announce).toHaveBeenCalledTimes(2);
});

it("requires fresh approval if the disclosed destination changes", () => {
  const { voice, connect } = fixture();
  const destination = { label: "First machine", model: "Voice" };
  voice.configure({ destination });
  voice.configure({ destination: { ...destination, label: "Replacement machine" } });
  voice.start({ destination });
  expect(connect).not.toHaveBeenCalled();
  expect(voice.state().error).toBe("destination_changed");
});

it("requires deliberate takeover, forwards its opaque choice, and recovers with the mic gated", async () => {
  const { voice, ready, connect, attempt } = fixture();
  const started = voice.start();
  ready.reject(Object.assign(new Error("busy"), { code: "takeover_available", takeover: "opaque-choice" }));
  await started;
  expect(voice.state()).toMatchObject({ connection: "failed", canTakeOver: true });
  connect.mockImplementationOnce((options) => {
    expect(options.takeover).toBe("opaque-choice");
    return { ready: Promise.resolve(), capture: vi.fn(), chime: vi.fn(), hold: vi.fn(), close: vi.fn() };
  });
  await voice.start({ takeover: true });
  expect(attempt().canSend()).toBe(false);
  expect(voice.state().mic).toBe("muted");
  voice.setMuted(false);
  expect(voice.state().mic).toBe("ready");
});

it("fails closed on schema read errors and fences retired calls", async () => {
  const { voice, ready, attempt } = fixture();
  const run = vi.fn(() => new Promise(() => {}));
  const unavailable = () => Promise.reject(new Error("Cache unavailable"));
  voice.setToolCallHandler(run, { tools: unavailable, startingMap: unavailable });
  const started = voice.start();
  await expect(attempt().schema()).resolves.toEqual([]);
  await expect(attempt().startingMap()).resolves.toBeUndefined();
  ready.resolve();
  await started;
  const call = attempt().onToolCall({ id: "retired", name: "read", arguments: {} });
  attempt().onToolRetired("retired", "cancelled");
  await expect(call).resolves.toEqual({ error: "cancelled" });
  expect(run.mock.calls[0][1].isCurrent()).toBe(false);
});

it("clears the previous account's voice intent and tool registration on reset", async () => {
  const { voice, ready, attempt } = fixture();
  voice.setMode("ptt");
  voice.setShortcut({ code: "KeyB" });
  voice.setMuted(true);
  const run = vi.fn();
  voice.setToolCallHandler(run, { tools: [{ name: "read" }] });
  voice.reset();
  expect(voice.state()).toMatchObject({
    enabled: false, canStart: false, mode: "open", muted: false, shortcut: null, destination: null,
  });
  voice.configure({ enabled: true, providerDeviceId: "another-account" });
  const started = voice.start();
  await expect(attempt().schema()).resolves.toEqual([]);
  ready.resolve();
  await started;
  await expect(attempt().onToolCall({ id: "one", name: "read" })).resolves.toEqual({ error: "unavailable" });
  expect(run).not.toHaveBeenCalled();
});

async function changesAfterAnUpdate(plan = {}) {
  const { voice, ready, attempt } = fixture();
  const effect = vi.fn(() => ({ status: "filed" }));
  const ask = vi.fn();
  const permissions = {};
  voice.setToolCallHandler(createBuildVoiceDispatch({ preview: ask, report: vi.fn(), revision: () => 1,
    prepare: async () => ({ title: "Create a task", execute: (commit) => commit(effect), ...plan }),
    policy: () => ({ check: async (name) => ({ choice: permissions[name] || "always", revision: 1, settings: { enabled: true } }),
      dispatch: async (_, run) => ({ status: "ran", value: await run({ revision: 1 }) }) }),
  }));
  const start = voice.start();
  ready.resolve();
  await start;
  voice.announce("Task 7 is finished.");
  let id = 0;
  const change = (call) => attempt().onToolCall({ id: String(id += 1), name: "create_task",
    arguments: { title: "Fix the layout" }, ...call });
  const lookUp = () => change({ name: "get_context", arguments: {} });
  return { voice, attempt, effect, ask, change, lookUp, permissions };
}

it("stops asking once a question is approved on screen, until the next update", async () => {
  const { voice, effect, ask, change } = await changesAfterAnUpdate();
  ask.mockResolvedValue(true);
  expect(await change()).toEqual({ status: "filed" });
  expect(await change()).toEqual({ status: "filed" });
  expect(ask).toHaveBeenCalledOnce();

  effect.mockClear();
  expect(await change({ unprompted: true })).toEqual({ error: "user_must_ask" });
  expect(effect).not.toHaveBeenCalled();

  voice.announce("Task 8 is finished.");
  await change();
  expect(ask).toHaveBeenCalledTimes(2);
  voice.stop();
});

it("keeps asking after a question is declined, dismissed or ignored", async () => {
  const { voice, attempt, effect, ask, change } = await changesAfterAnUpdate();
  ask.mockResolvedValueOnce(false);
  expect(await change()).toEqual({ error: "declined" });
  ask.mockResolvedValueOnce(null);
  expect(await change()).toEqual({ error: "stale" });
  const answer = Promise.withResolvers();
  ask.mockReturnValueOnce(answer.promise);
  const ignored = change({ id: "ignored" });
  await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(3));
  attempt().onToolRetired("ignored", "expired");
  answer.resolve(null);
  expect(await ignored).toEqual({ error: "expired" });
  expect(effect).not.toHaveBeenCalled();

  ask.mockResolvedValueOnce(true);
  await change();
  expect(ask).toHaveBeenCalledTimes(4);
  voice.stop();
});

it.each(["always", "ask"])("keeps asking for changes after a lookup set to %s", async (choice) => {
  const { voice, effect, ask, change, lookUp, permissions } = await changesAfterAnUpdate();
  permissions.get_context = choice;
  ask.mockResolvedValue(true);
  expect(await lookUp()).toEqual({ status: "filed" });
  expect(effect).toHaveBeenCalledOnce();

  ask.mockClear();
  ask.mockResolvedValue(false);
  expect(await change()).toEqual({ error: "declined" });
  expect(ask).toHaveBeenCalledOnce();
  expect(effect).toHaveBeenCalledOnce();
  voice.stop();
});

it("counts a confirmed review verdict as an approval, and a declined one not", async () => {
  const plan = {};
  const { voice, ask, change } = await changesAfterAnUpdate(plan);
  const verdict = { name: "submit_verdict", arguments: { task: "#1", revision: 1, verdict: "approve" } };
  ask.mockResolvedValue(false);
  plan.confirm = async () => ({ error: "declined" });
  expect(await change(verdict)).toEqual({ error: "declined" });
  delete plan.confirm;
  await change();
  expect(ask).toHaveBeenCalledOnce();

  plan.confirm = async () => async () => ({ status: "verdict_queued" });
  expect(await change(verdict)).toEqual({ status: "verdict_queued" });
  delete plan.confirm;
  expect(await change()).toEqual({ status: "filed" });
  expect(ask).toHaveBeenCalledOnce();
  voice.stop();
});

it("tells each call when the user last spoke or pressed, which approving a question is not", async () => {
  const { voice, ready, attempt } = fixture();
  const run = vi.fn(async (_call, controls) => { controls.approved(); return { ok: true }; });
  voice.setToolCallHandler(run);
  const start = voice.start();
  ready.resolve();
  await start;
  let id = 0;
  const heardAt = async () => {
    await attempt().onToolCall({ id: String(id += 1), name: "test", arguments: {} });
    return run.mock.lastCall[0].heardAt;
  };
  expect(await heardAt()).toBe(-Infinity);
  expect(await heardAt()).toBe(-Infinity);

  const beforeSpeech = performance.now();
  attempt().onHeard();
  const spoke = await heardAt();
  expect(spoke).toBeGreaterThanOrEqual(beforeSpeech);
  expect(await heardAt()).toBe(spoke);

  voice.setMode("ptt");
  attempt().onHeard();
  expect(await heardAt()).toBe(spoke);
  voice.press("button");
  expect(await heardAt()).toBeGreaterThan(spoke);
  voice.stop();
});

it("passes on that the answers were too long, unless nobody asked for them", async () => {
  const { voice, ready, attempt } = fixture();
  const onResultsTooLong = vi.fn();
  voice.setToolCallHandler(vi.fn(), { onResultsTooLong });
  const start = voice.start();
  ready.resolve();
  await start;
  const session = attempt();
  session.onResultsTooLong();
  expect(onResultsTooLong).toHaveBeenCalledOnce();
  expect(voice.state().connection).toBe("live");

  voice.announce("Task 7 is finished.");
  session.onResultsTooLong();
  expect(onResultsTooLong).toHaveBeenCalledOnce();
  session.onHeard();
  session.onResultsTooLong();
  expect(onResultsTooLong).toHaveBeenCalledTimes(2);

  voice.stop();
  session.onResultsTooLong();
  expect(onResultsTooLong).toHaveBeenCalledTimes(2);
});

it("passes on that speech was missed, while voice is on", async () => {
  const { voice, ready, attempt } = fixture();
  const onSpeechMissed = vi.fn();
  voice.setToolCallHandler(vi.fn(), { onSpeechMissed });
  const start = voice.start();
  ready.resolve();
  await start;
  const session = attempt();
  session.onSpeechMissed();
  expect(onSpeechMissed).toHaveBeenCalledOnce();
  voice.stop();
  session.onSpeechMissed();
  expect(onSpeechMissed).toHaveBeenCalledOnce();
});

it("marks calls that arrive after an update until this app hears the user or a press", async () => {
  const { voice, ready, announce, attempt } = fixture();
  const run = vi.fn(async () => ({ ok: true }));
  voice.setToolCallHandler(run);
  const start = voice.start();
  ready.resolve();
  await start;
  let id = 0;
  const unheard = async () => {
    await attempt().onToolCall({ id: String(id += 1), name: "test", arguments: {} });
    return run.mock.lastCall[0].unheard;
  };
  expect(await unheard()).toBeUndefined();

  voice.announce("Task 7 is finished.");
  expect(await unheard()).toBe(true);
  expect(await unheard()).toBe(true);
  attempt().onHeard();
  expect(await unheard()).toBeUndefined();

  announce.mockReturnValueOnce(false);
  voice.announce("Not sent.");
  expect(await unheard()).toBeUndefined();

  voice.setMode("ptt");
  voice.announce("Task 8 is finished.");
  attempt().onHeard();
  expect(await unheard()).toBe(true);
  voice.press("button");
  expect(await unheard()).toBeUndefined();
  voice.stop();
});

it("tells a call when the user began speaking, not when it arrived", async () => {
  const clock = vi.spyOn(performance, "now");
  const { voice, ready, attempt } = fixture();
  const handler = vi.fn(async () => ({ status: "ran" }));
  voice.setToolCallHandler(handler, { tools: [] });
  clock.mockReturnValue(50_000);
  const start = voice.start();
  ready.resolve();
  await start;
  for (let now = 60_000; now <= 62_000; now += 40) { clock.mockReturnValue(now); attempt().onHeard(); }
  clock.mockReturnValue(63_000);
  await attempt().onToolCall({ id: "one", name: "get_context", arguments: {} });
  await attempt().onToolCall({ id: "two", name: "send_instruction", arguments: {} });
  expect(handler.mock.calls.map(([call]) => call.spokenSince)).toEqual([60_000, 60_000]);
  clock.mockRestore();
  voice.stop();
});

describe("a request that reaches a limit", () => {
  const refused = { error: "invalid_arguments" };

  async function live({ mode = "open", answer = refused } = {}) {
    const clock = vi.spyOn(performance, "now");
    onTestFinished(() => clock.mockRestore());
    let time = 50_000;
    clock.mockImplementation(() => time);
    const f = fixture();
    const handler = vi.fn(async () => answer);
    const onStopped = vi.fn();
    f.voice.setToolCallHandler(handler, { tools: [], onStopped });
    f.voice.setMode(mode);
    const start = f.voice.start();
    f.ready.resolve();
    await start;
    onTestFinished(() => f.voice.stop());
    let id = 0;
    const call = (over) => f.attempt().onToolCall({ id: `call_${id += 1}`, name: "navigate", arguments: {}, ...over });
    const calls = async (count, over) => {
      const answers = [];
      for (let at = 0; at < count; at += 1) answers.push(await call(over));
      return answers;
    };
    const speak = (ms = 1_000) => {
      time += 3_000;
      for (let spent = 0; spent < ms; spent += 40) { time += 40; f.attempt().onHeard(); }
      time += 700;
    };
    return { ...f, handler, onStopped, calls, speak };
  }

  it("ends the turn, and leaves the session, the microphone and Mute as they were", async () => {
    const { voice, connect, close, capture, endTurn, onStopped, calls } = await live();
    const before = voice.state();
    capture.mockClear();
    expect(await calls(3)).toEqual([refused, refused, undefined]);
    expect(endTurn).toHaveBeenCalledExactlyOnceWith("call_3");
    expect(onStopped).toHaveBeenCalledExactlyOnceWith({ limit: "refusals", done: [] });
    expect(voice.state()).toEqual(before);
    expect(capture).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    expect(connect).toHaveBeenCalledOnce();
  });

  it("keeps Mute on for a user who muted while it ran", async () => {
    const { voice, calls } = await live();
    voice.setMuted(true);
    await calls(3);
    expect(voice.state()).toMatchObject({ connection: "live", muted: true, mic: "muted" });
  });

  it("takes the next request the user speaks", async () => {
    const { handler, calls, speak } = await live();
    await calls(4);
    expect(handler).toHaveBeenCalledTimes(3);
    speak();
    expect(await calls(2)).toEqual([refused, refused]);
  });

  it.each([300, 360, 520])("takes a reply of %i ms after a stop, with limits of its own", async (ms) => {
    const { handler, onStopped, calls, speak } = await live();
    speak();
    await calls(4);
    const [first] = handler.mock.calls.at(-1);
    speak(ms);
    expect(await calls(3)).toEqual([refused, refused, undefined]);
    expect(onStopped).toHaveBeenCalledTimes(3);
    // The user may have opened another page since they last said what they want.
    if (ms < 500) expect(handler.mock.calls.at(-1)[0].spokenSince).toBe(first.spokenSince);
  });

  it("takes the next request the user presses to make", async () => {
    const { voice, calls } = await live({ mode: "ptt" });
    voice.press("button");
    voice.release("button");
    expect(await calls(4)).toEqual([refused, refused, undefined, undefined]);
    voice.press("button");
    expect(await calls(1)).toEqual([refused]);
  });

  it("takes the request the user presses Answer for, however short it was", async () => {
    const { voice, attempt, calls, speak } = await live();
    speak();
    await calls(2);
    speak(400);
    attempt().onIgnored({ id: 1, spoken: true });
    voice.answerIgnored();
    expect(await calls(2)).toEqual([refused, refused]);
  });

  it("is still the same request after a spoken update, a noise, Mute or Hold", async () => {
    const { voice, handler, calls, speak } = await live();
    await calls(2);
    expect(voice.announce("Task 7 is finished.")).toBe(true);
    voice.setMuted(true);
    voice.setMuted(false);
    voice.setHold(true);
    voice.setHold(false);
    speak(120);
    expect(await calls(2)).toEqual([undefined, undefined]);
    expect(handler).toHaveBeenCalledTimes(3);
  });

  it("ends a reply that speaks an update without telling the user of a request they didn't make", async () => {
    const { endTurn, onStopped, calls } = await live();
    expect(await calls(3, { unprompted: true })).toEqual([refused, refused, undefined]);
    expect(endTurn).toHaveBeenCalledOnce();
    expect(onStopped).not.toHaveBeenCalled();
  });

  it("says nothing once voice was stopped", async () => {
    const late = Promise.withResolvers();
    const { voice, endTurn, onStopped, handler, calls } = await live();
    await calls(2);
    handler.mockReturnValueOnce(late.promise);
    const last = calls(1);
    voice.stop();
    late.resolve(refused);
    await last;
    expect(endTurn).not.toHaveBeenCalled();
    expect(onStopped).not.toHaveBeenCalled();
  });

  it("says nothing when voice is stopped while a stop waits for another call", async () => {
    const { voice, endTurn, onStopped, handler, calls } = await live();
    handler.mockReturnValueOnce(new Promise(() => {}));
    const slow = calls(1);
    const last = calls(3);
    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(4));
    voice.stop();
    expect(await slow).toEqual([{ error: "cancelled" }]);
    expect((await last).at(-1)).toBeUndefined();
    expect(endTurn).not.toHaveBeenCalled();
    expect(onStopped).not.toHaveBeenCalled();
  });
});
