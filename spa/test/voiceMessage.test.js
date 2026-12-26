// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { composerControlHtml, composerPartIds } from "../src/core/composer.js";
import { ICON_SEND, ICON_SQUARE } from "../src/core/icons.js";
import { voiceAvailability } from "../src/core/voiceAvailability.js";
import { fakeRecorder, mockVoiceBrowser, READY, RECORDING, voiceFile } from "./voiceRecorderFake.js";

const settings = vi.hoisted(() => ({ paint: null, transcription: null, dispose: vi.fn() }));
const machine = vi.hoisted(() => ({ rpc: vi.fn(), serves: true, asked: null }));
const choice = vi.hoisted(() => ({ held: undefined, move: null }));
vi.mock("../src/core/settingsRecords.js", () => ({
  deviceModelsAddress: (deviceId) => ({ deviceId, kind: "models" }),
  watchSettingsRecord: ({ kind }, paint) => {
    settings[kind === "transcription" ? "transcription" : "paint"] = paint;
    return { dispose: settings.dispose, pull: async (fetch) => paint(await fetch()) };
  },
}));
vi.mock("../src/core/deviceMethodSupport.js", () => ({
  deviceMethodSupport: () => machine.serves,
  onDeviceMethodSupportChanged: () => () => {},
  readDeviceMethodSupport: async () => {},
}));
vi.mock("../src/core/deviceContexts.js", () => ({
  canAnswer: Boolean,
  contextFor: (deviceId) => ({ rpc: (...asked) => { machine.asked = deviceId; return machine.rpc(...asked); } }),
}));
vi.mock("../src/core/transcriptionChoice.js", () => ({
  watchTranscriptionChoice: (_account, listener) => {
    choice.move = listener;
    listener(choice.held);
    return () => {};
  },
}));
vi.mock("../src/core/wavRecording.js", () => ({ TRANSCRIBED_MAX_MS: 150_000, recordingAsWav: async () => new Blob(["wav"]) }));
vi.mock("../src/core/notify.js", () => ({ notifyError: vi.fn() }));
vi.mock("../src/core/composerExpansion.js", () => ({
  composerExpansionOf: () => ({ expand: vi.fn(), hold: () => () => {}, focus: vi.fn() }),
}));
const { mountVoiceMessage } = await import("../src/core/voiceMessage.js");
const { recordingTextFor } = await import("../src/core/recordingText.js");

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
  machine.serves = true;
  choice.held = { mode: "", deviceId: "" };
  machine.rpc.mockImplementation(async (method) => (method === "transcription.settings" ? { mode: "off", ready: false } : {}));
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
    expect(paint({ agentRunning: true })).toEqual(["send", "Send message", true]);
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

