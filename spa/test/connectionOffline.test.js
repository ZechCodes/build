// @vitest-environment jsdom
// One session per device, each live over that device's own direct connection
// and blocked on its own when that connection cannot be made (spec rule 3). A
// device that goes keeps its place — its rows stay in the merge, greyed, and
// the rest of the account carries on — so the account-wide screen only speaks
// when nothing at all can answer.
//
// What is stood in for here is the wire: the rendezvous, the session it mints
// and the peer link it negotiates. What is real is the policy over them — which
// machines are opened, what a failure costs that machine, where home is, and
// when the gate takes the app back.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { automaticPlan } from "../src/core/automaticRoutes.js";
import { createBridgeEpoch } from "../src/core/bridgeEpoch.js";
import { createBrowserHttpEndpoint } from "../src/core/httpBrowserEndpoint.js";
import { createBridgeDiscovery } from "../src/core/httpDiscovery.js";
import { choiceForOption, connectionOptions, selectDeviceTransport } from "../src/core/deviceTransportSelection.js";
import { configureTerminalPeerLinks, terminalPeerLink, terminalWebSocketOwner } from "../src/core/terminalPeerLinks.js";
import manifest from "../../fixtures/api/http/resource-manifest.json";

const terminals = vi.hoisted(() => ({ followTerminalDevice: vi.fn(), terminalDeviceId: vi.fn(() => null) }));
const wire = vi.hoisted(() => ({ openSession: vi.fn(), openPeerLink: vi.fn() }));
const http = vi.hoisted(() => ({
  selected: new Set(), resolved: new Map(), choices: new Map(), open: vi.fn(), endpoint: vi.fn(), saveOption: vi.fn(), onRemoteChoice: null,
}));
vi.mock("../src/core/httpConnections.js", async (importOriginal) => ({
  ...(await importOriginal()),
  canTryHttp: (id) => resolvedTransport(id).kind === "http" || !!resolvedTransport(id).automaticRoutes,
  usesHttp: (id) => resolvedTransport(id).kind === "http",
  deviceTransportFor: (id, { existing } = {}) => http.refreshing && !existing
    ? { kind: "blocked", key: "blocked", reason: "invalid_choice" } : resolvedTransport(id),
  chooseAutomaticRoute: (id, selection, route) => http.resolved.set(id, {
    ...route, automaticRoutes: selection.automaticRoutes, automaticKey: selection.automaticKey,
  }),
  httpEndpointFor: (...args) => http.endpoint(...args),
  rememberHttpTerminalMode: async () => {},
  httpRecoveryCandidates: (devices) => devices.map((device) => resolvedTransport(device.id).kind === "http" ? { ...device, status: "online" } : device),
  forgetHttpConnection: async (id) => http.selected.delete(id),
  resetHttpConnections: () => { http.selected.clear(); http.resolved.clear(); http.choices.clear(); },
  restoreHttpConnections: async () => {},
  selectHttpConnection: async ({ deviceId }) => http.selected.add(deviceId),
  selectConnectionOption: (...args) => http.saveOption(...args),
  onConnectionChoicesChanged: (listener) => { http.onRemoteChoice = listener; return () => {}; },
}));
vi.mock("../src/core/httpDeviceConnection.js", () => ({ openHttpDeviceConnection: (...args) => http.open(...args) }));

function resolvedTransport(id) {
  if (http.resolved.has(id)) return http.resolved.get(id);
  const row = App.devices.find((device) => device.id === id);
  if (row?.transport) return selectDeviceTransport(row, null, true, http.choices.get(id) || { id: "automatic" });
  return http.selected.has(id) ? { kind: "http", key: "manual", wssOnly: false } : { kind: "webrtc", key: "webrtc" };
}

let devices = [];
let boardRows = new Map();

vi.mock("../src/core/rendezvous.js", () => ({
  createRelayRendezvous: (options) => makeRendezvous(options),
}));
vi.mock("../src/core/session.js", () => ({
  openSession: (options) => wire.openSession(options),
}));
vi.mock("../src/core/peerLink.js", () => ({ openPeerLink: (options) => wire.openPeerLink(options) }));
// The rail paints from the cache and the sync layer fills it. IndexedDB
// settles on the event loop this suite has faked, so the store is the
// in-memory double instead — same addresses, same announcements.
vi.mock("../src/core/localCache.js", () => import("./memoryCache.js"));
vi.mock("../src/core/localUiStore.js", () => import("./memoryUiStore.js"));
const account = vi.hoisted(() => ({ fetchDevices: null, fetchIceServers: vi.fn() }));
vi.mock("../src/api.js", () => ({
  fetchGatewayToken: async () => "tok",
  fetchIceServers: (...args) => account.fetchIceServers(...args),
  fetchDevices: (...args) => account.fetchDevices(...args),
}));
vi.mock("../src/terminal/manager.js", () => ({
  followTerminalDevice: (...args) => terminals.followTerminalDevice(...args),
  resetTerminalManager: () => {},
  terminalDeviceId: (...args) => terminals.terminalDeviceId(...args),
  provideTerminalSessions: (mint) => {
    mints.provided = mint;
  },
  // No terminal tab mounts in this suite; the socket and its status are still
  // answered, so a surface that asked for one would get a plain no.
  terminalManager: () => null,
  subscribeTerminalStatus: () => () => {},
}));
// The route render is not what this file is about; the shell still runs, and
// the gate handing the app back is one of the things this file is about.
const routes = vi.hoisted(() => ({ renderInbox: vi.fn() }));
vi.mock("../src/views/inbox.js", () => ({ renderInbox: (...args) => routes.renderInbox(...args) }));
// Everything the composer does is its own file's business; what matters here is
// which device is offered the captures nobody could send yet.
vi.mock("../src/core/composeView.js", async (importOriginal) => ({
  ...(await importOriginal()),
  flushCaptures: (...args) => captures.flush(...args),
}));
const captures = vi.hoisted(() => ({ flush: vi.fn(async () => {}) }));
const mints = vi.hoisted(() => ({ provided: null }));

const { App, resetApplication, rememberSelectedDevice } = await import("../src/app.js");
const {
  adoptDeviceConnection, canAnswer, contextFor, deviceFeedView, homeContext, knownContexts, knownDeviceContext, liveContexts, resetDeviceContexts,
} = await import("../src/core/deviceContexts.js");
const {
  chooseCreationDevice,
  chooseDeviceTransport,
  connectDevice,
  deviceRecoverySnapshot,
  stopWatchingForWake,
  watchForWake,
  deviceWentAway,
  goOffline,
  openDeviceSessions,
  retireDevice,
  syncDeviceRecoveryPresence,
  syncHome,
} = await import("../src/connection.js");
const { stopWatchingPresence } = await import("../src/devices.js");
const { clearMemoryCacheRecords, DEVICES_ADDRESS, readCached, writeCached } = await import("./memoryCache.js");
const { startFeed, stopFeed, subscribeFeed } = await import("../src/core/taskFeed.js");
const { LONGEST_WAIT_MS } = await import("../src/core/updatePace.js");
const { startCacheSync, stopCacheSync, syncDevice } = await import("../src/core/cacheSync.js");
const { dispatchChangeEvent } = await import("../src/core/changeEvents.js");
const { configureHttpManifest } = await import("../src/core/httpConnections.js");
const { openHttpDeviceConnection } = await vi.importActual("../src/core/httpDeviceConnection.js");
const { allDevicesOfflineText, deviceUnreachableText, devicesBlockedText } = await import("../src/core/text.js");
const { mountInboxList, setInboxView, unmountInboxList } = await import("../src/core/inboxView.js");
const { initCompose, openCompose } = await import("../src/core/composeView.js");
const { boot, holdAppWhileNoDeviceAnswers } = await import("../src/views/gate.js");
const { mountConnectionStatus, unmountConnectionStatus } = await import("../src/connectionStatus.js");
const { deviceWatch } = await import("../src/core/deviceReconnect.js");
const { createReadRetry } = await import("../src/core/transientRead.js");
const { rememberRtcClientSupport, rtcClientId, turnRenewalHint } = await import("../src/core/rtcClientHint.js");
const { clearConnectionDiagnosticHistory, connectionDiagnosticHistory } = await import("../src/core/connectionDiagnostics.js");

const flush = () => vi.advanceTimersByTimeAsync(0);
const reachNextRecoveryAttempt = async () => {
  const waiting = deviceRecoverySnapshot().filter((record) => record.nextAttemptAt != null);
  const delay = Math.max(...waiting.map((record) => record.nextAttemptAt - Date.now()), 0);
  await vi.advanceTimersByTimeAsync(delay + 1);
  for (let index = 0; index < 6; index += 1) await flush();
};

const online = (id, name) => ({
  id,
  name,
  status: "online",
  fingerprint: `${id}-fingerprint`,
  last_seen_at: new Date(Date.now()).toISOString(),
});
/** The same paired device, as the account lists it while its bridge is down —
 *  beating moments ago, so the offline it wears may be the list not having
 *  caught up (core/devicePolicy.js). */
const away = (id, name) => ({ ...online(id, name), status: "offline" });
/** A machine the account has not heard from in days. Nothing about that listing
 *  is the api lagging. */
const longGone = (id, name) => ({
  ...away(id, name),
  last_seen_at: new Date(Date.now() - 4 * 24 * 60 * 60 * 1000).toISOString(),
});

/** Every time this machine was asked for a session. */
const openedFor = (deviceId) => opened.filter((options) => options.deviceId === deviceId);

/** How many times this machine's bridge has been asked for its board. */
const boardReads = (deviceId) =>
  (lastSession(deviceId)?.call.mock.calls || []).filter(([method]) => method === "board.list").length;

let opened = [];
let unreachable = new Set(); // machines whose rendezvous will not find their bridge
let unlinkable = new Set(); // machines whose direct connection will not open
// Machines offering a key that is not the key this account pinned.
let impostors = new Set();
let slowMs = new Map();
const handedOut = new Map(); // deviceId → the sessions that device was given, newest last
const rendezvousFor = new Map(); // deviceId → the one rendezvous this layer made for it
const linksFor = new Map(); // deviceId → the direct connection it is riding

const lastSession = (deviceId) => (handedOut.get(deviceId) || []).at(-1);

// What a machine's bridge does when it is greeted, where a case wants to say:
// answer when the test lets it, or refuse `session.hello` the way a bridge that
// predates it does. Unnamed machines answer at once.
const greetings = new Map(); // deviceId → () => Promise

/** One machine's rendezvous, as the connection layer holds it: minting is the
 *  whole of what this file asks of it, and whether it is open. */
function makeRendezvous({ deviceId }) {
  const rendezvous = {
    deviceId,
    open: vi.fn(async () => {}),
    mint: vi.fn(async () => ({ sessionId: `sess-${deviceId}`, sessionKeyB64: "key", deviceId })),
    signalCarrier: vi.fn(() => ({ onClose: vi.fn(), close: vi.fn() })),
    isOpen: () => rendezvous.opened,
    onClosed: () => () => {},
    opened: true,
    close: vi.fn(() => {
      rendezvous.opened = false;
    }),
  };
  rendezvousFor.set(deviceId, rendezvous);
  return rendezvous;
}

/** The recovery status every real peer link carries (core/peerLink.js): whether
 *  it is renegotiating right now. The app session's path probe stands down while
 *  it is, so a fake link has to be able to say. */
const fakeRecovery = (recovering = false) => {
  const listeners = new Set();
  return {
    snapshot: () => ({ epoch: 0, recovering }),
    subscribe: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    // A restart beginning or ending, told to whoever subscribed.
    transition: () => listeners.forEach((fn) => fn()),
  };
};

/** A direct connection as the connection layer uses it: two channels that can
 *  say they closed, its recovery status, and a way to close the pair. */
function fakePeerLink(deviceId) {
  const carrier = () => {
    const listeners = new Set();
    return {
      onClose: (fn) => listeners.add(fn),
      // A wire says why it went where it was shut on purpose: the terminals'
      // own judgement that nothing was carrying is the one reason worth the
      // whole connection.
      drop: (reason = null) => listeners.forEach((fn) => fn(reason)),
    };
  };
  const link = {
    app: carrier(),
    term: carrier(),
    recovery: fakeRecovery(),
    // Every real link tells its owner when the way it is carrying changes, so
    // the ring can redraw the word (core/peerLink.js, task #31).
    onPathChanged: vi.fn(() => () => {}),
    // A failed path put right by its restart, which may have landed on a
    // bridge that restarted under it (#123).
    restored: new Set(),
    onRestored: vi.fn((fn) => {
      link.restored.add(fn);
      return () => link.restored.delete(fn);
    }),
    restore: () => link.restored.forEach((fn) => fn()),
    // Whether that restart is running now, carry check included (#123).
    restartingInPlace: false,
    restoring: () => link.restartingInPlace,
    restartInPlace(running) {
      link.restartingInPlace = running;
      link.recovery.transition();
    },
    transportPath: () => null,
    close: vi.fn(),
  };
  linksFor.set(deviceId, link);
  return link;
}

/** A bridge session as the connection layer uses it: something to call, a
 *  channel to ride, and a way to say it is gone. Taken off its channel — by the
 *  channel closing, or by the layer handing it back — it reports the loss
 *  exactly as the real session does: nothing else ever carried it. */
function fakeSession(deviceId, onLost = () => {}) {
  let carrierChanged = () => {};
  const bridgeEpoch = createBridgeEpoch();
  const session = {
    deviceId,
    bridgeEpoch,
    acceptGreeting: (greeting, options) => bridgeEpoch.acceptGreeting(greeting, options),
    sessionId: `session-${deviceId}`,
    call: vi.fn(async (method) => {
      if (method === "session.hello") return { api_version: "3.24.0", ...(greetings.has(deviceId) ? await greetings.get(deviceId)() : {}) };
      if (method === "board.list") return { items: [boardRows.get(deviceId) || {
        id: `${deviceId}-row`, project_id: "proj-1", title: "Work",
        run_id: `${deviceId}-workspace`, agents: [{ id: "worker", watched: true, name: "Worker" }],
      }] };
      if (method === "tasks.list") return { tasks: [], columns: [] };
      if (method === "project.list") return { projects: [{ project_id: "proj-1", name: `${deviceId} repo` }] };
      // Each workspace gives the watched worker its device-qualified destination.
      if (method === "workspace.list")
        return { workspaces: [{ workspace_id: `${deviceId}-workspace`, project_id: "proj-1", title: "Work", state: "running" }] };
      return { deviceId };
    }),
    peer: vi.fn((carrier) => {
      if (!carrier && !session.closed) onLost();
      return carrier ? carrierChanged() : undefined;
    }),
    fail: vi.fn(),
    resetSqlReads: vi.fn(),
    // The deliberate path probe another channel's verdict is checked against
    // (#60). A live path by default: the terminals being wrong about the app
    // channel is the ordinary case.
    probePath: vi.fn(async () => "alive"),
    installAdapter: vi.fn((selection) => selection?.create?.(session.call) || null),
    adapter: vi.fn(() => null),
    onPush: () => () => {},
    onCarrier: vi.fn((fn) => { carrierChanged = fn; }),
    // Where the session learns whether its peer is renegotiating, so its path
    // probe can stand down for a restart (core/session.js).
    watchRecovery: vi.fn(),
    fireCarrier: () => carrierChanged(),
    reattachSignaling: vi.fn(async () => {}),
    // Whether a restarted path carries this session (#123). The answer names
    // the machine so a case can tell which session a link was handed.
    confirmCarried: vi.fn(async () => `carried by ${deviceId}`),
    closed: false,
    close: vi.fn(() => {
      session.closed = true; // a session its client closed reports nothing more
    }),
  };
  handedOut.set(deviceId, [...(handedOut.get(deviceId) || []), session]);
  return session;
}

let feed = null;
let unsubscribe = () => {};

beforeEach(async () => {
  vi.useFakeTimers();
  clearMemoryCacheRecords();
  localStorage.clear();
  resetApplication();
  stopFeed();
  document.body.innerHTML =
    '<div id="root"></div><div id="compose"></div><div id="inbox-list"></div>' +
    '<div id="connection-status" hidden></div><div id="connection-announcement" aria-live="polite"></div>';
  document.body.className = "";
  App.gated = false;
  App.poll = null;
  App.viewDispose = null;
  globalThis.RTCPeerConnection = function RTCPeerConnectionStub() {};
  routes.renderInbox.mockClear();
  // The app is entered: the gate is listening for the account running out of
  // machines to answer, which is what holds it and what hands it back.
  holdAppWhileNoDeviceAnswers();
  opened = [];
  unreachable = new Set();
  unlinkable = new Set();
  impostors = new Set();
  slowMs = new Map();
  greetings.clear();
  boardRows = new Map();
  handedOut.clear();
  rendezvousFor.clear();
  linksFor.clear();
  feed = null;
  devices = [online("dev-a", "Laptop"), online("dev-b", "Desktop")];
  App.devices = devices;
  await writeCached(DEVICES_ADDRESS, devices);
  App.selectedDeviceId = null;
  App.route = { name: "inbox" };
  http.open.mockReset();
  http.saveOption.mockReset();
  terminals.followTerminalDevice.mockClear();
  captures.flush.mockClear();
  account.fetchDevices = vi.fn(async () => devices);
  account.fetchIceServers.mockReset().mockResolvedValue([]);
  clearConnectionDiagnosticHistory();
  wire.openSession.mockReset();
  wire.openSession.mockImplementation(async (options) => {
    opened.push(options);
    const deviceId = options.deviceId;
    if (impostors.has(deviceId))
      throw Object.assign(new Error("no pinned transport key for device — refusing to open a session"), {
        securityCritical: true,
      });
    if (unreachable.has(deviceId)) throw new Error("device did not answer");
    const wait = slowMs.get(deviceId);
    if (wait) await new Promise((done) => setTimeout(done, wait));
    return fakeSession(deviceId, options.onLost);
  });
  wire.openPeerLink.mockReset();
  wire.openPeerLink.mockImplementation(async ({ signal }) => {
    const { deviceId } = await signal("rtc.offer", { sdp: "v=0" });
    if (unlinkable.has(deviceId)) throw Object.assign(new Error("no channels"), { blockedReason: "timeout" });
    return fakePeerLink(deviceId);
  });
  unsubscribe = subscribeFeed((snapshot) => (feed = snapshot));
});

it("does not start another Automatic candidate while a changed choice is being read", async () => {
  const direct = { key: "home", source: "direct", kind: "http" };
  const tunnel = { key: "tunnel", source: "hosted", kind: "http" };
  http.resolved.set("dev-a", automaticPlan([direct, tunnel], { key: "webrtc", kind: "webrtc" }));
  http.open.mockImplementation(() => new Promise(() => {}));
  const connecting = connectDevice("dev-a").catch(error => error);
  await vi.advanceTimersByTimeAsync(99);
  http.refreshing = true;
  try {
    await vi.advanceTimersByTimeAsync(101);
    expect(http.open).toHaveBeenCalledOnce();
    expect(wire.openSession).not.toHaveBeenCalled();
    expect(await connecting).toMatchObject({ message: "Automatic attempt superseded" });
  } finally { http.refreshing = false; }
});

