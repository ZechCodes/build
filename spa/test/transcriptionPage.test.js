// @vitest-environment jsdom
// App settings › Transcription: the choice this browser makes, and what it
// does to the device it is made for.
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/appState.js";
import { adoptDeviceSession, resetDeviceContexts, setContextOffline } from "../src/core/deviceContexts.js";
import { rememberDeviceMethodSupport } from "../src/core/deviceMethodSupport.js";
import { DEVICES_ADDRESS, wipeCache, writeCached } from "../src/core/localCache.js";
import { captureSettingsAccount } from "../src/core/settingsAccount.js";
import { NO_CHOICE, readTranscriptionChoice, saveTranscriptionChoice } from "../src/core/transcriptionChoice.js";
import { servesTranscription, transcriptionAddress } from "../src/core/transcriptionSettings.js";
import { mountTranscriptionSettings } from "../src/views/appSettings/transcription.js";

const SETTINGS = { mode: "when_needed", transcriber: "server", ready: true, server: { url: "http://127.0.0.1:8000", model: "", key_set: true }, command: { program: "", args: [] } };
const OFF = { ...SETTINGS, mode: "off" };
const BARE = { ...OFF, ready: false, server: { url: "", model: "", key_set: false } };
let root, machines, disposers, accounts = 0;

async function machine(id, settings, { serves = ["transcription.start"], configure = (value) => value, session = {} } = {}) {
  const one = machines[id] = { settings, calls: [] };
  const answers = {
    "transcription.settings": () => one.settings,
    "transcription.configure": (params) => (one.settings = configure({ ...one.settings, ...params, ready: one.settings.ready || Boolean(params.server?.url) })),
  };
  adoptDeviceSession({ ...session, deviceId: id, close() {}, peer() {}, onCarrier() {}, onPush() {},
    call: async (method, params) => { one.calls.push([method, params]); return (answers[method] || (() => ({})))(params); } });
  await rememberDeviceMethodSupport(id, serves);
  await vi.waitFor(() => expect(servesTranscription(id)).toBe(serves.includes("transcription.start")));
  await writeCached(transcriptionAddress(id), settings);
}
const configured = (id) => machines[id].calls.filter(([name]) => name === "transcription.configure").map(([, params]) => params);
const at = (name) => root.querySelector(`#transcription-${name}`);
const status = () => root.querySelector("[data-choice=status]").textContent;
const action = () => root.querySelector("[data-choice=action]");
const turnsOn = () => at("turns-on-note");
const hosted = () => root.querySelector("[data-choice=hosted]");
const setup = () => root.querySelector("[data-transcription=panel]");
const pick = (name, value) => { at(name).value = value; at(name).dispatchEvent(new Event("change", { bubbles: true })); };
const saved = () => readTranscriptionChoice(captureSettingsAccount());
const says = (text) => vi.waitFor(() => expect(status()).toContain(text));

const saysItTurnsOn = () => vi.waitFor(() => expect(turnsOn().hidden).toBe(false));

async function open() {
  mountTranscriptionSettings({ root, registerDispose: (dispose) => disposers.push(dispose), isCurrent: () => true });
  await vi.waitFor(() => expect(root.querySelector("fieldset").disabled).toBe(false));
}

beforeEach(async () => {
  accounts += 1;
  document.head.innerHTML = `<meta name="build-account-id" content="00000000-0000-4000-8000-${String(accounts).padStart(12, "0")}">`;
  App.accountEpoch += 1;
  machines = {};
  disposers = [];
  resetDeviceContexts();
  await wipeCache();
  App.devices = [{ id: "desk", name: "Desktop", status: "online" }, { id: "lap", name: "Laptop", status: "online" }];
  await writeCached(DEVICES_ADDRESS, App.devices);
  root = document.createElement("div");
  document.body.replaceChildren(root);
});
afterEach(() => {
  disposers.forEach((dispose) => dispose());
  document.head.replaceChildren();
  document.body.replaceChildren();
});

