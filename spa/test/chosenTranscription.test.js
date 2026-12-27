// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const choice = vi.hoisted(() => ({ say: null }));
vi.mock("../src/core/transcriptionChoice.js", async (original) => ({
  ...await original(),
  watchTranscriptionChoice: (_account, listener) => {
    choice.say = listener;
    return () => { choice.say = null; };
  },
}));
const { App } = await import("../src/appState.js");
const { adoptDeviceSession, setContextOffline } = await import("../src/core/deviceContexts.js");
const { rememberDeviceMethodSupport } = await import("../src/core/deviceMethodSupport.js");
const { readCached, wipeCache, writeCached } = await import("../src/core/localCache.js");
const { machineTakesRecordings, watchChosenTranscription } = await import("../src/core/chosenTranscription.js");
const { servesTranscription, transcriptionAddress } = await import("../src/core/transcriptionSettings.js");

const ON = { mode: "when_needed", ready: true };
let machines, watched, changed;

/** A machine whose `settings` a configure really changes, as its bridge does. */
async function machine(id, settings, { serves = ["transcription.start"], ...answers } = {}) {
  const one = machines[id] = { settings, calls: [] };
  const known = {
    "transcription.settings": () => one.settings,
    "transcription.configure": (params) => (one.settings = { ...one.settings, ...params }),
    "transcription.start": () => ({ job_id: "job", state: "done", text: "Hello." }),
    ...answers,
  };
  one.context = adoptDeviceSession({
    deviceId: id, close() {}, peer() {}, onCarrier() {}, onPush() {},
    call: async (method, params) => { one.calls.push([method, params]); return (known[method] || (() => ({})))(params); },
  });
  await rememberDeviceMethodSupport(id, serves);
  await vi.waitFor(() => expect(servesTranscription(id)).toBe(serves.includes("transcription.start")));
  return one;
}
const asked = (id, method) => machines[id].calls.filter(([name]) => name === method).map(([, params]) => params);
const watch = (deviceId = "chat") => { watched = watchChosenTranscription(deviceId, changed); };

beforeEach(async () => {
  machines = {};
  changed = vi.fn();
  await wipeCache();
  App.devices = [{ id: "chat", name: "Laptop", status: "online" }, { id: "desk", name: "Desktop", status: "online" }];
});
afterEach(() => watched?.dispose());

describe("which device turns a recording into text", () => {
  it("decides nothing until the choice is known, and asks no device", async () => {
    await machine("chat", { mode: "always", ready: true });
    watch();
    expect([watched.decided(), watched.becomesText(false)]).toEqual([false, false]);
    await expect(watched.call("transcription.start", {})).rejects.toThrow("could not be read");
    expect(machines.chat.calls).toEqual([]);
  });

  it("is the chat's own device, by its own settings, while nothing was chosen", async () => {
    await machine("chat", ON);
    watch();
    choice.say({ mode: "", deviceId: "" });
    await vi.waitFor(() => expect(watched.becomesText(false)).toBe(true));
    expect(watched.becomesText(true)).toBe(false);
    await watched.call("transcription.start", { audio_b64: "YQ==" });
    expect(asked("chat", "transcription.start")).toHaveLength(1);
  });

  it("is the chosen one for a chat on any device, whatever either is set to", async () => {
    await machine("chat", { mode: "always", ready: true });
    await machine("desk", ON);
    watch();
    choice.say({ mode: "always", deviceId: "desk" });
    expect([watched.decided(), watched.becomesText(true)]).toEqual([true, true]);
    await watched.call("transcription.start", { audio_b64: "YQ==" });
    expect(asked("chat", "transcription.start")).toEqual([]);
    expect(asked("desk", "transcription.start")).toEqual([{ audio_b64: "YQ==" }]);
  });

  it("is none once it is off here, though the chat's device is on", async () => {
    await machine("chat", { mode: "always", ready: true });
    watch();
    choice.say({ mode: "off", deviceId: "desk" });
    expect(watched.becomesText(false)).toBe(false);
    await expect(watched.call("transcription.start", {})).rejects.toThrow("Transcription is off in this browser.");
    expect(asked("chat", "transcription.start")).toEqual([]);
  });

  it("follows a choice made while it is open", async () => {
    await machine("chat", ON);
    watch();
    choice.say({ mode: "", deviceId: "" });
    changed.mockClear();
    choice.say({ mode: "off", deviceId: "" });
    expect(changed).toHaveBeenCalled();
    expect(watched.becomesText(false)).toBe(false);
  });
});

