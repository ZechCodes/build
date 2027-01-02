// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { composerControlHtml, composerPartIds } from "../src/core/composer.js";
import { fakeRecorder, mockVoiceBrowser, READY, RECORDING, voiceFile } from "./voiceRecorderFake.js";

const settings = vi.hoisted(() => ({ paint: null, dispose: vi.fn() }));
vi.mock("../src/core/settingsRecords.js", () => ({
  deviceModelsAddress: (deviceId) => ({ deviceId, kind: "models" }),
  watchSettingsRecord: (_address, paint) => { settings.paint = paint; return { dispose: settings.dispose }; },
}));
const notifyError = vi.fn();
vi.mock("../src/core/notify.js", () => ({ notifyError: (...args) => notifyError(...args) }));
vi.mock("../src/core/composerExpansion.js", () => ({
  composerExpansionOf: () => ({ expand: vi.fn(), hold: () => () => {}, focus: vi.fn() }),
}));
const deviceCatalog = vi.fn(async () => ({}));
vi.mock("../src/core/inboxDevices.js", () => ({ deviceCatalog: (...args) => deviceCatalog(...args) }));
const { mountTaskVoice } = await import("../src/core/taskVoice.js");

const LISTENS = { providers: [{ id: "codex", models: [
  { id: "astra", label: "Astra", audio_input: true }, { id: "sol", label: "Sol" },
] }] };
const VOICE = { name: "voice-message.webm", path: "/store/voice", mime: "audio/webm", size: 5 };
const FILE = { name: "shot.png", path: "/store/shot", mime: "image/png", size: 3 };
const WORDS = { label: "Send reply", busy: false, hasText: false, hasAttachments: false, takesComments: true };

let form, send, recorder, state, files, tray, upload, post, queued, voice;
const mic = () => form.querySelector(`#${composerPartIds("reply").mic}`);
const mount = () => mountTaskVoice(form, {
  inputId: "reply", state, upload, post, tray: () => tray, queued, onChange: vi.fn(), recorder,
});
const offer = (model) => { state.model = model; settings.paint(LISTENS); };
const paint = (over) => { voice.paintSend(send, { ...WORDS, ...over }); return { action: send.dataset.action, label: send.title, disabled: send.disabled }; };

beforeEach(() => {
  vi.clearAllMocks();
  mockVoiceBrowser();
  document.body.innerHTML = `<form>${composerControlHtml({
    inputId: "reply", hintId: "hint", placeholder: "Reply", attachable: true, voice: true,
  })}<button type="submit" class="composer-send"></button></form>`;
  form = document.querySelector("form");
  send = [...form.querySelectorAll(".composer-send")].at(-1);
  recorder = fakeRecorder();
  state = {
    deviceId: "dev-1", projectId: "proj-1", projectKey: "key", taskId: "task-1", model: "astra",
    task: { assignee: { kind: "agent", agent_id: "agent-1" } },
    feed: () => ({ items: [{ projectKey: "key", agents: [{ id: "agent-1", provider: "codex", model: state.model }] }] }),
  };
  files = [];
  tray = { attachments: () => [...files], busy: () => false, clear: vi.fn(() => { files = []; }) };
  upload = vi.fn(async () => VOICE);
  post = vi.fn(async () => ({ phase: "ack" }));
  queued = () => false;
  voice = mount();
  offer("astra");
});
afterEach(() => voice.dispose());

it("asks the task's own machine which models can listen, with no chat open", () => {
  expect(deviceCatalog.mock.calls).toEqual([["dev-1"]]);
});

it("keeps a stopped recording out of a task with the same ID on another device", async () => {
  const { openSpace } = await import("../src/core/spaces.js");
  const { voiceRecorderFor } = await import("../src/core/voiceRecordings.js");
  voice.dispose();
  const original = voiceRecorderFor(JSON.stringify([state.deviceId, state.projectId, state.taskId]), fakeRecorder);
  recorder = undefined; // let each mount look up its own recorder
  voice = mount();
  original.move(RECORDING);
  openSpace("other");
  voice.dispose();
  expect(original.stop).toHaveBeenCalledOnce();
  state.deviceId = "dev-2";
  voice = mount();
  original.move(READY);
  expect(voice.active()).toBe(false);
  openSpace("default");
  voice.dispose();
  state.deviceId = "dev-1";
  voice = mount();
  expect(voice.ready()).toBe(true);
  expect(post).not.toHaveBeenCalled();
  voice.discard();
});

