// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://127.0.0.1:9443/app/"}
import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "../src/appState.js";
import { greetLiveBridge } from "../src/connection.js";
import * as bridgeUpdates from "../src/core/bridgeUpdates.js";
import { resetChangeEvents, subscriptionsSettled, watchChanges } from "../src/core/changeEvents.js";
import { createDeviceConnectionAttempts } from "../src/core/deviceConnectionAttempts.js";
import { clearConnectionDiagnosticHistory, connectionDiagnosticHistory } from "../src/core/connectionDiagnostics.js";
import { contextFor, onDeviceStateChanged, resetDeviceContexts } from "../src/core/deviceContexts.js";
import * as connections from "../src/core/httpConnections.js";
import { openHttpDeviceConnection } from "../src/core/httpDeviceConnection.js";
import { httpEndpointHostname } from "../src/core/httpEndpoint.js";
import { deleteCached, readCached, writeCached } from "../src/core/localCache.js";
import { uiAddress } from "../src/core/localUiState.js";
import * as uiStore from "../src/core/localUiStore.js";
import manifest from "../../fixtures/api/http/resource-manifest.json";

const accountId = "10000000-0000-4000-8000-000000000056";
const deviceId = "studio";
const origin = "https://127.0.0.1:8443";
const terminalAddress = uiAddress({ entityId: accountId, view: "account", kind: "projected-http-terminal" });
const opening = {
  session_id: "session", opening_generation: "opening",
  greeting: { api_version: "3.24.0", bridge_epoch: "epoch", capabilities: ["term.websocket"] },
  transport: {
    resource_manifest_version: 1, operation_ids: [], terminal: "webrtc", durable_events: false,
    terminal_websocket: { version: 1, protocol: "build.term.v1" },
  },
};

function serveOpening(overrides = {}) {
  const endpoint = {
    identity: { deviceId, origin },
    open: vi.fn(async () => opening),
    openTerminal: vi.fn(),
    async subscribe(_opening, deliver) {
      await deliver({ event: "hello", data: {
        durable: false, recovery: "current_state_refresh", bridge_epoch: "epoch", opening_generation: "opening",
      } });
      return { binding: "stream", close: vi.fn() };
    },
    close: vi.fn(),
    ...overrides,
  };
  vi.spyOn(connections, "httpEndpointFor").mockResolvedValue(endpoint);
  return endpoint;
}

function attemptConnection(greet = vi.fn(), onLost = vi.fn()) {
  const owner = createDeviceConnectionAttempts().forDevice(deviceId);
  const selection = connections.deviceTransportFor(deviceId);
  let openingResult;
  const result = owner.connect((attempt) => {
    openingResult = openHttpDeviceConnection(deviceId, attempt, { selection, greet, onLost, onAdopt: vi.fn() });
    return openingResult;
  });
  return { selection, greet, openingResult, result, cancel: () => owner.cancel() };
}

beforeEach(async () => {
  document.head.innerHTML = `<meta name="build-account-id" content="${accountId}">`;
  App.devices = [{ id: deviceId, transport: {
    source: "hosted", rtc_allowed: false, origin, reason: null, assignment_revision: 1,
  } }];
  connections.configureHttpManifest({ version: 1, operations: [] });
  await connections.restoreHttpConnections();
});

afterEach(async () => {
  vi.useRealTimers();
  resetChangeEvents();
  resetDeviceContexts();
  connections.resetHttpConnections();
  await uiStore.wipeUiRecords();
  vi.restoreAllMocks();
  delete window.buildBridgeHttp;
  document.head.replaceChildren();
  App.devices = [];
});

