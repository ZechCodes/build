// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { composerHtml, composerPartIds } from "../src/core/composer.js";
import { clockText, mountComposerVoice } from "../src/core/composerVoice.js";

const IDLE = { phase: "idle", recording: null, error: "", startedAt: null };
const file = new File(["sound"], "voice-message.webm", { type: "audio/webm" });
const READY = { ...IDLE, phase: "ready", recording: { file, durationMs: 4200 } };

function fakeRecorder() {
  const listeners = new Set();
  let current = IDLE;
  const move = (next) => { current = { ...IDLE, ...next }; listeners.forEach((listener) => listener(current)); };
  return {
    move, listeners,
    state: () => current, stream: () => ({}),
    subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    start: vi.fn(), stop: vi.fn(async () => {}), discard: vi.fn(() => move({})),
  };
}

let root, recorder, expansion, release, availability, upload, onChange, onError, unwatch, voice;
const part = (name) => root.querySelector(`#${composerPartIds("message")[name]}`);
const input = () => root.querySelector("#message");
const mount = () => mountComposerVoice(root, {
  ids: { input: "message" }, recorder, expansion, upload, onChange, onError,
  availability: () => availability, now: () => 66_000, watch: () => unwatch,
  createUrl: () => "blob:test", revokeUrl: vi.fn(),
});

beforeEach(() => {
  document.body.innerHTML = `<div id="root">${composerHtml({
    inputId: "message", sendId: "send", hintId: "hint", placeholder: "Message", attachable: true, voice: true,
  })}</div>`;
  root = document.querySelector("#root");
  HTMLMediaElement.prototype.pause = vi.fn();
  HTMLCanvasElement.prototype.getContext = () => null;
  recorder = fakeRecorder();
  release = vi.fn();
  expansion = { expand: vi.fn(), hold: vi.fn(() => release), focus: vi.fn() };
  availability = { enabled: true, reason: "" };
  upload = vi.fn(async () => ({ path: "voice" }));
  onChange = vi.fn();
  onError = vi.fn();
  unwatch = vi.fn();
  input().value = "a draft";
  voice = mount();
});

describe("the composer's voice mode", () => {
  it("counts minutes and seconds", () => {
    expect([0, 9_999, 61_000, 600_000].map(clockText)).toEqual(["0:00", "0:09", "1:01", "10:00"]);
  });

  it("asks for the microphone only when its button is pressed", () => {
    expect(recorder.start).not.toHaveBeenCalled();
    part("mic").click();
    expect(recorder.start).toHaveBeenCalledOnce();
  });

  it("says why the microphone is off, and records nothing", () => {
    availability = { enabled: false, reason: "This model cannot listen." };
    voice.refresh();
    expect(part("mic").getAttribute("aria-label")).toBe("This model cannot listen.");
    expect(part("mic").disabled).toBe(false);
    part("mic").click();
    expect(recorder.start).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith("This model cannot listen.");
  });

  it("covers the field while recording and keeps its draft", () => {
    recorder.move({ phase: "recording", startedAt: 5_000 });
    expect(part("voice").hidden).toBe(false);
    expect(part("voice").querySelector("[role=timer]").textContent).toBe("1:01");
    expect(input().inert).toBe(true);
    expect(input().value).toBe("a draft");
    expect(expansion.expand).toHaveBeenCalled();
    expect(part("voiceStatus").textContent).toBe("Recording");
  });

  it("offers playback, the length and discard after a stop, and has sent nothing", () => {
    recorder.move({ phase: "recording", startedAt: 5_000 });
    recorder.move(READY);
    expect(unwatch).toHaveBeenCalledOnce();
    expect(part("voice").querySelector("[data-voice=play]").getAttribute("aria-label")).toBe("Play recording");
    expect(part("voice").textContent).toContain("0:04");
    expect(upload).not.toHaveBeenCalled();
  });

  it("gives the draft and the focus back on discard", () => {
    recorder.move(READY);
    const discard = part("voice").querySelector("[data-voice=discard]");
    discard.focus();
    discard.click();
    expect(recorder.discard).toHaveBeenCalledOnce();
    expect(part("voice").hidden).toBe(true);
    expect(input().inert).toBe(false);
    expect(input().value).toBe("a draft");
    expect(expansion.focus).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalled();
  });

  it("uploads a recording once, however often its send is retried", async () => {
    expect(await voice.attachment()).toBeNull();
    recorder.move(READY);
    expect(await voice.attachment()).toEqual({ path: "voice" });
    await voice.attachment();
    expect(upload).toHaveBeenCalledExactlyOnceWith(file, expect.any(String));
  });

  it("tries the upload again after it failed, with the recording kept", async () => {
    recorder.move(READY);
    upload.mockRejectedValueOnce(new Error("offline"));
    await expect(voice.attachment()).rejects.toThrow("offline");
    expect(voice.phase()).toBe("ready");
    expect(await voice.attachment()).toEqual({ path: "voice" });
  });

  it("keeps a finished recording when the recipient can no longer hear it", () => {
    recorder.move(READY);
    availability = { enabled: false, reason: "This model cannot listen." };
    voice.refresh();
    expect(voice.phase()).toBe("ready");
    expect(part("voice").hidden).toBe(false);
  });

  it("reports a refused microphone", () => {
    recorder.move({ error: "No microphone was found." });
    expect(onError).toHaveBeenCalledWith("No microphone was found.");
  });

  it("stops recording when the composer goes away, and shows the review where it is next drawn", () => {
    recorder.move({ phase: "recording", startedAt: 5_000 });
    voice.dispose();
    expect(recorder.stop).toHaveBeenCalledOnce();
    expect(recorder.listeners.size).toBe(0);
    recorder.move(READY);
    voice = mount();
    expect(part("voice").querySelector("[data-voice=play]")).not.toBeNull();
  });

  it("drops a permission request nobody is waiting for", () => {
    recorder.move({ phase: "requesting" });
    voice.dispose();
    expect(recorder.discard).toHaveBeenCalledOnce();
  });
});