it.each([false, true])("Automatic opens WebRTC during stalled HTTPS and greets exactly once before adoption (renewal %s)", async (turnRenewal) => {
  const direct = { key: "home", source: "direct", kind: "http" };
  const rtc = { key: "webrtc", kind: "webrtc" };
  http.resolved.set("dev-a", automaticPlan([direct], rtc));
  const pending = Promise.withResolvers();
  http.open.mockImplementationOnce(() => pending.promise);
  wire.openSession.mockImplementationOnce(async ({ deviceId, onLost }) => {
    const session = fakeSession(deviceId, onLost);
    if (turnRenewal) session.turnRenewal = true;
    return session;
  });
  // With no cached hint the peer requests ICE after session acceptance.
  wire.openPeerLink.mockImplementationOnce(async ({ fetchIceServers, signal }) => {
    await fetchIceServers();
    const { deviceId } = await signal("rtc.offer", { sdp: "v=0" });
    return fakePeerLink(deviceId);
  });
  const connecting = connectDevice("dev-a");
  await vi.advanceTimersByTimeAsync(99);
  expect(wire.openPeerLink).not.toHaveBeenCalled();
  expect(account.fetchIceServers).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await connecting;
  const candidate = http.open.mock.calls[0][2].candidate;
  expect(candidate.signal.aborted).toBe(true);
  expect(() => candidate.commit()).toThrow();
  pending.resolve();
  const session = contextFor("dev-a").session;
  expect(session).toBe(handedOut.get("dev-a")[0]);
  expect(session.call.mock.calls.filter(([method]) => method === "session.hello")).toHaveLength(1);
  expect(account.fetchIceServers.mock.calls).toEqual([turnRenewal ? ["dev-a", { turnRenewal: true }] : ["dev-a"]]);
});

describe("dial failure diagnostics", () => {
  it("mints HTTP-selected terminals through a separate RTC owner without replacing the app", async () => {
    await connectDevice("dev-a");
    const closes = new Set();
    const session = { ...fakeSession("dev-a"), transport: "http",
      onClose: (fn) => { closes.add(fn); return () => closes.delete(fn); },
    };
    const { context } = adoptDeviceConnection(session, null);
    const carrier = { onClose: vi.fn() };
    const child = { term: carrier, recovery: fakeRecovery(), bridgeEpoch: createBridgeEpoch(),
      mintTerminal: vi.fn(async () => ({ deviceId: "dev-a", sessionId: "separate-term", sessionKeyB64: "term-key", release: vi.fn() })),
      bindTerminal: vi.fn(async () => carrier), close: vi.fn(), onClose: () => () => {},
    };
    const open = vi.fn(async () => child);
    configureTerminalPeerLinks({ open, isCurrent: (captured) => contextFor("dev-a") === captured && captured.session === session });
    const minted = await mints.provided("dev-a");
    expect(minted.carrier).toBe(carrier);
    expect(minted.bridgeEpoch).toBe(child.bridgeEpoch);
    expect(child.bindTerminal).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "separate-term" }));
    expect(open).toHaveBeenCalledWith({ deviceId: "dev-a", signal: expect.any(AbortSignal) });
    expect(context.session).toBe(session);
    expect(context.peerLink).toBeNull();
    expect(session.closed).toBe(false);
    for (const close of [...closes]) close();
    expect(child.close).toHaveBeenCalledOnce();
    await expect(mints.provided("dev-a")).rejects.toThrow(/closed/);
  });

  it("passes the minted session's opaque binding handle to its real peer opener", async () => {
    const peerBinding = Object.freeze({ sessionId: "bound-session" });
    wire.openSession.mockImplementationOnce(async (options) => ({ ...fakeSession(options.deviceId, options.onLost), peerBinding }));
    await connectDevice("dev-a");
    expect(wire.openPeerLink.mock.calls.at(-1)[0].binding).toBe(peerBinding);
  });

  const setAccount = () => {
    const account = document.createElement("meta");
    account.name = "build-account-id";
    account.content = "f8cb4615-d5e7-41f4-8558-54a5cbea0432";
    document.head.append(account);
    App.devices[0].transport_public_key_b64 = "key-a";
    return account;
  };

  it.each([true, false])("overlaps a cached bridge dial with the appropriate ICE mint (renewal %s)", async (turnRenewal) => {
    const accountMeta = setAccount();
    try {
      turnRenewalHint(App.devices[0]).remember(turnRenewal);
      wire.openSession.mockImplementationOnce(async (options) => {
        await new Promise((resolve) => setTimeout(resolve, 180));
        return { ...fakeSession(options.deviceId, options.onLost), turnRenewal };
      });
      account.fetchIceServers.mockImplementationOnce(async () => {
        await new Promise((resolve) => setTimeout(resolve, 180));
        return ["first"];
      });
      wire.openPeerLink.mockImplementationOnce(async ({ fetchIceServers }) => {
        expect(await fetchIceServers()).toEqual(["first"]);
        return fakePeerLink("dev-a");
      });
      const started = Date.now();
      const pending = connectDevice("dev-a");
      await vi.advanceTimersByTimeAsync(179);
      expect(account.fetchIceServers.mock.calls).toEqual([turnRenewal ? ["dev-a", { turnRenewal: true }] : ["dev-a"]]);
      expect(wire.openPeerLink).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(Date.now() - started).toBe(180);
      expect(account.fetchIceServers).toHaveBeenCalledOnce();
    } finally { accountMeta.remove(); }
  });

  it("counts the time spent waiting for the sealed answer against a prefetched login", async () => {
    const accountMeta = setAccount();
    try {
      const requestedAt = Date.now();
      turnRenewalHint(App.devices[0]).remember(true);
      const login = { iceServers: [], turn_ttl_s: 600, rtc_session_id: "60d9a8d8-475d-4822-aeb5-b6378f7a9ea2" };
      account.fetchIceServers.mockResolvedValueOnce(login);
      wire.openSession.mockImplementationOnce(async (options) => {
        await new Promise((resolve) => setTimeout(resolve, 5000));
        return { ...fakeSession(options.deviceId, options.onLost), turnRenewal: true };
      });
      wire.openPeerLink.mockImplementationOnce(async ({ fetchIceServers }) => {
        expect(await fetchIceServers()).toMatchObject({ ...login, requestedAt });
        return fakePeerLink("dev-a");
      });
      const pending = connectDevice("dev-a");
      await vi.advanceTimersByTimeAsync(5000);
      await pending;
    } finally { accountMeta.remove(); }
  });

  it("replaces a short login that expired while waiting for the sealed answer", async () => {
    const accountMeta = setAccount();
    try {
      turnRenewalHint(App.devices[0]).remember(true);
      const login = { iceServers: ["old"], turn_ttl_s: 600, rtc_session_id: "60d9a8d8-475d-4822-aeb5-b6378f7a9ea2" };
      account.fetchIceServers.mockResolvedValueOnce(login).mockResolvedValueOnce({ ...login, iceServers: ["fresh"] });
      wire.openSession.mockImplementationOnce(async (options) => {
        vi.setSystemTime(Date.now() + 620000);
        return { ...fakeSession(options.deviceId, options.onLost), turnRenewal: true };
      });
      wire.openPeerLink.mockImplementationOnce(async ({ fetchIceServers }) => {
        expect(await fetchIceServers()).toMatchObject({ iceServers: ["fresh"] });
        return fakePeerLink("dev-a");
      });
      await connectDevice("dev-a");
      expect(account.fetchIceServers).toHaveBeenCalledTimes(2);
    } finally { accountMeta.remove(); }
  });

  it.each([true, false])("drops the speculative mint when the sealed answer overrides a stale hint (%s)", async (turnRenewal) => {
    const accountMeta = setAccount();
    try {
      turnRenewalHint(App.devices[0]).remember(!turnRenewal);
      wire.openSession.mockImplementationOnce(async (options) => ({ ...fakeSession(options.deviceId, options.onLost), turnRenewal }));
      account.fetchIceServers.mockResolvedValueOnce(["wrong"]).mockResolvedValueOnce(["fresh"]);
      wire.openPeerLink.mockImplementationOnce(async ({ fetchIceServers }) => {
        expect(await fetchIceServers()).toEqual(["fresh"]);
        return fakePeerLink("dev-a");
      });
      await connectDevice("dev-a");
      expect(account.fetchIceServers.mock.calls).toEqual(turnRenewal
        ? [["dev-a"], ["dev-a", { turnRenewal: true }]]
        : [["dev-a", { turnRenewal: true }], ["dev-a"]]);
      expect(turnRenewalHint(App.devices[0]).known).toBe(turnRenewal);
    } finally { accountMeta.remove(); }
  });

  it("waits for the signed capability before requesting ICE and gets fresh credentials on restart", async () => {
    slowMs.set("dev-a", 180);
    account.fetchIceServers.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 180));
      return ["first"];
    });
    wire.openPeerLink.mockImplementationOnce(async ({ fetchIceServers }) => {
      expect(await fetchIceServers()).toEqual(["first"]);
      return fakePeerLink("dev-a");
    });
    const pending = connectDevice("dev-a");
    await vi.advanceTimersByTimeAsync(179);
    expect(account.fetchIceServers).not.toHaveBeenCalled();
    expect(wire.openPeerLink).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(181);
    expect(account.fetchIceServers).toHaveBeenCalledExactlyOnceWith("dev-a");
    expect(contextFor("dev-a").session).toBeDefined();
    await pending;
    account.fetchIceServers.mockResolvedValueOnce(["fresh"]);
    expect(await wire.openPeerLink.mock.calls[0][0].fetchIceServers()).toEqual(["fresh"]);
  });

  it("negotiates short logins on capable sessions only, including subsequent restarts", async () => {
    wire.openSession.mockImplementationOnce(async (options) => ({ ...fakeSession(options.deviceId, options.onLost), turnRenewal: true }));
    await connectDevice("dev-a");
    const { fetchIceServers } = wire.openPeerLink.mock.calls.at(-1)[0];
    await fetchIceServers();
    await fetchIceServers();
    expect(account.fetchIceServers.mock.calls).toEqual([["dev-a", { turnRenewal: true }], ["dev-a", { turnRenewal: true }]]);
  });

  it("never requests a login when the bridge failed authentication", async () => {
    impostors.add("dev-a");
    await expect(connectDevice("dev-a")).rejects.toMatchObject({ securityCritical: true });
    expect(wire.openPeerLink).not.toHaveBeenCalled();
    expect(account.fetchIceServers).not.toHaveBeenCalled();
  });

  it("forwards the exact ICE round cancellation signal to the session call", async () => {
    await connectDevice("dev-a");
    const options = { signal: new AbortController().signal };
    const candidate = { candidate: "candidate:round" };
    await wire.openPeerLink.mock.calls.at(-1)[0].signal("rtc.ice", candidate, options);
    expect(contextFor("dev-a").session.call).toHaveBeenCalledWith("rtc.ice", candidate, options);
  });

  it("binds the separately minted terminal opening before publishing its carrier", async () => {
    const link = fakePeerLink("dev-a");
    const bound = { onClose: vi.fn() };
    link.bindTerminal = vi.fn(async () => bound);
    wire.openPeerLink.mockResolvedValueOnce(link);
    await connectDevice("dev-a");
    const minted = await mints.provided("dev-a");
    expect(link.bindTerminal).toHaveBeenCalledWith(expect.objectContaining({ deviceId: "dev-a", sessionKeyB64: "key" }));
    expect(minted.carrier).toBe(bound);
    expect(minted.peerLink).toBe(link);
    minted.release();
  });

  it("keeps an unused clear terminal role unbound when adopting the healthy app", async () => {
    const link = fakePeerLink("dev-a");
    link.term = null;
    link.onTerminalClose = vi.fn(() => () => {});
    wire.openPeerLink.mockResolvedValueOnce(link);
    await expect(connectDevice("dev-a")).resolves.toBeDefined();
    expect(contextFor("dev-a").peerLink).toBe(link);
    expect(link.onTerminalClose).toHaveBeenCalledOnce();
  });

  const failures = () => connectionDiagnosticHistory().filter((entry) => entry.event === "dial-failed");

  it("records an ICE authorization failure once for callers sharing the dial, without error contents", async () => {
    account.fetchIceServers.mockRejectedValueOnce(Object.assign(new Error("private response with credentials"), { status: 401 }));
    wire.openPeerLink.mockImplementationOnce(async ({ fetchIceServers }) => {
      await fetchIceServers();
    });
    const first = connectDevice("dev-a");
    const joined = connectDevice("dev-a");
    expect(joined).toBe(first);
    await Promise.allSettled([first, joined]);

    expect(failures()).toEqual([{
      at: expect.any(Number), connection: "dev-a:dial", event: "dial-failed", reason: "ice-servers", status: 401,
      step: null, error: "Error", message: null, online: true,
    }]);
    expect(JSON.stringify(failures())).not.toContain("private response");
    expect(contextFor("dev-a").blocked).toBe("ice-servers");
  });

  it.each([
    ["unreached", () => unreachable.add("dev-a"), "device did not answer"],
    ["timeout", () => unlinkable.add("dev-a"), null],
    ["refused", () => impostors.add("dev-a"), null],
    ["no-webrtc", () => { delete globalThis.RTCPeerConnection; }, null],
  ])("records the %s failure category, and its words only when they are the app's own", async (reason, fail, message) => {
    fail();
    await expect(connectDevice("dev-a")).rejects.toThrow();
    expect(failures()).toEqual([{
      at: expect.any(Number), connection: "dev-a:dial", event: "dial-failed", reason, status: null,
      step: null, error: "Error", message, online: true,
    }]);
  });

  // The 2026-10-21 wake report: four dials each failed in ~50 ms as
  // `unreached` with nothing else, so it could not say whether the laptop's
  // network was back. The step, and what the browser believed, now ride along.
  it("records the step the rendezvous failed on and whether the browser thought it was online", async () => {
    wire.openSession.mockImplementationOnce(async () => {
      throw Object.assign(new TypeError("Failed to fetch"), { dialStep: "gateway-token" });
    });
    const onLine = vi.spyOn(globalThis.navigator, "onLine", "get").mockReturnValue(false);
    try {
      await expect(connectDevice("dev-a")).rejects.toThrow();
    } finally {
      onLine.mockRestore();
    }
    expect(failures()).toEqual([{
      at: expect.any(Number), connection: "dev-a:dial", event: "dial-failed", reason: "unreached", status: null,
      step: "gateway-token", error: "TypeError", message: "Failed to fetch", online: false,
    }]);
  });

  it("does not report a cancelled dial as a failure after account reset", async () => {
    let rejectSession;
    wire.openSession.mockImplementationOnce(() => new Promise((resolve, reject) => { rejectSession = reject; }));
    const pending = connectDevice("dev-a");
    const rejected = expect(pending).rejects.toThrow(/retired|cancelled/);
    resetApplication();
    rejectSession(new Error("device did not answer"));
    await rejected;
    await flush();
    expect(failures()).toEqual([]);
  });

  it("does not report a successful dial as failed", async () => {
    await connectDevice("dev-a");
    expect(failures()).toEqual([]);
  });
});

