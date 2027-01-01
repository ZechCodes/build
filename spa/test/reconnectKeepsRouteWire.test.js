// @vitest-environment jsdom
// #170: a reconnect leaves the mounted route in place.
//
// The page a reader is standing on was painted from the cache, and a session
// landing under it — the first one after a cold reload, or a new one after the
// machine went away and came back — is news about the wire, not about the
// page. So the route is not torn down and built again: the same nodes stay in
// #root, with the reader's focus in them, and nothing the view reads on its
// first mount is read again. It repaints only when a cache write announces.
//
// Three things still take the page and build it again, and each has its
// control here: an account change, the route's machine being retired, and the
// app-behind version gate.
//
// Nothing between the wire and the page is a stand-in: the real gate
// (views/gate.js), router and views (app.js), device registry and connection
// layer (connection.js), sync layer and cache over fake-indexeddb. What is
// stood in for is only what leaves this tab: the relay rendezvous, the E2EE
// session it mints and the direct connection it negotiates, and the account's
// REST list.

import { transportEpoch } from "./transportEpoch.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { announced, painted, passesSettled } from "./waits.js";

const bodyHtml = readFileSync(resolve("index.html"), "utf8").match(/<body>([\s\S]*)<\/body>/)[1];

const DEVICE = "dev-1";
const ROUTE_HASH = `#/device/${DEVICE}/project/proj-1/settings/workspaces`;

/** This case's side of the wire, made new for each case:
 *  - listed: what the account lists;
 *  - sessions: each session this tab was handed, newest last;
 *  - greeting: what the next session answers `session.hello` with;
 *  - landing: held open until the case lets a session land. */
let wire;

/** The account's REST list and the session it mints, as one case's app sees
 *  them. Mocked per case, after the reset, so each case's modules get their
 *  own: work an earlier case's app still had out (a presence read, a dial)
 *  answers from that case's wire, never this one's. */
function standInForTheWire(own) {
  vi.doMock("../src/api.js", async (importOriginal) => ({
    ...(await importOriginal()),
    fetchDevices: async () => own.listed,
    fetchGatewayToken: async () => "tok",
    fetchIceServers: async () => [],
  }));
  vi.doMock("../src/core/session.js", () => ({
    openSession: async ({ deviceId }) => {
      await own.landing;
      const session = bridgeSession(own, deviceId);
      own.sessions.push(session);
      return session;
    },
  }));
}

vi.mock("../src/core/rendezvous.js", () => ({
  createRelayRendezvous: ({ deviceId }) => {
    const rendezvous = {
      deviceId,
      opened: true,
      open: async () => {},
      mint: async () => ({ sessionId: `sess-${deviceId}`, sessionKeyB64: "key", deviceId }),
      signalCarrier: () => ({ onClose: () => {}, close: () => {} }),
      isOpen: () => rendezvous.opened,
      onClosed: () => () => {},
      close: () => {
        rendezvous.opened = false;
      },
    };
    return rendezvous;
  },
}));

vi.mock("../src/core/peerLink.js", () => ({
  openPeerLink: async () => ({
    app: { onClose: (close) => { wire.loseChannel = close; } },
    term: { onClose: () => {} },
    recovery: { snapshot: () => ({ epoch: 0, recovering: false }), subscribe: () => () => {} },
    onPathChanged: () => () => {},
    onRestored: () => () => {},
    transportPath: () => null,
    close: () => {},
  }),
}));

const cachedProject = { id: "proj-1", project_id: "proj-1", name: "Payments", deviceId: DEVICE, projectKey: `${DEVICE}/proj-1` };
const cachedWorkspace = {
  id: "ws-1",
  workspace_id: "ws-1",
  project_id: "proj-1",
  name: "Checkout",
  status: "ready",
  deviceId: DEVICE,
  projectKey: `${DEVICE}/proj-1`,
  workspaceKey: `${DEVICE}/ws-1`,
};

/** The machine's bridge, answering with what the cache already holds of it. */
function bridgeSession(own, deviceId) {
  const greeting = own.greeting;
  const answers = {
    "session.hello": () => greeting,
    "project.list": () => ({ projects: [{ project_id: "proj-1", name: "Payments" }] }),
    "workspace.list": () => ({ workspaces: [{ workspace_id: "ws-1", project_id: "proj-1", title: "Checkout", state: "ready" }] }),
    "board.list": () => ({ items: [] }),
  };
  // Riding a carrier is what greets the bridge (connection.js landSession).
  let carrierChanged = () => {};
  const session = {
    deviceId,
    bridgeEpoch: transportEpoch(),
    sessionId: `session-${deviceId}-${own.sessions.length + 1}`,
    call: vi.fn(async (method) => (answers[method] ? answers[method]() : {})),
    peer: (carrier) => (carrier ? carrierChanged() : undefined),
    fail: () => {},
    probePath: async () => "alive",
    installAdapter: (selection) => selection?.create?.(session.call) || null,
    adapter: () => null,
    onPush: () => () => {},
    onCarrier: (fn) => {
      carrierChanged = fn;
    },
    watchRecovery: () => {},
    reattachSignaling: async () => {},
    confirmCarried: async () => "carried",
    closed: false,
    close: () => {
      session.closed = true;
    },
  };
  return session;
}

