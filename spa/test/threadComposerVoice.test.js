// @vitest-environment jsdom
// The chat composer and its recorder over the real cached model catalog, so a
// machine's answer reaches the button the way it does in the app.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { composerHtml } from "../src/core/composer.js";
import { COLLAPSE_DELAY_MS } from "../src/core/composerExpansion.js";
import { voiceAvailability } from "../src/core/voiceAvailability.js";
import { fakeRecorder, mockVoiceBrowser, READY, RECORDING } from "./voiceRecorderFake.js";

globalThis.indexedDB = new IDBFactory();
globalThis.IDBKeyRange = IDBKeyRange;

const { wireThreadComposer } = await import("../src/core/thread.js");
const { wipeCache, writeCached } = await import("../src/core/localCache.js");
const { deviceModelsAddress } = await import("../src/core/settingsRecords.js");

const IDS = { input: "ci", send: "cs", hint: "ch" };
const catalogWith = (astra) => ({ providers: [{ id: "codex", models: [
  { id: "astra", label: "Astra", ...astra }, { id: "sol", label: "Sol" },
] }] });
const CATALOG = catalogWith({ audio_input: true });
const VOICE = { name: "voice-message.webm", path: "/store/voice", mime: "audio/webm", size: 5 };
const SHOT = { name: "shot.png", path: "/store/shot", mime: "image/png", size: 1 };

let host, recorder, agent, draft, attachments, attachmentWrites, onSubmit, onInterrupt, onError, control;
const send = () => host.querySelector("#cs");
const field = () => host.querySelector("#ci");
const action = () => [send().dataset.action, send().disabled];
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((resolve) => { setTimeout(resolve, 0); }); };
const mic = () => host.querySelector(".composer-mic");
/** The machine answers with its models, as `modelCatalog.js` keeps them. */
const offer = (catalog) => writeCached(deviceModelsAddress("dev-1"), catalog);
const type = (text) => { field().value = text; field().dispatchEvent(new Event("input")); };

const mount = async ({ voice = true, canInterrupt = false } = {}) => {
  control?.dispose();
  document.body.innerHTML = `<div id="host">${composerHtml({
    inputId: "ci", sendId: "cs", hintId: "ch", placeholder: "Message", attachable: true, voice, canInterrupt,
  })}</div><button id="elsewhere"></button>`;
  host = document.querySelector("#host");
  control = wireThreadComposer(host, {
    ids: IDS, submissionOwnsDraft: true, onSubmit, onInterrupt, onError,
    readDraft: () => draft, writeDraft: (value) => { draft = value; },
    readAttachments: () => attachments, writeAttachments: (next) => { attachments = next; attachmentWrites += 1; },
    upload: async (file) => (file.type.startsWith("audio/") ? VOICE : SHOT),
    voice: voice ? { key: "chat-1", deviceId: "dev-1", availability: (catalog) => voiceAvailability(catalog, agent), recorder } : null,
  });
  if (voice) await vi.waitFor(() => expect(mic().getAttribute("aria-disabled")).toBe("false"));
};

beforeEach(async () => {
  await wipeCache();
  await offer(CATALOG);
  mockVoiceBrowser();
  recorder = fakeRecorder();
  agent = { provider: "codex", model: "astra" };
  draft = "";
  attachments = [];
  attachmentWrites = 0;
  // The sender owns the draft: it takes the files, and the words unless it sends a recording.
  onSubmit = vi.fn(async (_body, _files, { standalone = false } = {}) => { attachments = []; if (!standalone) draft = ""; });
  onInterrupt = vi.fn(async () => {});
  onError = vi.fn();
  await mount();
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
    expect(action()).toEqual(["send", true]);
    expect(send()).toBe(button);
  });

  it("can stop the agent while a model change is being applied, but not send", () => {
    control.setCanInterrupt(true);
    control.setBlocked(true, "Applying model…");
    expect(action()).toEqual(["stop-agent", false]);
    type("later");
    expect(action()).toEqual(["send", true]);
    control.setBlocked(false);
    expect(action()).toEqual(["send", false]);
  });

  it("works the same without voice", async () => {
    await mount({ voice: false });
    expect(action()).toEqual(["send", true]);
    type("hello");
    send().click();
    await settle();
    expect(onSubmit).toHaveBeenCalledWith("hello", []);
    expect(field().value).toBe("");
  });

  it("keeps the words typed while the message before them is being saved", async () => {
    let saved;
    onSubmit.mockImplementationOnce(() => new Promise((resolve) => { saved = resolve; }));
    type("first");
    send().click();
    type("first and more");
    draft = " and more";
    saved();
    await settle();
    expect(field().value).toBe(" and more");
    expect(action()).toEqual(["send", false]);
  });
});