describe("racing a silent peer on a long wake", () => {
  afterEach(() => { stopWatchingForWake(); vi.restoreAllMocks(); });
  async function quietPeer() {
    devices = [online("dev-a", "Laptop")];
    App.devices = devices;
    syncDeviceRecoveryPresence(devices);
    await connectDevice("dev-a");
    const old = lastSession("dev-a");
    old.sessionId = "incumbent";
    old.lastPeerAt = vi.fn(() => Date.now() - 90_000);
    old.confirmCarried.mockImplementation(() => new Promise(() => {}));
    watchForWake();
    return old;
  }
  const resume = (away = 90_000) => {
    window.dispatchEvent(new Event("blur"));
    vi.setSystemTime(Date.now() + away);
    window.dispatchEvent(new Event("focus"));
  };

  it("leaves live WebRTC alone on wake when a tunnel is ready for the next fresh connection", async () => {
    const old = await quietPeer();
    const rtc = { key: "webrtc", kind: "webrtc" };
    const tunnel = { key: "tunnel", kind: "http", source: "hosted" };
    http.resolved.set("dev-a", { ...rtc, automaticKey: rtc.key, automaticRoutes: [tunnel, rtc] });
    resume();
    await vi.advanceTimersByTimeAsync(500);
    expect(contextFor("dev-a").session).toBe(old);
    expect(openedFor("dev-a")).toHaveLength(1);
    expect(http.open).not.toHaveBeenCalled();
    expect(old.close).not.toHaveBeenCalled();
  });

  it("adopts only after a fresh hello, without waiting for the old ping or a sync deadline", async () => {
    const old = await quietPeer();
    const oldLink = linksFor.get("dev-a");
    slowMs.set("dev-a", 180);
    greetings.set("dev-a", () => new Promise((done) => setTimeout(() => done({}), 180)));
    resume();
    await vi.advanceTimersByTimeAsync(359);
    expect(old.confirmCarried).toHaveBeenCalledOnce();
    expect(openedFor("dev-a")).toHaveLength(2);
    expect(contextFor("dev-a").session).toBe(old);
    expect(old.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(contextFor("dev-a").session).toBe(lastSession("dev-a"));
    expect(old.close).toHaveBeenCalledOnce();
    expect(oldLink.close).toHaveBeenCalledOnce();
    expect(lastSession("dev-a").call.mock.calls.filter(([verb]) => verb === "session.hello")).toHaveLength(1);
    oldLink.app.drop();
    await flush();
    expect(openedFor("dev-a")).toHaveLength(2);
    expect(canAnswer(contextFor("dev-a"))).toBe(true);
  });

  it("routes pushes only from the authoritative session before, during and after the race", async () => {
    await quietPeer();
    const events = await import("../src/core/changeEvents.js");
    const dispatch = vi.spyOn(events, "dispatchChangeEvent").mockReturnValue(true);
    // Drive push callbacks independently of frame timestamps (tested below).
    const [old] = openedFor("dev-a");
    old.onPush({ type: "state", revision: 1 });
    const hello = Promise.withResolvers();
    greetings.set("dev-a", () => hello.promise);
    resume();
    await flush();
    const [, candidate] = openedFor("dev-a");
    old.onPush({ type: "state", revision: 2 });
    candidate.onPush({ type: "state", revision: 3 });
    expect(dispatch.mock.calls.map(([event]) => event.revision)).toEqual([1, 2]);
    hello.resolve({});
    await flush();
    old.onPush({ type: "state", revision: 4 });
    candidate.onPush({ type: "state", revision: 5 });
    expect(dispatch.mock.calls.map(([event]) => event.revision)).toEqual([1, 2, 5]);
  });

  it("releases just the losing lease when the old ping wins during hello", async () => {
    const old = await quietPeer();
    const terminal = await mints.provided("dev-a");
    const socket = rendezvousFor.get("dev-a");
    const closes = socket.close.mock.calls.length;
    const check = Promise.withResolvers(), hello = Promise.withResolvers();
    old.confirmCarried.mockReturnValue(check.promise);
    greetings.set("dev-a", () => hello.promise);
    resume();
    await flush();
    const candidate = lastSession("dev-a"), link = linksFor.get("dev-a");
    expect(candidate).not.toBe(old);
    check.resolve(true);
    await flush();
    expect(candidate.close).toHaveBeenCalledOnce();
    expect(link.close).toHaveBeenCalledOnce();
    expect(socket.close).toHaveBeenCalledTimes(closes);
    terminal.release();
    expect(socket.close).toHaveBeenCalledTimes(closes + 1);
    hello.resolve({});
    await flush();
    expect(contextFor("dev-a").session).toBe(old);
    expect(old.close).not.toHaveBeenCalled();
  });

  it.each(["timeout", "refused", "missing hello", "unsupported", "bad epoch", "late frame", "pairing change", "retired"])("does not promote a candidate after %s", async (cause) => {
    const old = await quietPeer();
    const hello = Promise.withResolvers();
    greetings.set("dev-a", () => hello.promise);
    resume();
    await flush();
    const candidate = lastSession("dev-a");
    expect(candidate).not.toBe(old);
    if (cause === "timeout") await vi.advanceTimersByTimeAsync(15_000);
    if (cause === "late frame") old.lastPeerAt.mockReturnValue(Date.now());
    if (cause === "pairing change") App.devices[0].transport_public_key_b64 = "replacement";
    if (cause === "retired") retireDevice("dev-a");
    if (cause === "refused") hello.reject(new Error("refused"));
    else if (cause === "missing hello") hello.reject(new Error("unknown method"));
    else if (cause === "bad epoch") hello.resolve({ capabilities: ["bridge.epoch"] });
    else hello.resolve(cause === "unsupported" ? { api_version: "0.0.0" } : {});
    await flush();
    expect(candidate.close).toHaveBeenCalledOnce();
    expect(contextFor("dev-a")?.session).toBe(cause === "retired" ? undefined : old);
    expect(deviceRecoverySnapshot("dev-a")).toBeNull();
  });

  it("starts one dial after a freeze and disposes a late mint after sign-out", async () => {
    const old = await quietPeer();
    const mint = Promise.withResolvers();
    wire.openSession.mockImplementationOnce(() => mint.promise);
    document.dispatchEvent(new Event("freeze"));
    vi.setSystemTime(Date.now() + 100_000);
    document.dispatchEvent(new Event("resume"));
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("focus"));
    await flush();
    expect(old.confirmCarried).toHaveBeenCalledOnce();
    expect(wire.openSession).toHaveBeenCalledTimes(2);
    resetApplication();
    const late = fakeSession("dev-a");
    mint.resolve(late);
    await flush();
    expect(late.close).toHaveBeenCalledOnce();
    expect(contextFor("dev-a")).toBeNull();
  });

  it("lets normal recovery own an actual loss during the speculative dial", async () => {
    const old = await quietPeer();
    const link = linksFor.get("dev-a");
    const hello = Promise.withResolvers();
    greetings.set("dev-a", () => hello.promise);
    resume();
    await flush();
    const candidate = lastSession("dev-a");
    expect(candidate).not.toBe(old);
    greetings.clear();
    link.app.drop();
    await vi.advanceTimersByTimeAsync(10);
    expect(candidate.close).toHaveBeenCalledOnce();
    const recovered = contextFor("dev-a").session;
    expect(recovered).not.toBe(candidate);
    expect(recovered).not.toBeNull();
    hello.resolve({});
    await flush();
    expect(contextFor("dev-a").session).toBe(recovered);
    expect(openedFor("dev-a")).toHaveLength(3);
  });

  it("keeps the current link while a file is uploading", async () => {
    const { uploadsFor } = await import("../src/core/fileUploads.js");
    const old = await quietPeer();
    const uploads = uploadsFor("dev-a", { callRpc: () => new Promise(() => {}) });
    uploads.enqueue({ scope: {}, parent: "", files: [new File(["abc"], "data.txt")] });
    expect(uploads.snapshot().active).toHaveLength(1);
    resume();
    await flush();
    expect(old.confirmCarried).not.toHaveBeenCalled();
    expect(openedFor("dev-a")).toHaveLength(1);
  });

  it("does not race after focus moved into a project iframe", async () => {
    const old = await quietPeer();
    const frame = document.body.appendChild(document.createElement("iframe"));
    frame.focus();
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    resume();
    await flush();
    frame.remove();
    expect(old.confirmCarried).not.toHaveBeenCalled();
    expect(openedFor("dev-a")).toHaveLength(1);
  });

  it("leaves short absences, recent traffic, voice and in-place recovery alone", async () => {
    const old = await quietPeer();
    resume(10_000);
    old.lastPeerAt.mockImplementationOnce(() => Date.now() - 100);
    resume();
    old.voiceActive = () => true;
    resume();
    old.voiceActive = () => false;
    linksFor.get("dev-a").restartInPlace(true);
    resume();
    await flush();
    expect(old.confirmCarried).not.toHaveBeenCalled();
    expect(openedFor("dev-a")).toHaveLength(1);
  });
});

// Focusing a desktop window that was never hidden fires no visibilitychange.
// Focus says nothing about whether the cause of the last failure has cleared
// (the 2026-10-21 report shows at least 30 s of fast failures after a wake):
// it is only a hint to dial early, and the back-off still governs.
describe("waking recovery when the window is focused", () => {
  afterEach(() => stopWatchingForWake());

  const waitingOnUnreachable = async () => {
    devices = [online("dev-a", "Laptop")];
    App.devices = devices;
    syncDeviceRecoveryPresence(devices);
    unreachable.add("dev-a");
    await connectDevice("dev-a").catch(() => {});
    await flush();
    expect(deviceRecoverySnapshot("dev-a").status).toBe("waiting");
  };
  const dials = () => connectionDiagnosticHistory().filter((entry) => entry.event === "dial").length;

  it("dials a waiting device early", async () => {
    await waitingOnUnreachable();

    unreachable.delete("dev-a");
    watchForWake();
    window.dispatchEvent(new Event("focus"));
    for (let index = 0; index < 6; index += 1) await flush();

    expect(connectionDiagnosticHistory().filter((entry) => entry.event === "woken")).toEqual([
      { at: expect.any(Number), connection: "recovery", event: "woken", reason: "focus", devices: 1 },
    ]);
    expect(contextFor("dev-a").blocked).toBeFalsy();
  });

  // Review #743: dials failing in 50 ms and a window flipping focus every
  // 100 ms made ten extra dials in a second, with the failure count stuck at 1.
  it("brings forward one dial per back-off window however often focus flips, and the ladder still climbs", async () => {
    await waitingOnUnreachable();
    const before = dials();

    watchForWake();
    for (let flip = 0; flip < 10; flip += 1) {
      await vi.advanceTimersByTimeAsync(50);
      window.dispatchEvent(new Event("blur"));
      await vi.advanceTimersByTimeAsync(50);
      window.dispatchEvent(new Event("focus"));
    }
    for (let index = 0; index < 6; index += 1) await flush();

    expect(dials() - before).toBe(1);
    expect(deviceRecoverySnapshot("dev-a")).toMatchObject({ status: "waiting", failedAttempts: 2 });
  });
});

afterEach(() => {
  stopCacheSync();
  unmountInboxList();
  unmountConnectionStatus();
  delete globalThis.RTCPeerConnection;
  stopWatchingPresence();
  unsubscribe();
  stopFeed();
  resetApplication();
  vi.clearAllTimers();
  vi.useRealTimers();
});

/** Stand the cache-first client up where a test did not come in through the
 *  gate: the sync layer reads every device that can answer, and the feed
 *  paints what lands on disk. The feed itself reads nothing. */
async function paintFeed() {
  startCacheSync();
  startFeed();
  for (let index = 0; index < 12; index += 1) await flush();
}

/** Open the composer's manual panel, read the projects it offers, and close it
 *  again — the box takes its destinations from the home device's slice of the
 *  feed as that slice is delivered, which is what a home move has to move. */
async function projectsOffered(expected) {
  openCompose();
  document.querySelector("#compose-advanced").click();
  await vi.waitFor(() => expect([...document.querySelectorAll("#compose-project option")].map((option) => option.textContent)).toEqual(expected));
  const names = [...document.querySelectorAll("#compose-project option")].map((option) => option.textContent);
  document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  return names;
}

/** Whether the gate is holding the app: nothing can answer, so there is no
 *  route to stand on and the waiting screen owns the page. An app that has
 *  been painted is never held — it stands on its cache and wears the mark
 *  below instead (plan stage 6). */
const held = () => document.body.classList.contains("gated");

/** What the connection menu says while nothing the account has can answer. */
const nothingAnswersInMenu = () => Boolean(document.querySelector(".connection-account-offline"));

/** The account with nothing that can answer and no shell painted yet: a cold
 *  boot whose cache had nothing in it, which is the one state the whole-page
 *  waiting screen is still for. */
async function holdWithNothingPainted() {
  App.gated = true;
  holdAppWhileNoDeviceAnswers();
  await flush();
}

const waitingNote = () => document.getElementById("waitintro")?.textContent || "";
const waitingHeading = () => document.querySelector("#root h1")?.textContent || "";
const liveIds = () => liveContexts().map((context) => context.deviceId);

/** Boot: open every online device, as the gate does. It names no home — each
 *  device takes it in hand as it lands, if the account calls it home. */
async function connectEveryDevice() {
  const sessions = openDeviceSessions();
  await sessions.first.catch(() => {});
  const contexts = await sessions.settled;
  await flush();
  return contexts;
}

/** A live machine whose direct connection goes: the channels close, which is
 *  the only signal this layer ever had that a live machine has gone. */
async function loseTheLink(deviceId) {
  linksFor.get(deviceId).app.drop();
  await flush();
}

