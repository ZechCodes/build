// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { createVoiceController } from "../src/core/voiceAgent/controller.js";
import { mountVoiceLifecycle } from "../src/core/voiceAgent/lifecycle.js";

let dispose;
afterEach(() => {
  dispose?.();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

async function fixture(phone = false) {
  const viewport = new EventTarget();
  viewport.matches = phone;
  vi.stubGlobal("matchMedia", () => viewport);
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const close = vi.fn();
  const capture = vi.fn();
  const voice = createVoiceController({ connect: () => ({
    ready: Promise.resolve(), capture, chime: vi.fn(), hold: vi.fn(), setTalking: vi.fn(), close,
  }) });
  voice.configure({ enabled: true, providerDeviceId: "provider" });
  voice.setShortcut({ code: "KeyB", altKey: true });
  const stop = mountVoiceLifecycle(voice);
  dispose = () => { voice.stop(); stop(); };
  await voice.start();
  return { voice, close, capture, viewport, hide: () => {
    hidden.mockReturnValue(true);
    document.dispatchEvent(new Event("visibilitychange"));
  } };
}

function key(target, type, options = {}) {
  target.dispatchEvent(new KeyboardEvent(type, { code: "KeyB", altKey: true, bubbles: true, ...options }));
}

it("keeps open mic on a hidden desktop with the tab indicator", async () => {
  document.title = "Build";
  const { voice, close, hide } = await fixture();
  hide();
  expect(voice.state()).toMatchObject({ mic: "ready", connection: "live" });
  expect(document.title).toBe("Listening · Build");
  expect(close).not.toHaveBeenCalled();
  window.dispatchEvent(new Event("pagehide"));
  expect(close).toHaveBeenCalledOnce();
  expect(document.title).toBe("Build");
});

it("opens PTT only outside editors, closes on modifier release and ignores retained repeats after blur", async () => {
  const { voice, hide } = await fixture();
  voice.setMode("ptt");
  const editor = document.createElement("textarea");
  document.body.append(editor);
  key(editor, "keydown");
  expect(voice.state().pressed).toBe(false);
  key(window, "keydown");
  expect(voice.state().pressed).toBe(true);
  key(window, "keyup", { code: "AltLeft", altKey: false });
  expect(voice.state().pressed).toBe(false);
  key(window, "keydown");
  window.dispatchEvent(new Event("blur"));
  key(window, "keydown", { repeat: true });
  expect(voice.state().pressed).toBe(false);
  key(window, "keydown");
  hide();
  expect(voice.state()).toMatchObject({ pressed: false, mic: "muted", connection: "live" });
});

it("releases the phone slot when hidden and requires an explicit resume", async () => {
  const { voice, close, hide } = await fixture(true);
  hide();
  expect(close).toHaveBeenCalledOnce();
  expect(voice.state()).toMatchObject({ connection: "failed", error: "audio_interrupted" });
});

it("ends a shortcut hold on a visible page at each crossing of the phone breakpoint", async () => {
  const { voice, capture, viewport } = await fixture();
  voice.setMode("ptt");
  for (const matches of [true, false]) {
    key(window, "keydown");
    expect(capture).toHaveBeenLastCalledWith(true);
    viewport.matches = matches;
    viewport.dispatchEvent(new Event("change"));
    expect(voice.state()).toMatchObject({ pressed: false, connection: "live" });
    expect(capture).toHaveBeenLastCalledWith(false);
    key(window, "keyup");
  }
});
