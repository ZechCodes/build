// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/appState.js";
import { resetHttpConnections, restoreHttpConnections } from "../src/core/httpConnections.js";
import { mountVoiceSettings } from "../src/views/appSettings/voice.js";
import { voiceController } from "../src/core/voiceAgent/controller.js";
import { mountVoiceControls } from "../src/core/voiceAgent/controls.js";
import { rememberVoiceProvider } from "../src/core/voiceAgent/providerCache.js";
import { mountVoiceRuntime, resetVoiceRuntime } from "../src/core/voiceAgent/runtime.js";
import { captureSettingsAccount } from "../src/core/settingsAccount.js";
import { readVoiceSettings, saveVoiceSettings } from "../src/core/voiceAgent/settings.js";
import { rememberVoiceControls } from "../src/core/voiceAgent/support.js";

const MODEL = "EdgeIn-Omni-2B-INT8";
const provider = { deviceId: "studio", model: MODEL };
const always = () => true;
const getUserMedia = vi.fn(() => Promise.reject(new DOMException("", "NotAllowedError")));
const WebSocketFake = vi.fn();
let accounts = 0;
let account;
let cleanups;

function signIn() {
  document.head.innerHTML = `<meta name="build-account-id" content="00000000-0000-4000-8000-${String(++accounts).padStart(12, "0")}">`;
  App.accountEpoch += 1;
  return captureSettingsAccount();
}

beforeEach(() => {
  cleanups = [];
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal("AudioContext", class {});
  vi.stubGlobal("AudioWorkletNode", class {});
  vi.stubGlobal("WebSocket", WebSocketFake);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia } });
  document.body.innerHTML = `<div id="status-tools"><div id="voice-desktop" hidden></div></div>
    <div id="voice-mobile" hidden></div>`;
  App.devices = [{ id: "studio", name: "Studio" }];
  account = signIn();
});

afterEach(() => {
  resetVoiceRuntime();
  resetHttpConnections();
  for (const cleanup of cleanups) cleanup();
  App.devices = [];
  document.head.innerHTML = "";
  App.accountEpoch += 1;
  delete navigator.mediaDevices;
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const controls = () => document.querySelectorAll("[data-voice-action]");
const settled = () => new Promise((resolve) => { setTimeout(resolve, 50); });

function openApp() {
  cleanups.push(mountVoiceControls(voiceController));
  mountVoiceRuntime();
}

describe("the voice switch in App settings", () => {
  beforeEach(() => rememberVoiceControls("studio", { controls: 2, model: MODEL }, always));

  it("starts off", async () => {
    expect((await readVoiceSettings(account)).enabled).toBe(false);
  });

  it.each([
    ["never touched", null],
    ["off with a model chosen", { enabled: false, provider }],
  ])("%s: no microphone, connection or controls", async (_name, saved) => {
    if (saved) await saveVoiceSettings(account, saved);
    openApp();
    await settled();
    voiceController.start({ destination: voiceController.state().destination });
    await settled();
    expect(controls()).toHaveLength(0);
    expect(document.querySelector("#voice-mobile").hidden).toBe(true);
    expect(voiceController.state()).toMatchObject({ enabled: false, connection: "off", mic: "released" });
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(WebSocketFake).not.toHaveBeenCalled();
  });

  it("shows the controls once it is on, and still leaves the microphone alone until Start", async () => {
    await saveVoiceSettings(account, { enabled: true, provider });
    openApp();
    // Voice mounts before the account's connection choices have been read.
    const start = () => document.querySelector('[data-voice-action="start"]');
    await vi.waitFor(() => expect(start()?.disabled).toBe(true));
    expect(voiceController.state().canStart).toBe(false);
    await restoreHttpConnections();
    await vi.waitFor(() => expect(start()?.disabled).toBe(false));
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(WebSocketFake).not.toHaveBeenCalled();
    await saveVoiceSettings(account, { enabled: false });
    await vi.waitFor(() => expect(controls()).toHaveLength(0));
  });
});

describe("a bridge with no voice model, or from before voice", () => {
  beforeEach(async () => {
    await rememberVoiceProvider("studio", null, always);
    await rememberVoiceControls("studio", null, always);
  });

  async function openSettings() {
    const root = document.createElement("section");
    document.body.append(root);
    mountVoiceSettings({ root, registerDispose: (dispose) => cleanups.push(dispose), isCurrent: always });
    await vi.waitFor(() => expect(root.querySelector("fieldset").disabled).toBe(false));
    await settled();
    const text = (selector) => root.querySelector(selector).textContent;
    return { root, model: text("#voice-agent-model"), note: text("#voice-agent-provider-note"), status: text("[role=status]") };
  }

  it("is listed as unavailable, with no error", async () => {
    const { root, ...shown } = await openSettings();
    expect(shown).toEqual({ model: "No voice model", note: "Choose a device that has a voice model set up.", status: "" });
    const option = root.querySelector('#voice-agent-device option[value="studio"]');
    expect(option.textContent).toBe("Studio (voice unavailable)");
    expect(option.disabled).toBe(true);
  });

  it("says so for a device that was chosen before", async () => {
    await saveVoiceSettings(account, { enabled: true, provider });
    const { model, note, status } = await openSettings();
    expect(model).toBe(`${MODEL} (unavailable)`);
    expect(note).toBe("This device has no voice model that Build can use.");
    expect(status).toBe("");
  });

  it("leaves Start disabled and says why", async () => {
    await saveVoiceSettings(account, { enabled: true, provider });
    openApp();
    await vi.waitFor(() => expect(controls().length).toBeGreaterThan(0));
    await settled();
    const start = document.querySelector('[data-voice-action="start"]');
    expect(start.disabled).toBe(true);
    expect(start.getAttribute("aria-label")).toBe("Voice provider unavailable");
    expect(voiceController.state().error).toBeNull();
    expect(getUserMedia).not.toHaveBeenCalled();
  });
});
