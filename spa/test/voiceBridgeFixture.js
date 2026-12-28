// The app connected on a real bridge's own replies. A greeting written by hand
// can offer what no bridge does, and that has twice hidden a voice feature
// that never worked (#1911, #1945).
import { afterEach, beforeAll, beforeEach, expect, vi } from "vitest";
import { BRIDGE_FIXTURE_TEST_MS, runBridgeProbe } from "./bridgeFixture.js";
import { App } from "../src/appState.js";
import * as config from "../src/config.js";
import { readCachedDevices } from "../src/devices.js";
import { greetLiveBridge } from "../src/connection.js";
import * as bridgeUpdates from "../src/core/bridgeUpdates.js";
import { resetChangeEvents } from "../src/core/changeEvents.js";
import { createDeviceConnectionAttempts } from "../src/core/deviceConnectionAttempts.js";
import { adoptDeviceSession, resetDeviceContexts } from "../src/core/deviceContexts.js";
import * as connections from "../src/core/httpConnections.js";
import { openHttpDeviceConnection } from "../src/core/httpDeviceConnection.js";
import * as uiStore from "../src/core/localUiStore.js";
import { wipeCache } from "../src/core/localCache.js";
import manifest from "../../fixtures/api/http/resource-manifest.json";

export const deviceId = "studio";
export const origin = "https://127.0.0.1:8443";
const MARK = "BUILD_VOICE_REPLIES=";
const methods = new Map(manifest.operations.map(({ operationId, method }) => [operationId, method]));
const refuse = async () => { throw Object.assign(new Error("not served here"), { error_code: "unavailable" }); };

async function printedReplies() {
  const stdout = await runBridgeProbe("voice_is_offered_by_the_opening_and_not_by_the_greeting_after_it", {
    env: { BUILD_PRINT_VOICE_REPLIES: "1" }, maxBuffer: 2 * 1024 * 1024,
  });
  const line = stdout.split(/\r?\n/).find((candidate) => candidate.includes(MARK));
  expect(line, "Rust must print the bridge's replies").toBeDefined();
  return JSON.parse(line.slice(line.indexOf(MARK) + MARK.length));
}

async function connectHttps({ opening, greeting }, answer) {
  const { bridge_epoch } = opening.greeting;
  const hello = { durable: false, recovery: "current_state_refresh", bridge_epoch, opening_generation: opening.opening_generation };
  vi.spyOn(connections, "httpEndpointFor").mockResolvedValue({
    identity: { deviceId, origin },
    open: async () => opening,
    voiceCurrent: (held) => held === opening,
    async subscribe(_opening, deliver) {
      await deliver({ event: "hello", data: hello });
      return { binding: "stream", close: vi.fn() };
    },
    async request(_opening, { operationId, params }) {
      if (operationId === "session_hello") return greeting;
      try {
        return { ok: true, bridge_epoch, result: await answer(methods.get(operationId), params) };
      } catch (error) {
        // A connection that failed carries no reply; a refusal is one.
        if (error.uncertain) throw error;
        return { error: error.message, error_code: error.error_code, bridge_epoch };
      }
    },
    close: vi.fn(),
  });
  const selection = connections.deviceTransportFor(deviceId);
  const context = await createDeviceConnectionAttempts().forDevice(deviceId).connect((attempt) =>
    openHttpDeviceConnection(deviceId, attempt, { selection, greet: greetLiveBridge, onLost: vi.fn(), onAdopt: vi.fn() }));
  return { context, selection };
}

/** The same greeting, answered over a WebRTC device session. */
async function connectWebrtc({ greeting }, answer) {
  const call = async (method, params, options) => {
    options?.assertCurrent?.();
    return method === "session.hello" ? greeting.result : answer(method, params);
  };
  const context = adoptDeviceSession({ deviceId, close() {}, call, bridgeEpoch: { current: () => greeting.result },
    installAdapter: (selection, options) => selection.create(call, options) });
  await greetLiveBridge(context);
  return { context };
}

/** The same bridge from before it had the named capabilities. */
function repliesWithout({ opening, greeting }, names) {
  const older = (offer) => ({ ...offer, capabilities: offer.capabilities.filter((name) => !names.includes(name)) });
  return { opening: { ...opening, greeting: older(opening.greeting) }, greeting: { ...greeting, result: older(greeting.result) } };
}

const connectors = { https: connectHttps, webrtc: connectWebrtc };

/** Read one bridge's replies for the file, and connect the app on them.
 *  `answer(method, params)` stands for the bridge; without one, every request
 *  after the greeting is refused. `without` names capabilities it lacks. */
export function useVoiceBridge() {
  let replies;
  beforeAll(async () => { replies = await printedReplies(); }, BRIDGE_FIXTURE_TEST_MS);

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
    // The wipe makes the app reread its device list. Left running, that read
    // would empty the next test's.
    await readCachedDevices({ clearMissing: true });
    vi.restoreAllMocks();
    document.head.replaceChildren();
    App.devices = [];
  });

  return {
    replies: () => replies,
    connect: ({ transport = "https", answer = refuse, without = [] } = {}) =>
      connectors[transport](repliesWithout(replies, without), answer),
  };
}
