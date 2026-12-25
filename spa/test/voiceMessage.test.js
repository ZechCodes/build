// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { composerControlHtml, composerPartIds } from "../src/core/composer.js";
import { ICON_SEND, ICON_SQUARE } from "../src/core/icons.js";
import { voiceAvailability } from "../src/core/voiceAvailability.js";
import { fakeRecorder, mockVoiceBrowser, READY, RECORDING, voiceFile } from "./voiceRecorderFake.js";

const settings = vi.hoisted(() => ({ paint: null, dispose: vi.fn() }));
vi.mock("../src/core/settingsRecords.js", () => ({
  deviceModelsAddress: (deviceId) => ({ deviceId, kind: "models" }),
  watchSettingsRecord: (_address, paint) => { settings.paint = paint; return { dispose: settings.dispose }; },
}));
vi.mock("../src/core/notify.js", () => ({ notifyError: vi.fn() }));
vi.mock("../src/core/composerExpansion.js", () => ({
  composerExpansionOf: () => ({ expand: vi.fn(), hold: () => () => {}, focus: vi.fn() }),
}));
const { mountVoiceMessage } = await import("../src/core/voiceMessage.js");

const CATALOG = { providers: [{ id: "codex", models: [
  { id: "astra", label: "Astra", audio_input: true }, { id: "sol", label: "Sol" },
] }] };
const VOICE = { name: "voice-message.webm", path: "/store/voice", mime: "audio/webm", size: 5 };
const FILE = { name: "shot.png", path: "/store/shot", mime: "image/png", size: 3 };
const EMPTY = { label: "Send message", busy: false, hasText: false, hasAttachments: false };

let root, send, recorder, agent, files, upload, deliver, voice;
const paint = (over) => { voice.paintSend(send, { ...EMPTY, ...over }); return [send.dataset.action, send.title, send.disabled]; };

beforeEach(() => {
  vi.clearAllMocks();
  mockVoiceBrowser();
  document.body.innerHTML = `<div id="root">${composerControlHtml({
    inputId: "chat", placeholder: "Message", attachable: true, voice: true,
  })}<button type="button" class="composer-send">${ICON_SEND}</button></div>`;
  root = document.querySelector("#root");
  send = root.querySelector(".composer-send");
  recorder = fakeRecorder();
  agent = { provider: "codex", model: "astra" };
  files = [];
  upload = vi.fn(async () => VOICE);
  deliver = vi.fn(async () => "taken");
  voice = mountVoiceMessage(root, {
    key: "chat-1", deviceId: "dev-1", inputId: "chat", noun: "message",
    availability: (catalog) => voiceAvailability(catalog, agent),
    upload, deliver, onChange: vi.fn(), recorder,
    tray: () => ({ attachments: () => [...files], busy: () => false, clear: () => { files = []; } }),
  });
  settings.paint(CATALOG);
});
afterEach(() => voice.dispose());

describe("the primary button of a conversation", () => {
  it("stops the agent only when there is nothing of the user's to send", () => {
    expect(paint({ agentRunning: true })).toEqual(["stop-agent", "Stop agent", false]);
    expect(paint({ agentRunning: true, hasText: true })).toEqual(["send", "Send message", false]);
    expect(paint({ agentRunning: true, hasAttachments: true })).toEqual(["send", "Send message", false]);
    recorder.move(READY);
    expect(paint({ agentRunning: true })).toEqual(["send", "Send message", false]);
    recorder.move(RECORDING);
    expect(paint({ agentRunning: true })).toEqual(["stop-recording", "Stop recording", false]);
  });

  it("swaps the icon inside the same button", () => {
    const icon = (html) => { const box = document.createElement("div"); box.innerHTML = html; return box.innerHTML; };
    paint();
    paint({ agentRunning: true });
    expect(send.innerHTML).toBe(icon(ICON_SQUARE));
    paint({ hasText: true });
    expect(send.innerHTML).toBe(icon(ICON_SEND));
    expect(root.querySelector(".composer-send")).toBe(send);
  });

  it("does not stop a running agent for a recording its model cannot hear", () => {
    agent = { provider: "codex", model: "sol" };
    recorder.move(READY);
    expect(paint({ agentRunning: true })).toEqual(["send", "Recordings can’t reach Sol.", true]);
  });
});

describe("sending a recording", () => {
  beforeEach(() => recorder.move(READY));

  it("delivers the tray's files with it, then lets go of both", async () => {
    files = [FILE];
    await expect(voice.send()).resolves.toBe("taken");
    expect(deliver).toHaveBeenCalledWith([FILE, VOICE]);
    expect(upload.mock.calls[0][0]).toBe(voiceFile);
    expect(files).toEqual([]);
    expect(voice.active()).toBe(false);
  });

  it("keeps everything when it is not taken", async () => {
    files = [FILE];
    deliver.mockRejectedValueOnce(new Error("no room"));
    await expect(voice.send()).rejects.toThrow("no room");
    expect(files).toEqual([FILE]);
    expect(voice.ready()).toBe(true);
  });

  it("names the surface's own message in the file limit", async () => {
    files = Array.from({ length: 10 }, (_, index) => ({ ...FILE, path: `/store/${index}` }));
    await expect(voice.send()).rejects.toThrow("A message takes 10 files. Remove one to send the recording.");
  });

  it("follows the recipient: the recording stays when the model changes and can go once it listens again", async () => {
    agent = { provider: "codex", model: "sol" };
    await expect(voice.send()).rejects.toThrow("Recordings can’t reach Sol.");
    expect(voice.ready()).toBe(true);
    agent = { provider: "codex", model: "astra" };
    await expect(voice.send()).resolves.toBe("taken");
  });

  it("shows no microphone where nothing can be sent", () => {
    const mic = root.querySelector(`#${composerPartIds("chat").mic}`);
    recorder.move({});
    paint({ offered: false });
    expect(mic.hidden).toBe(true);
    paint();
    expect(mic.hidden).toBe(false);
  });

  it("keeps the microphone in place while a recording waits to be sent", () => {
    paint({ offered: false });
    expect(root.querySelector(`#${composerPartIds("chat").mic}`).hidden).toBe(false);
  });
});
