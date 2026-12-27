// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://127.0.0.1:9443/app/"}
// The voice offer from the bridge's own replies to what the app reads. A real
// bridge names voice in its Opening and not in the greeting that follows, and
// a greeting written by hand here once hid that (#1911).
import "fake-indexeddb/auto";
import { expect, it, vi } from "vitest";
import { deviceId, origin, useVoiceBridge } from "./voiceBridgeFixture.js";
import { readCached } from "../src/core/localCache.js";
import { captureVoiceAuthority } from "../src/core/voiceAgent/authority.js";
import { readVoiceProvider, rememberVoiceProvider, voiceProviderAddress } from "../src/core/voiceAgent/providerCache.js";

const bridge = useVoiceBridge();

const offered = () => {
  const { adapter, model } = bridge.replies().opening.greeting.voice;
  return { adapter, model };
};

it("offers the voice the bridge's Opening names, and lets Start voice use it", async () => {
  const { context, selection } = await bridge.connect();

  await vi.waitFor(async () => expect(await readVoiceProvider(deviceId)).toEqual(offered()));
  expect(context.session.voiceSupport()).toEqual({ ...offered(), controls: 2, tools: true, context: true, announcements: true, notices: true, clock: true });
  const destination = { transportKey: selection.key, hostname: new URL(origin).hostname, model: offered().model };
  expect(captureVoiceAuthority(deviceId, destination)?.current()).toBe(true);
});

it("replaces an unavailable answer this browser saved before, on its next connection", async () => {
  await rememberVoiceProvider(deviceId, null, () => true);
  expect((await readCached(voiceProviderAddress(deviceId))).value).toEqual({ available: false });

  await bridge.connect();

  await vi.waitFor(async () => expect(await readVoiceProvider(deviceId)).toEqual(offered()));
});
