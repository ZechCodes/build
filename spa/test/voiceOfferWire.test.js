// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://127.0.0.1:9443/app/"}
// The voice offer from the bridge's own replies to what the app reads. A real
// bridge names voice in its Opening and not in the greeting that follows, and
// a greeting written by hand here once hid that (#1911).
import "fake-indexeddb/auto";
import { expect, it, vi } from "vitest";
import contract from "../../fixtures/api/voice/services.json";
import { deviceId, origin, useVoiceBridge } from "./voiceBridgeFixture.js";
import { readCached } from "../src/core/localCache.js";
import { captureSettingsAccount } from "../src/core/settingsAccount.js";
import { readVoiceServices } from "../src/core/voiceAgent/serviceList.js";
import { voiceServiceChoice } from "../src/core/voiceAgent/serviceIdentity.js";
import { captureVoiceAuthority } from "../src/core/voiceAgent/authority.js";
import { readVoiceProvider, rememberVoiceProvider, voiceProviderAddress } from "../src/core/voiceAgent/providerCache.js";

const bridge = useVoiceBridge();

const offered = () => {
  const { adapter, model } = bridge.replies().opening.greeting.voice;
  return { adapter, model };
};

it("discovers and binds a legacy service when the bridge Opening offers the registry", async () => {
  const account = captureSettingsAccount();
  const { bridge_epoch } = bridge.replies().opening.greeting;
  const legacy = { ...contract.list.result.services.find(({ id }) => id === "legacy"), name: offered().model };
  const answer = vi.fn(async (method) => {
    if (method !== "voice.services.list") throw new Error("not served here");
    return { ...contract.list.result, bridge_epoch, services: [legacy] };
  });
  const { context, selection } = await bridge.connect({ answer });

  await vi.waitFor(async () => expect(await readVoiceServices(account, deviceId)).toMatchObject({
    registry: true, selectable: true, services: [{ id: legacy.id, binding: legacy.binding, name: legacy.name }],
  }));
  expect(answer).toHaveBeenCalledWith("voice.services.list", { check: false });
  expect(context.session.voiceSupport()).toEqual({
    ...offered(), services: true, controls: 2, tools: true, context: true, announcements: true, notices: true, clock: true, buildOptions: true, approvals: true,
  });
  const destination = { transportKey: selection.key, hostname: new URL(origin).hostname, ...voiceServiceChoice(deviceId, legacy) };
  expect(captureVoiceAuthority(deviceId, destination)?.current()).toBe(true);
});

it("lets Start use an older bridge's legacy offer without a registry query", async () => {
  const answer = vi.fn(async () => { throw new Error("not served here"); });
  const { selection } = await bridge.connect({ answer, without: ["voice.services.list", "voice.services.v1"] });
  await vi.waitFor(async () => expect(await readVoiceProvider(deviceId)).toEqual(offered()));
  expect(answer).not.toHaveBeenCalledWith("voice.services.list", expect.anything());
  const destination = { transportKey: selection.key, hostname: new URL(origin).hostname, model: offered().model };
  expect(captureVoiceAuthority(deviceId, destination)?.current()).toBe(true);
});

it("replaces an unavailable answer this browser saved before, on its next connection", async () => {
  await rememberVoiceProvider(deviceId, null, () => true);
  expect((await readCached(voiceProviderAddress(deviceId))).value).toEqual({ available: false });

  await bridge.connect();

  await vi.waitFor(async () => expect(await readVoiceProvider(deviceId)).toEqual(offered()));
});