it("keeps the authenticated opening through two subscription timeouts and catches up without a push", async () => {
  // A live greeting starts a detached update-status refresh whose cache reread can outlive jsdom.
  vi.spyOn(bridgeUpdates, "refreshBridgeUpdateStatus").mockResolvedValue(null);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  const hello = manifest.operations.find(({ method }) => method === "session.hello");
  const subscribe = manifest.operations.find(({ method }) => method === "changes.subscribe");
  const operations = [hello, subscribe];
  connections.configureHttpManifest({ ...manifest, operations });
  const greeting = {
    ...opening.greeting, push_events: true, journal_incarnation: "journal",
    capabilities: [...opening.greeting.capabilities, "bridge.epoch", "changes.subscriptions"],
  };
  const offered = {
    ...opening, greeting,
    transport: { ...opening.transport, operation_ids: operations.map(({ operationId }) => operationId) },
  };
  const firstSubscribe = Promise.withResolvers();
  const requests = [];
  const endpoint = serveOpening({
    open: vi.fn(async () => offered),
    async request(held, route, { subscriptionId }) {
      if (route.operationId === hello.operationId) return { ok: true, result: greeting, bridge_epoch: "epoch" };
      requests.push([held, subscriptionId, route.body]);
      if (requests.length <= 2) {
        firstSubscribe.resolve();
        return new Promise(() => {});
      }
      return { ok: true, result: {}, bridge_epoch: "epoch" };
    },
  });
  const refresh = vi.fn();
  const catchUp = vi.fn();
  watchChanges({ id: "inbox", deviceId, scope: "all", kinds: ["state"], refresh, catchUp });

  const { result } = attemptConnection(greetLiveBridge);
  const settled = result.then((context) => ({ context }), (error) => ({ error }));
  await expect(Promise.race([firstSubscribe.promise.then(() => "subscribing"), settled])).resolves.toBe("subscribing");
  await vi.advanceTimersByTimeAsync(12_000);
  expect(await settled).toMatchObject({ context: { session: { sessionId: opening.session_id } } });
  expect(refresh).toHaveBeenCalledOnce();
  expect(catchUp).not.toHaveBeenCalled();
  expect(endpoint.close).not.toHaveBeenCalled();
  expect(requests).toHaveLength(1);

  await vi.advanceTimersByTimeAsync(500);
  expect(requests).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(12_000);
  await subscriptionsSettled();
  // The second wait doubles to one second (jitter pinned to its midpoint).
  await vi.advanceTimersByTimeAsync(999);
  expect(requests).toHaveLength(2);
  expect(catchUp).not.toHaveBeenCalled();

  await vi.advanceTimersByTimeAsync(1);
  await subscriptionsSettled();
  expect(requests).toEqual([requests[0], requests[0], requests[0]]);
  expect(requests[0].slice(0, 2)).toEqual([offered, "stream"]);
  expect(catchUp).toHaveBeenCalledOnce();
  expect(endpoint.open).toHaveBeenCalledOnce();
  expect(endpoint.close).not.toHaveBeenCalled();
});

it("clears the unavailable subscription retry when its HTTP opening closes", async () => {
  vi.spyOn(bridgeUpdates, "refreshBridgeUpdateStatus").mockResolvedValue(null);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  const setTimer = vi.spyOn(globalThis, "setTimeout");
  const clearTimer = vi.spyOn(globalThis, "clearTimeout");
  const operations = manifest.operations.filter(({ method }) => ["session.hello", "changes.subscribe"].includes(method));
  connections.configureHttpManifest({ ...manifest, operations });
  const greeting = {
    ...opening.greeting, push_events: true, journal_incarnation: "journal",
    capabilities: [...opening.greeting.capabilities, "bridge.epoch", "changes.subscriptions"],
  };
  const offered = {
    ...opening, greeting,
    transport: { ...opening.transport, operation_ids: operations.map(({ operationId }) => operationId) },
  };
  const subscribe = vi.fn(() => ({
    ok: false, error: "application event binding has ended", error_code: "unavailable", retryable: false,
  }));
  let loseOpening;
  const endpoint = serveOpening({
    open: vi.fn(async () => offered),
    onLost: (listener) => { loseOpening = listener; },
    async request(_held, route) {
      if (route.operationId === "session_hello") return { ok: true, result: greeting, bridge_epoch: "epoch" };
      return subscribe();
    },
  });
  watchChanges({ id: "inbox", deviceId, scope: "all", kinds: ["state"], refresh() {} });

  const onLost = vi.fn();
  await attemptConnection(greetLiveBridge, onLost).result;
  expect(subscribe).toHaveBeenCalledOnce();
  const retry = setTimer.mock.calls.findIndex(([, delay]) => delay === 500);
  expect(retry).toBeGreaterThanOrEqual(0);
  const timer = setTimer.mock.results[retry].value;
  expect(clearTimer).not.toHaveBeenCalledWith(timer);

  loseOpening(Object.assign(new Error("lost"), { code: "stream_reset", stage: "stream" }));
  expect(endpoint.close).toHaveBeenCalledOnce();
  expect(onLost).toHaveBeenCalledOnce();
  expect(clearTimer).toHaveBeenCalledWith(timer);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(subscribe).toHaveBeenCalledOnce();
});

it.each([
  ["renewal", "unavailable"],
  ["deadline", "scope_ended"],
  ["stream", "stream_reset"],
])("records which stage ended an established opening: %s", async (stage, code) => {
  clearConnectionDiagnosticHistory();
  let loseOpening;
  serveOpening({ onLost: (listener) => { loseOpening = listener; } });
  const onLost = vi.fn();
  await attemptConnection(vi.fn(), onLost).result;
  loseOpening(Object.assign(new Error("lost"), { code, stage }));
  expect(onLost).toHaveBeenCalledOnce();
  expect(connectionDiagnosticHistory()).toContainEqual(expect.objectContaining({
    connection: `${deviceId}:${opening.session_id}`, event: "http-lost", stage, code,
  }));
});

it("clears cached views for the device whose read scope was withdrawn", async () => {
  let loseOpening;
  serveOpening({ onLost: (listener) => { loseOpening = listener; } });
  const address = { deviceId, entityId: "proj", kind: "tracker-task", subKey: "task" };
  const other = { ...address, deviceId: "other-device" };
  await Promise.all([writeCached(address, { title: "Private task" }), writeCached(other, { title: "Available task" })]);
  try {
    expect((await readCached(address))?.value).toEqual({ title: "Private task" });
    const onLost = vi.fn();
    await attemptConnection(vi.fn(), onLost).result;
    loseOpening(Object.assign(new Error("read scope withdrawn"), { code: "forbidden_scope", stage: "renewal" }));
    expect(onLost).toHaveBeenCalledOnce();
    await vi.waitFor(async () => expect(await readCached(address)).toBeFalsy());
    expect((await readCached(other))?.value).toEqual({ title: "Available task" });
  } finally {
    await deleteCached([address, other]);
  }
});

