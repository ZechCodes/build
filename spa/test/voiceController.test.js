import { describe, expect, it, vi } from "vitest";
import { createVoiceController } from "../src/core/voiceAgent/controller.js";

function fixture() {
  const ready = Promise.withResolvers();
  const capture = vi.fn();
  const hold = vi.fn();
  const close = vi.fn();
  const announce = vi.fn(() => true);
  const setTalking = vi.fn();
  let attempt;
  const connect = vi.fn((args) => {
    attempt = args;
    return { ready: ready.promise, capture, hold, close, announce, setTalking };
  });
  const voice = createVoiceController({ connect });
  voice.configure({ enabled: true, providerDeviceId: "provider" });
  return { voice, connect, ready, capture, hold, close, announce, setTalking, attempt: () => attempt };
}

describe("voice session controller", () => {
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
    return { ready: Promise.resolve(), capture: vi.fn(), hold: vi.fn(), close: vi.fn() };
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
  voice.setToolCallHandler(run, { tools: () => Promise.reject(new Error("Cache unavailable")) });
  const started = voice.start();
  await expect(attempt().schema()).resolves.toEqual([]);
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