describe("a recording that becomes text", () => {
  const ALWAYS = { mode: "always", ready: true };
  const NEEDED = { mode: "when_needed", ready: true };
  const DEAF = { provider: "codex", model: "sol" };
  const field = () => root.querySelector("#chat");
  const panel = () => root.querySelector(`#${composerPartIds("chat").voice}`);
  const mic = () => root.querySelector(`#${composerPartIds("chat").mic}`);
  const press = (name) => panel().querySelector(`[data-voice=${name}]`).click();
  const starts = () => machine.rpc.mock.calls.filter(([method]) => method === "transcription.start");
  const answer = (...answers) => machine.rpc.mockImplementation(async (method) => {
    if (method !== "transcription.start") return {};
    const next = answers.shift();
    if (next instanceof Error) throw next;
    return next;
  });
  const DONE = { job_id: "job", state: "done", text: "Run the tests again. " };
  const FAILED = { job_id: null, state: "failed", code: "server_unreachable", message: "The server did not answer." };
  /** Time for something to go wrong, before saying that it did not. */
  const settled = () => new Promise((resolve) => setTimeout(resolve, 20));
  const reads = (text) => vi.waitFor(() => expect(field().value).toBe(text));
  const failed = () => vi.waitFor(() => expect(panel().textContent).toContain("The server did not answer."));
  const started = () => vi.waitFor(() => expect(starts()).toHaveLength(1));

  it("turns the microphone on for a model that cannot take recordings", () => {
    agent = DEAF;
    settings.transcription(NEEDED);
    expect(mic().getAttribute("aria-disabled")).toBe("false");
    expect(mic().title).toBe("Dictate a message");
    mic().click();
    expect(recorder.start).toHaveBeenCalledWith({ maxMs: 150_000 });
  });

  it("prepares live audio in the microphone press only where the recording is to become text", () => {
    const listen = vi.spyOn(recordingTextFor(recorder), "listen");
    settings.transcription(NEEDED);
    mic().click();
    expect(listen).not.toHaveBeenCalled();
    agent = DEAF;
    mic().click();
    expect(listen).toHaveBeenCalledOnce();
    expect(listen.mock.invocationCallOrder[0]).toBeLessThan(recorder.start.mock.invocationCallOrder[1]);
  });

  it("hides the microphone only while a recording could be neither heard nor made into text", () => {
    agent = DEAF;
    settings.paint(CATALOG);
    expect(mic().hidden).toBe(true);
    settings.transcription(NEEDED);
    expect(mic().hidden).toBe(false);
    settings.transcription({ mode: "off", ready: true });
    expect(mic().hidden).toBe(true);
    agent = { provider: "codex", model: "astra" };
    settings.paint(CATALOG);
    expect(mic().hidden).toBe(false);
  });

  it("keeps a recording being transcribed, or failed, in reach when neither way works any more", async () => {
    settings.transcription(ALWAYS);
    const late = Promise.withResolvers();
    machine.rpc.mockImplementation(async (method) => (method === "transcription.start" ? late.promise : {}));
    recorder.move(READY);
    await started();
    const inReach = () => [mic().hidden, panel().hidden, Boolean(panel().querySelector("[data-voice=discard]"))];
    paint({ offered: false });
    expect(inReach()).toEqual([false, false, true]);
    late.resolve(FAILED);
    await failed();
    paint({ offered: false });
    expect(inReach()).toEqual([false, false, true]);
    expect(panel().querySelector("[data-voice=retry]")).not.toBeNull();
    agent = DEAF;
    settings.transcription({ mode: "off", ready: true });
    await vi.waitFor(() => expect(voice.ready()).toBe(true));
    expect(inReach()).toEqual([false, false, true]);
    press("discard");
    expect(mic().hidden).toBe(true);
  });

  it("adds the text after the draft and gives up the recording, sending nothing", async () => {
    field().value = "First,";
    const typed = vi.fn();
    root.addEventListener("input", typed);
    settings.transcription(ALWAYS);
    answer(DONE);
    recorder.move(READY);
    await reads("First, Run the tests again.");
    expect(typed).toHaveBeenCalledOnce();
    expect(voice.active()).toBe(false);
    expect(field().inert).toBe(false);
    expect([upload.mock.calls, deliver.mock.calls]).toEqual([[], []]);
  });

  it("waits for a composing keyboard to commit its own words before appending speech", async () => {
    settings.transcription(ALWAYS);
    answer(DONE);
    field().dispatchEvent(new CompositionEvent("compositionstart"));
    recorder.move(READY);
    await started();
    await settled();
    expect(field().value).toBe("");
    field().value = "試してください";
    field().dispatchEvent(new CompositionEvent("compositionend"));
    await reads("試してください Run the tests again.");
    expect(deliver).not.toHaveBeenCalled();
  });

  it("sends as sound to a model that takes recordings, unless it is always text", async () => {
    settings.transcription(NEEDED);
    recorder.move(READY);
    await settled();
    expect(starts()).toEqual([]);
    expect(voice.ready()).toBe(true);
    expect(mic().title).toBe("Record a voice message");
  });

  it.each([
    ["is off", { mode: "off", ready: true }, true],
    ["has no transcriber set up", { mode: "always", ready: false }, true],
    ["runs an older bridge", ALWAYS, false],
  ])("keeps today's behaviour on a machine that %s", async (_name, held, serves) => {
    machine.serves = serves;
    agent = DEAF;
    settings.transcription(held);
    recorder.move(READY);
    await settled();
    expect(starts()).toEqual([]);
    expect(mic().title).toBe("Recordings can’t reach Sol.");
  });

  it("waits for the machine to say what its models take", async () => {
    settings.paint(null);
    settings.transcription(NEEDED);
    recorder.move(READY);
    await settled();
    expect(starts()).toEqual([]);
    agent = DEAF;
    answer(DONE);
    settings.paint(CATALOG);
    await reads("Run the tests again.");
  });

  it("offers the microphone before the machine has listed its models, when either answer can take the recording", () => {
    settings.paint(null);
    expect(mic().hidden).toBe(true);
    settings.transcription(NEEDED);
    expect([mic().hidden, mic().title]).toEqual([false, "Record a voice message"]);
    mic().click();
    expect(recorder.start).toHaveBeenCalledWith({ maxMs: 150_000 });
    recorder.move(READY);
    expect(paint()[2]).toBe(true);
    settings.paint(CATALOG);
    expect(paint()[2]).toBe(false);
  });

  it("keeps a recording that failed, says why, and tries it again", async () => {
    settings.transcription(ALWAYS);
    answer(FAILED, DONE);
    recorder.move(READY);
    await failed();
    expect(recorder.state().recording.file).toBe(voiceFile);
    expect(paint({ hasText: true })).toEqual(["send", "Send message", true]);
    press("retry");
    expect(panel().textContent).toContain("Transcribing…");
    await reads("Run the tests again.");
  });

  it("discards a failed recording and leaves the draft", async () => {
    field().value = "a draft";
    settings.transcription(ALWAYS);
    answer(FAILED);
    recorder.move(READY);
    await failed();
    press("discard");
    expect(voice.active()).toBe(false);
    expect(field().value).toBe("a draft");
  });

  it("drops text that arrives after the recording was discarded", async () => {
    settings.transcription(ALWAYS);
    const late = Promise.withResolvers();
    machine.rpc.mockImplementation(async (method) => (method === "transcription.start" ? late.promise : {}));
    recorder.move(READY);
    await started();
    press("discard");
    late.resolve({ job_id: "job", state: "running" });
    await vi.waitFor(() => expect(machine.rpc).toHaveBeenCalledWith("transcription.cancel", { job_id: "job" }));
    await settled();
    expect(field().value).toBe("");
  });

  it("offers a failed recording as an ordinary one once it need not be text", async () => {
    settings.transcription(ALWAYS);
    answer(FAILED);
    recorder.move(READY);
    await failed();
    settings.transcription({ mode: "off", ready: true });
    await vi.waitFor(() => expect(voice.ready()).toBe(true));
  });

  describe("a failed one, for a model that takes recordings", () => {
    const sound = () => panel().querySelector("[data-voice=sound]");
    beforeEach(async () => {
      settings.transcription(ALWAYS);
      answer(FAILED);
      recorder.move(READY);
      await failed();
    });

    it("can be sent as sound instead", async () => {
      expect(sound().hidden).toBe(false);
      press("sound");
      expect(voice.ready()).toBe(true);
      expect(paint()).toEqual(["send", "Send message", false]);
      await settled();
      expect(starts()).toHaveLength(1);
      await expect(voice.send()).resolves.toBe("taken");
    });

    it("offers that only while the model takes them", () => {
      agent = DEAF;
      settings.paint(CATALOG);
      expect(sound().hidden).toBe(true);
      agent = { provider: "codex", model: "astra" };
      settings.paint(CATALOG);
      expect(sound().hidden).toBe(false);
    });

    it("becomes text after all when the model is changed to one that cannot take it", async () => {
      press("sound");
      answer(DONE);
      agent = DEAF;
      settings.paint(CATALOG);
      await reads("Run the tests again.");
    });
  });

  describe("on the device chosen in App settings", () => {
    const ON_DESK = { mode: "always", deviceId: "desk" };

    it("goes there and not to the chat's own", async () => {
      settings.transcription({ mode: "off", ready: true });
      choice.move(ON_DESK);
      answer(DONE);
      recorder.move(READY);
      await reads("Run the tests again.");
      expect(machine.asked).toBe("desk");
    });

    it("finishes where it started when the choice moves on", async () => {
      choice.move(ON_DESK);
      const late = Promise.withResolvers();
      machine.rpc.mockImplementation(async (method) => (method === "transcription.start" ? late.promise : DONE));
      recorder.move(READY);
      await started();
      choice.move({ mode: "always", deviceId: "laptop" });
      late.resolve({ job_id: "job", state: "running" });
      await reads("Run the tests again.");
      expect(machine.asked).toBe("desk");
    });

    it("leaves a failed one alone until the choice has been read", async () => {
      choice.move(ON_DESK);
      answer(FAILED);
      recorder.move(READY);
      await failed();
      choice.move(undefined);
      await settled();
      choice.move(ON_DESK);
      await settled();
      expect(starts()).toHaveLength(1);
      expect(panel().textContent).toContain("The server did not answer.");
    });
  });

  describe("in a form with nobody to hear it", () => {
    beforeEach(() => {
      voice.dispose();
      voice = mountVoiceMessage(root, {
        key: "form-1", deviceId: "dev-1", inputId: "chat", onChange: vi.fn(), recorder,
        words: { dictate: "Dictate the description", ready: "Recording stopped.", added: "The text was added to the description." },
      });
      settings.paint(CATALOG);
    });

    it.each([[NEEDED], [ALWAYS]])("makes every recording text: %j", async (held) => {
      expect(mic().hidden).toBe(true);
      settings.transcription(held);
      expect([mic().hidden, mic().title]).toEqual([false, "Dictate the description"]);
      answer(DONE);
      recorder.move(READY);
      await reads("Run the tests again.");
      expect(root.querySelector(`#${composerPartIds("chat").voiceStatus}`).textContent).toBe("The text was added to the description.");
    });

    it("keeps Retry on a failed one after transcription is turned off", async () => {
      settings.transcription(ALWAYS);
      answer(FAILED);
      recorder.move(READY);
      await failed();
      settings.transcription({ mode: "off", ready: true });
      await settled();
      expect(panel().querySelector("[data-voice=retry]")).not.toBeNull();
      expect(panel().querySelector("[data-voice=sound]").hidden).toBe(true);
    });

    it("hides the microphone while the form takes nothing, and holds the text until it does", async () => {
      settings.transcription(ALWAYS);
      voice.offer(false);
      expect(mic().hidden).toBe(true);
      field().disabled = true;
      answer(DONE);
      recorder.move(READY);
      await started();
      await settled();
      expect(field().value).toBe("");
      field().disabled = false;
      voice.offer(true);
      await reads("Run the tests again.");
      expect(mic().hidden).toBe(false);
    });
  });

  it("puts text that came while nobody looked into the next view, once", async () => {
    settings.transcription(ALWAYS);
    const late = Promise.withResolvers();
    machine.rpc.mockImplementation(async (method) => (method === "transcription.start" ? late.promise : {}));
    recorder.move(READY);
    await started();
    voice.dispose();
    late.resolve(DONE);
    await settled();
    expect(field().value).toBe("");
    voice = mountVoiceMessage(root, {
      key: "chat-1", deviceId: "dev-1", inputId: "chat", noun: "message", availability: () => ({ enabled: true, reason: "" }),
      upload, deliver, onChange: vi.fn(), recorder, tray: () => null,
    });
    await reads("Run the tests again.");
    expect(voice.active()).toBe(false);
  });
});
