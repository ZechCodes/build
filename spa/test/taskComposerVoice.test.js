// @vitest-environment jsdom
// Dictating a new task's description. No recording is ever filed with a task.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { composerPartIds } from "../src/core/composer.js";
import { fakeRecorder, mockVoiceBrowser, READY, RECORDING } from "./voiceRecorderFake.js";

const machine = vi.hoisted(() => ({ rpc: vi.fn(), paint: null }));
const recorders = vi.hoisted(() => ({ byKey: new Map(), make: null }));
const confirmAction = vi.hoisted(() => vi.fn());
// Whole stand-ins: reading the originals here would load the code under test
// against them, before these take their place.
const address = vi.hoisted(() => (kind) => (deviceId) => ({ deviceId, entityId: "", kind }));
vi.mock("../src/core/settingsRecords.js", () => ({
  deviceModelsAddress: address("models"), deviceSettingsAddress: address("settings"), deviceProjectsAddress: address("projects"),
  projectSettingsAddress: address("project-settings"), workspaceSettingsAddress: address("workspace-settings"), downloadsAddress: address("downloads"),
  writeProjectSetting: async () => {},
  watchSettingsRecord: ({ kind }, paint) => {
    if (kind === "transcription") machine.paint = paint;
    return { dispose() {}, pull: async (fetch) => paint(await fetch()), read: async () => {} };
  },
}));
vi.mock("../src/core/deviceMethodSupport.js", () => ({
  rememberDeviceMethodSupport: () => {},
  deviceMethodSupport: () => true, onDeviceMethodSupportChanged: () => () => {}, readDeviceMethodSupport: async () => {},
}));
vi.mock("../src/core/deviceContexts.js", () => ({
  contextFor: () => ({ rpc: machine.rpc, onModelCatalogChanged: () => () => {}, modelCatalog: async () => ({ providers: [] }) }),
  whenGreeted: async () => {}, onDeviceStateChanged: () => () => {}, liveContexts: () => [], deviceContextIdentity: () => null,
}));
vi.mock("../src/core/wavRecording.js", () => ({ TRANSCRIBED_MAX_MS: 150_000, recordingAsWav: async () => new Blob(["wav"]) }));
vi.mock("../src/core/voiceRecordings.js", () => ({
  voiceRecorderFor: (key) => {
    if (!recorders.byKey.has(key)) recorders.byKey.set(key, recorders.make());
    return recorders.byKey.get(key);
  },
  releaseVoiceRecorder: () => {},
}));
vi.mock("../src/core/confirm.js", () => ({ confirmAction }));
const { openTaskComposer } = await import("../src/core/taskComposer.js");

const DONE = { job_id: "job", state: "done", text: "Cancel leaves the row. " };
const FAILED = { job_id: null, state: "failed", code: "server_unreachable", message: "The server did not answer." };
const parts = composerPartIds("task-new-body");
const $ = (selector) => document.querySelector(selector);
const mic = () => $(`#${parts.mic}`);
const panel = () => $(`#${parts.voice}`);
const filePress = () => $("[data-compose-file]");
const press = (name) => panel().querySelector(`[data-voice=${name}]`).click();
const settled = () => new Promise((resolve) => setTimeout(resolve, 20));

let project = 0;
let projectId, callRpc, form, settings, answers;
const recorder = () => [...recorders.byKey.values()].at(-1);
async function open(over = {}) {
  form = openTaskComposer($("#slot"), {
    projectId, deviceId: "dev-1", projectName: "Build", columns: null, options: [], catalog: { providers: [] }, callRpc, ...over,
  });
  await vi.waitFor(() => expect(mic().hidden).toBe(settings.mode === "off" || !settings.ready));
  await settled();
}
const type = (selector, text) => {
  $(selector).value = text;
  $(selector).dispatchEvent(new Event("input", { bubbles: true }));
};
const reads = (text) => vi.waitFor(() => expect($("#task-new-body").value).toBe(text));
const failed = () => vi.waitFor(() => expect(panel().textContent).toContain("The server did not answer."));

beforeEach(() => {
  vi.clearAllMocks();
  mockVoiceBrowser();
  recorders.byKey.clear();
  recorders.make = fakeRecorder;
  settings = { mode: "when_needed", ready: true };
  answers = [DONE];
  machine.rpc.mockImplementation(async (method) => {
    if (method === "transcription.settings") return settings;
    return method === "transcription.start" ? answers.shift() : {};
  });
  callRpc = vi.fn(async () => ({ task: { id: "task-1" } }));
  confirmAction.mockResolvedValue(true);
  document.body.innerHTML = '<div id="slot"></div>';
  projectId = `proj-${++project}`;
});
afterEach(() => form?.close());

it.each(["when_needed", "always"])("offers dictation when transcription is on: %s", async (mode) => {
  settings = { mode, ready: true };
  await open();
  expect(mic().title).toBe("Dictate the description");
  expect(recorder().start).not.toHaveBeenCalled();
  mic().click();
  expect(recorder().start).toHaveBeenCalledWith({ maxMs: 150_000 });
});

it.each([[{ mode: "off", ready: true }], [{ mode: "always", ready: false }]])("shows no microphone otherwise: %j", async (held) => {
  settings = held;
  await open();
  expect(mic().hidden).toBe(true);
});