describe("before anything is chosen", () => {
  it("says each device's own settings still count, and asks nothing of one that is set up", async () => {
    await machine("desk", OFF);
    await machine("lap", BARE);
    await open();
    expect(at("mode").selectedOptions[0].textContent).toBe("As set on each device");
    expect(at("device").value).toBe("desk");
    await vi.waitFor(() => expect(setup().querySelector("h2").textContent).toBe("Setup on Desktop"));
    expect(await saved()).toEqual(NO_CHOICE);
    expect(configured("desk")).toEqual([]);
  });

  it("says what the choice covers and that no other device is ever sent a recording", async () => {
    await machine("desk", SETTINGS);
    await open();
    expect(at("scope-note").textContent).toContain("every chat and task in this browser");
    expect(root.textContent).toContain("Build never sends it to another device");
  });

  it("says choosing a device turns it on there only while it is off", async () => {
    await machine("desk", OFF);
    await machine("lap", SETTINGS);
    await open();
    pick("device", "desk");
    await vi.waitFor(() => expect(turnsOn().hidden).toBe(false));
    expect(turnsOn().textContent).toContain("Choosing Desktop also turns transcription on there");
    pick("device", "lap");
    // It describes both menus, and a hidden description is still read out.
    await vi.waitFor(() => expect([turnsOn().hidden, turnsOn().textContent]).toEqual([true, ""]));
  });

  it("explains where TLS ends only for a device on hosted HTTPS", async () => {
    await machine("desk", SETTINGS, { session: { transport: "http", transportSource: "hosted" } });
    await machine("lap", SETTINGS, { session: { transport: "http", transportSource: "personal" } });
    await open();
    pick("device", "desk");
    await vi.waitFor(() => expect(hosted().hidden).toBe(false));
    expect(hosted().textContent).toContain("On hosted HTTPS, audio is encrypted in transit, but TLS terminates at Cloudflare’s edge, not at your Build bridge.");
    pick("device", "lap");
    await vi.waitFor(() => expect(hosted().hidden).toBe(true));
  });

  it("shows another device's setup without choosing it", async () => {
    await machine("desk", SETTINGS);
    await machine("lap", BARE);
    await open();
    pick("device", "lap");
    await vi.waitFor(() => expect(setup().querySelector("h2").textContent).toBe("Setup on Laptop"));
    expect(await saved()).toEqual(NO_CHOICE);
  });
});

describe("choosing", () => {
  it("turns a device that is off on, as far as models that cannot take audio, then saves", async () => {
    await machine("desk", OFF);
    await open();
    await saysItTurnsOn();
    pick("mode", "always");
    await vi.waitFor(async () => expect(await saved()).toEqual({ mode: "always", deviceId: "desk" }));
    expect(configured("desk")).toEqual([{ mode: "when_needed" }]);
    await vi.waitFor(() => expect([...at("mode").options].map(({ value }) => value)).toEqual(["off", "when_needed", "always"]));
  });

  it("leaves a device that is already on alone", async () => {
    await machine("desk", { ...SETTINGS, mode: "always" });
    await open();
    pick("mode", "when_needed");
    await vi.waitFor(async () => expect(await saved()).toEqual({ mode: "when_needed", deviceId: "desk" }));
    expect(configured("desk")).toEqual([]);
  });

  it("does not save when the device could not be turned on, and tries again", async () => {
    let full = true;
    await machine("desk", OFF, { configure: (value) => { if (full) throw new Error("The disk is full."); return value; } });
    await open();
    await saysItTurnsOn();
    pick("mode", "always");
    await says("Not saved. The disk is full.");
    expect(await saved()).toEqual(NO_CHOICE);
    expect(at("mode").value).toBe("always");
    full = false;
    expect(action().textContent).toBe("Try again");
    action().click();
    await vi.waitFor(async () => expect(await saved()).toEqual({ mode: "always", deviceId: "desk" }));
    await vi.waitFor(() => expect(status()).toBe(""));
    expect(action().hidden).toBe(true);
  });

  it("waits for a device that is not set up, and saves once it is", async () => {
    await machine("desk", BARE);
    await open();
    pick("device", "desk");
    pick("mode", "when_needed");
    await says("Not saved. Set up a transcriber on Desktop first.");
    expect(await saved()).toEqual(NO_CHOICE);
    await vi.waitFor(() => expect(at("url")).not.toBeNull());
    at("url").value = "http://127.0.0.1:9";
    root.querySelector("[data-transcription=form]").dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    await vi.waitFor(async () => expect(await saved()).toEqual({ mode: "when_needed", deviceId: "desk" }));
    expect(configured("desk").at(-1)).toEqual({ mode: "when_needed" });
  });

  it("does not save a device that is away and never said it was on", async () => {
    await machine("desk", OFF);
    setContextOffline("desk", { offline: true });
    await open();
    pick("mode", "always");
    await says("Not saved. Desktop isn’t connected.");
    expect(await saved()).toEqual(NO_CHOICE);
  });

  it("turns recordings off for this browser and touches no device", async () => {
    await machine("desk", SETTINGS);
    await open();
    pick("mode", "off");
    await vi.waitFor(async () => expect((await saved()).mode).toBe("off"));
    expect(configured("desk")).toEqual([]);
  });

  it("asks for a device when none can be guessed", async () => {
    await machine("desk", SETTINGS);
    await machine("lap", SETTINGS);
    await open();
    expect(at("device").value).toBe("");
    pick("mode", "always");
    await says("Not saved. Choose a device.");
    pick("device", "lap");
    await vi.waitFor(async () => expect(await saved()).toEqual({ mode: "always", deviceId: "lap" }));
  });
});