describe("the primary button beside a recording", () => {
  it("sends nothing while recording, whatever else the box holds", () => {
    recorder.move(RECORDING);
    expect(paint({ hasText: true, hasAttachments: true }))
      .toEqual({ action: "send", label: "Send reply", disabled: true });
  });

  it("sends a finished recording under the box's own label", () => {
    recorder.move(READY);
    expect(paint()).toEqual({ action: "send", label: "Send reply", disabled: false });
    expect(paint({ busy: true }).disabled).toBe(true);
  });

  it("has nothing to send from an empty box", () => {
    expect(paint()).toEqual({ action: "send", label: "Send reply", disabled: true });
    expect(send.dataset.swapped).toBeUndefined();
  });

  it("keeps the recording and says why when the task moves to a model that cannot listen", async () => {
    recorder.move(READY);
    offer("sol");
    expect(paint()).toEqual({ action: "send", label: "Recordings can’t reach Sol.", disabled: true });
    await expect(voice.send()).rejects.toThrow("Recordings can’t reach Sol.");
    expect(upload).not.toHaveBeenCalled();
    expect(voice.ready()).toBe(true);
    expect(mic().getAttribute("aria-disabled")).toBe("true");
    expect(mic().hidden).toBe(false);
  });

  it("offers no microphone on a task that takes no comments", () => {
    paint({ takesComments: false });
    expect(mic().hidden).toBe(true);
    paint();
    expect(mic().hidden).toBe(false);
  });
});

describe("sending a recording on a task", () => {
  beforeEach(() => recorder.move(READY));

  it("goes as a comment of its own, with the files in the tray", async () => {
    files = [FILE];
    await expect(voice.send()).resolves.toEqual({ phase: "ack" });
    const [params, draft] = post.mock.calls[0];
    expect(params).toEqual({ task_id: "task-1", body: "", attachments: [FILE, VOICE] });
    expect(draft.files.map(({ name, status }) => [name, status])).toEqual([["shot.png", "ready"], ["voice-message.webm", "ready"]]);
    expect(upload.mock.calls[0][0]).toBe(voiceFile);
    expect(tray.attachments()).toEqual([]);
    expect(voice.active()).toBe(false);
  });

  it("keeps the recording and the files when the comment is refused, and uploads once", async () => {
    files = [FILE];
    post.mockRejectedValueOnce(new Error("offline"));
    await expect(voice.send()).rejects.toThrow("offline");
    expect(voice.ready()).toBe(true);
    expect(tray.clear).not.toHaveBeenCalled();
    await voice.send();
    expect(upload).toHaveBeenCalledOnce();
    expect(voice.active()).toBe(false);
  });

  it("does not offer a recording again while the write queue may still deliver it", async () => {
    files = [FILE];
    queued = () => true;
    voice.dispose();
    voice = mount();
    offer("astra");
    post.mockRejectedValueOnce(new Error("no answer"));
    await expect(voice.send()).rejects.toThrow("no answer");
    expect(voice.active()).toBe(false);
    expect(tray.attachments()).toEqual([]);
  });

  it("keeps the recording when its upload fails", async () => {
    upload.mockRejectedValueOnce(new Error("too large"));
    await expect(voice.send()).rejects.toThrow("too large");
    expect(post).not.toHaveBeenCalled();
    expect(voice.ready()).toBe(true);
  });

  it("refuses an eleventh file without losing anything", async () => {
    files = Array.from({ length: 10 }, (_, index) => ({ ...FILE, path: `/store/${index}` }));
    await expect(voice.send()).rejects.toThrow("Remove one to send the recording.");
    expect(upload).not.toHaveBeenCalled();
    expect(voice.ready()).toBe(true);
  });

  it("leaves a newer recording alone when an older one lands", async () => {
    const newer = { ...READY, recording: { file: new File(["new"], "voice-message.webm"), durationMs: 1 } };
    post.mockImplementationOnce(async () => { recorder.move(newer); return {}; });
    await voice.send();
    expect(recorder.state().recording).toBe(newer.recording);
  });

  it("knows a refused comment's recording after the view was left, and lets go once a retry lands", async () => {
    post.mockRejectedValueOnce(new Error("refused"));
    await expect(voice.send()).rejects.toThrow();
    voice.dispose();
    voice = mount();
    expect(voice.holds([FILE])).toBe(false);
    expect(voice.holds([FILE, VOICE])).toBe(true);
    files = [FILE, { ...FILE, path: "/store/added-since" }];
    voice.landed([FILE, VOICE]);
    expect(voice.active()).toBe(false);
    expect(tray.clear).not.toHaveBeenCalled();
  });
});
