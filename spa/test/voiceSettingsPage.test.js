// @vitest-environment jsdom
// What the Voice agent page tells someone before they turn voice on.
import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "../src/appState.js";
import { writeCached } from "../src/core/localCache.js";
import { captureSettingsAccount } from "../src/core/settingsAccount.js";
import { voiceServicesAddress } from "../src/core/voiceAgent/serviceList.js";
import { readVoiceSettings, saveVoiceSettings } from "../src/core/voiceAgent/settings.js";
import { mountVoiceSettings } from "../src/views/appSettings/voice.js";

let root;
let disposers;

beforeEach(() => {
  document.head.innerHTML = `<meta name="build-account-id" content="00000000-0000-4000-8000-000000000607">`;
  App.accountEpoch += 1;
  disposers = [];
  root = document.createElement("div");
  document.body.replaceChildren(root);
  mountVoiceSettings({ root, registerDispose: (dispose) => disposers.push(dispose), isCurrent: () => true });
});

afterEach(() => {
  disposers.forEach((dispose) => dispose());
  App.devices = [];
  document.head.replaceChildren();
  document.body.replaceChildren();
});

it("offers an explicit off-by-default opt-in with the bridge location and unavailable provider fields", async () => {
  const account = captureSettingsAccount();
  const provider = { deviceId: "fixture-device", serviceId: "fixture", model: "Fixture Voice", binding: crypto.randomUUID() };
  App.devices = [{ id: provider.deviceId, name: "Fixture" }];
  await saveVoiceSettings(account, { provider });
  await writeCached(voiceServicesAddress(account.id, provider.deviceId), { registry: true, selectable: true,
    debug_log_path: "/state/voice-logs", localDebug: true, services: [
      { id: provider.serviceId, name: provider.model, binding: provider.binding, adapter: "edgeinstant", state: "unchecked" },
    ] });
  const toggle = root.querySelector("#voice-agent-local-debug");
  await vi.waitFor(() => expect(toggle.disabled).toBe(false));
  expect(toggle.checked).toBe(false);
  expect(root.querySelector("#voice-agent-debug-bridge-path").textContent).toBe("/state/voice-logs");
  expect(root.querySelector("#voice-agent-debug-service-path").textContent).toMatch(/unavailable/i);
  expect(root.querySelector("#voice-agent-debug-service").textContent).toMatch(/spoken replies.*unavailable/i);
  const warning = root.querySelector("#voice-agent-debug-warning").textContent;
  expect(warning).toMatch(/include words you dictated/i);
  expect(warning).toMatch(/mute stops microphone input/i);
  expect(warning).toMatch(/tool details for a request you finished saying before muting may be saved afterward if Build can tie them to that request/i);
  expect(warning).toMatch(/text reported by supported voice services.*including a later reply to that request/i);
  expect(warning).toMatch(/secrets in unusual formats may be saved/i);
  expect(warning).toMatch(/bridge’s operating-system account/i);
  toggle.click();
  await vi.waitFor(async () => expect((await readVoiceSettings(account)).debugGrant).toEqual(expect.any(String)));
  await vi.waitFor(() => expect(toggle.checked).toBe(true));
  toggle.click();
  await vi.waitFor(async () => expect((await readVoiceSettings(account)).debugGrant).toBeNull());
});

const enableSwitch = () => root.querySelector("#voice-agent-enabled");
const precedes = (first, second) =>
  Boolean(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING);
const describesSwitch = (note) => enableSwitch().getAttribute("aria-describedby").split(" ").includes(note.id);

it("says the model is separate and has its own terms before the switch", () => {
  const licence = root.querySelector("#voice-agent-licence-note");
  expect(licence?.textContent).toMatch(/makers set the terms/);
  expect(licence.textContent).toMatch(/isn't part of Build/);
  expect(licence.textContent).toMatch(/your own device/);
  expect(precedes(licence, enableSwitch())).toBe(true);
  expect(describesSwitch(licence)).toBe(true);
});

it("explains where hosted HTTPS audio encryption ends", () => {
  expect(root.querySelector("#voice-agent-disclosure").textContent).toContain(
    "On hosted HTTPS, audio is encrypted in transit, but TLS terminates at Cloudflare's edge, not at your Build bridge.",
  );
});

it("says how unreliable voice is before anyone can pick Always", () => {
  const reliability = root.querySelector("#voice-agent-reliability-note");
  expect(reliability?.textContent).toMatch(/experimental/);
  expect(reliability.textContent).toMatch(/often mishears/);
  expect(reliability.textContent).toMatch(/sometimes acts on the wrong thing/);
  expect(reliability.textContent).toMatch(/on Ask\./);
  expect(reliability.textContent).not.toMatch(/\d/);
  expect(reliability.closest(".panel")).toBe(enableSwitch().closest(".panel"));
  expect(precedes(reliability, root.querySelector("#voice-agent-permissions"))).toBe(true);
  expect(describesSwitch(reliability)).toBe(true);
});