const online = { id: DEVICE, name: "studio", status: "online", fingerprint: "dev-1-fingerprint", last_seen_at: new Date().toISOString() };
const offline = { ...online, status: "offline" };

let modules;

beforeEach(async () => {
  vi.resetModules();
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  globalThis.RTCPeerConnection = function RTCPeerConnectionStub() {};
  localStorage.clear();
  document.body.className = "";
  document.body.innerHTML = bodyHtml;
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1200 });
  history.replaceState(null, "", ROUTE_HASH);
  // Nothing lands until the case says so.
  wire = { listed: [online], sessions: [], greeting: { api_version: "3.24.0" }, landing: new Promise(() => {}) };
  standInForTheWire(wire);
  const app = await import("../src/app.js");
  modules = {
    app,
    App: app.App,
    cache: await import("../src/core/localCache.js"),
    connection: await import("../src/connection.js"),
    contexts: await import("../src/core/deviceContexts.js"),
    devices: await import("../src/devices.js"),
    gate: await import("../src/views/gate.js"),
    feed: await import("../src/core/taskFeed.js"),
    sync: await import("../src/core/cacheSync.js"),
    toolbar: await import("../src/core/toolbar.js"),
  };
});

afterEach(async () => {
  if (!modules) return;
  const { App, devices, feed, sync, connection, toolbar } = modules;
  clearInterval(App._watch);
  App._watch = null;
  devices.stopWatchingPresence();
  connection.stopWatchingForWake();
  await toolbar.stopToolbar();
  sync.stopCacheSync();
  feed.stopFeed();
  (await import("../src/core/inboxView.js")).unmountInboxList();
  App.viewDispose?.();
  App.viewDispose = null;
  // Pending cache reads must lose their mounted owners before jsdom removes
  // this case's document, including the kept project console and its rail.
  (await import("../src/core/shell.js")).stopShell();
  delete globalThis.RTCPeerConnection;
});

/** Everything the page paints from, as the last session left it on disk. */
async function warmCache() {
  const { writeCached, DEVICES_ADDRESS } = modules.cache;
  await writeCached(DEVICES_ADDRESS, [online]);
  await writeCached({ deviceId: DEVICE, entityId: "", kind: "feed" }, {
    items: [],
    plans: [],
    runs: [],
    externalWorktrees: [],
    pending: [],
    projects: [cachedProject],
    workspaces: [cachedWorkspace],
  });
  await writeCached({ deviceId: DEVICE, entityId: "", kind: "projects" }, [cachedProject]);
  await writeCached({ deviceId: DEVICE, entityId: "", kind: "workspaces" }, [cachedWorkspace]);
}

/** The page the route mounted, and the one control in it the reader is on. */
const mountedPage = () => document.querySelector(".project-workspaces");
const workspaceRow = () => document.querySelector('.project-workspaces [data-workspace="dev-1/ws-1"]');
const filterButton = () => document.querySelector('.project-workspaces [data-workspace-filter="all"]');

/** The page as the reader has it: painted, with their focus in it, and a watch
 *  on the view's teardown — which is what a remount runs first. */
function standOnPage() {
  const { App } = modules;
  const page = mountedPage();
  const focused = filterButton();
  focused.focus();
  const dispose = App.viewDispose;
  const teardown = vi.fn(() => dispose?.());
  App.viewDispose = teardown;
  return { page, focused, teardown };
}

/** A reload onto the route: the router reads the URL, the cache paints the
 *  page, and the session to the machine is still being dialled. */
async function reloadOntoRoute() {
  const { app, devices, gate } = modules;
  let land;
  wire.landing = new Promise((done) => {
    land = done;
  });
  await warmCache();
  app.initRouter();
  await (await import("../src/core/deviceFilter.js")).mountDeviceFilterCache();
  const booted = gate.boot();
  await painted(workspaceRow);
  expect(wire.sessions).toHaveLength(0);
  return { land, booted };
}

/** A reload that has finished coming up: the session has landed and the gate
 *  is listening for the account running out of machines. */