describe("a chosen device that cannot do it", () => {
  const refused = async (words) => {
    watch();
    choice.say({ mode: "always", deviceId: "desk" });
    expect(watched.becomesText(true)).toBe(true);
    await expect(watched.call("transcription.start", {})).rejects.toThrow(words);
    expect(asked("chat", "transcription.start")).toEqual([]);
  };

  it("is named when it is away", async () => {
    await machine("chat", ON);
    const desk = await machine("desk", ON);
    setContextOffline("desk", { offline: true });
    await refused("Desktop isn’t connected.");
  });

  it("is named when it was never reached", async () => {
    await machine("chat", ON);
    await refused("Desktop isn’t connected.");
  });

  it("is named when its Build is too old", async () => {
    await machine("chat", ON);
    await machine("desk", ON, { serves: ["settings.get"] });
    await refused("Update Build on Desktop to use transcription.");
  });

  it("is said to be gone once it is no longer paired", async () => {
    await machine("chat", ON);
    App.devices = [App.devices[0]];
    await refused("The device chosen for transcription is no longer paired. Choose another in App settings.");
  });

  it("is named in what it answers", async () => {
    await machine("chat", ON);
    await machine("desk", ON, {
      "transcription.start": () => ({ job_id: null, state: "failed", code: "turned_off", message: "Transcription is turned off on this machine." }),
    });
    watch();
    choice.say({ mode: "always", deviceId: "desk" });
    expect(await watched.call("transcription.start", {})).toMatchObject({
      code: "turned_off", message: "Desktop: Transcription is turned off on this machine.",
    });
  });
});

describe("making sure a device takes recordings", () => {
  it.each(["when_needed", "always"])("leaves one that is on alone: %s", async (mode) => {
    await machine("desk", { mode, ready: true });
    await machineTakesRecordings("desk", { mayTurnOn: true });
    expect(asked("desk", "transcription.configure")).toEqual([]);
  });

  it("leaves one that is off alone, and says so, unless it may be turned on", async () => {
    await machine("desk", { mode: "off", ready: true });
    expect(await machineTakesRecordings("desk")).toBe(false);
    expect(asked("desk", "transcription.configure")).toEqual([]);
  });

  it("turns one that is off on for models that cannot take audio, never always", async () => {
    await machine("desk", { mode: "off", ready: true });
    await machineTakesRecordings("desk", { mayTurnOn: true });
    expect(asked("desk", "transcription.configure")).toEqual([{ mode: "when_needed" }]);
    expect(await readCached(transcriptionAddress("desk"))).toMatchObject({ value: { mode: "when_needed" } });
  });

  it("goes by what the device says now, not by what was cached", async () => {
    await writeCached(transcriptionAddress("desk"), ON);
    await machine("desk", { mode: "off", ready: true });
    await machineTakesRecordings("desk", { mayTurnOn: true });
    expect(asked("desk", "transcription.configure")).toEqual([{ mode: "when_needed" }]);
  });

  it("refuses one with no transcriber set up, and changes nothing there", async () => {
    await machine("desk", { mode: "off", ready: false });
    await expect(machineTakesRecordings("desk", { mayTurnOn: true })).rejects.toThrow("Set up a transcriber on Desktop first.");
    expect(asked("desk", "transcription.configure")).toEqual([]);
  });

  it("passes on why it could not be turned on", async () => {
    await machine("desk", { mode: "off", ready: true }, { "transcription.configure": () => { throw new Error("The disk is full."); } });
    await expect(machineTakesRecordings("desk", { mayTurnOn: true })).rejects.toThrow("The disk is full.");
  });

  it("takes an away device's word only if it last said it was on", async () => {
    const desk = await machine("desk", ON);
    setContextOffline("desk", { offline: true });
    await expect(machineTakesRecordings("desk", { mayTurnOn: true })).rejects.toThrow("Desktop isn’t connected.");
    await writeCached(transcriptionAddress("desk"), { mode: "off", ready: true });
    await expect(machineTakesRecordings("desk", { mayTurnOn: true })).rejects.toThrow("Desktop isn’t connected.");
    await writeCached(transcriptionAddress("desk"), ON);
    await machineTakesRecordings("desk", { mayTurnOn: true });
    expect(desk.calls).toEqual([]);
  });
});

describe("live dictation on the chosen device", () => {
  const serves = ["transcription.start", "transcription.live", "transcription.live_start",
    "transcription.live_append", "transcription.live_cancel", "transcription.live_status"];

  it.each(["built_in", "server", "command"])("checks the chosen transcriber (%s) even for a chat elsewhere", async (transcriber) => {
    await machine("chat", { ...ON, transcriber: "built_in" }, { serves });
    await machine("desk", { ...ON, transcriber }, { serves });
    watch();
    choice.say({ mode: "when_needed", deviceId: "desk" });
    await watched.refresh();
    expect(watched.live()).toBe(transcriber === "built_in");
    expect(watched.becomesText(true)).toBe(false);
    expect(machines.chat.calls).toEqual([]);
  });

  it("leaves a built-in transcriber on an older bridge in recording mode", async () => {
    await machine("desk", { ...ON, transcriber: "built_in" });
    watch();
    choice.say({ mode: "always", deviceId: "desk" });
    await watched.refresh();
    expect(watched.live()).toBe(false);
  });
});
