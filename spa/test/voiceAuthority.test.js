// @vitest-environment jsdom

// Start can be pressed from the cache before the device has answered, so what it
// says then must be what is known then.

import { afterEach, beforeEach, expect, it } from "vitest";
import offered from "../../fixtures/api/voice/peer-greeting.json";
import { App } from "../src/appState.js";
import { adoptBridgeSelection, adoptDeviceSession, resetDeviceContexts, setContextOffline } from "../src/core/deviceContexts.js";
import { resetHttpConnections, restoreHttpConnections } from "../src/core/httpConnections.js";
import { wipeCache } from "../src/core/localCache.js";
import { captureVoiceAuthority } from "../src/core/voiceAgent/authority.js";
import { voiceErrorMessage } from "../src/core/voiceAgent/status.js";
import { fakeSession } from "./deviceSessionFixture.js";

const DEVICE = "dev-a";
const account = "123e4567-e89b-42d3-a456-426614174000";
const model = offered.voice.model;
const destination = { transportKey: "webrtc", hostname: undefined, model };
const epoch = { bridge_epoch: "epoch-1" };
const current = { version: "3.22.0", unsupported: null };
const speaksEpochs = { capabilities: { writes: { epoch: true } } };

const start = (wanted = destination) => captureVoiceAuthority(DEVICE, wanted);

function adopt({ support = { ...offered.voice }, bridgeEpoch = epoch } = {}) {
  return adoptDeviceSession({ ...fakeSession(DEVICE), voiceSupport: () => support, bridgeEpoch: { current: () => bridgeEpoch } });
}

beforeEach(async () => {
  document.head.innerHTML = `<meta name="build-account-id" content="${account}">`;
  await wipeCache();
  resetDeviceContexts();
  await restoreHttpConnections();
  App.devices = [{ id: DEVICE, status: "online" }];
});

afterEach(resetHttpConnections);

it("starts on a device that has answered and offers voice", () => {
  adoptBridgeSelection(adopt(), current, speaksEpochs);
  expect(start().current()).toBe(true);
});

it.each([
  ["there is no connection to it", () => {}],
  ["it is connected but has not said what it offers", () => { adopt(); }],
  ["it is connected and offers nothing until it answers", () => { adopt({ support: null, bridgeEpoch: null }); }],
  ["it went away after answering", () => {
    adoptBridgeSelection(adopt(), current, speaksEpochs);
    setContextOffline(DEVICE, { offline: true });
  }],
  ["it is being asked again after a reconnection", () => {
    adoptBridgeSelection(adopt({ support: null }), { version: "0.9.0", unsupported: "bridge" }, null);
    adopt();
  }],
])("says the device has not answered when %s", (_name, stand) => {
  stand();
  expect(() => start()).toThrow(/^voice_unanswered$/u);
  expect(voiceErrorMessage("voice_unanswered")).toMatch(/hasn’t answered yet/u);
  expect(voiceErrorMessage("voice_unanswered")).not.toMatch(/updated/u);
});

it.each([
  ["speaks an API this app no longer does", {}, [{ version: "0.9.0", unsupported: "bridge" }, null]],
  ["gives no bridge epoch", { bridgeEpoch: null }, [current, { capabilities: { writes: { epoch: false } } }]],
  ["does not offer voice", { support: null }, [current, speaksEpochs]],
  ["offers only the first voice controls", { support: { model } }, [current, speaksEpochs]],
])("asks for an updated bridge when the one that answered %s", (_name, session, greeting) => {
  adoptBridgeSelection(adopt(session), ...greeting);
  expect(() => start()).toThrow(/^voice_unavailable$/u);
});

it("asks for a newer page when it is the page that is behind", () => {
  adoptBridgeSelection(adopt(), { version: "9.0.0", unsupported: "app" }, null);
  expect(() => start()).toThrow(/^app_behind$/u);
  expect(voiceErrorMessage("app_behind")).toMatch(/reload/iu);
});

it("says the destination changed when the device now offers another model", () => {
  adoptBridgeSelection(adopt(), current, speaksEpochs);
  expect(() => start({ ...destination, model: "Another-Model" })).toThrow(/^destination_changed$/u);
  expect(() => start(null)).toThrow(/^destination_changed$/u);
});