async function connectedOnRoute() {
  const { land, booted } = await reloadOntoRoute();
  land();
  await booted;
  await sessionReady();
}

/** Relay presence alone cannot break the route's working peer. Lose the
 *  actual app channel before the next online listing brings a new session. */
async function replaceSessionThroughPresence() {
  const { contexts, devices } = modules;
  const before = wire.sessions.length;
  wire.listed = [offline];
  await devices.readPresence();
  expect(contexts.contextFor(DEVICE).session).toBe(wire.sessions.at(-1));
  expect(wire.sessions.at(-1).closed).toBe(false);
  wire.loseChannel();
  await announced(contexts.onDeviceStateChanged, () => contexts.liveContexts().length === 0);
  wire.listed = [online];
  await devices.readPresence();
  await sessionReady();
  expect(wire.sessions).toHaveLength(before + 1);
}

async function sessionReady() {
  const { contexts, sync } = modules;
  await announced(contexts.onDeviceStateChanged, () => contexts.liveContexts().length === 1);
  await contexts.contextFor(DEVICE).greeted;
  await passesSettled(sync, DEVICE);
}

const replacementPainted = (previous) => painted((root) => {
  const mounted = root.querySelector(".project-workspaces");
  return mounted && mounted !== previous;
});

it("keeps the cache-painted route when the first session lands under it", async () => {
  const { land, booted } = await reloadOntoRoute();
  const { page, focused, teardown } = standOnPage();

  land();
  await booted;
  await sessionReady();

  expect(mountedPage()).toBe(page);
  expect(page.isConnected).toBe(true);
  expect(document.activeElement).toBe(focused);
  expect(teardown).not.toHaveBeenCalled();
  // Every mount installs its own teardown, and the first-mount reads come with
  // it: the one still installed is the one the reader's page was built with.
  expect(modules.App.viewDispose).toBe(teardown);
});

it("keeps the route when the machine goes away and a new session replaces the old one", async () => {
  await connectedOnRoute();
  const replaced = wire.sessions.at(-1);
  const { page, focused, teardown } = standOnPage();

  await replaceSessionThroughPresence();

  expect(replaced.closed).toBe(true);
  expect(modules.contexts.contextFor(DEVICE).session).toBe(wire.sessions.at(-1));
  expect(mountedPage()).toBe(page);
  expect(document.activeElement).toBe(focused);
  expect(teardown).not.toHaveBeenCalled();
  // Every mount installs its own teardown, and the first-mount reads come with
  // it: the one still installed is the one the reader's page was built with.
  expect(modules.App.viewDispose).toBe(teardown);
  expect(workspaceRow()).not.toBeNull();
});

// ---- the genuine remounts ---------------------------------------------------

it("builds the route again after an account change", async () => {
  await connectedOnRoute();
  const { page, teardown } = standOnPage();

  // The next account's arrival: everything of the last one goes, and the boot
  // that follows stands the reader on the route again.
  modules.app.resetApplication();
  await warmCache();
  await modules.gate.boot();
  await sessionReady();
  await replacementPainted(page);

  expect(mountedPage()).not.toBe(page);
  expect(mountedPage()).not.toBeNull();
  expect(teardown).toHaveBeenCalled();
});

it("builds the route again when its machine was retired and lands anew", async () => {
  await connectedOnRoute();
  const { page, teardown } = standOnPage();

  modules.connection.retireDevice(DEVICE);
  await modules.connection.openDeviceSessions().settled;
  await sessionReady();
  await replacementPainted(page);

  expect(mountedPage()).not.toBe(page);
  expect(mountedPage()).not.toBeNull();
  expect(teardown).toHaveBeenCalled();
});

it("builds the route again when the app-behind version gate lets the app back in", async () => {
  await connectedOnRoute();
  const { page, teardown } = standOnPage();

  // The machine's bridge was updated past this build: the next session greets
  // with a major nothing here speaks, and the gate takes the page.
  wire.greeting = { api_version: "4.0.0" };
  await modules.connection.connectDevice(DEVICE).catch(() => {});
  await painted(() => document.querySelector("#root h1")?.textContent.includes("This app is behind the bridge"));
  expect(teardown).toHaveBeenCalled();

  // This tab is updated to meet it (a greeting an adapter here claims), and
  // the reader gets their route back — built again, since the gate had #root.
  wire.greeting = { api_version: "3.24.0" };
  await modules.connection.connectDevice(DEVICE).catch(() => {});
  await replacementPainted(page);
  await painted(workspaceRow);

  expect(modules.App.gated).toBe(false);
  expect(mountedPage()).not.toBe(page);
  expect(workspaceRow()).not.toBeNull();
});
