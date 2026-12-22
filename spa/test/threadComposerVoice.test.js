// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { composerHtml } from "../src/core/composer.js";
import { voiceAvailability } from "../src/core/voiceAvailability.js";
import { fakeRecorder, mockVoiceBrowser, READY, RECORDING } from "./voiceRecorderFake.js";

const settings = vi.hoisted(() => ({ paint: null }));
vi.mock("../src/core/settingsRecords.js", async (original) => ({
  ...await original(),
  watchSettingsRecord: (_address, paint) => { settings.paint = paint; return { dispose: () => {} }; },
}));
const { wireThreadComposer } = await import("../src/core/thread.js");

const IDS = { input: "ci", send: "cs", hint: "ch" };
const CATALOG = { providers: [{ id: "codex", models: [
  { id: "astra", label: "Astra", audio_input: true }, { id: "sol", label: "Sol" },
] }] };
const VOICE = { name: "voice-message.webm", path: "/store/voice", mime: "audio/webm", size: 5 };
const SHOT = { name: "shot.png", path: "/store/shot", mime: "image/png", size: 1 };

let host, recorder, agent, draft, attachments, onSubmit, onInterrupt, onError, control;
const send = () => host.querySelector("#cs");
const field = () => host.querySelector("#ci");
const action = () => [send().dataset.action, send().disabled];
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((resolve) => { setTimeout(resolve, 0); }); };
const type = (text) => { field().value = text; field().dispatchEvent(new Event("input")); };

const mount = ({ voice = true, canInterrupt = false } = {}) => {
  control?.dispose();
  document.body.innerHTML = `<div id="host">${composerHtml({
    inputId: "ci", sendId: "cs", hintId: "ch", placeholder: "Message", attachable: true, voice, canInterrupt,
  })}</div><button id="elsewhere"></button>`;
  host = document.querySelector("#host");
  control = wireThreadComposer(host, {
    ids: IDS, submissionOwnsDraft: true, onSubmit, onInterrupt, onError,
    readDraft: () => draft, writeDraft: (value) => { draft = value; },
    readAttachments: () => attachments, writeAttachments: (next) => { attachments = next; },
    upload: async (file) => (file.type.startsWith("audio/") ? VOICE : SHOT),
    voice: voice ? { key: "chat-1", deviceId: "dev-1", availability: (catalog) => voiceAvailability(catalog, agent), recorder } : null,
  });
  if (voice) settings.paint(CATALOG);
};

beforeEach(() => {
  mockVoiceBrowser();
  recorder = fakeRecorder();
  agent = { provider: "codex", model: "astra" };
  draft = "";
  attachments = [];
  onSubmit = vi.fn(async () => {});
  onInterrupt = vi.fn(async () => {});
  onError = vi.fn();
  mount();
});
afterEach(() => { control.dispose(); control = null; });

describe("the chat composer's primary button", () => {
  it("has nothing to send from an empty box, and stops a running agent from one", async () => {
    expect(action()).toEqual(["send", true]);
    control.setCanInterrupt(true);
    expect(action()).toEqual(["stop-agent", false]);
    send().click();
    await settle();
    expect(onInterrupt).toHaveBeenCalledOnce();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("stays the same button through every action", () => {
    const button = send();
    control.setCanInterrupt(true);
    type("queue this");
    expect(action()).toEqual(["send", false]);
    recorder.move(RECORDING);
    expect(action()).toEqual(["stop-recording", false]);
    expect(send()).toBe(button);
  });

  it("can stop the agent or a recording while a model change is being applied, but not send", () => {
    control.setCanInterrupt(true);
    control.setBlocked(true, "Applying model…");
    expect(action()).toEqual(["stop-agent", false]);
    recorder.move(RECORDING);
    expect(action()).toEqual(["stop-recording", false]);
    recorder.move({});
    type("later");
    expect(action()).toEqual(["send", true]);
    control.setBlocked(false);
    expect(action()).toEqual(["send", false]);
  });

  it("works the same without voice", async () => {
    mount({ voice: false });
    expect(action()).toEqual(["send", true]);
    type("hello");
    send().click();
    await settle();
    expect(onSubmit).toHaveBeenCalledWith("hello", []);
    expect(field().value).toBe("");
  });
});

describe("a recording in the chat composer", () => {
  it("is stopped, never sent, by the primary button", async () => {
    type("typed");
    recorder.move(RECORDING);
    send().click();
    await settle();
    expect(recorder.stop).toHaveBeenCalledOnce();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("is not cut short by the keyboard sending the words under it", async () => {
    type("half a thought");
    recorder.move(RECORDING);
    field().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true }));
    await settle();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(action()).toEqual(["stop-recording", false]);
  });

  it("is sent as a message of its own and leaves the words", async () => {
    type("still a draft");
    recorder.move(READY);
    send().click();
    await settle();
    expect(onSubmit).toHaveBeenCalledWith("", [VOICE], { standalone: true });
    expect(field().value).toBe("still a draft");
    expect(draft).toBe("still a draft");
    expect(recorder.state().phase).toBe("idle");
    expect(action()).toEqual(["send", false]);
  });

  it("takes the attached files with it", async () => {
    control.addFiles([new File(["a"], "shot.png", { type: "image/png" })]);
    await settle();
    recorder.move(READY);
    send().click();
    await settle();
    expect(onSubmit.mock.calls[0][1]).toEqual([SHOT, VOICE]);
    expect(host.querySelectorAll(".composer-chip")).toHaveLength(0);
  });

  it("stays, with the words and the files, when it is refused", async () => {
    onSubmit.mockRejectedValueOnce(new Error("relay down"));
    type("keep me");
    recorder.move(READY);
    send().click();
    await settle();
    expect(onError).toHaveBeenCalledOnce();
    expect(recorder.state().phase).toBe("ready");
    expect(field().value).toBe("keep me");
    expect(action()).toEqual(["send", false]);
  });

  it("stays when the conversation moves to a model that cannot listen", () => {
    recorder.move(READY);
    agent = { provider: "codex", model: "sol" };
    settings.paint(CATALOG);
    expect(action()).toEqual(["send", true]);
    expect(send().title).toBe("Sol can’t listen to recordings.");
    expect(recorder.discard).not.toHaveBeenCalled();
    expect(control.holdsRecording()).toBe(true);
  });
});

describe("opening the chat composer", () => {
  const box = () => host.querySelector(".composer");

  it("opens on focus and closes to the draft when the focus leaves", async () => {
    type("first line");
    field().focus();
    expect(box().classList.contains("is-expanded")).toBe(true);
    document.querySelector("#elsewhere").focus();
    await settle();
    expect(box().classList.contains("is-expanded")).toBe(false);
    expect(field().value).toBe("first line");
  });

  it("opens with the caret after the draft when asked to", () => {
    type("restored");
    control.focus();
    expect(document.activeElement).toBe(field());
    expect(field().selectionStart).toBe(8);
    expect(box().classList.contains("is-expanded")).toBe(true);
  });

  it("lets go of the page when it is disposed", () => {
    control.dispose();
    field().focus();
    expect(box().classList.contains("is-expanded")).toBe(false);
  });
});
