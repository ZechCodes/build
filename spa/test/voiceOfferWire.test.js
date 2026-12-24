// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://127.0.0.1:9443/app/"}
// The voice offer from the bridge's own replies to what the app reads. A real
// bridge names voice in its Opening and not in the greeting that follows, and
// a greeting written by hand here once hid that (#1911).
import "fake-indexeddb/auto";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { BRIDGE_FIXTURE_TEST_MS, runBridgeProbe } from "./bridgeFixture.js";
import { App } from "../src/appState.js";
import * as config from "../src/config.js";
import { greetLiveBridge } from "../src/connection.js";
import * as bridgeUpdates from "../src/core/bridgeUpdates.js";
import { resetChangeEvents } from "../src/core/changeEvents.js";
import { createDeviceConnectionAttempts } from "../src/core/deviceConnectionAttempts.js";
import { resetDeviceContexts } from "../src/core/deviceContexts.js";
import * as connections from "../src/core/httpConnections.js";
import { openHttpDeviceConnection } from "../src/core/httpDeviceConnection.js";
import * as uiStore from "../src/core/localUiStore.js";
import { readCached, wipeCache } from "../src/core/localCache.js";
import { captureVoiceAuthority } from "../src/core/voiceAgent/authority.js";
import { readVoiceProvider, rememberVoiceProvider, voiceProviderAddress } from "../src/core/voiceAgent/providerCache.js";
import manifest from "../../fixtures/api/http/resource-manifest.json";

const deviceId = "studio";
const origin = "https://127.0.0.1:8443";
const MARK = "BUILD_VOICE_REPLIES=";
let replies;

beforeAll(async () => {
  const stdout = await runBridgeProbe("voice_is_offered_by_the_opening_and_not_by_the_greeting_after_it", {
    env: { BUILD_PRINT_VOICE_REPLIES: "1" }, maxBuffer: 2 * 1024 * 1024,
  });
  const line = stdout.split(/\r?\n/).find((candidate) => candidate.includes(MARK));
  expect(line, "Rust must print the bridge's replies").toBeDefined();
  replies = JSON.parse(line.slice(line.indexOf(MARK) + MARK.length));
}, BRIDGE_FIXTURE_TEST_MS);

beforeEach(async () => {
  document.head.innerHTML = '<meta name="build-account-id" content="10000000-0000-4000-8000-000000000056">';
  App.devices = [{ id: deviceId, transport: {
    source: "hosted", rtc_allowed: false, origin, reason: null, assignment_revision: 1,
  } }];
  vi.spyOn(config, "voiceProofBrowser").mockReturnValue(true);
  vi.spyOn(bridgeUpdates, "refreshBridgeUpdateStatus").mockResolvedValue(null);
  connections.configureHttpManifest(manifest);
  await connections.restoreHttpConnections();
});

afterEach(async () => {
  resetChangeEvents();
  resetDeviceContexts();
  connections.resetHttpConnections();
  await uiStore.wipeUiRecords();
  await wipeCache();
  vi.restoreAllMocks();
  document.head.replaceChildren();
  App.devices = [];
});

/** Connect the app on the bridge's replies; every other read is refused. */
async function connect({ opening, greeting }) {
  const hello = { durable: false, recovery: "current_state_refresh",
    bridge_epoch: opening.greeting.bridge_epoch, opening_generation: opening.opening_generation };
  vi.spyOn(connections, "httpEndpointFor").mockResolvedValue({
    identity: { deviceId, origin },
    open: async () => opening,
    voiceCurrent: (held) => held === opening,
    async subscribe(_opening, deliver) {
      await deliver({ event: "hello", data: hello });
      return { binding: "stream", close: vi.fn() };
    },
    request: async (_opening, { operationId }) => operationId === "session_hello" ? greeting
      : { error: "not served here", error_code: "unavailable", bridge_epoch: hello.bridge_epoch },
    close: vi.fn(),
  });
  const selection = connections.deviceTransportFor(deviceId);
  const context = await createDeviceConnectionAttempts().forDevice(deviceId).connect((attempt) =>
    openHttpDeviceConnection(deviceId, attempt, { selection, greet: greetLiveBridge, onLost: vi.fn(), onAdopt: vi.fn() }));
  return { context, selection };
}

const offered = () => {
  const { adapter, model } = replies.opening.greeting.voice;
  return { adapter, model };
};

it("offers the voice the bridge's Opening names, and lets Start voice use it", async () => {
  const { context, selection } = await connect(replies);

  await vi.waitFor(async () => expect(await readVoiceProvider(deviceId)).toEqual(offered()));
  expect(context.session.voiceSupport()).toEqual({ ...offered(), controls: 2, tools: true, context: true, announcements: true });
  const destination = { transportKey: selection.key, hostname: new URL(origin).hostname, model: offered().model };
  expect(captureVoiceAuthority(deviceId, destination)?.current()).toBe(true);
});

it("replaces an unavailable answer this browser saved before, on its next connection", async () => {
  await rememberVoiceProvider(deviceId, null, () => true);
  expect((await readCached(voiceProviderAddress(deviceId))).value).toEqual({ available: false });

  await connect(replies);

  await vi.waitFor(async () => expect(await readVoiceProvider(deviceId)).toEqual(offered()));
});
