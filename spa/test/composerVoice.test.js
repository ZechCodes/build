// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { composerHtml, composerPartIds } from "../src/core/composer.js";
import { clockText, mountComposerVoice } from "../src/core/composerVoice.js";
import { READY, fakeRecorder, voiceFile as file } from "./voiceRecorderFake.js";

let offered, root, recorder, expansion, release, availability, upload, onChange, onError, unwatch, voice, text;
const part = (name) => root.querySelector(`#${composerPartIds("message")[name]}`);
const control = (name) => part("voice").querySelector(`[data-voice=${name}]`);
/** What the recording's text is doing, as core/recordingText.js tells it. */
const says = (state) => { text.current = state; text.tell(); };
const input = () => root.querySelector("#message");
const mount = () => mountComposerVoice(root, {
  ids: { input: "message" }, recorder, expansion, upload, onChange, onError,
  availability: () => availability, offered: () => offered, text, now: () => 66_000, watch: () => unwatch,
  createUrl: () => "blob:test", revokeUrl: vi.fn(),
});

const OFF = { enabled: false, reason: "This model cannot listen." };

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
  offered = true;
  upload = vi.fn(async () => ({ path: "voice" }));
  onChange = vi.fn();
  onError = vi.fn();
  unwatch = vi.fn();
  text = { current: { phase: "none" }, tell: () => {}, state: () => text.current, start: vi.fn(), subscribe: (listener) => { text.tell = listener; return () => {}; } };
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

  it("starts out hidden in the markup, so an unavailable microphone never flashes", () => {
    expect(composerHtml({ inputId: "x", sendId: "s", hintId: "h", placeholder: "", voice: true })).toMatch(/class="composer-mic"[^>]* hidden>/);
  });

  it("shows the microphone only while it can be used", () => {
    expect(part("mic").hidden).toBe(false);
    availability = OFF;
    voice.refresh();
    expect(part("mic").hidden).toBe(true);
    part("mic").click();
    expect(recorder.start).not.toHaveBeenCalled();
    availability = { enabled: true, reason: "" };
    voice.refresh();
    expect(part("mic").hidden).toBe(false);
    offered = false;
    voice.refresh();
    expect(part("mic").hidden).toBe(true);
  });

  it.each(["requesting", "recording", "ready"])("keeps the microphone while a recording is %s", (phase) => {
    recorder.move(phase === "ready" ? READY : { phase, startedAt: 5_000 });
    availability = OFF;
    voice.refresh();
    expect(part("mic").hidden).toBe(false);
    expect(part("mic").getAttribute("aria-disabled")).toBe("true");
    recorder.move({ phase: "idle" });
    expect(part("mic").hidden).toBe(true);
  });

  it("gives a hidden microphone's focus to the message field", () => {
    part("mic").focus();
    availability = OFF;
    voice.refresh();
    expect(document.activeElement).toBe(input());
  });

  it("leaves the focus alone when it is elsewhere", () => {
    part("attach").querySelector("button").focus();
    const held = document.activeElement;
    availability = OFF;
    voice.refresh();
    expect(document.activeElement).toBe(held);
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

  it("keeps live dictation in the typing field with one Stop and a quiet changing tail", () => {
    part("mic").focus();
    says({ phase: "none", live: true });
    recorder.move({ phase: "recording", startedAt: 5_000, maxMs: 150_000 });
    expect(part("voice").hidden).toBe(true);
    expect(input().inert).toBe(false);
    expect(document.activeElement).toBe(part("mic"));
    expect(part("mic").getAttribute("aria-label")).toBe("Stop dictation");
    expect(part("mic").getAttribute("aria-pressed")).toBe("true");
    expect(part("mic").querySelector(".dictation-wave")).not.toBeNull();
    input().focus();
    input().setSelectionRange(2, 5, "backward");
    const hear = (partial) => says({ phase: "none", live: true, settled: "First.", partial, level: .4 });
    hear("Read");
    const preview = root.querySelector(".dictation-preview");
    expect(preview.textContent).toBe("a draft First. Read");
    hear("<img> again");
    expect(preview.querySelector("img")).toBeNull();
    expect(preview.querySelector(".dictation-partial").textContent).toBe("<img> again");
    expect(input().value).toBe("a draft");
    expect([input().selectionStart, input().selectionEnd, input().selectionDirection]).toEqual([2, 5, "backward"]);
    input().value = "edited ";
    input().dispatchEvent(new Event("input"));
    expect(preview.textContent).toBe("edited First. <img> again");
    input().value = "recovered";
    availability = OFF;
    voice.refresh();
    expect(preview.textContent).toBe("recovered First. <img> again");
    part("mic").click();
    expect(recorder.stop).toHaveBeenCalledOnce();
    says({ ...text.current, phase: "working" });
    recorder.move(READY);
    expect(voice.phase()).toBe("transcribing");
    expect(part("voice").hidden).toBe(true);
    expect(part("mic").getAttribute("aria-label")).toBe("Finishing dictation");
    expect(part("mic").getAttribute("aria-disabled")).toBe("true");
    expect(part("mic").querySelector(".composer-voice-busy")).not.toBeNull();
    expect(document.activeElement).toBe(input());
    says({ phase: "failed", message: "Device away" });
    expect(root.querySelector(".dictation-preview")).toBeNull();
    expect(part("voice").textContent).toContain("Device away");
    expect(control("retry")).not.toBeNull();
    expect(input().value).toBe("recovered");
    recorder.move({});
    expect(part("mic").hasAttribute("aria-pressed")).toBe(false);
    expect(release).toHaveBeenCalled();
  });

  it("drops the preview and releases the expanded field with the composer", () => {
    says({ phase: "none", live: true, partial: "Starting" });
    recorder.move({ phase: "recording", startedAt: 5_000 });
    expect(root.querySelector(".dictation-preview").textContent).toBe("a draft Starting");
    voice.dispose();
    expect(root.querySelector(".dictation-preview")).toBeNull();
    expect(input().value).toBe("a draft");
    expect(recorder.stop).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
  });

  it("announces a lost live connection without stopping the recording", () => {
    says({ phase: "none", live: true });
    recorder.move({ phase: "recording", startedAt: 5_000 });
    says({ ...text.current, interrupted: true });
    expect(part("voiceStatus").textContent).toMatch(/Still recording.*retry/);
    expect(part("mic").getAttribute("aria-label")).toBe("Stop dictation");
    expect(recorder.stop).not.toHaveBeenCalled();
    expect(input().inert).toBe(false);
  });

  it("shows how long a limited recording can be", () => {
    recorder.move({ phase: "recording", startedAt: 5_000, maxMs: 150_000 });
    expect(part("voice").querySelector("[role=timer]").textContent).toBe("1:01 / 2:30");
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

  it("stops a recording from its own button", () => {
    recorder.move({ phase: "recording", startedAt: 5_000 });
    const stop = control("stop");
    expect([stop.type, stop.title, stop.getAttribute("aria-label")]).toEqual(["button", "Stop recording", "Stop recording"]);
    stop.click();
    expect(recorder.stop).toHaveBeenCalledOnce();
    expect(recorder.discard).not.toHaveBeenCalled();
  });

  it("keeps discard first in every state, and stop last", () => {
    const controls = () => [...part("voice").querySelectorAll("button")].map(({ dataset }) => dataset.voice);
    recorder.move({ phase: "recording", startedAt: 5_000 });
    expect(controls()).toEqual(["discard", "stop"]);
    expect([...part("voice").children].map(({ className }) => className.split(" ").at(-1)))
      .toEqual(["composer-voice-discard", "composer-voice-time", "composer-voice-wave", "composer-voice-stop"]);
    recorder.move(READY);
    expect(controls()).toEqual(["discard", "play"]);
    says({ phase: "working" });
    expect(controls()).toEqual(["discard"]);
    says({ phase: "failed", message: "No answer." });
    expect(controls()).toEqual(["discard", "sound", "retry"]);
    for (const state of ["working", "failed"]) {
      says({ phase: state, message: "" });
      expect(part("voice").firstElementChild).toBe(control("discard"));
    }
  });

  it("moves the focus from the microphone to Stop, and only from there", () => {
    part("mic").focus();
    recorder.move({ phase: "recording", startedAt: 5_000 });
    expect(document.activeElement).toBe(control("stop"));
    recorder.move({});
    root.querySelector("#send").disabled = false;
    root.querySelector("#send").focus();
    recorder.move({ phase: "recording", startedAt: 5_000 });
    expect(document.activeElement).toBe(root.querySelector("#send"));
  });

  it("never leaves the focus lost, or on discard, as the recording moves on", () => {
    recorder.move({ phase: "recording", startedAt: 5_000 });
    control("stop").focus();
    recorder.move(READY);
    expect(document.activeElement).toBe(control("play"));
    says({ phase: "working" });
    expect(document.activeElement).toBe(part("voice"));
    says({ phase: "failed", message: "No answer." });
    expect(document.activeElement).toBe(control("retry"));
    says({ phase: "working" });
    expect(document.activeElement).toBe(part("voice"));
    recorder.move({});
    expect(expansion.focus).toHaveBeenCalledOnce();
  });

  it("does not take the focus when the recording moves on without it", () => {
    recorder.move({ phase: "recording", startedAt: 5_000 });
    recorder.move(READY);
    says({ phase: "failed", message: "No answer." });
    expect(document.activeElement).toBe(document.body);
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
