// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { expect, it, vi } from "vitest";
import { writeCached } from "../src/core/localCache.js";
import { voiceServicesAddress } from "../src/core/voiceAgent/serviceList.js";
import { readVoiceSettings, saveVoiceSettings } from "../src/core/voiceAgent/settings.js";
import { prepareVoiceStart } from "../src/core/voiceAgent/start.js";

const provider = { deviceId: "fixture", serviceId: "desk", binding: "c82d74ef-fe5b-4285-b7bc-e4bad6ce5e68", model: "Fixture Voice" };

async function setup({ optIn, capable }) {
  const account = { id: crypto.randomUUID(), current: () => true };
  await saveVoiceSettings(account, { provider });
  await saveVoiceSettings(account, { target: provider, enabled: true, localDebug: optIn });
  await writeCached(voiceServicesAddress(account.id, provider.deviceId), {
    registry: true, selectable: true, bridge_epoch: "fixture-epoch", revision: 1,
    services: [{ id: provider.serviceId, binding: provider.binding, name: provider.model, adapter: "edgeinstant", state: "ready" }],
  });
  const admit = vi.fn();
  const opening = { support: { services: true, localDebug: capable }, epoch: "fixture-epoch", current: () => true, admit: () => admit };
  const intent = prepareVoiceStart({ account, opening, initial: await readVoiceSettings(account), destination: provider,
    signal: new AbortController().signal, applySettings: () => true });
  const setConsent = (localDebug) => saveVoiceSettings(account, { target: provider, localDebug });
  return { intent, admit, setConsent };
}

it.each([[true, true], [true, false], [false, true]])("uses only consent held at Start (opt-in %s, capability %s)", async (optIn, capable) => {
  const { intent, admit, setConsent } = await setup({ optIn, capable });
  await intent.prepare();
  if (!optIn) await setConsent(true);
  await intent.open({ localDebug: true }, () => {});
  expect(admit).toHaveBeenCalledWith(expect.objectContaining({ localDebug: Boolean(optIn && capable) }));
});

it("rejects a revoked in-flight Start even if a new grant is already enabled", async () => {
  const { intent, admit, setConsent } = await setup({ optIn: true, capable: true });
  await intent.prepare();
  await setConsent(false);
  await setConsent(true);
  await expect(intent.open({}, () => {})).rejects.toThrow("destination_changed");
  expect(admit).not.toHaveBeenCalled();
});