describe("a saved choice", () => {
  const choose = () => saveTranscriptionChoice(captureSettingsAccount(), { mode: "always", deviceId: "desk" });

  it("says when its device is away, and names no other", async () => {
    await machine("desk", SETTINGS);
    await machine("lap", SETTINGS);
    await choose();
    await open();
    expect([at("mode").value, at("device").value, status()]).toEqual(["always", "desk", ""]);
    setContextOffline("desk", { offline: true });
    await says("Desktop isn’t connected. Recordings are kept until it answers.");
    expect(at("device").value).toBe("desk");
  });

  it("marks a device that needs an update, and says so", async () => {
    await machine("desk", SETTINGS, { serves: ["settings.get"] });
    await choose();
    await open();
    await says("Update Build on Desktop to use transcription.");
    expect(at("device").selectedOptions[0].textContent).toBe("Desktop (needs an update)");
  });

  it("keeps one that is no longer paired in the list, unnamed", async () => {
    await machine("lap", SETTINGS);
    await choose();
    App.devices = App.devices.filter(({ id }) => id !== "desk");
    await writeCached(DEVICES_ADDRESS, App.devices);
    await open();
    expect(at("device").selectedOptions[0].textContent).toBe("Saved device (unavailable)");
    await says("no longer paired");
    expect(setup()).toBeNull();
  });

  it("moves to a device that is off only after saying that turns it on", async () => {
    await machine("desk", SETTINGS);
    await machine("lap", OFF);
    await choose();
    await open();
    pick("device", "lap");
    await says("Not saved yet. Transcription is off on Laptop.");
    expect(turnsOn().hidden).toBe(false);
    expect(configured("lap")).toEqual([]);
    expect(await saved()).toEqual({ mode: "always", deviceId: "desk" });
    expect(action().textContent).toBe("Turn it on");
    action().click();
    await vi.waitFor(async () => expect(await saved()).toEqual({ mode: "always", deviceId: "lap" }));
    expect(configured("lap")).toEqual([{ mode: "when_needed" }]);
    await vi.waitFor(() => expect([status(), turnsOn().hidden]).toEqual(["", true]));
  });

  it("goes by what the device says now, not by what it said last", async () => {
    await machine("desk", SETTINGS);
    await machine("lap", SETTINGS);
    machines.lap.settings = OFF;
    await choose();
    await open();
    pick("device", "lap");
    await says("Not saved yet. Transcription is off on Laptop.");
    expect(turnsOn().hidden).toBe(false);
    expect(configured("lap")).toEqual([]);
  });

  it("offers to turn its device on again when somebody turned it off", async () => {
    await machine("desk", OFF);
    await choose();
    await open();
    await says("Transcription is off on Desktop, so it refuses recordings.");
    expect(action().textContent).toBe("Turn it on");
    action().click();
    await vi.waitFor(() => expect(configured("desk")).toEqual([{ mode: "when_needed" }]));
    await vi.waitFor(() => expect(status()).toBe(""));
  });
});

it("asks someone signed out to sign in", () => {
  document.head.replaceChildren();
  mountTranscriptionSettings({ root, registerDispose() {}, isCurrent: () => true });
  expect(root.textContent).toBe("Sign in to change transcription settings.");
});