it("publishes WSS from the committed cache at the first observation of an adopted opening", async () => {
  serveOpening();
  expect(connections.cachedTerminalTransport(deviceId)).toBe("unknown");
  const observed = [];
  const stop = onDeviceStateChanged(() => {
    if (contextFor(deviceId)?.session) observed.push(connections.cachedTerminalTransport(deviceId));
  });
  try {
    const { result, selection } = attemptConnection();
    await result;
    expect(contextFor(deviceId)?.session).toMatchObject({
      transport: "http", transportSource: "hosted", transportSelectionKey: selection.key,
    });
    expect(observed[0]).toBe("wss");
    expect((await uiStore.readUiRecord(terminalAddress))?.value).toEqual([[deviceId, { key: selection.key, mode: "wss" }]]);
  } finally {
    stop();
  }
});

it("does not adopt an opening cancelled during the compatibility write", async () => {
  serveOpening();
  const writeStarted = Promise.withResolvers();
  const releaseWrite = Promise.withResolvers();
  const update = uiStore.updateUiRecord;
  vi.spyOn(uiStore, "updateUiRecord").mockImplementation(async (address, ...args) => {
    if (address.kind === terminalAddress.kind) {
      writeStarted.resolve();
      await releaseWrite.promise;
    }
    return update(address, ...args);
  });
  const { result, openingResult, greet, cancel } = attemptConnection();
  const settled = result.catch((error) => error);
  try {
    await expect(Promise.race([writeStarted.promise.then(() => "writing"), settled])).resolves.toBe("writing");
    expect(contextFor(deviceId)).toBeNull();
    cancel();
  } finally {
    releaseWrite.resolve();
  }
  await expect(settled).resolves.toMatchObject({ message: "connection attempt cancelled" });
  await expect(openingResult).rejects.toThrow("HTTP attempt superseded");
  expect(greet).not.toHaveBeenCalled();
  expect(contextFor(deviceId)).toBeNull();
  expect(await uiStore.readUiRecord(terminalAddress)).toBeUndefined();
});

it("commits update guidance when the native preload cannot open the HTTPS endpoint", async () => {
  window.buildBridgeHttp = { discover: vi.fn() };
  expect(connections.cachedTerminalTransport(deviceId)).toBe("unknown");
  const { result, selection } = attemptConnection();
  await expect(result).rejects.toMatchObject({ code: "desktop_update_required" });
  expect(contextFor(deviceId)).toBeNull();
  expect(connections.cachedTerminalTransport(deviceId)).toBe("update_required");
  expect((await uiStore.readUiRecord(terminalAddress))?.value).toEqual([
    [deviceId, { key: selection.key, mode: "update_required" }],
  ]);
});

it.each([
  ["foobar.com", "foobar.com"],
  ["https://user:password@foobar.com:8443/some/long/path?query=1#fragment", "foobar.com"],
])("reads only the custom hostname from %s", (endpoint, hostname) => {
  expect(httpEndpointHostname(endpoint)).toBe(hostname);
});

it("captures the hostname from a legacy manual opening with a long endpoint URL", async () => {
  App.devices = [{ id: deviceId }];
  await connections.selectHttpConnection({ deviceId, origin: "https://foobar.com:8443" });
  serveOpening({
    identity: { deviceId, origin: "https://sample-user:sample-password@foobar.com:8443/some/long/path?query=1#fragment" },
  });
  await attemptConnection().result;
  expect(contextFor(deviceId)?.session).toMatchObject({
    transport: "http", transportSource: "manual", transportHostname: "foobar.com",
  });
});

it("validates Automatic's hello without adopting a losing session or publishing terminal status", async () => {
  const endpoint = serveOpening();
  const owner = createDeviceConnectionAttempts().forDevice(deviceId);
  const greet = vi.fn();
  const candidate = {
    prepare: vi.fn((session) => session.call("session.hello", {})),
    commit: vi.fn(() => { throw new Error("Another route won"); }),
    signal: new AbortController().signal,
  };
  const attempt = owner.connect((token) => openHttpDeviceConnection(deviceId, token, {
    candidate, selection: connections.deviceTransportFor(deviceId), greet, onAdopt: vi.fn(),
  }));
  await expect(attempt).rejects.toThrow("Another route won");
  expect(candidate.prepare).toHaveBeenCalledOnce();
  expect(contextFor(deviceId)).toBeNull();
  expect(greet).not.toHaveBeenCalled();
  expect(await uiStore.readUiRecord(terminalAddress)).toBeUndefined();
  expect(endpoint.close).toHaveBeenCalled();
});