it("puts the text after the description and files nothing until asked, never with the recording", async () => {
  await open();
  type("#task-new-summary", "Fix cancel");
  type("#task-new-body", "On the board,");
  recorder().move(READY);
  await reads("On the board, Cancel leaves the row.");
  await settled();
  expect(callRpc).not.toHaveBeenCalled();
  expect(recorder().state().phase).toBe("idle");
  filePress().click();
  await vi.waitFor(() => expect(callRpc).toHaveBeenCalledOnce());
  const [method, params] = callRpc.mock.calls[0];
  expect(method).toBe("tasks.create");
  expect(params.body).toBe("On the board, Cancel leaves the row.");
  expect(params.attachments).toBeUndefined();
});

it("cannot file while recording or transcribing", async () => {
  await open();
  type("#task-new-summary", "Fix cancel");
  const enter = () => $("#task-new-summary").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }));
  recorder().move(RECORDING);
  expect([filePress().disabled, filePress().textContent]).toEqual([true, "recording…"]);
  enter();
  answers = [new Promise(() => {})];
  recorder().move(READY);
  await vi.waitFor(() => expect(filePress().textContent).toBe("transcribing…"));
  expect(filePress().disabled).toBe(true);
  enter();
  await settled();
  expect(callRpc).not.toHaveBeenCalled();
});

it("keeps a failed recording for Retry or Delete, and says so when asked to file", async () => {
  answers = [FAILED, DONE];
  await open();
  type("#task-new-summary", "Fix cancel");
  recorder().move(READY);
  await failed();
  filePress().click();
  const note = $(".task-compose-error");
  expect(note.textContent).toBe("Retry or delete the recording before filing this task.");
  expect(callRpc).not.toHaveBeenCalled();
  press("retry");
  await reads("Cancel leaves the row.");
  await vi.waitFor(() => expect(note.hidden).toBe(true));
});

it("asks before Cancel throws a recording away, and says that it goes", async () => {
  await open();
  recorder().move(RECORDING);
  confirmAction.mockResolvedValueOnce(false);
  $("[data-compose-cancel]").click();
  await settled();
  expect(confirmAction.mock.calls[0][0].intro).toContain("recording");
  expect(recorder().discard).not.toHaveBeenCalled();
  $("[data-compose-cancel]").click();
  await vi.waitFor(() => expect(form.isOpen()).toBe(false));
  expect(recorder().discard).toHaveBeenCalledOnce();
});

it("stops the microphone when the form is put away, and has the text when it opens again", async () => {
  await open();
  type("#task-new-body", "On the board,");
  await vi.waitFor(() => expect($("#task-new-body").value).toBe("On the board,"));
  recorder().move(RECORDING);
  form.close();
  expect(recorder().stop).toHaveBeenCalledOnce();
  recorder().move(READY);
  await settled();
  expect(machine.rpc.mock.calls.some(([method]) => method === "transcription.start")).toBe(false);
  await open();
  await reads("On the board, Cancel leaves the row.");
  expect(recorders.byKey.size).toBe(1);
});

it("keeps a recording with its own project and machine", async () => {
  await open();
  recorder().move(RECORDING);
  form.close();
  await open({ deviceId: "dev-2" });
  expect(recorders.byKey.size).toBe(2);
  expect(panel().hidden).toBe(true);
});

it("returns a late upload to its own new task after a space switch", async () => {
  const { openSpace } = await import("../src/core/spaces.js");
  const upload = Promise.withResolvers();
  const file = new File(["sound"], "private.webm", { type: "audio/webm" });
  callRpc.mockReturnValueOnce(upload.promise);
  await open();
  const event = new Event("drop", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", { value: { files: [file] } });
  $(".task-compose-body").dispatchEvent(event);
  await vi.waitFor(() => expect(callRpc).toHaveBeenCalledWith("tasks.attach", expect.objectContaining({ filename: file.name })));
  openSpace("other");
  form.close();
  await open({ deviceId: "dev-2" });
  upload.resolve({ name: file.name, path: "/store/file", size: file.size, mime: file.type });
  await settled();
  expect($(".composer-chip")).toBeNull();
  openSpace("default");
  form.close();
  await open();
  expect($(".composer-chip.ready")?.getAttribute("aria-label")).toContain(file.name);
  $("[data-compose-cancel]").click();
  await vi.waitFor(() => expect(form.isOpen()).toBe(false));
  await open();
  expect($(".composer-chip")).toBeNull();
});

it("applies a late transcription only when its own project reopens", async () => {
  const { openSpace } = await import("../src/core/spaces.js");
  const transcription = Promise.withResolvers();
  answers = [transcription.promise];
  await open();
  recorder().move(READY);
  await vi.waitFor(() => expect(machine.rpc.mock.calls.some(([method]) => method === "transcription.start")).toBe(true));
  openSpace("other");
  form.close();
  await open({ projectId: "different" });
  transcription.resolve(DONE);
  await settled();
  expect($("#task-new-body").value).toBe("");
  openSpace("default");
  form.close();
  await open();
  await reads("Cancel leaves the row.");
  expect(callRpc).not.toHaveBeenCalled();
});