describe("a recording in the chat composer", () => {
  it("is stopped by its own button, the only stop there is while the agent runs", async () => {
    control.setCanInterrupt(true);
    type("typed");
    recorder.move(RECORDING);
    expect(host.querySelectorAll('[aria-label^="Stop"]')).toHaveLength(1);
    send().click();
    await settle();
    expect(recorder.stop).not.toHaveBeenCalled();
    host.querySelector('[aria-label="Stop recording"]').click();
    await settle();
    expect(recorder.stop).toHaveBeenCalledOnce();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(onInterrupt).not.toHaveBeenCalled();
  });

  it("can be stopped while a model change is being applied", () => {
    control.setBlocked(true, "Applying model…");
    recorder.move(RECORDING);
    host.querySelector('[aria-label="Stop recording"]').click();
    expect(recorder.stop).toHaveBeenCalledOnce();
  });

  it("is not cut short by the keyboard sending the words under it", async () => {
    type("half a thought");
    recorder.move(RECORDING);
    field().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true }));
    await settle();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(recorder.stop).not.toHaveBeenCalled();
    expect(action()).toEqual(["send", true]);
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
    const written = attachmentWrites;
    send().click();
    await settle();
    expect(onSubmit.mock.calls[0][1]).toEqual([SHOT, VOICE]);
    expect(host.querySelectorAll(".composer-chip")).toHaveLength(0);
    // The send cleared the files already. Writing that again would be a newer edit.
    expect(attachmentWrites).toBe(written);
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

  it("stays when the conversation moves to a model that cannot listen", async () => {
    recorder.move(READY);
    agent = { provider: "codex", model: "sol" };
    await offer(CATALOG);
    await vi.waitFor(() => expect(action()).toEqual(["send", true]));
    expect(send().title).toBe("Recordings can’t reach Sol.");
    expect(recorder.discard).not.toHaveBeenCalled();
    expect(control.holdsRecording()).toBe(true);
  });

  it("follows the machine's catalog as it changes under it", async () => {
    recorder.move(READY);
    expect(action()).toEqual(["send", false]);
    await offer(catalogWith({}));
    await vi.waitFor(() => expect(action()).toEqual(["send", true]));
    expect(control.holdsRecording()).toBe(true);
    await offer(CATALOG);
    await vi.waitFor(() => expect(action()).toEqual(["send", false]));
    send().click();
    await settle();
    expect(onSubmit).toHaveBeenCalledWith("", [VOICE], { standalone: true });
  });
});

describe("opening the chat composer", () => {
  const box = () => host.querySelector(".composer");
  afterEach(() => vi.useRealTimers());

  it("starts at one full line with a saved draft, and gives it up once the draft is sent", async () => {
    draft = "a saved draft";
    await mount();
    expect(box().className).toMatch(/is-stacked/);
    expect(box().className).not.toMatch(/is-expanded/);
    send().click();
    await settle();
    expect(field().value).toBe("");
    expect(box().className).not.toMatch(/is-stacked/);
  });

  it("opens on focus and closes to the draft once it has been out of use for the delay", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    type("first line");
    field().focus();
    expect(box().classList.contains("is-expanded")).toBe(true);
    document.querySelector("#elsewhere").focus();
    await vi.advanceTimersByTimeAsync(COLLAPSE_DELAY_MS - 1);
    expect(box().classList.contains("is-expanded")).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(box().classList.contains("is-expanded")).toBe(false);
    expect(box().classList.contains("is-stacked")).toBe(true);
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