describe("per-device connections", () => {
  it("completes the ordered pass through selection on the memory cache", async () => {
    await connectEveryDevice();
    await paintFeed();
    await expect(syncDevice("dev-a", "mutation")).resolves.toBe(true);
  });

  it("publishes the accepted read cursor through the memory cache", async () => {
    const { markSeen } = await import("../src/core/inboxSeen.js");
    const row = (cursor) => ({ kind: "branch", run_id: "dev-a-row", project_id: "proj-1",
      agents: [{ id: "agent-a", read_through_sequence: cursor, unread_count: 12 - cursor }] });
    boardRows.set("dev-a", row(10));
    await connectEveryDevice();
    const address = { deviceId: "dev-a", entityId: "dev-a-row", kind: "row", sub: "" };
    await writeCached(address, row(10));
    boardRows.set("dev-a", row(12));
    await expect(markSeen("dev-a-row", "agent-a", null, 12, "", "dev-a")).resolves.toBe(true);
    expect((await readCached(address)).value.agents[0].read_through_sequence).toBe(12);
  });

  it("makes a paired client hint available after hello without sending it to an unknown bridge", async () => {
    const pinnedKey = "pinned-dev-a-key";
    App.devices.find((device) => device.id === "dev-a").transport_public_key_b64 = pinnedKey;
    greetings.set("dev-a", async () => ({ api_version: "3.24.0", capabilities: ["rtc.clientLanCache"] }));
    let firstHint;
    wire.openPeerLink.mockImplementationOnce(async (options) => {
      firstHint = options.clientId();
      return fakePeerLink("dev-a");
    });
    await connectDevice("dev-a");
    expect(firstHint).toBeNull();
    const { clientId } = wire.openPeerLink.mock.calls.at(-1)[0];
    expect(clientId()).toMatch(/^[0-9a-f-]{36}$/i);
    expect(clientId()).toBe(rtcClientId("dev-a", pinnedKey));
  });

  it("drops the paired client hint when the device is unpaired", async () => {
    const pinnedKey = "pinned-dev-a-key";
    App.devices.find((device) => device.id === "dev-a").transport_public_key_b64 = pinnedKey;
    rememberRtcClientSupport("dev-a", pinnedKey, { api_version: "3.24.0", capabilities: ["rtc.clientLanCache"] });
    const beforeUnpair = rtcClientId("dev-a", pinnedKey);
    expect(beforeUnpair).toMatch(/^[0-9a-f-]{36}$/i);
    retireDevice("dev-a");
    expect(rtcClientId("dev-a", pinnedKey)).toBeNull();
    rememberRtcClientSupport("dev-a", pinnedKey, { api_version: "3.24.0", capabilities: ["rtc.clientLanCache"] });
    expect(rtcClientId("dev-a", pinnedKey)).not.toBe(beforeUnpair);
  });

  it("forgets every paired client hint when the account is replaced", () => {
    rememberRtcClientSupport("dev-a", "key-a", { api_version: "3.24.0", capabilities: ["rtc.clientLanCache"] });
    expect(rtcClientId("dev-a", "key-a")).toMatch(/^[0-9a-f-]{36}$/i);
    resetApplication();
    expect(rtcClientId("dev-a", "key-a")).toBeNull();
  });
  // The greeting is what says which API major this bridge speaks. A read issued
  // before it lands is a read whose answer this tab may not be able to make
  // sense of — and on a bridge the greeting then calls unsupported, it is a
  // machine that has already been asked something it will not be asked again.
  // So the feed's first read of a machine waits for that machine's greeting,
  // and for no other machine's.
  it("asks a machine for nothing until its own greeting has settled", async () => {
    let greet;
    greetings.set("dev-a", () => new Promise((settle) => { greet = settle; }));
    openDeviceSessions();
    await flush();
    await paintFeed();

    expect(boardReads("dev-a")).toBe(0);
    expect(boardReads("dev-b")).toBeGreaterThan(0); // the other machine is not held up
    expect(rendezvousFor.get("dev-a").close).not.toHaveBeenCalled();
    expect(rendezvousFor.get("dev-b").close).toHaveBeenCalled();

    greet({});
    await flush();

    expect(boardReads("dev-a")).toBeGreaterThan(0);
    expect(rendezvousFor.get("dev-a").close).toHaveBeenCalled();
  });

  // #123: an ICE restart can land on a bridge process that restarted under the
  // session. It carries the same id and key and holds nothing else — no
  // greeting, so no subscriptions and no pushes — and the channel it rides has
  // not changed, so no carrier change greets it. The restored path does.
  // (The greeting is what replays the subscriptions and refetches every
  // surface: core/changeEvents.js greetBridge, tested there.)
  it("greets the machine again when its failed path is restored", async () => {
    greetings.set("dev-a", async () => ({
      api_version: "3.24.0",
      push_events: true,
      capabilities: ["changes.subscriptions", "tasks.attachments"],
      changes: { kinds: ["state", "thread"] },
    }));
    const row = (agentId) => ({
      kind: "branch", run_id: "dev-a-row", project_id: "proj-1", branch: "build/demo",
      worktree_id: "dev-a-worktree", state: "building", agents: [{ id: agentId }],
    });
    boardRows.set("dev-a", row("agent-before"));
    await connectEveryDevice();
    await paintFeed();
    const session = lastSession("dev-a");
    const hellos = () => session.call.mock.calls.filter(([method]) => method === "session.hello").length;
    const greeted = hellos();
    const boardBefore = boardReads("dev-a");
    expect(greeted).toBeGreaterThan(0);
    expect(boardBefore).toBeGreaterThan(0);
    expect(contextFor("dev-a").adapter.capabilities.changes.subscriptions).toBe(true);
    expect(feed.items.find((item) => item.deviceId === "dev-a")?.agents).toEqual([{ id: "agent-before" }]);

    boardRows.set("dev-a", row("agent-after"));
    linksFor.get("dev-a").restore();
    await flush();

    await vi.waitFor(() => expect(hellos()).toBeGreaterThan(greeted));
    expect(session.resetSqlReads).toHaveBeenCalledTimes(1);
    const restoredHello = session.call.mock.calls.findIndex(([method], index) => method === "session.hello" && session.call.mock.invocationCallOrder[index] > session.resetSqlReads.mock.invocationCallOrder[0]);
    expect(restoredHello).toBeGreaterThan(-1);
    expect(lastSession("dev-a")).toBe(session); // the same session, greeted again
    expect(contextFor("dev-a").offline).toBe(false);
    expect(contextFor("dev-a").adapter.capabilities.changes.subscriptions).toBe(true);
    expect(boardReads("dev-a")).toBeGreaterThan(boardBefore); // the bridge may have missed changes while the path was down
    await vi.waitFor(() => expect(feed.items.find((item) => item.deviceId === "dev-a")?.agents)
      .toEqual([{ id: "agent-after" }]));

    const boardAfter = boardReads("dev-a");
    expect(dispatchChangeEvent({
      type: "changes", subscription_id: "s-inbox",
      items: [{ entity_id: "dev-a-row", state: row("agent-pushed") }],
    }, "dev-a")).toBe(true);
    await vi.waitFor(() => expect(feed.items.find((item) => item.deviceId === "dev-a")?.agents)
      .toEqual([{ id: "agent-pushed" }]));
    expect(boardReads("dev-a")).toBe(boardAfter); // the pushed body writes the cache without another list read
  });

  // #130: the greeting refetches only mounted surfaces, and the ordered pass
  // is keyed on the session, which a restart in place does not replace. The
  // restore hook is what reads the gap behind the restart for everything
  // nothing is showing.
  it("runs the ordered cache pass again when a failed path is restored, with nothing mounted", async () => {
    await connectEveryDevice();
    startCacheSync();
    for (let index = 0; index < 12; index += 1) await flush();
    const session = lastSession("dev-a");
    const workspaceReads = () => session.call.mock.calls.filter(([method]) => method === "workspace.list").length;
    const before = workspaceReads();
    expect(before).toBeGreaterThan(0);
    for (let index = 0; index < 6; index += 1) await flush();
    expect(workspaceReads()).toBe(before); // settled: nothing reads again unasked

    linksFor.get("dev-a").restore();

    await vi.waitFor(async () => {
      await flush();
      expect(workspaceReads()).toBeGreaterThan(before);
    });
    expect(lastSession("dev-a")).toBe(session);
  });

  // #130: a restart in place leaves the supervisor with no record — the
  // session is still held — so the ring reads the link itself. A surface
  // holding a copy over a read that died must say the same thing, and read
  // again once the restart lands.
  it("has the ring and a surface's held read agree while a path restarts in place", async () => {
    mountConnectionStatus();
    await connectEveryDevice();
    const ring = document.querySelector("#connection-status .connection-status");
    const host = document.createElement("section");
    host.append(document.createElement("article"));
    document.body.append(host);
    const retry = vi.fn();
    const read = createReadRetry({ host, watch: deviceWatch("dev-a"), retry, hasContent: () => true });
    read.seen(Date.now() - 60_000);

    linksFor.get("dev-a").restartInPlace(true);
    await flush();
    expect(ring.dataset.state).toBe("attempting");
    expect(ring.getAttribute("aria-label")).toContain("Reconnecting to Laptop");
    expect(read.failed(new Error("the channel closed"))).toBe(true);
    expect(host.querySelector(".read-wait")?.textContent).toBeTruthy();
    expect(retry).not.toHaveBeenCalled();

    linksFor.get("dev-a").restartInPlace(false);
    await flush();
    expect(ring.dataset.state).toBe("connected");
    expect(retry).toHaveBeenCalledTimes(1);
    expect(host.querySelector(".read-wait")).toBeNull();
    read.dispose();
  });

  it("ignores a restored-path callback from a replaced session", async () => {
    await connectEveryDevice();
    await paintFeed();
    const oldSession = lastSession("dev-a");
    const oldLink = linksFor.get("dev-a");

    goOffline("dev-a");
    await connectDevice("dev-a");
    await flush();
    const currentSession = lastSession("dev-a");
    expect(currentSession).not.toBe(oldSession);
    const boardBefore = boardReads("dev-a");
    const oldHelloBefore = oldSession.call.mock.calls.filter(([method]) => method === "session.hello").length;

    oldLink.restore();
    await flush();

    expect(lastSession("dev-a")).toBe(currentSession);
    expect(boardReads("dev-a")).toBe(boardBefore);
    expect(oldSession.call.mock.calls.filter(([method]) => method === "session.hello")).toHaveLength(oldHelloBefore);
    expect(oldSession.resetSqlReads).not.toHaveBeenCalled();
    expect(currentSession.resetSqlReads).not.toHaveBeenCalled();
  });

  // The link only knows a restart landed on a dead process if it can ask the
  // session. Without the question it takes every restart as carried.
  // The console's probe asks the same carry check of every machine that can
  // answer — the live sessions this file connected, not a list of its own.
  it("probes each live machine's own session from the console", async () => {
    await connectEveryDevice();
    const rows = await globalThis.buildConnectionProbe(250);
    expect(rows.length).toBeGreaterThan(0);
    const sessions = [...handedOut.values()].flat();
    for (const row of rows) {
      const asked = sessions.filter((one) => one.deviceId === row.deviceId && one.confirmCarried.mock.calls.length > 0);
      expect(asked, row.deviceId).toHaveLength(1);
      expect(asked[0].confirmCarried).toHaveBeenCalledWith(250);
    }
    // The stand-in answers with a sentence rather than `true`, so none counts.
    expect(rows.every((row) => row.carried === false)).toBe(true);
  });

  it("hands each peer link its own session's carry check", async () => {
    await connectEveryDevice();
    const handed = wire.openPeerLink.mock.calls.map(([options]) => options.confirmCarried);
    expect(handed.length).toBeGreaterThan(0);
    expect(handed.every((ask) => typeof ask === "function")).toBe(true);
    await expect(handed.at(-1)()).resolves.toMatch(/^carried by dev-/);
    const asked = [...handedOut.values()].flat().filter((one) => one.confirmCarried.mock.calls.length > 0);
    expect(asked).toHaveLength(1);
    expect(await handed.at(-1)()).toBe(`carried by ${asked[0].deviceId}`);
  });

  it("closes a failed handoff instead of treating a network error as an old bridge", async () => {
    greetings.set("dev-a", async () => { throw new Error("request timed out"); });
    await connectEveryDevice();
    expect(boardReads("dev-a")).toBe(0);
    expect(contextFor("dev-a").offline).toBe(true);
    expect(lastSession("dev-a").closed).toBe(true);
    expect(linksFor.get("dev-a").close).toHaveBeenCalled();
    expect(boardReads("dev-b")).toBeGreaterThan(0);
  });

  // A bridge that predates `session.hello` refuses the verb, and that refusal is
  // the whole of the feature detection: it has answered. A pass waits for that
  // machine's greeting before it asks it anything, and waiting on a greeting
  // must not be waiting on one that can never arrive — so the pass answers,
  // and the machine that did greet is read whatever this one did.
  it("does not leave a pass waiting on a greeting that can never arrive", async () => {
    greetings.set("dev-a", async () => {
      throw new Error("unknown method: session.hello");
    });

    await connectEveryDevice();
    await paintFeed();

    await expect(syncDevice("dev-a")).resolves.toBe(false);
    expect(boardReads("dev-b")).toBeGreaterThan(0);
  });

  it("gives every machine one rendezvous, and closes it once the channels carry", async () => {
    await connectEveryDevice();

    expect([...rendezvousFor.keys()]).toEqual(["dev-a", "dev-b"]);
    for (const rendezvous of rendezvousFor.values()) expect(rendezvous.close).toHaveBeenCalled();
    // And the terminals' mint is this layer's, on the same rendezvous.
    expect(mints.provided).toBeTypeOf("function");
    await mints.provided("dev-a");
    expect(rendezvousFor.get("dev-a").mint).toHaveBeenCalledTimes(1);
  });

  it("keeps initial signaling open for late host candidates while the greeted app is usable", async () => {
    let finishGathering;
    const gathering = new Promise((resolve) => { finishGathering = resolve; });
    wire.openPeerLink.mockImplementation(async ({ signal }) => {
      const { deviceId } = await signal("rtc.offer", { sdp: "v=0" });
      const link = fakePeerLink(deviceId);
      link.whenInitialSignalingComplete = () => gathering;
      return link;
    });

    const context = await connectDevice("dev-a");
    expect(canAnswer(context)).toBe(true);
    expect(lastSession("dev-a").call.mock.calls.map(([method]) => method)).toContain("session.hello");
    expect(rendezvousFor.get("dev-a").close).not.toHaveBeenCalled();

    finishGathering();
    await flush();
    expect(rendezvousFor.get("dev-a").close).toHaveBeenCalledTimes(1);
  });

  it("keeps recovery signaling open for late host candidates while the restored app is usable", async () => {
    const context = await connectDevice("dev-a");
    const options = wire.openPeerLink.mock.calls.at(-1)[0];
    const rendezvous = rendezvousFor.get("dev-a");
    expect(rendezvous.close).toHaveBeenCalledTimes(1);
    await options.onFailed();
    let finishGathering;
    const gathering = new Promise((resolve) => { finishGathering = resolve; });
    await options.onConnected(gathering);
    linksFor.get("dev-a").restore();
    await flush();
    expect(canAnswer(context)).toBe(true);
    expect(lastSession("dev-a").call.mock.calls.filter(([method]) => method === "session.hello")).toHaveLength(2);
    expect(rendezvous.close).toHaveBeenCalledTimes(1);
    finishGathering();
    await flush();
    expect(rendezvous.close).toHaveBeenCalledTimes(2);
  });

  it("keeps a lost device known and blocked while another device answers", async () => {
    await connectEveryDevice();
    await paintFeed();

    unlinkable.add("dev-a");
    await loseTheLink("dev-a");

    expect(contextFor("dev-a").offline).toBe(true);
    expect(contextFor("dev-a").blocked).toBe("timeout");
    expect(knownContexts().map((context) => context.deviceId)).toEqual(["dev-a", "dev-b"]);
    expect(liveIds()).toEqual(["dev-b"]);
    // Its rows are still the account's rows.
    expect(feed.items.map((item) => item.deviceId)).toEqual(["dev-a", "dev-b"]);
    expect(held()).toBe(false); // the account still has a machine to stand on
    // The account lists dev-a online, but it has answered nothing: creation goes
    // to the machine that can take it rather than refusing on the one that is
    // merely listed first.
    expect(homeContext()).toBe(contextFor("dev-b"));
    expect(canAnswer(homeContext())).toBe(true);
  });

  // Rule 3 is per device and nothing else: a machine nothing could reach is
  // blocked, and the account carries on over the ones that answered.
  it("does not hold the app for a blocked device while another one is live", async () => {
    unlinkable.add("dev-b");

    await connectEveryDevice();

    expect(liveIds()).toEqual(["dev-a"]);
    expect(contextFor("dev-b").blocked).toBe("timeout");
    expect(held()).toBe(false);
  });

  it("keeps painting a lost device's rows with its cached presence", async () => {
    await connectEveryDevice();
    setInboxView("projects");
    mountInboxList();
    await paintFeed();
    const rowOn = (deviceId) =>
      [...document.querySelectorAll("#inbox-list .conversation-row")].find((row) => row.dataset.key.includes(deviceId));
    expect(rowOn("dev-a")).toBeTruthy();

    unlinkable.add("dev-a");
    await loseTheLink("dev-a");

    expect(rowOn("dev-a").textContent).toContain("Worker");
    expect(rowOn("dev-b").textContent).toContain("Worker");
  });

  it("keeps the same cached online row through a successful retry", async () => {
    await connectEveryDevice();
    setInboxView("projects");
    mountInboxList();
    await paintFeed();
    const rowOn = (deviceId) =>
      [...document.querySelectorAll("#inbox-list .conversation-row")].find((row) => row.dataset.key.includes(deviceId));
    const row = rowOn("dev-a");
    expect(row).toBeTruthy();

    unlinkable.add("dev-a");
    await loseTheLink("dev-a");
    expect(rowOn("dev-a")).toBe(row);

    unlinkable.delete("dev-a");
    await connectDevice("dev-a");
    await flush();

    expect(rowOn("dev-a")).toBe(row);
    expect(contextFor("dev-a").blocked).toBe(null);
  });

  it("keeps redialling a blocked machine while the account still calls it online", async () => {
    unlinkable.add("dev-b");
    await connectEveryDevice();
    const dialled = openedFor("dev-b").length;

    await openDeviceSessions().settled;
    await vi.advanceTimersByTimeAsync(60000);

    expect(openedFor("dev-b").length).toBeGreaterThan(dialled);

    unlinkable.delete("dev-b");
    await reachNextRecoveryAttempt();

    expect(liveIds()).toEqual(["dev-a", "dev-b"]);
  });

  // The reader keeps their page when the last machine goes. Everything on it
  // came off the cache and is still true of the last thing Build saw, so the
  // account running out of machines is said on the connection menu rather than by
  // taking the app away (plan stage 6).
  it("keeps the painted app when the last device goes, and says so on the connection menu", async () => {
    mountConnectionStatus();
    await connectEveryDevice();
    // The bridges went, so the account stopped calling them online — which is
    // what "offline" on this screen means.
    devices = [away("dev-a", "Laptop"), away("dev-b", "Desktop")];
    App.devices = devices;
    syncDeviceRecoveryPresence(devices);
    syncDeviceRecoveryPresence(devices);

    await loseTheLink("dev-a");
    await loseTheLink("dev-b");

    expect(held()).toBe(false);
    expect(document.getElementById("waitlist")).toBeNull();
    expect(nothingAnswersInMenu()).toBe(true);
  });

  it("keeps the shell mounted and schedules recovery when every online machine is unreachable", async () => {
    mountConnectionStatus();
    unlinkable.add("dev-a");
    unlinkable.add("dev-b");

    await connectEveryDevice();

    expect(held()).toBe(false);
    expect(deviceRecoverySnapshot().map(({ deviceId, status, failedAttempts }) => ({ deviceId, status, failedAttempts }))).toEqual([
      { deviceId: "dev-a", status: "waiting", failedAttempts: 1 },
      { deviceId: "dev-b", status: "waiting", failedAttempts: 1 },
    ]);
    // The ring is the button inside the icon's box (spa/src/connectionStatus.js).
    const ring = document.querySelector("#connection-status .connection-status");
    expect(ring.dataset.state).toBe("waiting");
    expect(ring.getAttribute("aria-label")).toContain("Reconnecting to Laptop and Desktop");

    unlinkable.delete("dev-a");
    await reachNextRecoveryAttempt();

    expect(held()).toBe(false);
    expect(openedFor("dev-a").length).toBeGreaterThan(1);
    expect(liveIds()).toEqual(["dev-a"]);
  });

  // The screen's account-wide Retry is for exactly the state it is standing in:
  // every machine the account calls online is blocked, and a block is what
  // stops this layer asking for one again (rule 3). Pressing it has to clear
  // them and dial — routing through a boot that refuses every blocked machine
  // it finds asks nothing of anybody.
  it("dials every blocked machine again when the reader retries now", async () => {
    unlinkable.add("dev-a");
    unlinkable.add("dev-b");
    await connectEveryDevice();
    expect(held()).toBe(false);
    const asked = openedFor("dev-a").length;

    unlinkable.clear();
    await openDeviceSessions({ retry: true }).settled;

    expect(openedFor("dev-a").length).toBeGreaterThan(asked);
    expect(held()).toBe(false);
    expect(liveIds()).toEqual(["dev-a", "dev-b"]);
  });

  // The account's list is up to a heartbeat window out of date (rule 6), so the
  // machines under this screen are routinely ones it still calls offline. The
  // Retry clears every block it finds, and a clear that dials nobody is the
  // worst of both: the row loses the reason it was wearing and no machine is
  // asked. What it cleared is what it dials.
  it("dials the machines it unblocked even while the account lists them offline", async () => {
    devices = [away("dev-a", "Laptop"), away("dev-b", "Desktop")];
    App.devices = devices;
    unreachable.add("dev-a");
    unreachable.add("dev-b");
    await connectEveryDevice();
    expect(contextFor("dev-a").blocked).toBe("unreached");
    expect(contextFor("dev-b").blocked).toBe("unreached");
    const asked = { a: openedFor("dev-a").length, b: openedFor("dev-b").length };

    unreachable.clear();
    await openDeviceSessions({ retry: true }).settled;

    expect(openedFor("dev-a").length).toBe(asked.a + 1);
    expect(openedFor("dev-b").length).toBe(asked.b + 1);
    expect(held()).toBe(false);
    expect(liveIds()).toEqual(["dev-a", "dev-b"]);
  });

  // The account's list lags by a heartbeat window, so a boot that has nothing
  // answering asks the machines it calls offline anyway. That hedge is against
  // a window of lag and nothing more: on 2026-09-19 it dialled a Mac mini the
  // api had not heard from in four days, over and over, and the relay answered
  // `rejected session to device` every time.
  it("does not dial a machine the account has not heard from in days", async () => {
    devices = [longGone("dev-a", "Laptop"), longGone("dev-b", "Desktop")];
    App.devices = devices;

    await connectEveryDevice();

    expect(openedFor("dev-a")).toEqual([]);
    expect(openedFor("dev-b")).toEqual([]);
    expect(knownContexts()).toEqual([]);
  });

  // The hedge itself still stands: a machine that beat moments ago is one whose
  // offline may simply not have caught up, and nothing else is answering.
  it("still dials a machine listed offline whose last beat is inside the window", async () => {
    devices = [away("dev-a", "Laptop"), away("dev-b", "Desktop")];
    App.devices = devices;

    await connectEveryDevice();

    expect(openedFor("dev-a").length).toBe(1);
    expect(openedFor("dev-b").length).toBe(1);
    expect(liveIds()).toEqual(["dev-a", "dev-b"]);
  });

  // And when that dial fails too, the machine goes back to wearing a reason:
  // the clear is only ever as long as the attempt it was made for.
  it("re-blocks an unblocked machine the account-wide Retry still could not reach", async () => {
    devices = [away("dev-a", "Laptop"), away("dev-b", "Desktop")];
    App.devices = devices;
    unreachable.add("dev-a");
    unreachable.add("dev-b");
    await connectEveryDevice();

    unreachable.delete("dev-b");
    unlinkable.add("dev-a");
    unreachable.delete("dev-a");
    await openDeviceSessions({ retry: true }).settled;
    await flush();

    expect(contextFor("dev-a").blocked).toBe("timeout");
    expect(liveIds()).toEqual(["dev-b"]);
  });

  // And one that cannot be reached this time either is blocked again, with the
  // reason it failed with now.
  it("blocks the machines the account-wide Retry still could not reach", async () => {
    unlinkable.add("dev-a");
    unlinkable.add("dev-b");
    await connectEveryDevice();
    unlinkable.delete("dev-b");
    unreachable.add("dev-b");

    await openDeviceSessions({ retry: true }).settled;
    await flush();

    expect(held()).toBe(false);
    expect(contextFor("dev-a").blocked).toBe("timeout");
    expect(contextFor("dev-b").blocked).toBe("unreached");
  });

  it("keeps recovery visible when a retry could not reach the machine either", async () => {
    devices = [online("dev-a", "Laptop")];
    App.devices = devices;
    unlinkable.add("dev-a");
    await connectEveryDevice();
    expect(held()).toBe(false);

    unlinkable.delete("dev-a");
    unreachable.add("dev-a");
    await openDeviceSessions({ retry: true }).settled;

    expect(held()).toBe(false);
    expect(contextFor("dev-a").blocked).toBe("unreached");
    expect(deviceRecoverySnapshot("dev-a").failedAttempts).toBe(1);
  });

  // Which sentence this is, is the account's question rather than this client's.
  // A machine that was already down at boot was never opened here and has no
  // context, so counting contexts called an account of two machines an account
  // of one — and named whichever one this client happened to hold.
  it("says every device is offline when one of them was already down at boot", async () => {
    devices = [online("dev-a", "Laptop"), away("dev-b", "Desktop")];
    App.devices = devices;
    await connectEveryDevice();
    devices = [away("dev-a", "Laptop"), away("dev-b", "Desktop")];
    App.devices = devices;
    syncDeviceRecoveryPresence(devices);

    await loseTheLink("dev-a");
    await holdWithNothingPainted();

    expect(held()).toBe(true);
    expect(waitingNote()).toContain(allDevicesOfflineText());
  });

  it("keeps naming the one device on the account, and when it went unreachable", async () => {
    devices = [online("dev-a", "Laptop")];
    App.devices = devices;
    await connectEveryDevice();
    devices = [away("dev-a", "Laptop")];
    App.devices = devices;
    syncDeviceRecoveryPresence(devices);

    await loseTheLink("dev-a");
    await holdWithNothingPainted();

    expect(held()).toBe(true);
    expect(waitingHeading()).toBe("Waiting for your device");
    expect(waitingNote()).toContain(deviceUnreachableText("Laptop", contextFor("dev-a").offlineSince));
  });

  it("preserves the mounted view while online devices reconnect", async () => {
    await connectEveryDevice();
    await paintFeed();
    const poll = { dispose: vi.fn() };
    const viewDispose = vi.fn();
    App.poll = poll;
    App.viewDispose = viewDispose;

    await loseTheLink("dev-a");
    await loseTheLink("dev-b");

    expect(held()).toBe(false);
    expect(poll.dispose).not.toHaveBeenCalled();
    expect(viewDispose).not.toHaveBeenCalled();
    expect(App.poll).toBe(poll);
    expect(App.viewDispose).toBe(viewDispose);
  });

  // The screen's foot is one line about what the app is doing and the two things
  // a reader can do about it.
  it("lays the waiting screen's foot out as one row", async () => {
    await connectEveryDevice();
    await paintFeed();
    devices = [away("dev-a", "Laptop"), away("dev-b", "Desktop")];
    App.devices = devices;
    syncDeviceRecoveryPresence(devices);
    await loseTheLink("dev-a");
    await loseTheLink("dev-b");
    await holdWithNothingPainted();
    expect(held()).toBe(true);

    const foot = document.getElementById("watchmsg").parentElement;
    expect(foot.className.split(/\s+/)).toContain("wait-row");
    expect([...foot.children].map((child) => child.id)).toEqual(["watchmsg", "retrybtn", "addmore"]);
    // Where each of them sits is the sheet's to say, not the markup's.
    expect(document.getElementById("retrybtn").getAttribute("style")).toBe(null);
  });

  // An account with nothing that can answer is watched at the gate's own
  // cadence, whatever is on screen. A machine that comes back some other way —
  // a retry landing through the hold listener — hands the app straight back,
  // and the watch left armed would re-enter the app over a reader already
  // standing in it.
  it("stops the gate's watch when a device lands another way", async () => {
    await connectEveryDevice();
    await paintFeed();
    devices = [away("dev-a", "Laptop"), away("dev-b", "Desktop")];
    App.devices = devices;
    syncDeviceRecoveryPresence(devices);
    // Neither bridge is back yet, so nothing can answer and the watch is armed
    // over the page the reader keeps — which is the state this is about.
    unreachable.add("dev-a");
    unreachable.add("dev-b");
    await loseTheLink("dev-a");
    await loseTheLink("dev-b");
    expect(App._watch).not.toBe(null);
    routes.renderInbox.mockClear();

    // The bridge comes back, and a retry on that machine is what lands it.
    unreachable.clear();
    devices = [online("dev-a", "Laptop"), away("dev-b", "Desktop")];
    App.devices = devices;
    await connectDevice("dev-a");
    await flush();
    expect(App._watch).toBe(null);
    // The hold kept the page, so the route is standing and is not built again
    // (#170) — neither by the landing nor by a watch left armed behind it.
    expect(routes.renderInbox).not.toHaveBeenCalled();
    account.fetchDevices.mockClear();

    await vi.advanceTimersByTimeAsync(7000);

    expect(account.fetchDevices).not.toHaveBeenCalled();
    expect(routes.renderInbox).not.toHaveBeenCalled();
  });

  // And the way back is the same signal: the machine that answers hands the
  // reader the app back, with the feed reading it again — no reload, and no
  // remount of the route the hold kept standing (#170).
  it("hands the app back the moment one device answers again", async () => {
    mountConnectionStatus();
    await connectEveryDevice();
    await paintFeed();
    devices = [away("dev-a", "Laptop"), away("dev-b", "Desktop")];
    App.devices = devices;
    syncDeviceRecoveryPresence(devices);
    await loseTheLink("dev-a");
    await loseTheLink("dev-b");
    expect(nothingAnswersInMenu()).toBe(true);
    routes.renderInbox.mockClear();

    await connectDevice("dev-a");
    await flush();

    expect(held()).toBe(false);
    expect(nothingAnswersInMenu()).toBe(false);
    expect(routes.renderInbox).not.toHaveBeenCalled(); // the page the hold kept is the route

    expect(document.getElementById("connection-status").hidden).toBe(false);
    expect(feed.items.map((item) => item.deviceId)).toContain("dev-a");
  });

  // A shell entered while its machines are still being dialled paints the
  // route off the records, and that page stands on a session-less context
  // (core/surfaceContext.js). The context is not the machine landing: the
  // shell's one hand-back — feed, sync, route — is still owed to the first
  // machine that answers.
  it("still hands the app back when a page stood on a machine's records before it answered", async () => {
    mountConnectionStatus();
    knownDeviceContext("dev-a");
    holdAppWhileNoDeviceAnswers();
    await flush();
    routes.renderInbox.mockClear();

    await connectDevice("dev-a");
    await flush();

    expect(routes.renderInbox).toHaveBeenCalledTimes(1);
    // Its records are read together with what else landed (core/updatePace.js).
    await vi.advanceTimersByTimeAsync(LONGEST_WAIT_MS);
    expect(feed.items.map((item) => item.deviceId)).toContain("dev-a");
  });

  it("does not misreport revoked online rows as an all-offline account", async () => {
    await connectEveryDevice();
    await paintFeed();

    retireDevice("dev-a");
    expect(held()).toBe(false); // dev-b still answers
    retireDevice("dev-b");
    await flush();

    expect(held()).toBe(false);
    expect(liveIds()).toEqual([]);
  });

  // The RTCPeerConnection and the rendezvous are the app's, not the registry's:
  // a device let go of through the registry alone would leave both open for the
  // life of the tab, with both streams still pointed down the connection.
  it("closes the direct connection and the rendezvous a revoked device was riding", async () => {
    await connectEveryDevice();
    const session = lastSession("dev-a");
    const link = linksFor.get("dev-a");
    expect(contextFor("dev-a").peerLink).toBe(link);

    retireDevice("dev-a");
    await flush();

    expect(link.close).toHaveBeenCalledTimes(1);
    expect(session.peer).toHaveBeenLastCalledWith(null);
    expect(session.close).toHaveBeenCalled();
    expect(rendezvousFor.get("dev-a").close).toHaveBeenCalled();
    expect(contextFor("dev-a")).toBe(null);
  });

  // A device let go of while this layer was dialling it: the account no longer
  // has that machine, so nothing the dial goes on to say about it is news. A
  // block would put the retired machine back in the rail — greyed, with a Retry
  // that dials a device the account does not have — for the life of the tab.
  it("does not resurrect a machine the account let go of while it was being dialled", async () => {
    devices = [online("dev-a", "Laptop"), online("dev-b", "Desktop")];
    App.devices = devices;
    slowMs.set("dev-b", 20);
    unlinkable.add("dev-b");
    const dial = connectDevice("dev-b").catch((error) => error);
    await flush();

    retireDevice("dev-b");
    devices = [online("dev-a", "Laptop")];
    App.devices = devices;

    await vi.advanceTimersByTimeAsync(20);
    await dial;
    await flush();

    expect(contextFor("dev-b")).toBe(null);
    expect(knownContexts().map((context) => context.deviceId)).toEqual([]);
  });

  // And a dial that LANDS on a retired machine lands nothing: the session it
  // opened is closed rather than adopted into a context for a device nobody has.
  it("closes a session that answers for a machine the account let go of mid-dial", async () => {
    devices = [online("dev-a", "Laptop"), online("dev-b", "Desktop")];
    App.devices = devices;
    slowMs.set("dev-b", 20);
    const dial = connectDevice("dev-b").catch((error) => error);
    await flush();

    retireDevice("dev-b");
    devices = [online("dev-a", "Laptop")];
    App.devices = devices;

    await vi.advanceTimersByTimeAsync(20);
    await dial;
    await flush();

    expect(contextFor("dev-b")).toBe(null);
    expect(lastSession("dev-b").close).toHaveBeenCalled();
  });

  // Retiring a machine calls its dial off, and the account can hand the same
  // machine back — a revoke undone, an api list that still names it — while
  // that dial is still in flight. What the late one lands is one dial's
  // business: the session and the connection IT opened, closed, and not a
  // thing belonging to the machine as the account now has it.
  it("closes only what it opened when a newer dial has already landed the machine", async () => {
    devices = [online("dev-a", "Laptop"), online("dev-b", "Desktop")];
    App.devices = devices;
    slowMs.set("dev-b", 20);
    const late = connectDevice("dev-b").catch((error) => error);
    await flush();

    retireDevice("dev-b"); // the dial at dev-b is called off, and it is let go

    slowMs.set("dev-b", 5); // the account has it again, and this dial lands first
    const fresh = connectDevice("dev-b");
    await vi.advanceTimersByTimeAsync(5);
    await fresh;
    const landed = lastSession("dev-b");
    const landedLink = linksFor.get("dev-b");
    expect(contextFor("dev-b").session).toBe(landed);

    await vi.advanceTimersByTimeAsync(20);
    await late;
    await flush();

    const stale = lastSession("dev-b");
    expect(stale).not.toBe(landed);
    expect(stale.close).toHaveBeenCalled();
    // Cancellation won before the stale session could begin its next async
    // phase, so it did not negotiate a peer link of its own.
    expect(linksFor.get("dev-b")).toBe(landedLink);
    // …and the machine the account has is left exactly as it was landed.
    expect(contextFor("dev-b")?.session).toBe(landed);
    expect(landed.close).not.toHaveBeenCalled();
    expect(landedLink.close).not.toHaveBeenCalled();
  });

  it("cancels a delayed greeting on reset without touching a fresh same-id attempt", async () => {
    let finishOldGreeting;
    greetings.set("dev-a", () => new Promise((resolve) => { finishOldGreeting = resolve; }));
    const oldConnection = connectDevice("dev-a");
    await flush();
    const oldSession = lastSession("dev-a");
    const oldLink = linksFor.get("dev-a");

    resetApplication();
    await expect(oldConnection).rejects.toThrow(/retired|cancelled/);
    greetings.delete("dev-a");
    const freshContext = await connectDevice("dev-a");
    const freshSession = lastSession("dev-a");
    const freshLink = linksFor.get("dev-a");

    finishOldGreeting({});
    await flush();

    expect(oldSession.close).toHaveBeenCalled();
    expect(oldLink.close).toHaveBeenCalled();
    expect(contextFor("dev-a")).toBe(freshContext);
    expect(freshContext.session).toBe(freshSession);
    expect(freshSession.close).not.toHaveBeenCalled();
    expect(freshLink.close).not.toHaveBeenCalled();
  });

  it("cancels a mint on reset before it can create or land a context", async () => {
    let finishOldMint;
    wire.openSession.mockImplementationOnce((options) => new Promise((resolve) => {
      finishOldMint = () => resolve(fakeSession(options.deviceId, options.onLost));
    }));
    const oldConnection = connectDevice("dev-a");
    await flush();

    resetApplication();
    await expect(oldConnection).rejects.toThrow(/retired|cancelled/);
    const freshContext = await connectDevice("dev-a");
    const freshSession = freshContext.session;
    const freshLink = linksFor.get("dev-a");

    finishOldMint();
    await flush();
    const staleSession = lastSession("dev-a");

    expect(staleSession).not.toBe(freshSession);
    expect(staleSession.close).toHaveBeenCalled();
    expect(contextFor("dev-a")).toBe(freshContext);
    expect(freshSession.close).not.toHaveBeenCalled();
    expect(freshLink.close).not.toHaveBeenCalled();
  });

  // The key offered for this machine is not the key the account pinned, so the
  // machine answering is not the one that was paired. Asking again every few
  // seconds would offer the same pinned key to the same impostor and tell
  // nobody: this one error stops the client dead.
  it("stops for good on a device whose key is not the one this account pinned", async () => {
    impostors.add("dev-b");

    await connectEveryDevice();

    expect(liveIds()).toEqual(["dev-a"]); // the account's other machine is untouched
    // It is blocked like any other machine nothing could reach — and barred.
    expect(contextFor("dev-b").blocked).toBe("refused");
    const dialled = openedFor("dev-b").length;
    expect(dialled).toBe(1);

    await vi.advanceTimersByTimeAsync(60000);
    await openDeviceSessions().settled;
    await connectDevice("dev-b").catch(() => {});
    expect(openedFor("dev-b")).toHaveLength(dialled);
    expect(contextFor("dev-b").blocked).toBe("refused");
  });

  it("stops asking for a device whose key stopped matching while it was open", async () => {
    await connectEveryDevice();
    impostors.add("dev-a");

    await loseTheLink("dev-a");
    await connectDevice("dev-a").catch(() => {});
    const dialled = openedFor("dev-a").length;

    await vi.advanceTimersByTimeAsync(60000);
    await connectDevice("dev-a").catch(() => {});

    expect(openedFor("dev-a")).toHaveLength(dialled);
    expect(contextFor("dev-a").offline).toBe(true);
  });

  it("reopens only the device a retry names, and leaves the other session alone", async () => {
    await connectEveryDevice();
    const lost = lastSession("dev-a");
    const other = lastSession("dev-b");

    await loseTheLink("dev-a");
    await connectDevice("dev-a");
    await flush();

    expect(contextFor("dev-a").offline).toBe(false);
    expect(contextFor("dev-a").session).not.toBe(lost);
    // Nothing was asked of the device that never left.
    expect(openedFor("dev-b")).toHaveLength(1);
    expect(contextFor("dev-b").session).toBe(other);
    expect(other.close).not.toHaveBeenCalled();
    expect(homeContext()).toBe(contextFor("dev-a")); // and it is home again
  });

  // The account's list is all the gate has to go on, and a machine that came
  // online after boot is opened without a reload.
  it("connects a device that comes online after boot", async () => {
    devices = [online("dev-a", "Laptop"), away("dev-b", "Desktop")];
    App.devices = devices;
    await connectEveryDevice();
    expect(liveIds()).toEqual(["dev-a"]);
    captures.flush.mockClear(); // home already took the queue when it came up

    devices = [online("dev-a", "Laptop"), online("dev-b", "Desktop")];
    App.devices = devices;
    await openDeviceSessions().settled;
    await flush();

    expect(liveIds()).toEqual(["dev-a", "dev-b"]);
    expect(contextFor("dev-b").session).toBe(lastSession("dev-b"));
    // It joined the account, it did not take it over: home is untouched, and
    // the captures waiting for a device are not offered to it.
    expect(homeContext()?.session).toBe(lastSession("dev-a"));
    expect(captures.flush).not.toHaveBeenCalled();
  });

  // The api derives presence from a heartbeat, so a bridge that came back since
  // the last one is listed offline until the account catches up. An account
  // holding nothing has nothing else to try, so it asks anyway — once.
  it("dials a machine the account still calls offline when there is nothing else to try", async () => {
    devices = [away("dev-a", "Laptop")];
    App.devices = devices;

    const contexts = await connectEveryDevice();

    expect(contexts.map((context) => context.deviceId)).toEqual(["dev-a"]);
    expect(liveIds()).toEqual(["dev-a"]);
    expect(openedFor("dev-a")).toHaveLength(1);
  });

  it("guesses at a machine the account calls offline once, not on every re-read", async () => {
    devices = [away("dev-a", "Laptop")];
    App.devices = devices;
    unreachable.add("dev-a");

    await openDeviceSessions().settled;
    const guessed = openedFor("dev-a").length;
    await openDeviceSessions().settled; // the waiting screen re-reads the same stale list

    expect(guessed).toBe(1);
    expect(openedFor("dev-a")).toHaveLength(1);
    expect(contextFor("dev-a").blocked).toBe("unreached");
  });

  // A machine already being dialled must not be dialled again at itself: one
  // connect in flight is one connect, whoever asks for it.
  it("does not open a second session at the machine it is already dialling", async () => {
    devices = [away("dev-a", "Laptop")];
    App.devices = devices;
    slowMs.set("dev-a", 20);

    const sessions = openDeviceSessions();
    const pressedRetry = connectDevice("dev-a"); // a reader, mid-handshake
    await vi.advanceTimersByTimeAsync(20);
    await sessions.settled;
    await pressedRetry;
    await flush();

    expect(openedFor("dev-a")).toHaveLength(1);
    expect(contextFor("dev-a").session).toBe(lastSession("dev-a"));
  });

  // Another machine is answering, so the stale one is nobody's guess to make:
  // the presence poll opens it when the account says it is back.
  it("leaves a machine the account calls offline alone while another one answers", async () => {
    devices = [online("dev-a", "Laptop"), away("dev-b", "Desktop")];
    App.devices = devices;
    await connectEveryDevice();

    await openDeviceSessions().settled;

    expect(openedFor("dev-b")).toHaveLength(0);
    expect(liveIds()).toEqual(["dev-a"]);
  });

  it("resolves the first success without waiting on the slowest device", async () => {
    slowMs.set("dev-b", 5000);

    const sessions = openDeviceSessions();
    const first = await sessions.first;

    expect(first.deviceId).toBe("dev-a");
    expect(contextFor("dev-b")).toBe(null); // still connecting: nothing waited for it

    await vi.advanceTimersByTimeAsync(5000);
    const contexts = await sessions.settled;
    expect(contexts.map((context) => context.deviceId)).toEqual(["dev-a", "dev-b"]);
  });

  // The creation device can land after another device has temporarily taken home.
  it("hands home to the picked device even when another one answers first", async () => {
    App.selectedDeviceId = "dev-b";
    slowMs.set("dev-b", 20);

    const sessions = openDeviceSessions();
    await sessions.first; // the quicker device landed, and it is not the picked one
    expect(homeContext()).toBe(null); // nothing is home until the device the pick names answers

    await vi.advanceTimersByTimeAsync(20);
    await sessions.settled;
    await flush();

    expect(homeContext()).toBe(contextFor("dev-b"));
    expect(homeContext().session).toBe(lastSession("dev-b"));
    expect(App.selectedDeviceId).toBe("dev-b"); // the pick itself is untouched
    expect(liveIds()).toEqual(["dev-a", "dev-b"]); // and nothing was closed
  });

  // The picker is not the only way home moves: the picked device landing after
  // another answered first moves it too. The terminals ride the home device's
  // channel, so whichever way home moved they have to be sent looking again.
  it("moves the terminals with home, however home moved", async () => {
    App.selectedDeviceId = "dev-b";
    slowMs.set("dev-b", 20);
    const sessions = openDeviceSessions();
    await sessions.first; // the quicker device landed, and it is not the picked one
    terminals.followTerminalDevice.mockClear();

    await vi.advanceTimersByTimeAsync(20);
    await sessions.settled;
    await flush();

    expect(homeContext()?.session).toBe(lastSession("dev-b"));
    expect(terminals.followTerminalDevice).toHaveBeenCalled();
  });

  // When the preferred device goes away, home-facing surfaces follow a device
  // that can still answer.
  it("home falls back to the first online device when the picked one goes away", async () => {
    App.selectedDeviceId = "dev-b";
    await connectEveryDevice();
    expect(homeContext()?.session).toBe(lastSession("dev-b"));
    terminals.followTerminalDevice.mockClear();

    devices = [online("dev-a", "Laptop"), away("dev-b", "Desktop")];
    App.devices = devices;
    deviceWentAway("dev-b");
    await flush();

    expect(homeContext()).toBe(contextFor("dev-a"));
    expect(homeContext().offline).toBe(false); // the device home moved to is answering
    // Away is not blocked: nothing here failed to reach it, its bridge has gone.
    expect(contextFor("dev-b").blocked).toBe(null);
    expect(terminals.followTerminalDevice).toHaveBeenCalled();
  });

  it("moves home and the terminals to a device already open, and closes nothing", async () => {
    await connectEveryDevice();
    const stayed = lastSession("dev-a");
    const home = lastSession("dev-b");

    rememberSelectedDevice("dev-b");
    syncHome();

    expect(App.selectedDeviceId).toBe("dev-b");
    expect(homeContext()).toBe(contextFor("dev-b"));
    expect(homeContext().session).toBe(home);
    expect(terminals.followTerminalDevice).toHaveBeenCalled();
    expect(captures.flush).toHaveBeenCalled(); // the new home takes what nobody could send
    expect(stayed.close).not.toHaveBeenCalled();
    expect(contextFor("dev-a").session).toBe(stayed);
    expect(liveIds()).toEqual(["dev-a", "dev-b"]);
  });

  // Changing the creation device leaves an open connection menu usable.
  it("leaves the connection menu open when home moves", async () => {
    await connectEveryDevice();
    mountConnectionStatus();
    document.querySelector(".connection-status").click();
    await vi.waitFor(() => expect(document.querySelector(".connection-menu").hidden).toBe(false));

    chooseCreationDevice("dev-b");
    await flush();

    expect(document.querySelector(".connection-menu").hidden).toBe(false);
  });

  it("remembers the creation device the account picked, and follows it", async () => {
    await connectEveryDevice();
    captures.flush.mockClear();

    chooseCreationDevice("dev-b");

    expect(App.selectedDeviceId).toBe("dev-b");
    expect(localStorage.getItem("build.selectedDeviceId")).toBe("dev-b");
    expect(homeContext().deviceId).toBe("dev-b");
    expect(captures.flush).toHaveBeenCalledTimes(1);
    expect(liveIds()).toEqual(["dev-a", "dev-b"]);
  });

  // Home is what every surface about "here" is about: the composer's
  // destinations, the toolbar's projects, the capture decision page, the agent
  // rail. Each reads the home device's slice out of a snapshot as it arrives
  // and keeps it, so a home move that delivers nothing leaves them all on the
  // device the user just moved away from.
  it("delivers a snapshot when home moves, so the surfaces about here follow", async () => {
    await connectEveryDevice();
    await paintFeed();
    let here = null;
    const stop = subscribeFeed((snapshot) => (here = deviceFeedView(snapshot)));
    expect(here.items.map((item) => item.deviceId)).toEqual(["dev-a"]);

    rememberSelectedDevice("dev-b");
    syncHome();

    expect(here.items.map((item) => item.deviceId)).toEqual(["dev-b"]);
    stop();
  });

  it("offers the new home device's projects the moment home moves", async () => {
    await connectEveryDevice();
    initCompose();
    await paintFeed();
    await projectsOffered(["dev-a repo · Laptop"]);

    rememberSelectedDevice("dev-b");
    syncHome();

    await projectsOffered(["dev-b repo · Desktop"]);
  });

  // The picked device coming back opens a session, and the landing already
  // names it home. Taking it in hand a second time on the way out re-points
  // it, delivers a second identical snapshot and offers the capture queue twice.
  it("takes a newly opened home device in hand once, not twice", async () => {
    devices = [online("dev-a", "Laptop"), away("dev-b", "Desktop")];
    App.devices = devices;
    await connectEveryDevice();
    captures.flush.mockClear();
    rememberSelectedDevice("dev-b"); // creation is to go to the device that is away

    devices = [online("dev-a", "Laptop"), online("dev-b", "Desktop")];
    App.devices = devices;
    await openDeviceSessions().settled;
    await flush();

    expect(homeContext()?.session).toBe(lastSession("dev-b"));
    expect(captures.flush).toHaveBeenCalledTimes(1);
  });

  it("keeps retrying an online machine without waiting for another presence transition", async () => {
    unlinkable.add("dev-a");
    unlinkable.add("dev-b");
    await connectEveryDevice();
    expect(held()).toBe(false);
    expect(contextFor("dev-a").blocked).toBe("timeout");
    account.fetchDevices.mockClear();

    unlinkable.clear();
    await reachNextRecoveryAttempt();

    expect(held()).toBe(false);
    expect(openedFor("dev-a").length).toBeGreaterThan(1);
    expect(liveIds()).toEqual(["dev-a", "dev-b"]);
    expect(account.fetchDevices).not.toHaveBeenCalled();
  });

  // Presence is the api's while the app is open (rule 6), and the app being
  // open is what the gate says: it starts the poll when it hands the page back
  // and stops it when it takes the page again.
  it("follows the account's presence on the app's own cadence while the app is open", async () => {
    await connectEveryDevice();
    account.fetchDevices.mockClear();

    // Not the gate's three seconds: a page that is standing on a machine reads
    // the account far less often than one that is waiting for one.
    await vi.advanceTimersByTimeAsync(3000);
    expect(account.fetchDevices).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(12000);
    expect(account.fetchDevices).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(15000);
    expect(account.fetchDevices).toHaveBeenCalledTimes(2);
  });

  // The whole of the late join, end to end: the account says a machine that was
  // down is up, and the poll opens it.
  it("takes up a machine the account has started calling online again", async () => {
    devices = [online("dev-a", "Laptop"), away("dev-b", "Desktop")];
    App.devices = devices;
    await connectEveryDevice();
    expect(liveIds()).toEqual(["dev-a"]);

    devices = [online("dev-a", "Laptop"), online("dev-b", "Desktop")];
    await vi.advanceTimersByTimeAsync(15000);
    await flush();

    expect(liveIds()).toEqual(["dev-a", "dev-b"]);
  });

  it("keeps a working WebRTC path through stale offline presence and retires it on removal", async () => {
    await connectEveryDevice();
    const session = lastSession("dev-b");

    devices = [online("dev-a", "Laptop"), away("dev-b", "Desktop")];
    await vi.advanceTimersByTimeAsync(15000);
    await flush();

    expect(liveIds()).toEqual(["dev-a", "dev-b"]);
    expect(contextFor("dev-b").session).toBe(session);
    expect(session.close).not.toHaveBeenCalled();

    devices = [online("dev-a", "Laptop")];
    await vi.advanceTimersByTimeAsync(15000);
    await flush();
    expect(liveIds()).toEqual(["dev-a"]);
    expect(contextFor("dev-b")).toBeNull();
    expect(session.close).toHaveBeenCalledOnce();
    expect(held()).toBe(false);
  });

  it("pauses only the calls of the device that went offline", async () => {
    await connectEveryDevice();
    const lost = openedFor("dev-a").at(-1);
    const kept = openedFor("dev-b").at(-1);

    unlinkable.add("dev-a");
    await loseTheLink("dev-a");

    expect(lost.isPaused()).toBe(true);
    expect(kept.isPaused()).toBe(false);
    expect(contextFor("dev-b").offline).toBe(false);
  });

  // What was waiting on a wire that is not coming is refused in the words the
  // surfaces over that machine show, rather than held for a channel that will
  // never carry (rule 3).
  it("refuses what the blocked device was holding, in its own words", async () => {
    await connectEveryDevice();
    const session = lastSession("dev-a");

    await loseTheLink("dev-a");

    expect(session.fail).toHaveBeenCalledTimes(1);
    expect(session.fail.mock.calls[0][0].message).toBe("Device not reachable");
    expect(session.close).toHaveBeenCalled();
  });

  // The api derives presence from a heartbeat, so a machine whose bridge has
  // just come back is listed offline for up to a minute and a half — over the
  // whole of a Retry's handshake. Standing that machine down mid-dial closes
  // the very rendezvous the dial is negotiating over, and the machine that was
  // about to answer is re-blocked with a reason that was never true.
  it("leaves a machine with a connect in flight alone when the account calls it offline", async () => {
    await connectEveryDevice();
    unlinkable.add("dev-b");
    await loseTheLink("dev-b");
    expect(contextFor("dev-b").blocked).toBe("timeout");

    unlinkable.delete("dev-b");
    slowMs.set("dev-b", 20);
    const retry = connectDevice("dev-b");
    await flush();
    rendezvousFor.get("dev-b").close.mockClear();

    devices = [online("dev-a", "Laptop"), away("dev-b", "Desktop")];
    App.devices = devices;
    deviceWentAway("dev-b");

    expect(rendezvousFor.get("dev-b").close).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(20);
    await retry;
    await flush();

    expect(liveIds()).toEqual(["dev-a", "dev-b"]);
  });

  // The churn the maintainer watched all day: the terminals' liveness probe
  // timed out behind a loaded bridge, closed the channel it had judged, and
  // this layer read that as the machine going — re-minting session, link and
  // rendezvous every few seconds. A terminal stream is one stream on the path,
  // and the path is the app channel's to report.
  it("keeps the device connected when the terminal channel goes alone", async () => {
    await connectEveryDevice();
    const link = linksFor.get("dev-a");

    const session = lastSession("dev-a");

    link.term.drop();
    await flush();

    expect(liveIds()).toContain("dev-a");
    expect(contextFor("dev-a").offline).toBe(false);
    expect(lastSession("dev-a"), "the app session is the one it always was").toBe(session);
    expect(session.close, "nothing was re-minted").not.toHaveBeenCalled();
    expect(link.close, "the peer is left carrying").not.toHaveBeenCalled();
  });

  // And the judgement that IS about the path still costs the connection.
  // #60: the terminals ride one channel and judge one channel. This used to
  // escalate straight to losing the device, and a phone's healthy direct session
  // was closed at 49 s because the terminal probe timed out while the app channel
  // was carrying fine. The verdict is now the app session's own probe.
  it("keeps the device when the terminal channel says nothing was carrying but the app path answers", async () => {
    await connectEveryDevice();
    const link = linksFor.get("dev-a");
    const before = lastSession("dev-a");
    before.probePath = vi.fn(async () => "alive");

    link.term.drop("liveness-timeout");
    await flush();

    // The shells are re-established and the session is untouched: the terminals
    // were wrong about a channel they cannot see.
    expect(before.probePath).toHaveBeenCalledWith("term.liveness");
    expect(lastSession("dev-a")).toBe(before);
    expect(before.close).not.toHaveBeenCalled();
    expect(contextFor("dev-a").offline).toBe(false);
  });

  it("loses the device when the terminal channel says nothing was carrying and the app probe agrees", async () => {
    await connectEveryDevice();
    const link = linksFor.get("dev-a");
    const before = lastSession("dev-a");
    // The real probe severs the session itself on a dead verdict, which is what
    // ends the connection — and it logs the verdict on its way, which is what
    // makes this the only way a live session is closed from the client.
    before.probePath = vi.fn(async () => {
      // The real probe severs the session itself on a dead verdict; handing the
      // carrier back is how this fake reports that loss.
      before.peer(null);
      return "dead";
    });

    link.term.drop("liveness-timeout");
    await flush();

    expect(before.probePath).toHaveBeenCalledWith("term.liveness");
    expect(lastSession("dev-a")).not.toBe(before);
  });

  it("does not close a replacement rendezvous when the established link is lost mid-dial", async () => {
    await connectEveryDevice();
    const oldLink = linksFor.get("dev-a");
    slowMs.set("dev-a", 20);
    const replacement = connectDevice("dev-a");
    await flush();
    rendezvousFor.get("dev-a").close.mockClear();

    oldLink.app.drop();

    expect(rendezvousFor.get("dev-a").close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(20);
    await replacement;
    expect(contextFor("dev-a").offline).toBe(false);
  });

  it("does not land or re-block a pending dial after the context registry resets", async () => {
    slowMs.set("dev-a", 20);
    const pending = connectDevice("dev-a");
    const rejected = expect(pending).rejects.toThrow(/cancelled/);
    await flush();

    resetDeviceContexts();
    await vi.advanceTimersByTimeAsync(20);

    await rejected;
    expect(contextFor("dev-a")).toBe(null);
    expect(wire.openPeerLink).not.toHaveBeenCalled();
  });

  it("closes the provisional session before a late peer after reset", async () => {
    const events = [];
    let releasePeer;
    wire.openPeerLink.mockImplementation(() => new Promise((resolve) => { releasePeer = resolve; }));
    const pending = connectDevice("dev-a");
    const rejected = expect(pending).rejects.toThrow(/cancelled/);
    await flush();
    const session = lastSession("dev-a");
    session.close.mockImplementation(() => events.push("session"));
    const link = fakePeerLink("dev-a");
    link.close.mockImplementation(() => events.push("peer"));

    resetDeviceContexts();
    releasePeer(link);
    await rejected;

    expect(events).toEqual(["session", "peer"]);
  });

  it("marks a machine plainly away when its bridge is simply gone", async () => {
    await connectEveryDevice();
    const session = lastSession("dev-a");

    deviceWentAway("dev-a");
    await flush();

    expect(contextFor("dev-a").offline).toBe(true);
    expect(contextFor("dev-a").blocked).toBe(null);
    expect(session.fail.mock.calls[0][0].message).toBe("Device offline");
    expect(goOffline("dev-a")).toBe(undefined); // and losing it again is no news
  });

  it("ignores an old carrier callback while its replacement greeting is pending", async () => {
    await connectEveryDevice();
    const oldSession = lastSession("dev-a");
    await loseTheLink("dev-a");
    let releaseGreeting;
    greetings.set("dev-a", () => new Promise((resolve) => { releaseGreeting = resolve; }));

    const replacement = connectDevice("dev-a");
    await flush();
    const newSession = lastSession("dev-a");
    const hellosBefore = newSession.call.mock.calls.filter(([method]) => method === "session.hello").length;

    await oldSession.fireCarrier();

    expect(newSession.call.mock.calls.filter(([method]) => method === "session.hello")).toHaveLength(hellosBefore);
    releaseGreeting({ capabilities: {} });
    await replacement;
  });
});

// A page can stand on a machine's records before that machine has answered in
// this tab (core/surfaceContext.js). The account saying that machine is offline
// is news the strip over the page has to tell (core/deviceNotice.js), but it is
// not a dial: the machine is still one nothing here has asked, and a listing
// that may simply not have caught up is still worth the one guess.
describe("a machine a page stands on, which the account calls offline", () => {
  const recentlyAway = (id, name) => ({ ...away(id, name), last_seen_at: new Date(Date.now() - 120000).toISOString() });
  const readPresence = async () => {
    const devicesModule = await import("../src/devices.js");
    await devicesModule.readPresence();
    for (let turn = 0; turn < 12; turn += 1) await flush();
  };

  it("is still guessed at once, as a machine nothing here has asked", async () => {
    devices = [recentlyAway("dev-a", "Laptop")];
    App.devices = devices;
    knownDeviceContext("dev-a");

    await readPresence();

    expect(openedFor("dev-a")).toHaveLength(1);
    expect(liveIds()).toEqual(["dev-a"]);
  });

  it("is guessed at when the last machine answering leaves", async () => {
    devices = [online("dev-a", "Laptop"), recentlyAway("dev-b", "Desktop")];
    App.devices = devices;
    await connectEveryDevice();
    expect(liveIds()).toEqual(["dev-a"]);
    knownDeviceContext("dev-b");

    devices = [recentlyAway("dev-a", "Laptop"), recentlyAway("dev-b", "Desktop")];
    syncDeviceRecoveryPresence(devices);
    await loseTheLink("dev-a");
    await readPresence();

    expect(openedFor("dev-b")).toHaveLength(1);
    expect(liveIds()).toEqual(["dev-b"]);
  });
});

describe("explicit HTTP selection with independent relay presence", () => {
  const hostedOption = { id: "hosted", origin: "https://127.0.0.1:8443" };
  const hostedRoute = { ...hostedOption, kind: "http", source: "hosted", key: "hosted-7", wssOnly: true };
  const hostedOffer = (device) => connectionOptions(device, null, true, { id: "automatic" }).options.find((option) => option.id === "hosted");

  function onlyLaptop() {
    devices = [online("dev-a", "Laptop")];
    App.devices = devices;
  }

  it("can open the picker when the only available route requires a choice", async () => {
    onlyLaptop();
    clearMemoryCacheRecords();
    document.body.innerHTML = readFileSync("index.html", "utf8").match(/<body>([\s\S]*)<\/body>/)[1];
    App.gated = true;
    http.resolved.set("dev-a", { kind: "blocked", key: "blocked", reason: "choose_connection" });
    await boot();
    await vi.advanceTimersByTimeAsync(3_000);
    const picker = document.querySelector('#waitlist [data-transport-device="dev-a"]');
    expect(picker).not.toBeNull();
    picker.click();
    expect(document.querySelector("#wait-transport h3")).not.toBeNull();
    App.viewDispose?.();
    expect(http.open).not.toHaveBeenCalled();
    expect(wire.openSession).not.toHaveBeenCalled();
  });

  it("drops a live tunnel and never races or retries it after switching to encrypted only", async () => {
    onlyLaptop();
    devices[0].transport = { ...hostedOption, source: "hosted", rtc_allowed: false, assignment_revision: 7 };
    const previous = { ...fakeSession("dev-a"), transport: "http" };
    adoptDeviceConnection(previous);
    http.saveOption.mockImplementation(async (id, option) => http.choices.set(id, choiceForOption(option)));
    await expect(chooseDeviceTransport("dev-a", { option: { id: "automatic", encryptedOnly: true } })).rejects.toThrow(/end-to-end encrypted/);
    expect(previous.close).toHaveBeenCalledOnce();
    devices[0].transport.rtc_allowed = true;
    await connectDevice("dev-a");
    await vi.advanceTimersByTimeAsync(1000);
    expect(wire.openSession).toHaveBeenCalled();
    expect(http.open).not.toHaveBeenCalled();
  });

  it("retires the old lifetime and retries only the newly pinned option", async () => {
    onlyLaptop();
    const previous = (await connectDevice("dev-a")).session;
    http.saveOption.mockImplementation(async (deviceId) => http.resolved.set(deviceId, hostedRoute));
    http.open.mockRejectedValue(Object.assign(new Error("Address unavailable"), { code: "network" }));

    await expect(chooseDeviceTransport("dev-a", { option: hostedOption })).rejects.toThrow("Address unavailable");
    expect(http.saveOption).toHaveBeenCalledWith("dev-a", hostedOption, { removeAddress: false });
    expect(previous.close).toHaveBeenCalledOnce();
    await expect(mints.provided("dev-a")).rejects.toMatchObject({ code: "scope_ended" });
    await reachNextRecoveryAttempt();
    expect(http.open).toHaveBeenCalledTimes(2);
    expect(http.open.mock.calls.map(([, , { selection }]) => selection)).toEqual([hostedRoute, hostedRoute]);
    expect(wire.openSession).toHaveBeenCalledOnce();
  });

  it("keeps an unchanged connection when an unused address is removed", async () => {
    onlyLaptop();
    const context = await connectDevice("dev-a");
    const session = context.session;
    const option = { id: "automatic" };

    await expect(chooseDeviceTransport("dev-a", { option, removeAddress: true })).resolves.toBe(context);
    expect(http.saveOption).toHaveBeenCalledWith("dev-a", option, { removeAddress: true });
    expect(wire.openSession).toHaveBeenCalledOnce();
    expect(context.session).toBe(session);
    expect(session.close).not.toHaveBeenCalled();
  });

  it("keeps live WebRTC authoritative after a change notice leaves only encrypted Automatic", async () => {
    onlyLaptop();
    const session = (await connectDevice("dev-a")).session;
    const events = await import("../src/core/changeEvents.js");
    const dispatch = vi.spyOn(events, "dispatchChangeEvent").mockReturnValue(true);
    http.resolved.set("dev-a", { kind: "webrtc", key: "webrtc", automaticKey: "automatic-e2ee", storageUnavailable: true });
    http.onRemoteChoice("dev-a");
    syncDeviceRecoveryPresence(App.devices);
    await flush();
    expect(session.close).not.toHaveBeenCalled();
    expect(wire.openSession).toHaveBeenCalledOnce();
    openedFor("dev-a")[0].onPush({ type: "state", revision: 1 });
    expect(dispatch).toHaveBeenCalledWith({ type: "state", revision: 1 }, "dev-a");
    expect(http.open).not.toHaveBeenCalled();
  });

  it("cancels an old dial when another tab changes the choice before greeting", async () => {
    onlyLaptop();
    const events = await import("../src/core/changeEvents.js");
    const push = vi.spyOn(events, "dispatchChangeEvent");
    const hello = Promise.withResolvers();
    greetings.set("dev-a", () => hello.promise);
    const previous = connectDevice("dev-a").catch((error) => error);
    await flush();
    const oldSession = lastSession("dev-a");
    const oldLink = linksFor.get("dev-a");
    http.open.mockImplementation(async (deviceId) => adoptDeviceConnection({ ...fakeSession(deviceId), transport: "http" }).context);
    http.resolved.set("dev-a", hostedRoute);
    http.onRemoteChoice("dev-a");
    hello.resolve({});

    await flush();
    expect(http.open).toHaveBeenCalledOnce();
    expect(await previous).toMatchObject({ message: "connection attempt cancelled" });
    expect(oldSession.close).toHaveBeenCalledOnce();
    expect(oldLink.close).toHaveBeenCalledOnce();
    expect(contextFor("dev-a").session).toMatchObject({ transport: "http" });
    expect(oldSession.call.mock.calls.some(([method]) => method === "changes.subscribe")).toBe(false);
    openedFor("dev-a")[0].onPush({ type: "changes", items: [] });
    expect(push).not.toHaveBeenCalled();
  });

  it.each(["account", "pairing"])("does not dial an address after the %s changes during the save", async (change) => {
    onlyLaptop();
    const persisted = Promise.withResolvers();
    http.saveOption.mockReturnValue(persisted.promise);
    const pending = chooseDeviceTransport("dev-a", { option: hostedOption }).catch((error) => error);
    await flush();
    if (change === "account") {
      resetApplication();
      onlyLaptop();
    } else App.devices = [{ ...devices[0], transport_public_key_b64: "new-pairing" }];
    persisted.resolve();

    expect(await pending).toMatchObject({ code: "scope_ended" });
    expect(wire.openSession).not.toHaveBeenCalled();
    expect(http.open).not.toHaveBeenCalled();
  });

  it("releases the saved HTTPS slot when the account retires the device", async () => {
    http.selected.add("dev-a");
    retireDevice("dev-a");
    await flush();
    expect(http.selected.has("dev-a")).toBe(false);
  });

  function serveSavedHttpIdentity() {
    const origin = "https://127.0.0.1:8443";
    const issuer = "https://127.0.0.1:9443";
    const credentials = issuer + "/api/devices/dev-a/http-credentials";
    const identity = { origin, deviceId: "dev-a", endpointEpoch: "endpoint", familyId: "family" };
    const renew = vi.fn(() => new Response(JSON.stringify({
      origin, issuer, account_id: "account", device_id: identity.deviceId,
      endpoint_epoch: identity.endpointEpoch, family_id: identity.familyId,
      expires_at: Math.floor(Date.now() / 1000) + 300, access_token: "fixture-bearer", scope: "bridge:read bridge:write",
    }), { status: 201 }));
    const patch = vi.fn(() => new Response(JSON.stringify({ error: "Missing session", error_code: "not_found" }), { status: 404 }));
    const resource = vi.fn(() => new Response(JSON.stringify({ error: "Invalid credential", error_code: "invalid_credential" }), { status: 401 }));
    const fetchImpl = vi.fn(async (url, { method, body }) => {
      if (url === credentials) return renew(JSON.parse(body));
      if (url === origin + "/v1/sessions" && method === "POST") {
        return new Response(JSON.stringify({
          session_id: "opening-" + renew.mock.calls.length, opening_generation: "generation",
          grant_expires_at: new Date(Date.now() + 30000).toISOString(),
        }));
      }
      if (url.startsWith(origin + "/v1/sessions/") && method === "PATCH") return patch();
      if (url.startsWith(origin + "/v1/sessions/") && method === "DELETE") return new Response(null, { status: 204 });
      if (url === origin + "/v1/tasks/t" && method === "GET") return resource();
      throw new Error("Unhandled loopback fixture route");
    });
    const discovery = createBridgeDiscovery({ issuer, accountId: "account", fetchImpl });
    http.selected.add(identity.deviceId);
    syncDeviceRecoveryPresence(App.devices);
    http.open.mockImplementation(async (deviceId, _attempt, { onLost }) => {
      const grant = await discovery.resume(identity);
      const endpoint = createBrowserHttpEndpoint({ grant, fetchImpl });
      const opening = await endpoint.open("range");
      const session = {
        ...fakeSession(deviceId), transport: "http", close: endpoint.close, sessionId: opening.session_id,
        readResource: () => endpoint.request(opening, { method: "GET", path: "/v1/tasks/t" }, {}),
      };
      const { context, lifetime } = adoptDeviceConnection(session, null);
      endpoint.onLost((error) => onLost(lifetime, error));
      return context;
    });
    return { renew, patch };
  }

  function serveHttpStream({ firstLifetime = 300, greetingMs = 0 } = {}) {
    const issuer = "https://127.0.0.1:9443";
    const origin = "https://127.0.0.1:8443";
    const identity = { origin, deviceId: "dev-a", endpointEpoch: "endpoint", familyId: "family" };
    const greeting = {
      api_version: "3.24.0", capabilities: ["bridge.epoch", "changes.subscriptions"],
      bridge_epoch: "epoch", journal_incarnation: "journal",
    };
    const streams = [];
    const openings = [];
    const streamSlots = new Set();
    const patches = [];
    const pings = [];
    const credentialReplies = [];
    let issuerStatus = 200;
    let rotationFailure;
    const overloaded = vi.fn();
    let cleanup = Promise.resolve();
    let title = "Before background";
    let unavailable = false;
    let stall;
    const json = (value) => Response.json(value);
    const fetchImpl = vi.fn(async (url, { method, headers, signal }) => {
      const { pathname: path, origin: target } = new URL(url);
      if (target === issuer && path === "/api/devices/dev-a/http-credentials") {
        credentialReplies.push(issuerStatus);
        if (issuerStatus === "offline") throw new TypeError("Cannot reach the issuer");
        if (issuerStatus !== 200) return new Response(null, { status: issuerStatus });
        const first = credentialReplies.length === 1;
        return json({
          origin, issuer, account_id: "account", device_id: "dev-a", endpoint_epoch: "endpoint", family_id: "family",
          expires_at: Math.floor(Date.now() / 1000) + (first ? firstLifetime : 300),
          access_token: first ? "fixture-bearer" : "rotated-bearer", scope: "bridge:read bridge:write",
        });
      }
      if (target !== origin) throw new Error("Unexpected fixture origin");
      if (method === "DELETE") {
        await cleanup;
        streamSlots.delete(headers["X-Build-Session"] ?? path.split("/").at(-1));
        return new Response(null, { status: 204 });
      }
      if (method === stall?.method && path === stall.path && !stall.signal) {
        stall.signal = signal;
        return new Promise(() => {});
      }
      const grant_expires_at = new Date(Date.now() + 30000).toISOString();
      if (method === "POST" && path === "/v1/sessions") {
        if (unavailable) throw new TypeError("Loopback connection dropped");
        const id = `opening-${openings.length + 1}`;
        openings.push(id);
        return json({ session_id: id, opening_generation: id, greeting, grant_expires_at, transport: manifest.transport });
      }
      const id = headers["X-Build-Session"];
      if (method === "PATCH" && path.startsWith("/v1/sessions/")) {
        patches.push(headers.Authorization);
        if (rotationFailure && headers.Authorization === "Bearer rotated-bearer") {
          return Response.json({ error: rotationFailure, error_code: rotationFailure }, { status: 503 });
        }
        const session = path.split("/").at(-1);
        return json({ session_id: session, opening_generation: session, grant_expires_at });
      }
      const binding = `stream-${id}`;
      if (path === "/v1/subscriptions") {
        return json({ subscription_id: binding, opening_generation: id, events_path: `/v1/subscriptions/${binding}/events` });
      }
      if (path.endsWith("/events")) {
        if (streamSlots.size >= 8) {
          overloaded();
          return new Response(null, { status: 429 });
        }
        streamSlots.add(id);
        const data = { subscription_id: binding, opening_generation: id, bridge_epoch: "epoch", durable: false, recovery: "current_state_refresh" };
        const stream = new ReadableStream({ start: (controller) => {
          streams.push({ signal, send: (text) => controller.enqueue(new TextEncoder().encode(text)) });
          streams.at(-1).send(`event: hello\ndata: ${JSON.stringify(data)}\n\n`);
        } });
        return new Response(stream, { headers: { "content-type": "text/event-stream" } });
      }
      if (path === "/v1/health") pings.push(headers.Authorization);
      if (path === "/v1/session-greetings" && greetingMs) {
        expect(headers.Authorization).toBe("Bearer fixture-bearer");
        await new Promise(resolve => setTimeout(resolve, greetingMs));
      }
      const result = path === "/v1/session-greetings" ? greeting
        : path === "/v1/board" ? { items: [{ id: "dev-a-row", title }] } : {};
      return json({ ok: true, result, bridge_epoch: "epoch" });
    });
    configureHttpManifest(manifest);
    http.selected.add(identity.deviceId);
    syncDeviceRecoveryPresence(App.devices);
    http.endpoint.mockImplementation(async (_deviceId, isCurrent) => {
      const discovery = createBridgeDiscovery({ issuer, accountId: "account", fetchImpl, isCurrent });
      return createBrowserHttpEndpoint({ grant: await discovery.resume(identity), fetchImpl, isCurrent });
    });
    http.open.mockImplementation(openHttpDeviceConnection);
    return {
      streams, openings, streamSlots, overloaded, rename: (next) => { title = next; },
      credentialReplies, patches, pings, issuerRepliesWith: (status) => { issuerStatus = status; },
      refuseRotation: (code) => { rotationFailure = code; },
      offline: () => { unavailable = true; },
      holdCleanupUntil: (release) => { cleanup = release; },
      stallNext: (method, path) => (stall = { method, path }),
    };
  }

  const setVisibility = (state) => {
    vi.spyOn(document, "visibilityState", "get").mockReturnValue(state);
    document.dispatchEvent(new Event("visibilitychange"));
  };

  afterEach(() => vi.restoreAllMocks());

  async function carryStream(fixture, seconds) {
    for (let left = seconds; left > 0; left -= 10) {
      await vi.advanceTimersByTimeAsync(Math.min(10, left) * 1000);
      expect(fixture.streams[0].signal.aborted).toBe(false);
      fixture.streams[0].send(": keepalive\n\n");
    }
  }

  it.each([["hosted", 44], ["direct", 44], ["hosted", 344], ["direct", 344]])(
    "keeps %s HTTPS and a WebRTC peer usable through a %s-second issuer restart", async (source, seconds) => {
      vi.spyOn(Math, "random").mockReturnValue(0.5);
      const fixture = serveHttpStream({ firstLifetime: 75 });
      http.resolved.set("dev-a", { ...hostedRoute, source, key: source });
      const { readPresence } = await import("../src/devices.js");
      await connectEveryDevice();
      mountConnectionStatus();
      const httpSession = contextFor("dev-a").session;
      const rtcSession = contextFor("dev-b").session;
      expect(httpSession.transportSource).toBe(source);
      unreachable.add("dev-b"); // No new rendezvous is available.
      account.fetchDevices.mockRejectedValue(new Error("issuer unavailable"));
      for (const [status, duration] of [[503, 30], [404, seconds - 30], [200, 20]]) {
        fixture.issuerRepliesWith(status);
        // After a long restart the listing can predate the next heartbeat.
        if (status === 200) account.fetchDevices.mockResolvedValue([away("dev-a", "Laptop"), away("dev-b", "Desktop")]);
        await readPresence();
        await carryStream(fixture, duration);
        expect(deviceRecoverySnapshot()).toEqual([]);
        expect(document.querySelector(".connection-status").getAttribute("aria-label")).toBe("Connected to 2 devices");
        expect(contextFor("dev-a").session).toBe(httpSession);
        expect(contextFor("dev-b").session).toBe(rtcSession);
        await expect(httpSession.call("ping")).resolves.toEqual({});
        expect(fixture.pings.at(-1)).toBe(status === 200 ? "Bearer rotated-bearer" : "Bearer fixture-bearer");
        await expect(rtcSession.call("ping")).resolves.toEqual({ deviceId: "dev-b" });
      }
      expect(fixture.credentialReplies).toEqual(expect.arrayContaining([503, 404]));
      expect(fixture.credentialReplies.at(-1)).toBe(200);
      expect(fixture.patches.slice(0, -1).every((auth) => auth === "Bearer fixture-bearer")).toBe(true);
      expect(fixture.patches.at(-1)).toBe("Bearer rotated-bearer");
      expect(fixture.openings).toEqual(["opening-1"]);
      expect(wire.openSession).toHaveBeenCalledOnce();
    },
  );

  it("retains the verified credential when the issuer disappears between rotation and PATCH", async () => {
    const fixture = serveHttpStream({ firstLifetime: 75 });
    const { session } = await connectDevice("dev-a");
    fixture.refuseRotation("unavailable");
    await carryStream(fixture, 21);
    expect(fixture.patches).toEqual(["Bearer rotated-bearer", "Bearer fixture-bearer"]);
    await expect(session.call("ping")).resolves.toEqual({});
    expect(fixture.pings.at(-1)).toBe("Bearer fixture-bearer");
    fixture.refuseRotation(null);
    await carryStream(fixture, 20);
    expect(fixture.patches.at(-1)).toBe("Bearer rotated-bearer");
    expect(fixture.openings).toEqual(["opening-1"]);
  });

  it.each([401, 403])("ends the opening immediately when credential rotation is refused with %s", async (status) => {
    const fixture = serveHttpStream({ firstLifetime: 75 });
    await connectDevice("dev-a");
    fixture.issuerRepliesWith(status);
    await vi.advanceTimersByTimeAsync(15_000);
    fixture.streams[0].send(": keepalive\n\n");
    await vi.advanceTimersByTimeAsync(5_100);
    expect(fixture.streams[0].signal.aborted).toBe(true);
    expect(fixture.patches).toEqual([]);
  });

  it("ends a previously verified opening on the first issuer refusal after bearer expiry", async () => {
    const fixture = serveHttpStream({ firstLifetime: 35 });
    await connectDevice("dev-a");
    fixture.issuerRepliesWith("offline");
    await carryStream(fixture, 45);
    fixture.issuerRepliesWith(401);
    await vi.advanceTimersByTimeAsync(16_000);
    expect(fixture.streams[0].signal.aborted).toBe(true);
    expect(fixture.openings).toEqual(["opening-1"]);
  });

  it("prefers an authenticated tunnel ready at 800 ms over WebRTC ready at 370 ms", async () => {
    const id = "dev-a";
    const fixture = serveHttpStream({ greetingMs: 800 });
    const tunnel = { key: "tunnel", kind: "http", source: "hosted", wssOnly: true };
    const rtc = { kind: "webrtc", key: "webrtc" };
    slowMs.set(id, 270);
    http.resolved.set(id, automaticPlan([tunnel], rtc, rtc));
    const pending = connectDevice(id);
    await vi.advanceTimersByTimeAsync(99);
    expect(fixture.openings).toHaveLength(1);
    expect(wire.openSession).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(271);
    const fallback = lastSession(id);
    expect(fallback.call.mock.calls.some(([method]) => method === "session.hello")).toBe(true);
    expect(contextFor(id)?.session).toBeFalsy();
    await vi.advanceTimersByTimeAsync(429);
    expect(contextFor(id)?.session).toBeFalsy();
    await vi.advanceTimersByTimeAsync(1);
    expect((await pending).session.transportSource).toBe("hosted");
    expect(fallback.closed).toBe(true);
    expect(fixture.streams[0].signal.aborted).toBe(false);
  });

  it.each(["refused", "stalled", "lost"])("keeps WebRTC when Automatic HTTPS is %s on a known device", async (failure) => {
    const id = "dev-a";
    const fixture = serveHttpStream();
    const direct = { key: "home", kind: "http", source: "direct", wssOnly: true };
    http.resolved.set(id, automaticPlan([direct], { kind: "webrtc", key: "webrtc" }));
    knownDeviceContext(id);
    // Match the real session's pause check before the provisional greeting.
    greetings.set(id, () => {
      const { isPaused } = openedFor(id).at(-1);
      if (isPaused("session.hello")) throw new Error("device offline");
      expect(isPaused("board.list")).toBe(true);
      return {};
    });
    if (failure === "lost") {
      await connectDevice(id);
      expect(contextFor(id).session.transport).toBe("http");
      fixture.offline();
      goOffline(id);
    } else {
      if (failure === "stalled") fixture.stallNext("POST", "/v1/sessions");
      else fixture.offline();
      void connectDevice(id).catch(() => {});
    }
    await vi.advanceTimersByTimeAsync(250);
    const rtc = lastSession(id);
    expect(rtc).toBeDefined();
    expect(rtc.closed).toBe(false);
    expect(contextFor(id).session).toBe(rtc);
    expect(canAnswer(contextFor(id))).toBe(true);
    await vi.advanceTimersByTimeAsync(6000);
    expect(contextFor(id).session).toBe(rtc);
    expect(wire.openPeerLink).toHaveBeenCalledOnce();
    expect(http.open.mock.calls.every(([, , options]) => options.selection.source === "direct")).toBe(true);
  });

  it.each(["none", "stalled", "reachable"])("measures usable first and repeat sessions with %s home", async (home) => {
    // Set BUILD_ROUTE_TIMINGS=1 to measure the same fixture on the wall clock.
    const measure = process.env.BUILD_ROUTE_TIMINGS === "1";
    if (measure) vi.useRealTimers();
    const direct = { key: "home", kind: "http", source: "direct", wssOnly: true };
    const rtc = { key: "webrtc", kind: "webrtc" };
    const id = "dev-a";
    if (home !== "none") {
      const fixture = serveHttpStream();
      if (home === "stalled") fixture.stallNext("POST", "/v1/sessions");
    }
    slowMs.set(id, 35);
    http.resolved.set(id, automaticPlan(home === "none" ? [] : [direct], rtc));
    const times = [];
    for (let n = 0; n < 2; n++) {
      const start = performance.now();
      const connecting = connectDevice(id).then((context) => {
        times.push(Math.round((performance.now() - start) * 10) / 10);
        expect(canAnswer(context)).toBe(true);
        // Only the first POST stalls. The second dial retries Direct
        // before the earlier WebRTC fallback.
        expect(context.session.transport === "http").toBe(home === "reachable" || (home === "stalled" && n === 1));
      });
      if (!measure) await vi.advanceTimersByTimeAsync(200);
      await connecting;
    }
    if (measure) process.stdout.write(JSON.stringify({ home, times }) + "\n");
    else expect(times).toEqual({ none: [35, 35], stalled: [135, 0], reachable: [0, 0] }[home]);
    expect(http.open.mock.calls.length).toBe({ none: 0, stalled: 2, reachable: 2 }[home]);
    expect(wire.openPeerLink.mock.calls.length).toBe({ none: 2, stalled: 1, reachable: 0 }[home]);
    if (measure) vi.useFakeTimers();
  });

  it("replaces an SSE stream that went silent while hidden and catches the cache up on visibility", async () => {
    const fixture = serveHttpStream();
    setVisibility("visible");
    await connectDevice("dev-a");
    await paintFeed();
    expect(feed.items.map(({ title }) => title)).toContain("Before background");
    setVisibility("hidden");
    fixture.rename("Changed while hidden");
    // Wall time passes while the browser's timers and stream callbacks are frozen.
    vi.setSystemTime(Date.now() + 21000);
    window.dispatchEvent(new Event("online"));
    expect(fixture.openings).toEqual(["opening-1"]);
    expect(fixture.streams[0].signal.aborted).toBe(false);

    setVisibility("visible");
    window.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(1000);
    expect(fixture.streams[0].signal.aborted).toBe(true);
    expect(fixture.openings).toEqual(["opening-1", "opening-2"]);
    expect(feed.items.map(({ title }) => title)).toContain("Changed while hidden");
  });

  it.each([true, false])("uses only explicit RTC permission during hosted setup (%s)", async (permitted) => {
    devices = [{ ...online("dev-a", "Laptop"), transport: {
      source: "webrtc", rtc_allowed: permitted, origin: null, reason: "setup_pending", assignment_revision: null,
    } }];
    await (await import("../src/devices.js")).refreshDevices();
    const pending = connectDevice("dev-a");
    if (permitted) await pending;
    else await expect(pending).rejects.toMatchObject({ blockedReason: "http-setup" });
    expect(wire.openSession).toHaveBeenCalledTimes(permitted ? 1 : 0);
    expect(http.open).not.toHaveBeenCalled();
  });

  it("dials a committed hosted URL, keeps cached work during outage and never starts terminal RTC", async () => {
    const fixture = serveHttpStream();
    const terminalRtc = vi.fn();
    configureTerminalPeerLinks({ open: terminalRtc, isCurrent: (context) => contextFor(context.deviceId) === context });
    const transport = { source: "hosted", rtc_allowed: false, origin: "https://127.0.0.1:8443", reason: null, assignment_revision: 7 };
    devices = [{ ...online("dev-a", "Laptop"), transport }];
    http.choices.set("dev-a", choiceForOption(hostedOffer(devices[0])));
    const deviceStore = await import("../src/devices.js");
    await deviceStore.refreshDevices();
    expect((await readCached(DEVICES_ADDRESS)).value[0].transport).toEqual(transport);
    await connectDevice("dev-a");
    await paintFeed();
    const context = contextFor("dev-a");
    expect(context.session.terminalTransport).toBe("update_required");
    expect(terminalPeerLink(context)).toBeNull();
    await expect(terminalWebSocketOwner(context).open(new AbortController().signal)).rejects.toMatchObject({
      code: "terminal_update_required",
    });
    fixture.offline();
    goOffline("dev-a");
    await vi.advanceTimersByTimeAsync(3000);
    expect(http.open.mock.calls.length).toBeGreaterThan(1);
    expect(http.open.mock.calls.every(([, , options]) => options.selection.origin === transport.origin)).toBe(true);
    expect(wire.openSession).not.toHaveBeenCalled();
    expect(wire.openPeerLink).not.toHaveBeenCalled();
    expect(account.fetchIceServers).not.toHaveBeenCalled();
    expect(terminalRtc).not.toHaveBeenCalled();
    expect(feed.items.map(({ title }) => title)).toContain("Before background");
  });

  it("retires live HTTPS when a change read leaves only encrypted Automatic", async () => {
    const fixture = serveHttpStream();
    http.resolved.set("dev-a", { kind: "http", key: "tunnel", source: "hosted", wssOnly: true });
    await connectDevice("dev-a");
    http.resolved.set("dev-a", { kind: "webrtc", key: "webrtc", automaticKey: "automatic-e2ee", storageUnavailable: true });
    http.onRemoteChoice("dev-a");
    await flush();
    expect(fixture.streams[0].signal.aborted).toBe(true);
    expect(http.open).toHaveBeenCalledOnce();
    expect(wire.openSession).toHaveBeenCalledOnce();
  });

  it("closes a withdrawn tunnel even when its retry retained the WebRTC-only dial key", async () => {
    const fixture = serveHttpStream();
    const rtc = { key: "webrtc", kind: "webrtc" };
    const tunnel = { key: "tunnel", kind: "http", source: "hosted", wssOnly: true };
    const original = automaticPlan([], rtc);
    http.resolved.set("dev-a", { ...original, automaticRoutes: [tunnel, rtc] });
    await connectDevice("dev-a");
    expect(contextFor("dev-a").session.transportSource).toBe("hosted");
    http.resolved.set("dev-a", original);
    syncDeviceRecoveryPresence(App.devices);
    expect(fixture.streams[0].signal.aborted).toBe(true);
  });

  it("retires a live HTTPS opening and forgets in-flight authority when the committed address rotates", async () => {
    const fixture = serveHttpStream();
    const transport = { source: "hosted", rtc_allowed: false, origin: "https://127.0.0.1:8443", reason: null, assignment_revision: 7 };
    const deviceStore = await import("../src/devices.js");
    devices = [{ ...online("dev-a", "Laptop"), transport }];
    http.choices.set("dev-a", choiceForOption(hostedOffer(devices[0])));
    await deviceStore.refreshDevices();
    await connectDevice("dev-a");
    const session = contextFor("dev-a").session;
    const rotated = { ...transport, origin: "https://127.0.0.1:8444", assignment_revision: 8 };
    devices = [{ ...online("dev-a", "Laptop"), transport: rotated }];
    await deviceStore.refreshDevices();
    expect(fixture.streams[0].signal.aborted).toBe(true);
    await expect(session.rawCall("ping")).rejects.toMatchObject({ code: "scope_ended" });
    await expect(connectDevice("dev-a")).rejects.toMatchObject({ blockedReason: "http-setup" });
    expect(http.open).toHaveBeenCalledOnce();
    http.open.mockRejectedValueOnce(new Error("Rotated endpoint is offline"));
    http.saveOption.mockImplementation(async (deviceId, option) => http.choices.set(deviceId, choiceForOption(option)));
    await expect(chooseDeviceTransport("dev-a", { option: hostedOffer(devices[0]) })).rejects.toThrow("Rotated endpoint is offline");
    expect(http.open.mock.lastCall[2].selection.origin).toBe(rotated.origin);
    expect(wire.openSession).not.toHaveBeenCalled();
  });

  it("reconnects on a persisted pageshow without a visibility event", async () => {
    const { streams, openings } = serveHttpStream();
    setVisibility("visible");
    await connectDevice("dev-a");
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: false }));
    await flush();
    expect(openings).toEqual(["opening-1"]);

    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    await vi.advanceTimersByTimeAsync(1000);
    expect(streams[0].signal.aborted).toBe(true);
    expect(contextFor("dev-a").session.sessionId).toBe("opening-2");
  });

  it("reconnects on network return without a visibility event", async () => {
    const { openings } = serveHttpStream();
    setVisibility("visible");
    await connectDevice("dev-a");
    vi.setSystemTime(Date.now() + 21000);
    window.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(1000);
    expect(openings).toEqual(["opening-1", "opening-2"]);
  });

  it("keeps a recently active stream through repeated foreground and network events", async () => {
    const { streams, openings } = serveHttpStream();
    setVisibility("visible");
    await connectDevice("dev-a");
    for (let index = 0; index < 3; index += 1) {
      setVisibility("hidden");
      setVisibility("visible");
      window.dispatchEvent(new Event("online"));
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(openings).toEqual(["opening-1"]);
    expect(streams[0].signal.aborted).toBe(false);
  });

  it("waits only the remaining heartbeat window when foregrounding just before the deadline", async () => {
    const { streams, openings } = serveHttpStream();
    setVisibility("visible");
    await connectDevice("dev-a");
    setVisibility("hidden");
    vi.setSystemTime(Date.now() + 18000);
    setVisibility("visible");
    await vi.advanceTimersByTimeAsync(1000);
    expect(streams[0].signal.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(2000);
    expect(openings).toEqual(["opening-1", "opening-2"]);
  });

  it("releases the old slot before reopening and coalesces wake events during recovery", async () => {
    const { streams, openings, streamSlots, overloaded, holdCleanupUntil } = serveHttpStream();
    for (let index = 0; index < 7; index += 1) streamSlots.add(`other-tab-${index}`);
    setVisibility("visible");
    await connectDevice("dev-a");
    const cleanup = Promise.withResolvers();
    holdCleanupUntil(cleanup.promise);

    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    expect(streams[0].signal.aborted).toBe(true);
    setVisibility("hidden");
    setVisibility("visible");
    window.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(300);
    expect(openings).toEqual(["opening-1"]);
    expect(streamSlots.size).toBe(8);

    cleanup.resolve();
    await vi.advanceTimersByTimeAsync(1000);
    setVisibility("hidden");
    setVisibility("visible");
    await flush();
    expect(openings).toEqual(["opening-1", "opening-2"]);
    expect(streamSlots.has("opening-1")).toBe(false);
    expect(streamSlots.has("opening-2")).toBe(true);
    expect(overloaded).not.toHaveBeenCalled();
  });

  it("continues recovery when the old cleanup requests hang", async () => {
    const { streams, openings, holdCleanupUntil } = serveHttpStream();
    setVisibility("visible");
    await connectDevice("dev-a");
    holdCleanupUntil(new Promise(() => {}));
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    await vi.advanceTimersByTimeAsync(2000);
    expect(streams[0].signal.aborted).toBe(true);
    expect(openings).toEqual(["opening-1", "opening-2"]);
  });

  it.each([
    ["POST", "/v1/sessions"],
    ["POST", "/v1/subscriptions"],
    ["GET", "/v1/subscriptions/stream-opening-2/events"],
  ])("aborts a hung resume fetch for %s %s and lets recovery retry", async (method, path) => {
    const fixture = serveHttpStream();
    setVisibility("visible");
    await connectDevice("dev-a");
    const stalled = fixture.stallNext(method, path);

    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    await vi.advanceTimersByTimeAsync(100);
    setVisibility("hidden");
    setVisibility("visible");
    window.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(7900);
    expect(stalled.signal?.aborted).toBe(true);
    expect(http.open).toHaveBeenCalledTimes(3);
    expect(contextFor("dev-a")?.session?.sessionId).toBe(fixture.openings.at(-1));
    expect(fixture.streams).toHaveLength(2);
  });

  it("treats keepalive comments as activity but recovers from missing heartbeats without a wake event", async () => {
    const { streams, openings } = serveHttpStream();
    setVisibility("visible");
    await connectDevice("dev-a");
    await vi.advanceTimersByTimeAsync(15000);
    streams[0].send(": keepalive\n\n");
    await vi.advanceTimersByTimeAsync(19000);
    expect(openings).toEqual(["opening-1"]);

    await vi.advanceTimersByTimeAsync(2000);
    expect(openings).toEqual(["opening-1", "opening-2"]);
    expect(streams[0].signal.aborted).toBe(true);
  });

  it("resumes the saved identity when the tab wakes after the bearer expires", async () => {
    const { renew, patch } = serveSavedHttpIdentity();
    await connectDevice("dev-a");
    setVisibility("hidden");
    // Some browsers pause the monotonic clock during OS sleep. The suspended
    // callback sees an expired bearer before the monotonic opening timer fires.
    vi.setSystemTime(Date.now() + 6 * 60 * 1000);
    setVisibility("visible");
    await vi.advanceTimersByTimeAsync(21000);
    expect(patch).not.toHaveBeenCalled();
    expect(contextFor("dev-a").blocked).not.toBe("http-auth");
    expect(renew.mock.calls).toEqual([
      [{ family_id: "family", endpoint_epoch: "endpoint" }],
      [{ family_id: "family", endpoint_epoch: "endpoint" }],
    ]);
    expect(contextFor("dev-a").session.sessionId).toBe("opening-2");
  });

  it("resumes after an unchanged endpoint loses its old opening on restart", async () => {
    const { renew, patch } = serveSavedHttpIdentity();
    await connectDevice("dev-a");
    await vi.advanceTimersByTimeAsync(21000);
    expect(patch).toHaveBeenCalledOnce();
    expect(renew).toHaveBeenCalledTimes(2);
    expect(contextFor("dev-a").session.sessionId).toBe("opening-2");
    expect(contextFor("dev-a").blocked).toBeFalsy();
  });

  it("resumes when a lost opening returns 401 to a resource request", async () => {
    const { renew } = serveSavedHttpIdentity();
    const { session } = await connectDevice("dev-a");
    await expect(session.readResource()).rejects.toThrow();
    await flush();
    expect(contextFor("dev-a").blocked).not.toBe("http-auth");
    expect(renew).toHaveBeenCalledTimes(2);
    expect(contextFor("dev-a").session.sessionId).toBe("opening-2");
  });

  it("waits a minute after a rate-limited renewal of a live opening", async () => {
    const { renew } = serveSavedHttpIdentity();
    await connectDevice("dev-a");
    renew.mockImplementation(() => new Response(null, { status: 429 }));
    vi.setSystemTime(Date.now() + 250000);
    await vi.advanceTimersByTimeAsync(30000);
    expect(renew).toHaveBeenCalledTimes(2);
    await expect(connectDevice("dev-a")).rejects.toMatchObject({ code: "rate_limited" });
    expect(renew).toHaveBeenCalledTimes(2);
    await reachNextRecoveryAttempt();
    expect(renew).toHaveBeenCalledTimes(3);
  });

  it("retains retry after hosted refuses a saved family", async () => {
    const { renew } = serveSavedHttpIdentity();
    const { session } = await connectDevice("dev-a");
    renew.mockImplementation(() => new Response(null, { status: 401 }));
    await expect(session.readResource()).rejects.toThrow();
    expect(contextFor("dev-a").blocked).not.toBe("http-auth");
    await flush();
    expect(contextFor("dev-a").blocked).toBe("http-auth");
    expect(renew).toHaveBeenCalledTimes(2);
    await reachNextRecoveryAttempt();
    expect(renew.mock.calls).toEqual([
      [{ family_id: "family", endpoint_epoch: "endpoint" }],
      [{ family_id: "family", endpoint_epoch: "endpoint" }],
      [{ family_id: "family", endpoint_epoch: "endpoint" }],
    ]);
  });

  it("retires the HTTP lifetime before an explicit WebRTC choice", async () => {
    http.selected.add("dev-a");
    http.open.mockImplementation(async (deviceId) => {
      const session = fakeSession(deviceId); session.transport = "http";
      const { adoptDeviceSession } = await import("../src/core/deviceContexts.js");
      return adoptDeviceSession(session);
    });
    await connectDevice("dev-a");
    const previous = lastSession("dev-a");
    http.saveOption.mockImplementation(async (deviceId) => http.selected.delete(deviceId));
    await chooseDeviceTransport("dev-a", { option: { id: "webrtc" } });
    expect(previous.close).toHaveBeenCalledOnce();
    expect(http.selected.has("dev-a")).toBe(false);
    expect(openedFor("dev-a")).toHaveLength(1);
    expect(contextFor("dev-a").session).not.toBe(previous);
  });
  it("keeps healthy HTTP through relay flapping and shares one dial", async () => {
    http.selected.add("dev-a");
    devices = [longGone("dev-a", "Laptop")]; App.devices = devices;
    let finish;
    http.open.mockImplementation(async (deviceId) => {
      await new Promise((resolve) => { finish = resolve; });
      const session = fakeSession(deviceId); session.transport = "http";
      const { adoptDeviceSession } = await import("../src/core/deviceContexts.js");
      return adoptDeviceSession(session);
    });
    const first = connectDevice("dev-a");
    const joined = connectDevice("dev-a");
    expect(joined).toBe(first);
    await flush(); finish(); await first;
    const session = lastSession("dev-a");
    for (const status of ["offline", "online", "offline"]) {
      devices = [{ ...devices[0], status }]; App.devices = devices;
      syncDeviceRecoveryPresence(devices); deviceWentAway("dev-a");
      await openDeviceSessions().settled;
    }
    expect(http.open).toHaveBeenCalledOnce();
    expect(session.close).not.toHaveBeenCalled();
    expect(contextFor("dev-a").session).toBe(session);
    expect(wire.openSession).not.toHaveBeenCalled();
    retireDevice("dev-a");
    expect(session.close).toHaveBeenCalledOnce();
  });

  it("never falls back to WebRTC after HTTP authorization refusal", async () => {
    http.selected.add("dev-a");
    http.open.mockRejectedValue(Object.assign(Error("Authorization refused"), { code: "authentication", blockedReason: "http-auth" }));
    await expect(connectDevice("dev-a")).rejects.toThrow("Authorization refused");
    expect(wire.openSession).not.toHaveBeenCalled();
    expect(contextFor("dev-a").blocked).toBe("http-auth");
    await vi.advanceTimersByTimeAsync(30000);
    expect(http.open.mock.calls.length).toBeGreaterThan(1);
    expect(openedFor("dev-a")).toHaveLength(0);
  });
});
