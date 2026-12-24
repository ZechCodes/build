// @vitest-environment jsdom
// The agent rail's wiring: the strip that is always there, the panel that
// expands beside it, the two faces of an agent, and the first message — which
// on a checkout Build owns nothing in is what brings the agent into being.

import { alertOf, cacheAlertSupport } from "./alertsFixture.js";
import { writeAlerts } from "../src/core/alertCache.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { IDBDatabase, IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { recordAnimations, settleMotion, stopRecordingAnimations } from "./motionRecorder.js";
import { sessionAnswering } from "./deviceSessionFixture.js";
import { announced, called, holds, painted } from "./waits.js";
import { tileName, tileNames } from "./composerTiles.js";
import { applySettings, chosen, offered, pressSettings, settingsButton } from "./composerSettingsControl.js";

/** The one bridge this file's device answers through: a test that hands over
 *  a new `call` is that bridge answering differently, not another machine. */
const bridge = { call: null };
const lazy = vi.hoisted(() => ({ enabled: false }));
vi.mock("../src/core/scopedSyncRuntime.js", async (original) => ({
  ...await original(), lazyViewReadsEnabled: () => lazy.enabled,
}));
// Forward real cache and wire operations while recording their completion.
// Explicit gates hold seed/notification timing only in the late-reader test.
const conversationReadReceipts = vi.hoisted(() => ({ enabled: false, seeds: [], windows: [], caches: [], seedGate: null, readingCache: null, readingWindow: false, cacheReads: [], windowRequests: [] }));
vi.mock("../src/core/conversationCache.js", async (original) => {
  const actual = await original();
  return { ...actual, createConversationCache: (options) => {
    const receipt = { seedGate: conversationReadReceipts.enabled ? conversationReadReceipts.seedGate : null, notificationGate: null, notifications: [] };
    const cache = actual.createConversationCache({ ...options, onThreadSeeded: (...args) => {
      const notify = () => options.onThreadSeeded?.(...args);
      if (receipt.notificationGate) receipt.notifications.push(receipt.notificationGate.then(notify));
      else notify();
    } });
    receipt.cache = cache;
    if (conversationReadReceipts.enabled) conversationReadReceipts.caches.push(receipt);
    const invoke = (method, args) => {
      const previous = conversationReadReceipts.readingCache;
      conversationReadReceipts.readingCache = cache;
      try {
        const promise = cache[method](...args);
        if (conversationReadReceipts.enabled) conversationReadReceipts.cacheReads.push({ cache, method, promise });
        return promise;
      } finally { conversationReadReceipts.readingCache = previous; }
    };
    return { ...cache, reread: (...args) => invoke("reread", args), seed: (...seedArgs) => {
      const promise = receipt.seedGate ? receipt.seedGate.then(() => invoke("seed", seedArgs)) : invoke("seed", seedArgs);
      if (conversationReadReceipts.enabled) conversationReadReceipts.seeds.push({ cache, promise });
      return promise;
    } };
  } };
});
vi.mock("../src/core/threadSync.js", async (original) => {
  const actual = await original();
  return { ...actual, syncThreadWindow: (...args) => {
    const previous = conversationReadReceipts.readingWindow;
    conversationReadReceipts.readingWindow = true;
    let promise;
    try { promise = actual.syncThreadWindow(...args); }
    finally { conversationReadReceipts.readingWindow = previous; }
    if (conversationReadReceipts.enabled) {
      conversationReadReceipts.windows.push(promise);
      conversationReadReceipts.windowRequests.push(args[0]);
    }
    return promise;
  } };
});

// One agent's saved draft, read from the real store and delivered late: the
// read sees what was saved when it was asked, as a slow one does.
const lateDraft = vi.hoisted(() => ({ agentId: null, gate: null, reads: 0, readNow: null }));
vi.mock("../src/core/localUiStore.js", async (original) => {
  const actual = await original();
  lateDraft.readNow = actual.readUiRecord;
  const isLate = ({ kind, sub = "" }) => lateDraft.gate && kind === "ui-draft" && sub.split(":").includes(lateDraft.agentId);
  return { ...actual, readUiRecord: (address) => {
    const read = actual.readUiRecord(address);
    if (!isLate(address)) return read;
    lateDraft.reads += 1;
    const { gate } = lateDraft;
    return read.then((record) => gate.then(() => record));
  } };
});

/** What a bridge that carries watching says in its greeting. */
const WATCHING_GREETING = Object.freeze({ api_version: "3.24.0", capabilities: ["tasks.watching"] });

// The device's conversations, as the registry holds them for this one machine:
// the rail is handed one and writes every draft and message through it.
let chatRepository = null;

// The conversation cache writes through IndexedDB; give the module a fake one
// before anything imports it.
globalThis.indexedDB = new IDBFactory();
globalThis.IDBKeyRange = IDBKeyRange;

const originalClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
const bodyHtml = readFileSync(resolve("index.html"), "utf8").match(/<body>([\s\S]*)<\/body>/)[1];
const shellCss = readFileSync(resolve("src/styles/shell.css"), "utf8");
const sharedCss = readFileSync(resolve("src/styles.css"), "utf8");
const panelsCss = readFileSync(resolve("src/styles/floatingPanels.css"), "utf8");
const layoutCss = readFileSync(resolve("src/styles/layout.css"), "utf8");

// The rail refreshes the feed after its send settles, including any wake.
const refreshFeed = vi.fn(async () => []);
// A Set, matching the real module (core/taskFeed.js) — more than one
// subscriber at once is the normal case there, not an edge case to special-
// case away.
const feedSubscribers = new Set();
let feedSnapshot = { items: [], projects: [] };
vi.mock("../src/core/taskFeed.js", () => ({
  subscribeFeed: (fn) => {
    feedSubscribers.add(fn);
    fn(feedSnapshot);
    return () => feedSubscribers.delete(fn);
  },
  startFeed: () => {},
  stopFeed: () => {},
  refreshFeed: (...args) => refreshFeed(...args),
  dropFeedDevice: () => {},
}));
const markSeen = vi.fn(async () => {});
vi.mock("../src/core/inboxView.js", () => ({
  markSeen: (...args) => markSeen(...args),
  noteSelfAction: async () => {},
  mountInboxList: () => {},
  inboxListRouteChanged: () => {},
}));
const notifyError = vi.fn();
vi.mock("../src/core/notify.js", () => ({ notifyError: (...args) => notifyError(...args), notifySuccess: () => {} }));
const mountAgentTab = vi.fn(() => ({ dispose: () => {} }));
vi.mock("../src/core/surfaceTabs.js", () => ({ mountAgentTab: (...args) => mountAgentTab(...args) }));

// The painter behind a bubble's face, standing in for the real one: jsdom has
// no 2D context to draw into, and what the rail owes the painter is a lifecycle
// — one per bubble, told what it should be doing, let go when its agent leaves.
const painters = [];
vi.mock("../src/core/thread.js", async (importOriginal) => {
  const thread = await importOriginal();
  return { ...thread, timelineEntries: vi.fn(thread.timelineEntries) };
});
vi.mock("../src/core/agentCanvas.js", () => ({
  createPatternRenderer: (options) => {
    const painter = {
      options,
      working: false,
      ink: null,
      dimmed: false,
      destroyed: false,
      setWorking: (next) => {
        painter.working = !!next;
      },
      setInk: (next) => {
        painter.ink = next;
      },
      setDimmed: (next) => {
        painter.dimmed = !!next;
      },
      destroy: () => {
        painter.destroyed = true;
      },
      isWorking: () => painter.working,
    };
    painters.push(painter);
    return painter;
  },
  animatingRendererCount: () => painters.filter((painter) => painter.working && !painter.destroyed).length,
}));

const { App } = await import("../src/app.js");
const { releaseScope, scopeFor } = await import("../src/core/cacheScope.js");
const { adoptBridgeSelection, adoptDeviceSession, contextFor, knownDeviceContext, resetDeviceContexts } = await import("../src/core/deviceContexts.js");
const { createChatRepository } = await import("../src/core/chatRepository.js");
const { evictEntity, mergeCached, readCached, subscribeCache, writeCached, wipeCache } = await import("../src/core/localCache.js");
const { readUiRecord, wipeUiRecords, writeUiRecord } = await import("../src/core/localUiStore.js");
const { uiAddress } = await import("../src/core/localUiState.js");
const { deviceModelsAddress } = await import("../src/core/settingsRecords.js");
const pinnedAddress = uiAddress({ view: "agent-rail", kind: "fold", sub: "pinned" });
const pinnedValue = async () => (await readUiRecord(pinnedAddress))?.value?.pinned;
const { mountAgentRail, resetAgentRailMemory } = await import("../src/core/agentRail.js");
const { AWAITED_AGENT_MS } = await import("../src/core/awaitedAgent.js");
const { visibleSyncThread, threadReaderIsHere, subscribeThreadReaders } = await import("../src/core/syncVisibleScopes.js");
const { motionSettled } = await import("../src/core/motion.js");
const { insertRecord, resetOptimistic, runOptimistic } = await import("../src/core/optimistic.js");
const { SURFACE_PILL_GRACE_MS } = await import("../src/core/agentSurfacesModel.js");
const { surfacesCacheAddress, surfacesRecord } = await import("../src/core/surfacesCache.js");
const { createAgentSelection } = await import("../src/core/agentSelection.js");
const { createAdoptingCall } = await import("../src/core/adoption.js");
const { FIRST_PAGE_ITEMS, provisionalThreadItem, timelineEntries } = await import("../src/core/thread.js");
const { LATEST_THREAD_ITEMS } = await import("../src/core/cacheThresholds.js");
const { resetUsageLimits, setUsageLimitsForTest: setUsageLimits } = await import("../src/core/usageLimits.js");
const { ACTIVITY_RECORD_KIND } = await import("../src/core/activityRuns.js");
const { threadWindow } = await import("../src/core/threadSync.js");
const { greetBridge: greetWatchingBridge, resetChangeEvents: forgetGreetings } = await import("../src/core/changeEvents.js");
const { pushRailThreadItems, writeRailBoard, writeRailRow, writeRailThread, writeRailWorkItem } = await import("./railCacheFixture.js");

/** The topic each fixture agent named its work with. The head and the bubbles
 *  say the topic now, so it is the topic — not a harness and an ordinal — that
 *  tells these cases which agent the panel is open on. An agent left out of the
 *  table has named nothing yet, and says so. */
const TOPICS = { "ag-1": "Fix login redirect", "ag-2": "Polish the rail" };

const agent = (over = {}) => {
  const row = {
    id: "ag-1", ordinal: 1, provider: "claude_adk", state: "live",
    unread_count: 0, unread_reason: null, working: false,
    surface_session_generation: "surface-session-1", ...over,
  };
  return { topic: TOPICS[row.id] || "", ...row };
};

const terminalAgent = (over = {}) => agent({ provider: "claude", ...over });

const branchRow = (over = {}) => ({
  kind: "branch",
  project_id: "p1",
  branch: "build/login",
  run_id: "run-3",
  worktree_id: "wt-3",
  agents: [agent()],
  run: { run_id: "run-3", thread: { items: [], sessions: [] } },
  ...over,
});

let payload = branchRow();
/** What the machine the rail is mounted on offers to start work with. */
let catalog = null;
let calls = [];
let rail = null;

// The rail settles over the disk: its row, and the conversation in it —
// every record it opens is a turn.
const flush = async () => {
  for (let i = 0; i < 12; i++) await new Promise((done) => setTimeout(done, 0));
};

const finishTitleMotion = async (titleElement) => {
  for (let turn = 0; turn < 80 && titleElement.dataset.titleMotion; turn += 1) {
    await new Promise((done) => setTimeout(done, 10));
  }
};

const CATALOG = {
  default_provider: "claude_adk",
  providers: [
    {
      id: "claude_adk",
      label: "Claude Code",
      models: [
        { id: "claude-opus-5", label: "Claude Opus 5", supports_effort: true },
        { id: "claude-haiku-4-5", label: "Claude Haiku 4.5", supports_effort: false },
      ],
      efforts: ["low", "high"],
    },
    { id: "claude", label: "Claude Code TUI", models: [], efforts: [] },
    { id: "codex_app_server", label: "Codex", models: [], efforts: [] },
    { id: "codex", label: "Codex TUI", models: [], efforts: [] },
  ],
};

const railHost = () => document.getElementById("agent-rail");
const waitForRailPaint = (assertion) => painted(holds(assertion), railHost());
const waitForAddBubble = () => painted((root) => root.querySelector('[data-bubble="add"]'), railHost());
const modelButton = () => settingsButton(railHost());
const modelSaid = () => modelButton().getAttribute("aria-label");
const chooseSettings = (choice) => applySettings(railHost(), choice);
/** What the open settings stand on, read and closed again. */
const standingSettings = () => {
  modelButton().click();
  const standing = { model: chosen("model"), effort: chosen("effort") };
  pressSettings("cancel");
  return standing;
};
const offeredModels = () => {
  modelButton().click();
  const models = offered("model");
  pressSettings("cancel");
  return models;
};
/** Polled: looking opens and shuts the settings, which repaints the rail. */
const waitForModel = (model) => vi.waitFor(() => expect(offeredModels()).toContain(model));
const bubbles = () => [...railHost().querySelectorAll(".rail-bubble")];
const bubbleTooltip = (bubble) => JSON.parse(bubble.dataset.railTooltip);
const livePainters = () => painters.filter((painter) => !painter.destroyed);
const countOn = (bubble) => bubble.querySelector(".rail-count");
const panel = () => railHost().querySelector(".rail-panel");
// #203: Watch is a checkbox in the panel's ⋮ menu, its description the old
// switch's title ("Watching · 2", "Not watching").
const watchItem = () => panel()?.querySelector('.rail-surface-menu .mi[data-action="conversation:watch"]') ?? null;
const pressWatch = () => {
  panel().querySelector(".rail-surface-menu .caret").click();
  watchItem().click();
};
/** Whose conversation the head says is open. The head shimmers "Starting" until
 *  the agent names its work, so its title — the topic in full, or the harness
 *  while there is none — is what these cases pin. */
const headWho = (root = railHost()) => root.querySelector(".rail-who").title;
const tuiToggle = () => panel().querySelector(".rail-tui");
const callsTo = (method) => calls.filter((call) => call.method === method);
const waitForCall = (method, count = 1) => called(bridge.call, () => callsTo(method).length >= count);
/** Write in the box as a reader does: the input event is what offers Send. */
const typeMessage = (body, input = panel().querySelector("#railinput")) => {
  input.value = body;
  input.dispatchEvent(new Event("input", { bubbles: true }));
};
const pressSend = (body) => {
  typeMessage(body);
  panel().querySelector("#railsend").click();
};
const railStatus = () => railHost().querySelector("#rail-status");
const railStatusLead = () => railHost().querySelector("#rail-status-lead");
const railRuntime = () => railHost().querySelector("#rail-runtime");
const activityPanel = () => railHost().querySelector("#rail-activity");
const activityPill = (kind) => activityPanel()?.querySelector(`[data-floating-panel="${kind}"]`) ?? null;
/** Open a kind's viewer from its pill. The pill is painted off the row's
 *  cache record, so it is waited for rather than assumed after mount. */
const openSurfacePill = async (kind) => {
  const pill = await painted(() => activityPill(kind), railHost());
  pill.click();
};
/** Press the subagent row that points at a call. Its viewer paints rows only
 *  once its fold record is read, so the row is waited for, not assumed. */
const pressSubagentCall = async () => {
  await openSurfacePill("subagents");
  const row = await painted((root) => root.querySelector(".surface-subagents [data-call-sequence]"), railHost());
  row.click();
};
const railStatusGit = () => railHost().querySelector("#rail-status-git");

const pushFeed = async (snapshot) => {
  feedSnapshot = snapshot;
  feedSubscribers.forEach((fn) => fn(snapshot));
  await flush();
};

/** The rail as a surface mounts it: the work item, plus the machine's cache,
 *  conversations and caller, which the view beside it hands down. */
const railAddress = (over = {}) => ({
  kind: "branch",
  deviceId: "dev-1",
  projectId: "p1",
  branch: "build/login",
  cacheScope: scopeFor("dev-1"),
  chatRepository,
  call: (method, params) => bridge.call(method, params),
  ...over,
});

const mount = async (context = {}, ready = flush) => {
  await writeRailWorkItem(payload);
  rail = mountAgentRail(railHost(), railAddress(context));
  await ready();
};

const mountTerminalAgent = (context = {}) => {
  payload = branchRow({ agents: [terminalAgent()] });
  return mount(context);
};

const mountOverviewReady = async (context = {}) => {
  await writeRailWorkItem(payload);
  rail = mountAgentRail(railHost(), railAddress(context));
  await vi.waitFor(() => {
    expect(railHost().querySelector('[data-bubble="agent"]')).toBeTruthy();
    expect(panel()?.querySelector(".rail-head")).toBeTruthy();
    expect(railHost().querySelector(".rail-overview-toggle")).toBeTruthy();
  });
};

/** The row moved: the sync layer writes what the bridge pushed, and every rail
 *  reading that record hears it. */
const pushRow = async (row = payload) => {
  payload = row;
  await writeRailWorkItem(row);
  await flush();
};

/** The box is there to write in, and nothing can leave it: no agent the rail
 *  has read is behind it yet. */
const expectHeldComposer = () => {
  expect(railHost().querySelector("#railinput")).not.toBeNull();
  expect(railHost().querySelector("#railsend").disabled).toBe(true);
};

beforeEach(async () => {
  lazy.enabled = false;
  conversationReadReceipts.enabled = false;
  conversationReadReceipts.seeds = [];
  conversationReadReceipts.windows = [];
  conversationReadReceipts.caches = [];
  conversationReadReceipts.seedGate = null;
  conversationReadReceipts.readingCache = null;
  conversationReadReceipts.readingWindow = false;
  conversationReadReceipts.cacheReads = [];
  conversationReadReceipts.windowRequests = [];
  document.body.innerHTML = bodyHtml;
  // A standing panel has a viewport; jsdom otherwise measures it as hidden.
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true, get() { return this.id === "rail-body" ? 300 : 0; },
  });
  HTMLElement.prototype.scrollTo = vi.fn();
  localStorage.clear();
  resetAgentRailMemory();
  resetOptimistic();
  resetDeviceContexts(); // and with them the last test's harness catalog
  await wipeCache();
  await wipeUiRecords();
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  vi.stubGlobal("requestAnimationFrame", (callback) => setTimeout(() => callback(performance.now()), 0));
  calls = [];
  payload = branchRow();
  painters.length = 0;
  feedSubscribers.clear();
  feedSnapshot = { items: [], projects: [] };
  markSeen.mockReset().mockResolvedValue(true);
  mountAgentTab.mockClear();
  notifyError.mockClear();
  refreshFeed.mockReset().mockResolvedValue([]);
  catalog = CATALOG; // asked for once per device; each test gets its own
  bridge.call = vi.fn(async (method, params) => {
    calls.push({ method, params });
    if (method === "models.list") return catalog;
    if (method === "task.get") return payload;
    if (method === "run.adopt") return { run_id: "run-9" };
    if (method === "agent.start") return { agent_id: params.agent_id || "ag-new", term_id: `agent:${params.agent_id || "ag-new"}` };
    if (method === "agent.add") return { entity_id: "run-3", agent: agent({ id: "ag-2", ordinal: 2, state: "idle" }) };
    if (method === "thread.post") return { posted_sequence: 7 };
    return {};
  });
  chatRepository = createChatRepository({ scope: scopeFor("dev-1"), call: (method, params) => bridge.call(method, params) });
  // The machine the rail is mounted on: its bridge is what the harness catalog
  // comes from, once it has greeted.
  adoptBridgeSelection(adoptDeviceSession(sessionAnswering(bridge)), { version: "2.0.0" }, null);
});

afterEach(async () => {
  if (rail) rail.dispose();
  rail = null;
  chatRepository?.dispose();
  chatRepository = null;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  if (originalClientHeight) Object.defineProperty(HTMLElement.prototype, "clientHeight", originalClientHeight);
  else delete HTMLElement.prototype.clientHeight;
  // Posting queues record merges without awaiting disk. Let this fixture's
  // writes finish before the next one clears the shared IndexedDB; otherwise
  // an old write can land after that clear and look like a duplicate message.
  await Promise.all(callsTo("thread.post").map(({ params }) => mergeCached({
    deviceId: "dev-1", entityId: params.entity_id, kind: "thread",
    sub: params.conversation_id || params.agent_id || "",
  }, () => null)));
});

it("does not read environment-secret support when the rail has no metadata service", async () => {
  const cache = await import("../src/core/localCache.js");
  const reads = vi.spyOn(cache, "readCached");
  try {
    await mount();
    expect(reads.mock.calls.filter(([address]) => address.kind === "environment-support")).toEqual([]);
  } finally { reads.mockRestore(); }
});

it("paints cached conversation, pills and models while enabled environment-secret reads are pending", async () => {
  await writeRailWorkItem(payload);
  await writeRailThread("run-3", "ag-1", { items: [
    { type: "message", data: { sequence: 1, role: "agent", body: "cached conversation" } },
  ], has_more: false });
  await writeCached(deviceModelsAddress("dev-1"), CATALOG);
  await writeCached(surfacesCacheAddress({ deviceId: "dev-1", entityId: "run-3", agentId: "ag-1" }),
    surfacesRecord({ shells: [{ id: "cached-shell", description: "cached shell", state: "running", tail: [] }] }, "surface-session-1"));
  const { createSecretMetadataCache } = await import("../src/core/secretMetadataCache.js");
  const metadata = createSecretMetadataCache({ deviceId: "dev-1",
    capabilities: () => ({ attachments: true, sealedUpload: true, metadataEvents: true, environmentScope: true }),
    call: async () => ({ secrets: [], server_now: 1800000000, next: null }),
  });
  const cache = await import("../src/core/localCache.js");
  const read = cache.readCached;
  const support = await import("../src/core/environmentSupport.js");
  const held = [];
  let observerProjectRead = false;
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const supportReads = vi.spyOn(support, "readEnvironmentSupport").mockImplementation(() => {
    held.push("environment-support");
    observerProjectRead = true;
    return pending;
  });
  const reads = vi.spyOn(cache, "readCached").mockImplementation(address => {
    // Hold the observer's paired read, while the rail's own row lookup can
    // still read the cached project roster it needs to locate the branch.
    if (observerProjectRead && address.kind === "projects") {
      observerProjectRead = false;
      held.push("projects");
      return pending;
    }
    return read(address);
  });
  try {
    rail = mountAgentRail(railHost(), railAddress({ secretMetadataCache: metadata }));
    await vi.waitFor(() => {
      expect(panel()?.textContent).toContain("cached conversation");
      expect(activityPill("shells")).toBeTruthy();
      expect(modelButton()).toBeTruthy();
    });
    expect(held).toEqual(expect.arrayContaining(["environment-support", "projects"]));
  } finally {
    rail?.dispose(); rail = null;
    metadata.dispose();
    reads.mockRestore(); supportReads.mockRestore(); release();
    await flush();
  }
});

describe("shared mounted chat reader (#704)", () => {
  const subscriptions = [];
  const observeReader = (identity) => {
    const states = [];
    subscriptions.push(subscribeThreadReaders(() => states.push(threadReaderIsHere(identity))));
    return states;
  };
  afterEach(() => {
    for (const stop of subscriptions.splice(0)) stop();
  });

  const selectedIdentity = () => {
    const identity = visibleSyncThread("dev-1");
    expect(identity).toMatchObject({ deviceId: "dev-1", entityId: "run-3", agentId: "ag-1" });
    return identity;
  };

  it("tracks window presence immediately while a visible chat's read report is pending", async () => {
    payload = branchRow({
      agents: [agent({ unread_count: 1, read_through_sequence: 0 })],
      run: { run_id: "run-3", thread: { sessions: [], items: [
        { id: "reader-704", type: "message", data: { sequence: 1, role: "agent", body: "Unread update" } },
      ] } },
    });
    const focused = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    const reportsWhileReading = [];
    try {
      markSeen.mockImplementation(() => {
        reportsWhileReading.push(threadReaderIsHere(visibleSyncThread("dev-1")));
        return new Promise(() => {});
      });
      await mount({ openAgentId: "ag-1", panelOpen: true });
      const identity = selectedIdentity();
      const observed = observeReader(identity);
      expect(threadReaderIsHere(identity)).toBe(false);
      expect(markSeen).not.toHaveBeenCalled();

      focused.mockReturnValue(true);
      window.dispatchEvent(new Event("focus"));
      expect(threadReaderIsHere(identity)).toBe(true);
      expect(observed.at(-1)).toBe(true);
      await vi.waitFor(() => expect(markSeen).toHaveBeenCalledTimes(1), { timeout: 6000 });
      expect(reportsWhileReading).toEqual([true]);
      expect(threadReaderIsHere(identity)).toBe(true);

      focused.mockReturnValue(false);
      window.dispatchEvent(new Event("blur"));
      expect(threadReaderIsHere(identity)).toBe(false);
      expect(observed.at(-1)).toBe(false);
      focused.mockReturnValue(true);
      window.dispatchEvent(new Event("focus"));
      expect(threadReaderIsHere(identity)).toBe(true);
      expect(observed.at(-1)).toBe(true);
      expect(markSeen).toHaveBeenCalledTimes(1);
    } finally {
      focused.mockRestore();
    }
  });

  it("belongs only to the selected chat, leaving overview and the new-agent chooser unread", async () => {
    payload = branchRow({ agents: [agent(), agent({ id: "ag-2", ordinal: 2 })] });
    await mount({ openAgentId: "ag-1", panelOpen: true });
    const first = selectedIdentity();
    const firstObserved = observeReader(first);
    expect(threadReaderIsHere(first)).toBe(true);

    railHost().querySelector('[data-bubble="agent"][data-agent="ag-2"]').click();
    expect(firstObserved.at(-1)).toBe(false);
    await flush();
    const second = visibleSyncThread("dev-1");
    expect(second).toMatchObject({ agentId: "ag-2" });
    expect(threadReaderIsHere(first)).toBe(false);
    expect(threadReaderIsHere(second)).toBe(true);
    const secondObserved = observeReader(second);

    railHost().querySelector(".rail-overview-toggle").click();
    expect(secondObserved.at(-1)).toBe(false);
    await flush();
    expect(panel().querySelector(".rail-overview-list")).toBeTruthy();
    expect(threadReaderIsHere(second)).toBe(false);
    (await waitForAddBubble()).click();
    await painted((root) => root.querySelector(".rail-newagent"), railHost());
    expect(panel().querySelector(".rail-newagent")).toBeTruthy();
    expect(threadReaderIsHere(second)).toBe(false);
  });

  it("stops reading in TUI and resumes for the same chat", async () => {
    await mountTerminalAgent({ openAgentId: "ag-1", panelOpen: true });
    const identity = selectedIdentity();
    const observed = observeReader(identity);
    expect(threadReaderIsHere(identity)).toBe(true);
    tuiToggle().click();
    expect(observed.at(-1)).toBe(false);
    await flush();
    expect(panel().querySelector("#railinput")).toBeNull();
    expect(visibleSyncThread("dev-1")).toBeNull();
    expect(threadReaderIsHere(identity)).toBe(false);
    tuiToggle().click();
    expect(observed.at(-1)).toBe(true);
    await flush();
    expect(panel().querySelector("#railinput")).toBeTruthy();
    expect(threadReaderIsHere(identity)).toBe(true);
  });

  it("stops reading on collapse and unregisters the disposed rail", async () => {
    await mount({ openAgentId: "ag-1", panelOpen: true });
    const identity = selectedIdentity();
    const observed = observeReader(identity);
    expect(threadReaderIsHere(identity)).toBe(true);
    rail.collapse();
    expect(observed.at(-1)).toBe(false);
    await flush();
    expect(threadReaderIsHere(identity)).toBe(false);
    railHost().querySelector('[data-bubble="agent"][data-agent="ag-1"]').click();
    expect(observed.at(-1)).toBe(true);
    await flush();
    expect(threadReaderIsHere(identity)).toBe(true);
    rail.dispose();
    rail = null;
    expect(observed.at(-1)).toBe(false);
    expect(visibleSyncThread("dev-1")).toBeNull();
    expect(threadReaderIsHere(identity)).toBe(false);
  });

  it("leaves the old conversation unread while choosing its reset replacement", async () => {
    await writeCached({ deviceId: "dev-1", entityId: "", kind: "conversation-reset-support", sub: "" }, { supported: true });
    await mount({ openAgentId: "ag-1", panelOpen: true });
    const identity = selectedIdentity();
    const observed = observeReader(identity);
    expect(threadReaderIsHere(identity)).toBe(true);
    panel().querySelector(".rail-surface-menu .caret").click();
    panel().querySelector('[data-action="conversation:clear"]').click();
    await vi.waitFor(() => expect(document.querySelector("[data-confirm-ok]")).toBeTruthy());
    document.querySelector("[data-confirm-ok]").click();
    await waitForRailPaint(() => expect(panel().querySelector(".rail-reset-choice")).toBeTruthy());
    expect(observed.at(-1)).toBe(false);
    expect(threadReaderIsHere(identity)).toBe(false);
    panel().querySelector("[data-clear-cancel]").click();
    expect(observed.at(-1)).toBe(true);
    await flush();
    expect(panel().querySelector(".rail-reset-choice")).toBeNull();
    expect(threadReaderIsHere(identity)).toBe(true);
    expect(callsTo("conversation.reset")).toHaveLength(0);
  });
});

describe("selected session usage limits (#573)", () => {
  const heldLimit = { harness: "claude_adk", said: "You've hit your session limit", resets_at: null };
  const banner = () => panel()?.querySelector(".usage-limit-banner");
  beforeEach(() => resetUsageLimits());
  afterEach(() => resetUsageLimits());

  it("hides the screenshot's Claude banner on Astra and reevaluates bubble switches", async () => {
    setUsageLimits("dev-1", [heldLimit]);
    payload = branchRow({ agents: [agent({ provider: "codex_app_server", active_model: "gpt-6-astra" }),
      agent({ id: "ag-2", ordinal: 2, provider: "claude" })] });
    await mount({ openAgentId: "ag-1", panelOpen: true });
    expect(banner()).toBeNull();
    railHost().querySelector('[data-bubble="agent"][data-agent="ag-2"]').click();
    await vi.waitFor(() => expect(banner()?.textContent).toContain("Claude"));
    railHost().querySelector('[data-bubble="agent"][data-agent="ag-1"]').click();
    await vi.waitFor(() => expect(banner()).toBeNull());
    await pushRow(branchRow({ agents: [agent({ provider: "claude_adk" })] }));
    expect(banner()?.textContent).toContain("Claude");
  });

  it("hides limits on the overview and provisional chooser even with a Claude bubble retained", async () => {
    setUsageLimits("dev-1", [heldLimit]);
    await mount({ openAgentId: "ag-1", panelOpen: true });
    expect(banner()).not.toBeNull();
    railHost().querySelector(".rail-overview-toggle").click();
    await waitForRailPaint(() => expect(panel()?.querySelector(".rail-overview-list")).toBeTruthy());
    expect(banner()).toBeNull();
    (await waitForAddBubble()).click();
    await painted((root) => root.querySelector(".rail-newagent"), railHost());
    expect(banner()).toBeNull();
  });

  it("uses the selected project agent rather than the workspace worker's provider", async () => {
    setUsageLimits("dev-1", [heldLimit]);
    payload = { kind: "workspace", workspace_id: "ws-one", entity_id: "run-one", project_id: "p1",
      agents: [agent({ id: "ag-one", provider: "codex_app_server", topic: "Workspace worker" })] };
    await writeRailBoard({
      projects: [{ project_id: "p1", name: "build", entity_id: "run-project" }],
      workspaces: [{ id: "ws-one", project_id: "p1", name: "First workspace", entity_id: "run-one" }],
      items: [payload, { kind: "project", project_id: "p1", entity_id: "run-project",
        agents: [agent({ id: "ag-project", provider: "claude", topic: "Project coordinator", pinned: true })] }],
    });
    await mountOverviewReady({ kind: "workspace", workspaceId: "ws-one", openAgentId: "ag-one",
      projectAgent: { projectId: "p1", entityId: "run-project" } });
    expect(banner()).toBeNull();
    await waitForRailPaint(() => expect(railHost().querySelector('[data-bubble="project"]')).toBeTruthy());
    railHost().querySelector('[data-bubble="project"]').click();
    await waitForRailPaint(() => expect(headWho()).toBe("Project coordinator"));
    expect(banner()?.textContent).toContain("Claude");
    railHost().querySelector('[data-bubble="agent"][data-agent="ag-one"]').click();
    await waitForRailPaint(() => expect(headWho()).toBe("Workspace worker"));
    expect(banner()).toBeNull();
  });
});

// On a phone the panel is not a column beside the work, it is laid over it
// (styles/shell.css, `@media (max-width: 760px)`). A workspace opened at
// 390x844 therefore showed the conversation and nothing else — no Files, no
// Changes, and nothing on screen saying the strip was the way back to them.
// The panel is out by default only where both fit; the reader's own choice,
// once made, holds at either width.
describe("where the conversation panel starts", () => {
  const atWidth = (width) => Object.defineProperty(window, "innerWidth", { configurable: true, value: width });

  afterEach(() => atWidth(1024));

  it("is out beside the work on a desktop and shut over it on a phone", async () => {
    atWidth(1024);
    await mount();
    expect(panel()).toBeTruthy();
    rail.dispose();

    atWidth(390);
    await mount();
    expect(panel()).toBeNull();
  });

  it("opens on the strip's bubble on a phone, and shuts on a second press", async () => {
    atWidth(390);
    await mount();

    bubbles()[0].click();
    await flush();
    expect(panel()).toBeTruthy();

    bubbles()[0].click();
    await flush();
    expect(panel()).toBeTruthy();
    expect(panel().getAttribute("aria-hidden")).toBe("true");
    expect(panel().hasAttribute("inert")).toBe(true);
  });

  it("holds a phone reader's own choice across mounts", async () => {
    atWidth(390);
    await mount();
    bubbles()[0].click();
    await flush();
    // A press on a bubble is a look at one conversation, not a change of mind
    // about the layout: it opens the popover and leaves the choice alone. The
    // pin in the panel's head is what the reader chooses with.
    panel().querySelector(".pinbtn").click();
    await flush();
    rail.dispose();

    await mount();
    expect(panel()).toBeTruthy();
  });
});

// ---- the conversation panel's pin -------------------------------------------
// The panel had one state with no name: a column beside the work, or nothing at
// all, and which of the two you got depended on what was pressed last. It wears
// the inbox's pin now — docked beside the work, or a card on the bubble strip
// pointing at the conversation it belongs to.
describe("the conversation panel's pin", () => {
  const atWidth = (width) => Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
  const pin = () => panel().querySelector(".pinbtn");

  afterEach(() => atWidth(1024));

  it("leaves the panel's movement to the host it stands in", () => {
    // The rail has no width of its own to give back any more: the conversation
    // host slides and the rail fills it (styles/layout.css).
    expect(shellCss).not.toMatch(/#agent-rail[^{]*\{[^}]*transition/);
    expect(shellCss).not.toMatch(/rail-unpinned|rail-collapsed|--agent-strip/);
    expect(layoutCss).toMatch(/#inbox-rail, #conversation-host \{\s*transition:transform var\(--panel-motion\) var\(--panel-ease\)/);
    expect(layoutCss).toMatch(/#conversation-host > #agent-rail \{ display:flex; \}/);
    expect(layoutCss).toMatch(
      /@media \(prefers-reduced-motion: reduce\) \{\s*#shell, #side-panel, #inbox-rail, #conversation-host \{ transition:none !important; \}/);
  });

  it("keeps the attachment drop target over the full glass composer", () => {
    expect(sharedCss).toMatch(/\.composer-glass > :not\(\.composer-dropmask\) \{ position:relative; z-index:1; \}/);
    expect(sharedCss).toMatch(/\.composer-glass > \.composer-dropmask \{ position:absolute; inset:0; z-index:2; \}/);
  });

  it("shares the clearer glass values across the header and composer, and keeps the activity pill solid", () => {
    expect(shellCss).toMatch(/--chat-glass-opacity:72%;/);
    expect(shellCss).toMatch(/--chat-glass-blur:6px;/);
    const glassTint = /color-mix\(in srgb, var\(--panel\) var\(--chat-glass-opacity\), transparent\)/g;
    const glassBlur = /backdrop-filter:blur\(var\(--chat-glass-blur\)\)/g;
    expect(shellCss.match(glassTint)).toHaveLength(1);
    expect(shellCss.match(glassBlur)).toHaveLength(2);
    const pill = panelsCss.match(/\.floating-panels-bar \{[^}]*\}/)?.[0];
    expect(pill).toMatch(/background:var\(--raised, var\(--panel2\)\);/);
    expect(pill).not.toMatch(/backdrop-filter|transparent/);
    const composerSurface = sharedCss.match(/\.composer-glass::before \{[^}]*\}/)?.[0];
    expect(composerSurface?.match(glassTint)).toHaveLength(1);
    expect(composerSurface?.match(glassBlur)).toHaveLength(2);
  });

  it("says what pressing it does, in the inbox's words", async () => {
    atWidth(1024);
    await mount();
    expect(pin().getAttribute("aria-pressed")).toBe("true");
    expect(pin().title).toBe("Unpin the conversation");
    expect(pin().getAttribute("aria-label")).toBe("Unpin the conversation");
    expect(pin().querySelector("svg")).toBeTruthy();
  });

  it("renders no interaction-blocking scrim", async () => {
    atWidth(1024);
    await mount();
    expect(panel()).toBeTruthy();
    expect(railHost().querySelector("#rail-scrim")).toBeNull();
    expect(railHost().classList.contains("rail-popover")).toBe(false);
    expect(panel().dataset.anchor).toBe("");
  });

  it("unpins to a popover on the strip, and remembers the choice", async () => {
    atWidth(1024);
    await mount();
    pin().click();
    await flush();
    // The conversation stays on screen, as a card over the work rather than a
    // column beside it — the same move the inbox's pin makes.
    expect(railHost().classList.contains("rail-popover")).toBe(true);
    expect(railHost().querySelector("#rail-scrim")).toBeNull();
    expect(pin().getAttribute("aria-pressed")).toBe("false");
    expect(pin().title).toBe("Pin the conversation");
    expect(await pinnedValue()).toBe(false);

    rail.dispose();
    await mount();
    // Unpinned, a fresh mount is the strip alone until a bubble is pressed.
    expect(panel()).toBeNull();
  });

  it("keeps the live panel, composer, draft, focus, and history position across pin changes", async () => {
    atWidth(1024);
    await mount();
    const standingPanel = panel();
    const input = standingPanel.querySelector("#railinput");
    const history = standingPanel.querySelector(".rail-body");
    input.value = "still drafting";
    Object.defineProperties(history, {
      clientHeight: { configurable: true, value: 100 },
      scrollHeight: { configurable: true, value: 500 },
    });
    history.scrollTop = 37;
    input.focus();

    pin().click();
    await flush();

    expect(panel()).toBe(standingPanel);
    expect(panel().querySelector("#railinput")).toBe(input);
    expect(input.value).toBe("still drafting");
    expect(document.activeElement).toBe(input);
    expect(history.scrollTop).toBe(37);
  });

  it("pins a popover back into the column", async () => {
    atWidth(390);
    await mount();
    bubbles()[0].click();
    await flush();
    pin().click();
    await flush();
    expect(railHost().classList.contains("rail-popover")).toBe(false);
    expect(railHost().querySelector("#rail-scrim")).toBeNull();
    expect(await pinnedValue()).toBe(true);

    rail.dispose();
    await mount();
    expect(panel()).toBeTruthy();
  });
});

describe("the unpinned panel's popover", () => {
  const atWidth = (width) => Object.defineProperty(window, "innerWidth", { configurable: true, value: width });

  beforeEach(() => {
    atWidth(390);
    payload = branchRow({ agents: [agent(), agent({ id: "ag-2", ordinal: 2 })] });
  });
  afterEach(() => atWidth(1024));

  it("opens on the bubble it was pressed on, and says which one", async () => {
    await mount();
    bubbles()[1].click();
    await flush();
    expect(panel().dataset.anchor).toBe("ag-2");
    // Where the notch sits along the panel's edge. jsdom lays nothing out, so
    // every box it measures is at the origin; the browser check is the
    // orchestrator's.
    expect(panel().style.getPropertyValue("--rail-anchor")).toBe("0px");
    expect(railHost().querySelector("#rail-scrim")).toBeNull();
  });

  it("re-anchors on the next bubble rather than closing", async () => {
    await mount();
    bubbles()[1].click();
    await flush();
    bubbles()[0].click();
    await flush();
    expect(panel()).toBeTruthy();
    expect(panel().dataset.anchor).toBe("ag-1");
  });

  it("is dismissed by an outside press without consuming the target click", async () => {
    await mount();
    bubbles()[1].click();
    await flush();
    const outside = document.createElement("button");
    const clicked = vi.fn();
    outside.onclick = clicked;
    document.body.append(outside);
    const press = new MouseEvent("pointerdown", { bubbles: true, cancelable: true });
    outside.dispatchEvent(press);
    outside.click();
    await flush();
    expect(panel().getAttribute("aria-hidden")).toBe("true");
    expect(press.defaultPrevented).toBe(false);
    expect(clicked).toHaveBeenCalledOnce();
    // Dismissing a popover is not unpinning anything: the choice stands.
    expect(await pinnedValue()).toBeUndefined();
  });

  it("leaves the panel's confirmation popover usable", async () => {
    await mount();
    bubbles()[1].click();
    await flush();
    panel().querySelector(".rail-remove").click();
    await flush();
    const confirm = document.querySelector(".confirm-popover");
    const cancel = confirm.querySelector("[data-confirm-cancel]");
    cancel.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    expect(panel().getAttribute("aria-hidden")).toBe("false");
    cancel.click();
    await flush();
    expect(confirm.isConnected).toBe(false);
  });

  it("is dismissed by Escape", async () => {
    await mount();
    bubbles()[1].click();
    await flush();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await flush();
    expect(panel().getAttribute("aria-hidden")).toBe("true");
  });

  it("leaves Escape to a surface that already answered it", async () => {
    await mount();
    bubbles()[1].click();
    await flush();
    const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    event.preventDefault();
    document.dispatchEvent(event);
    await flush();
    expect(panel()).toBeTruthy();
  });

  it("is dismissed by navigating", async () => {
    await mount();
    bubbles()[1].click();
    await flush();
    window.dispatchEvent(new window.HashChangeEvent("hashchange"));
    await flush();
    expect(panel().getAttribute("aria-hidden")).toBe("true");
  });

  it("does not report reading from the retained panel while it is collapsed", async () => {
    payload = branchRow({
      agents: [agent({ unread_count: 2, read_through_sequence: 0 })],
      run: { run_id: "run-3", thread: { items: [
        { id: "m-1", type: "message", data: { sequence: 1, role: "agent", body: "one" } },
        { id: "m-2", type: "message", data: { sequence: 2, role: "agent", body: "two" } },
      ], sessions: [] } },
    });
    await mount();
    bubbles()[0].click();
    await flush();
    const history = panel().querySelector(".rail-body");
    bubbles()[0].click();
    await flush();
    markSeen.mockClear();

    payload = branchRow({
      agents: [agent({ unread_count: 3, read_through_sequence: 0 })],
      run: { run_id: "run-3", thread: { items: [
        { id: "m-1", type: "message", data: { sequence: 1, role: "agent", body: "one" } },
        { id: "m-2", type: "message", data: { sequence: 2, role: "agent", body: "two" } },
        { id: "m-3", type: "message", data: { sequence: 3, role: "agent", body: "three" } },
      ], sessions: [] } },
    });
    await pushRow();

    expect(markSeen).not.toHaveBeenCalled();
    expect(history.textContent).not.toContain("three");

    bubbles()[0].click();
    await flush();
    expect(history.textContent).toContain("three");
    await vi.waitFor(() => expect(markSeen).toHaveBeenCalledWith("run-3", "ag-1", 1, 3, undefined, "dev-1"), { timeout: 6000 });
  });

  it("takes its listeners with it when the rail goes", async () => {
    await mount();
    bubbles()[1].click();
    await flush();
    rail.dispose();
    rail = null;
    expect(() =>
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
    ).not.toThrow();
  });
});

// #148: the chats, the new chat and the chat overview are one selection shown
// in one panel, and every bubble on the strip toggles it the same way. The
// maintainer's two reports are the cases this pins: pressing the open
// overview's control showed the previous chat, and chat → overview → chat
// closed both.
describe("one selection in one panel (#148)", () => {
  const atWidth = (width) => Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
  const control = (which) => railHost().querySelector(
    which === "overview" ? '[data-bubble="overview"]' : which === "add" ? '[data-bubble="add"]' : `[data-agent="${which}"]`);
  // A bubble is painted off the row's cache record: wait for it, not a count
  // of turns after mount.
  const press = async (which) => {
    await vi.waitFor(() => expect(control(which)).toBeTruthy());
    control(which).click();
    await flush();
  };
  const panelOut = () => !!panel() && panel().getAttribute("aria-hidden") === "false";
  /** What the one panel is showing: the overview's list, the new-agent
   *  chooser, or whose conversation. */
  const shows = () => {
    if (panel().querySelector(".rail-overview-list")) return "overview";
    if (panel().querySelector(".rail-newagent")) return "add";
    return headWho(panel());
  };
  const selected = () => [...railHost().querySelectorAll(".rail-strip > .active")]
    .map((one) => (one.dataset.bubble === "agent" ? one.dataset.agent : one.dataset.bubble));
  const SHOWN = { "ag-1": "Fix login redirect", "ag-2": "Polish the rail", add: "add", overview: "overview" };

  beforeEach(() => {
    payload = branchRow({ agents: [agent(), agent({ id: "ag-2", ordinal: 2 })] });
  });
  afterEach(() => atWidth(1024));

  for (const layout of ["docked", "popover"]) {
    describe(`${layout}`, () => {
      beforeEach(() => atWidth(layout === "docked" ? 1024 : 390));

      for (const [which, other] of [["ag-2", "overview"], ["add", "ag-2"], ["overview", "ag-2"]]) {
        it(`toggles the panel on ${which} and switches to ${other} without closing`, async () => {
          await mount();
          // Standing start: a closed panel, whatever the layout opens with.
          if (panelOut()) await press(selected()[0]);
          expect(panelOut()).toBe(false);

          await press(which);
          expect(panelOut()).toBe(true);
          expect(shows()).toBe(SHOWN[which]);
          expect(selected()).toEqual([which]);

          await press(which);
          expect(panelOut()).toBe(false);
          expect(selected()).toEqual([which]);

          await press(which);
          expect(panelOut()).toBe(true);
          expect(shows()).toBe(SHOWN[which]);

          await press(other);
          expect(panelOut()).toBe(true);
          expect(shows()).toBe(SHOWN[other]);
          expect(selected()).toEqual([other]);

          await press(which);
          expect(panelOut()).toBe(true);
          expect(shows()).toBe(SHOWN[which]);

          await press(other);
          await press(other);
          expect(panelOut()).toBe(false);
          await press(which);
          expect(panelOut()).toBe(true);
          expect(shows()).toBe(SHOWN[which]);
        });
      }

      it("goes chat → overview → chat and ends with the chat open", async () => {
        await mount();
        await press("ag-1");
        if (!panelOut()) await press("ag-1");
        expect(shows()).toBe("Fix login redirect");
        await press("overview");
        expect(shows()).toBe("overview");
        await press("ag-1");
        expect(panelOut()).toBe(true);
        expect(shows()).toBe("Fix login redirect");
        expect(selected()).toEqual(["ag-1"]);
      });

      it("closes the open overview on its own control rather than showing the chat behind it", async () => {
        await mount();
        await press("overview");
        expect(shows()).toBe("overview");
        await press("overview");
        expect(panelOut()).toBe(false);
        expect(selected()).toEqual(["overview"]);
        expect(railHost().querySelector("#rail-overview")).toBeNull();
      });
    });
  }

  it("is one panel: the overview is a body of #rail-panel, not a second element", async () => {
    await mount();
    await press("overview");
    expect(railHost().querySelectorAll("#rail-panel")).toHaveLength(1);
    expect(railHost().querySelector("#rail-overview")).toBeNull();
    expect(panel().querySelector(".rail-head .rail-who").textContent).toContain("Agents");
  });

  it("says the overview's control is expanded and controls the panel, like every bubble", async () => {
    await mount();
    const toggle = control("overview");
    expect(toggle.getAttribute("aria-controls")).toBe("rail-panel");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    await press("overview");
    expect(control("overview").getAttribute("aria-expanded")).toBe("true");
    expect(control("ag-1").getAttribute("aria-expanded")).toBe("false");
    await press("overview");
    expect(control("overview").getAttribute("aria-expanded")).toBe("false");
  });

  it("anchors the popover's notch on the overview's control", async () => {
    atWidth(390);
    await mount();
    await press("overview");
    expect(panelOut()).toBe(true);
    expect(railHost().classList.contains("rail-popover")).toBe(true);
    expect(panel().dataset.anchor).toBe("overview");
    expect(panel().style.getPropertyValue("--rail-anchor")).toBe("0px");
    await press("add");
    expect(panel().dataset.anchor).toBe("add");
    await press("ag-2");
    expect(panel().dataset.anchor).toBe("ag-2");
  });

  it("puts the overview away on Escape and an outside press, as it does a chat", async () => {
    atWidth(390);
    await mount();
    await press("overview");
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await flush();
    expect(panelOut()).toBe(false);
    await press("overview");
    document.body.append(document.createElement("button"));
    document.body.lastElementChild.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    await flush();
    expect(panelOut()).toBe(false);
    expect(selected()).toEqual(["overview"]);
  });

  it("keeps an open overview through a push", async () => {
    await mount();
    await press("overview");
    await pushRow(branchRow({ agents: [agent({ unread_count: 2 }), agent({ id: "ag-2", ordinal: 2 })] }));
    expect(panelOut()).toBe(true);
    expect(shows()).toBe("overview");
    expect(selected()).toEqual(["overview"]);
  });

  it("prioritizes the visible remembered conversation without a route agent", async () => {
    await mount();
    await press("ag-2");
    rail.dispose();
    expect(visibleSyncThread("dev-1")).toBeNull();
    rail = mountAgentRail(railHost(), railAddress());
    await waitForRailPaint(() => expect(panel() && shows()).toBe("Polish the rail"));
    expect(visibleSyncThread("dev-1")).toMatchObject({ entityId: "run-3", agentId: "ag-2" });
    expect(visibleSyncThread("dev-2")).toBeNull();
    await press("overview");
    expect(visibleSyncThread("dev-1")).toBeNull();
    await press("ag-1");
    expect(visibleSyncThread("dev-1")).toMatchObject({ entityId: "run-3", agentId: "ag-1" });
    rail.collapse();
    await flush();
    expect(visibleSyncThread("dev-1")).toBeNull();
  });

  it("keeps an open overview through a remount", async () => {
    await mount();
    await press("overview");
    rail.dispose();
    rail = mountAgentRail(railHost(), railAddress());
    await waitForRailPaint(() => expect(panel()?.querySelector(".rail-overview-list")).toBeTruthy());
    expect(selected()).toEqual(["overview"]);
    await press("ag-2");
    rail.dispose();
    rail = mountAgentRail(railHost(), railAddress());
    await waitForRailPaint(() => expect(panel() && shows()).toBe("Polish the rail"));
  });

  it("opens a row's agent in the same panel, the move its bubble makes", async () => {
    await mount();
    await press("overview");
    await waitForRailPaint(() => expect(railHost().querySelector('[data-overview-agent="ag-2"]')).toBeTruthy());
    railHost().querySelector('[data-overview-agent="ag-2"]').click();
    await flush();
    expect(panelOut()).toBe(true);
    expect(shows()).toBe("Polish the rail");
    expect(selected()).toEqual(["ag-2"]);
  });
});

// The reviewer's headline complaint: switching workspaces showed a rail with
// nothing in it until a round trip came back. The rail reads the cache and
// nothing else now — the strip and the conversation are on the first frame,
// and a row arriving moves them without anything being asked of the machine.
describe("the rail over a machine that is asked nothing", () => {
  const said = (sequence, body) => ({
    id: `m-${sequence}`,
    type: "message",
    data: { sequence, role: "agent", body, created_at: "2026-08-30T12:00:00Z" },
  });
  const three = () => [agent(), agent({ id: "ag-2", ordinal: 2 }), agent({ id: "ag-3", ordinal: 3 })];

  it("registers project and agent metadata scopes for an ordinary workspace rail", async () => {
    payload = {
      kind: "workspace", project_id: "p1", workspace_id: "ws-secrets", entity_id: "run-3",
      agents: [agent({ conversation_id: "conversation-secrets", thread_id: "thread-secrets" })],
      run: { run_id: "run-3", thread: { items: [], sessions: [] } },
    };
    const stops = [];
    const secretMetadataCache = {
      track: vi.fn(() => {
        const stop = vi.fn();
        stops.push(stop);
        return stop;
      }),
    };
    await writeRailBoard({
      projects: [{ project_id: "p1", name: "build" }],
      workspaces: [{ id: "ws-secrets", project_id: "p1", name: "Secrets", entity_id: "run-3" }],
    });

    await mount({
      kind: "workspace", projectId: "p1", workspaceId: "ws-secrets", secretMetadataCache,
      openAgentId: "ag-1", panelOpen: true,
    });

    expect(secretMetadataCache.track).toHaveBeenCalledWith({ projectId: "p1" }, expect.any(Object));
    expect(secretMetadataCache.track).toHaveBeenCalledWith({
      projectId: "p1", ownerId: "run-3", agentId: "ag-1",
      conversationId: "conversation-secrets", generation: "thread-secrets", draftId: null,
    }, expect.any(Object));

    expect(railHost().querySelector('[data-bubble="project"]')).toBeNull();
    railHost().querySelector(".rail-overview-toggle").click();
    await waitForRailPaint(() => expect(panel()?.querySelector(".rail-overview-list")).toBeTruthy());
    expect(panel().querySelector(".rail-overview-up")).toBeNull();
    expect(panel().querySelector("[data-overview-scope]")).toBeNull();
    expect(panel().querySelector('[aria-label="Project agents"]')).toBeNull();
    rail.dispose();
    rail = null;
    expect(stops).toHaveLength(2);
    stops.forEach((stop) => expect(stop).toHaveBeenCalledOnce());
  });

  it("registers metadata scopes when a task rail learns its project from the task", async () => {
    payload = {
      task_id: "plan-1", project_id: "p1",
      agents: [agent({ conversation_id: "conversation-task-secret", thread_id: "thread-task-secret" })],
      thread: { items: [], sessions: [] },
    };
    const stops = [];
    const secretMetadataCache = {
      track: vi.fn(() => {
        const stop = vi.fn();
        stops.push(stop);
        return stop;
      }),
    };

    rail = mountAgentRail(railHost(), railAddress({
      kind: "task", projectId: null, taskId: "plan-1", secretMetadataCache,
    }));

    await vi.waitFor(() => expect(secretMetadataCache.track).toHaveBeenCalledWith(
      { projectId: "p1" }, expect.any(Object),
    ));
    expect(secretMetadataCache.track).toHaveBeenCalledWith({
      projectId: "p1", ownerId: "plan-1", agentId: "ag-1",
      conversationId: "conversation-task-secret", generation: "thread-task-secret", draftId: null,
    }, expect.any(Object));
    rail.dispose();
    rail = null;
    expect(stops).toHaveLength(2);
    stops.forEach((stop) => expect(stop).toHaveBeenCalledOnce());
  });

  it("tracks a branch route's secret scopes without adding project overview UI", async () => {
    payload = branchRow({
      agents: [agent({ conversation_id: "conversation-branch", thread_id: "thread-branch" })],
    });
    const stops = [];
    const secretMetadataCache = {
      track: vi.fn(() => {
        const stop = vi.fn();
        stops.push(stop);
        return stop;
      }),
    };

    await mount({ secretMetadataCache, openAgentId: "ag-1", panelOpen: true });

    expect(secretMetadataCache.track).toHaveBeenCalledWith({ projectId: "p1" }, expect.any(Object));
    expect(secretMetadataCache.track).toHaveBeenCalledWith({
      projectId: "p1", ownerId: "run-3", agentId: "ag-1",
      conversationId: "conversation-branch", generation: "thread-branch", draftId: null,
    }, expect.any(Object));
    railHost().querySelector(".rail-overview-toggle").click();
    await waitForRailPaint(() => expect(panel()?.querySelector(".rail-overview-list")).toBeTruthy());
    await vi.waitFor(() => expect([...panel().querySelectorAll(".rail-overview-section")]
      .map((section) => section.getAttribute("aria-label"))).toEqual(["Agents"]));
    expect(panel().querySelector(".rail-overview-up")).toBeNull();
    expect(panel().querySelector("[data-overview-scope]")).toBeNull();
    rail.dispose();
    rail = null;
    expect(stops).toHaveLength(2);
    stops.forEach((stop) => expect(stop).toHaveBeenCalledOnce());
  });

  it("paints the agents and the conversation the disk holds, with no context live at all", async () => {
    payload = branchRow({ agents: three(), run: { run_id: "run-3", thread: { items: [said(1, "what was said")] } } });
    // Nothing is answering: no device session, and every call left hanging.
    resetDeviceContexts();
    bridge.call = vi.fn(async (method, params) => {
      calls.push({ method, params });
      return new Promise(() => {});
    });

    await mount();

    expect(bubbles().map((bubble) => bubble.dataset.agent)).toEqual(["ag-1", "ag-2", "ag-3", ""]);
    expect(railHost().querySelector("#rail-body").textContent).toContain("what was said");
  });

  // A rail can be on screen before this machine has a row for the work item at
  // all — the reader deep-linked into a branch, and the first sync pass is
  // still running. The rail stands up on what arrives rather than waiting for
  // something to press.
  it("takes up the row when one arrives for a work item the disk did not hold", async () => {
    await wipeCache();
    await wipeUiRecords();
    payload = branchRow({ agents: [agent(), agent({ id: "ag-2", ordinal: 2 })] });
    rail = mountAgentRail(railHost(), railAddress());
    await flush();
    expect(bubbles().map((bubble) => bubble.dataset.agent)).toEqual([""]);

    await writeRailWorkItem(payload);
    await flush();

    expect(bubbles().map((bubble) => bubble.dataset.agent)).toEqual(["ag-1", "ag-2", ""]);
  });

  it("never takes a painted cold-start conversation down during a sync rewrite", async () => {
    await mount();
    const body = railHost().querySelector("#rail-body");
    expect(body.querySelector(".thread-empty")).toBeTruthy();

    const states = [];
    const observer = new MutationObserver(() => {
      states.push({
        empty: !!body.querySelector(".thread-empty"),
        text: body.textContent,
      });
    });
    observer.observe(body, { childList: true, subtree: true, characterData: true });

    await writeRailThread("run-3", "ag-1", { items: [said(1, "first sync paint")] });
    await flush();
    expect(body.textContent).toContain("first sync paint");
    const paintedAt = states.findIndex((state) => state.text.includes("first sync paint"));
    expect(paintedAt).toBeGreaterThanOrEqual(0);

    // A cache lifetime pass can announce the entity deletion before its
    // ordered thread read writes the replacement window. The live timeline is
    // retained across that gap and then reconciled to the fresh record.
    await evictEntity("dev-1", "run-3");
    await flush();
    expect(body.textContent).toContain("first sync paint");
    await writeRailThread("run-3", "ag-1", {
      items: [said(1, "first sync paint"), said(2, "second sync paint")],
    });
    await flush();

    observer.disconnect();
    expect(states.slice(paintedAt).some((state) => state.empty)).toBe(false);
    expect(body.textContent).toContain("second sync paint");
  });

  it("adds the bubble a row brings without asking anything", async () => {
    payload = branchRow({ agents: three() });
    await mount();
    // The mount's own read of the open agent's cold conversation is not the
    // push's: let it go out before the calls are cleared.
    await waitForCall("thread.page");
    expect(callsTo("thread.page")).toHaveLength(1);
    calls.length = 0;

    await pushRow(branchRow({ agents: [...three(), agent({ id: "ag-4", ordinal: 4 })] }));

    await waitForRailPaint(() => expect(bubbles().map((bubble) => bubble.dataset.agent)).toEqual(["ag-1", "ag-2", "ag-3", "ag-4", ""]));
    expect(calls).toEqual([]);
  });

  it("reads only cold conversations off the wire where the board writes the work item row", async () => {
    payload = branchRow({ agents: three() });
    // Changing selection can cancel a cold read that is still checking disk.
    await mount({}, () => waitForCall("thread.page"));
    bubbles()[1].click();
    await waitForCall("thread.page", 2);
    await writeRailWorkItem(branchRow({ agents: three().slice(0, 2) }));
    await waitForRailPaint(() => expect(bubbles().map((bubble) => bubble.dataset.agent)).toEqual(["ag-1", "ag-2", ""]));

    const workItemReads = ["branch.get", "task.get", "run.get", "workspace.get"];
    expect(calls.filter((call) => workItemReads.includes(call.method))).toEqual([]);
    expect(callsTo("thread.page").map((call) => call.params)).toEqual([
      { entity_id: "run-3", agent_id: "ag-1", limit: LATEST_THREAD_ITEMS },
      { entity_id: "run-3", agent_id: "ag-2", limit: LATEST_THREAD_ITEMS },
    ]);
  });

  // A task left the board (bridge board/views.rs), so nothing pushes one a
  // row and nothing ever writes one: the cache holds no work item a rail on a
  // task could stand on. Its own read is what answers who its agents are, and
  // the rail makes it once — on mount, never on a clock. Stage 9 takes the
  // task surface cache-only and this goes with it.
  it("asks a task for its agents, because nothing writes a task a row", async () => {
    await wipeCache();
    await wipeUiRecords();
    await writeRailThread("plan-1", "ag-1", { items: [said(1, "on the task")] });
    payload = { task_id: "plan-1", project_id: "p1", agents: [agent()], thread: { items: [said(1, "on the task")] } };
    rail = mountAgentRail(railHost(), railAddress({ kind: "task", projectId: "p1", taskId: "plan-1" }));
    // The roster comes back from task.get and the conversation off the cache:
    // wait for what they paint, not a count of turns.
    await waitForRailPaint(() => expect(railHost().querySelector("#rail-body").textContent).toContain("on the task"));

    // One bubble and no `+`: a task carries exactly one agent.
    await waitForRailPaint(() => expect(bubbles().map((bubble) => bubble.dataset.agent)).toEqual(["ag-1"]));
    expect(callsTo("task.get")).toHaveLength(1);
    expect(calls.filter((call) => ["branch.get", "run.get", "workspace.get"].includes(call.method))).toEqual([]);
  });

  it("paints a remembered cached conversation before the roster arrives, then falls back in the same frame", async () => {
    await wipeCache();
    await wipeUiRecords();
    chatRepository.railView("task:plan-1").chooseAgent("ag-remembered");
    await writeRailThread("plan-1", "ag-remembered", { items: [said(1, "remembered cached words")] });
    await writeRailThread("plan-1", "ag-first", { items: [said(1, "first delivered agent words")] });
    let deliverRoster;
    bridge.call = vi.fn(async (method, params) => {
      calls.push({ method, params });
      if (method === "models.list") return CATALOG;
      if (method === "task.get") return new Promise((resolve) => { deliverRoster = resolve; });
      return {};
    });

    rail = mountAgentRail(railHost(), railAddress({ kind: "task", projectId: "p1", taskId: "plan-1" }));
    await flush();

    const body = railHost().querySelector("#rail-body");
    expect(body.textContent).toContain("remembered cached words");
    expectHeldComposer();

    deliverRoster({
      task_id: "plan-1",
      project_id: "p1",
      agents: [agent({ id: "ag-first", ordinal: 1 })],
    });
    await flush();

    expect(railHost().querySelector("#rail-body")).toBe(body);
    expect(body.textContent).toContain("first delivered agent words");
    expect(bubbles().find((bubble) => bubble.dataset.agent === "ag-first").classList).toContain("active");
    expect(railHost().querySelector("#railinput")).not.toBeNull();
  });

  it("reads a workspace transcript from cache before its roster row exists", async () => {
    await wipeCache();
    await wipeUiRecords();
    chatRepository.railView("workspace:ws-late").chooseAgent("ag-remembered");
    await writeRailBoard({
      projects: [{ project_id: "p1", name: "build" }],
      workspaces: [{ id: "ws-late", project_id: "p1", name: "late", entity_id: "run-3" }],
    });
    await writeRailThread("run-3", "ag-remembered", { items: [said(1, "workspace words before roster")] });
    await writeRailThread("run-3", "ag-first", { items: [said(1, "workspace fallback words")] });

    rail = mountAgentRail(railHost(), railAddress({ kind: "workspace", projectId: "p1", workspaceId: "ws-late" }));
    await flush();
    const body = railHost().querySelector("#rail-body");
    expect(body.textContent).toContain("workspace words before roster");
    expectHeldComposer();

    await writeRailWorkItem(branchRow({ agents: [agent({ id: "ag-first", ordinal: 1 })] }));
    await flush();
    expect(railHost().querySelector("#rail-body")).toBe(body);
    expect(body.textContent).toContain("workspace fallback words");
    expect(panel().querySelector(".rail-who-name").textContent).toBe("Agent 1");
    expect(railHost().querySelector("#railinput")).not.toBeNull();
  });

  const settleCapturedConversationReads = async () => {
    for (let round = 0; round < 8; round += 1) {
      const count = conversationReadReceipts.cacheReads.length + conversationReadReceipts.windows.length;
      await Promise.allSettled(conversationReadReceipts.cacheReads.map(({ promise }) => promise));
      await Promise.allSettled(conversationReadReceipts.windows);
      if (count === conversationReadReceipts.cacheReads.length + conversationReadReceipts.windows.length) return;
    }
  };

  it("keeps the current incarnation B when a retired same-address seed A completes late", async () => {
    lazy.enabled = true;
    conversationReadReceipts.enabled = true;
    chatRepository.railView("workspace:ws-reordered-seed").chooseAgent("ag-1");
    await writeRailBoard({ projects: [{ project_id: "p1", name: "build" }],
      workspaces: [{ id: "ws-reordered-seed", project_id: "p1", name: "Quiet work", entity_id: "run-3" }] });
    const cache = await import("../src/core/localCache.js");
    const originalRead = cache.readCached;
    const heldSeeds = [];
    let releaseObservers, releaseWire;
    const observerGate = new Promise((resolve) => { releaseObservers = resolve; });
    const wireGate = new Promise((resolve) => { releaseWire = resolve; });
    const readSpy = vi.spyOn(cache, "readCached").mockImplementation((address) => {
      const reader = conversationReadReceipts.readingCache;
      const windowRead = conversationReadReceipts.readingWindow;
      const reading = originalRead(address);
      if (address.kind !== "thread" || address.entityId !== "run-3" || address.sub !== "ag-1" || windowRead) return reading;
      // Repository generation observations legitimately lag the visible cache
      // reader. Hold their real read results, not generation checks themselves.
      if (!reader) return reading.then(async (record) => { await observerGate; return record; });
      return reading.then(async (record) => {
        if (record?.value?.thread_id !== "incarnation-a") return record;
        let release;
        const gate = new Promise((resolve) => { release = resolve; });
        heldSeeds.push({ reader, release });
        await gate;
        return record;
      });
    });
    const originalCall = bridge.call;
    bridge.call = vi.fn((method, params) => {
      if (method !== "thread.page") return originalCall(method, params);
      calls.push({ method, params });
      return wireGate.then(() => ({ thread_id: params.thread_id, items: [said(2, "Current B wire reply")], has_more: false, thread_last_sequence: 2 }));
    });
    try {
      await writeRailThread("run-3", "ag-1", { items: [said(1, "Retired incarnation A")], thread_id: "incarnation-a" });
      rail = mountAgentRail(railHost(), railAddress({ kind: "workspace", projectId: "p1", workspaceId: "ws-reordered-seed" }));
      await vi.waitFor(() => expect(heldSeeds.length).toBeGreaterThan(0));
      const oldReader = conversationReadReceipts.seeds.at(-1).cache;
      const cacheCount = conversationReadReceipts.caches.length;
      await writeRailWorkItem({ run_id: "run-3", project_id: "p1", agents: [agent({ watched: false })] });
      await vi.waitFor(() => expect(conversationReadReceipts.caches.length).toBeGreaterThan(cacheCount));
      const canonical = conversationReadReceipts.caches.at(-1).cache;
      await vi.waitFor(() => expect(heldSeeds.some(({ reader }) => reader === canonical)).toBe(true));
      // The old watcher has been retired before B is published, so its pending
      // A read remains a genuine same-address, ID-less read rather than stale
      // work invalidated by its own reread serial or a different-agent check.
      await writeRailThread("run-3", "ag-1", { items: [said(1, "Current incarnation B")], thread_id: "incarnation-b" });
      await waitForRailPaint(() => expect(railHost().querySelector("#rail-body")?.textContent).toContain("Current incarnation B"));
      heldSeeds.filter(({ reader }) => reader === canonical).forEach(({ release }) => release());
      await Promise.all(conversationReadReceipts.seeds.filter(({ cache }) => cache === canonical).map(({ promise }) => promise));
      await vi.waitFor(() => expect(callsTo("thread.page")).toHaveLength(1));
      expect(callsTo("thread.page")[0].params.thread_id).toBe("incarnation-b");
      heldSeeds.filter(({ reader }) => reader === oldReader).forEach(({ release }) => release());
      await Promise.all(conversationReadReceipts.seeds.filter(({ cache }) => cache === oldReader).map(({ promise }) => promise));
      feedSubscribers.forEach((subscriber) => subscriber(feedSnapshot));
      // Await dispatch for every real window-read invocation already admitted;
      // never infer completion from the old cached text still being painted.
      await vi.waitFor(() => expect(callsTo("thread.page")).toHaveLength(conversationReadReceipts.windowRequests.length));
      expect(conversationReadReceipts.windowRequests.map(({ threadId }) => threadId)).toEqual(["incarnation-b"]);
      expect(callsTo("thread.page").map(({ params }) => params.thread_id)).toEqual(["incarnation-b"]);
      expect(railHost().querySelector("#rail-body")?.textContent).toContain("Current incarnation B");
      expect(railHost().querySelector("#rail-body")?.textContent).not.toContain("Retired incarnation A");
    } finally {
      heldSeeds.forEach(({ release }) => release());
      releaseObservers(); releaseWire();
      await settleCapturedConversationReads();
      readSpy.mockRestore();
      conversationReadReceipts.enabled = false;
    }
  });

  it("rejects an agent A seed after the selected conversation switches to agent B", async () => {
    lazy.enabled = true;
    conversationReadReceipts.enabled = true;
    payload = branchRow({ agents: [agent({ watched: true, thread_id: "agent-a-thread" }), agent({ id: "ag-2", ordinal: 2, watched: true, thread_id: "agent-b-thread" })] });
    await writeRailWorkItem(payload);
    await writeRailThread("run-3", "ag-1", { items: [said(1, "Agent A history")], thread_id: "agent-a-thread" });
    await writeRailThread("run-3", "ag-2", { items: [said(1, "Agent B history")], thread_id: "agent-b-thread" });
    const cache = await import("../src/core/localCache.js");
    const originalRead = cache.readCached;
    let releaseA;
    const gate = new Promise((resolve) => { releaseA = resolve; });
    let waiting = false;
    const readSpy = vi.spyOn(cache, "readCached").mockImplementation((address) => {
      const reading = originalRead(address);
      if (!conversationReadReceipts.readingCache || address.kind !== "thread" || address.sub !== "ag-1") return reading;
      waiting = true;
      return reading.then(async (record) => { await gate; return record; });
    });
    const originalCall = bridge.call;
    bridge.call = vi.fn((method, params) => {
      if (method !== "thread.page") return originalCall(method, params);
      calls.push({ method, params });
      return { thread_id: params.thread_id, items: [], has_more: false, thread_last_sequence: 1 };
    });
    try {
      rail = mountAgentRail(railHost(), railAddress({ openAgentId: "ag-1", panelOpen: true }));
      await vi.waitFor(() => expect(waiting).toBe(true));
      await waitForRailPaint(() => expect(railHost().querySelector('[data-bubble="agent"][data-agent="ag-2"]')).not.toBeNull());
      railHost().querySelector('[data-bubble="agent"][data-agent="ag-2"]').click();
      await waitForRailPaint(() => expect(railHost().querySelector("#rail-body")?.textContent).toContain("Agent B history"));
      releaseA();
      await settleCapturedConversationReads();
      expect(railHost().querySelector("#rail-body")?.textContent).toContain("Agent B history");
      expect(railHost().querySelector("#rail-body")?.textContent).not.toContain("Agent A history");
      expect(callsTo("thread.page").map(({ params }) => params.agent_id)).toEqual(["ag-2"]);
    } finally {
      releaseA();
      await settleCapturedConversationReads();
      readSpy.mockRestore();
      conversationReadReceipts.enabled = false;
    }
  });

  it("shares the actual pending legacy seed when lazy ownership activates on a warm mounted conversation", async () => {
    conversationReadReceipts.enabled = true;
    payload = branchRow({ agents: [agent({ watched: true, thread_id: "warm-thread" })] });
    await writeRailThread("run-3", "ag-1", { items: [said(1, "Unbroken warm cached paint")], thread_id: "warm-thread" });
    await mount({ openAgentId: "ag-1", panelOpen: true });
    await waitForRailPaint(() => expect(railHost().querySelector("#rail-body")?.textContent).toContain("Unbroken warm cached paint"));
    await settleCapturedConversationReads();
    railHost().querySelector(".rail-overview-toggle").click();
    await waitForRailPaint(() => expect(panel()?.querySelector(".rail-overview-list")).not.toBeNull());
    await settleCapturedConversationReads();
    conversationReadReceipts.seeds = []; conversationReadReceipts.cacheReads = [];
    conversationReadReceipts.windows = []; conversationReadReceipts.windowRequests = [];
    const cache = await import("../src/core/localCache.js");
    const originalRead = cache.readCached;
    let releaseRead;
    const gate = new Promise((resolve) => { releaseRead = resolve; });
    let actualSeedReads = 0;
    const readSpy = vi.spyOn(cache, "readCached").mockImplementation((address) => {
      const reading = originalRead(address);
      if (!conversationReadReceipts.readingCache || address.kind !== "thread" || address.sub !== "ag-1") return reading;
      actualSeedReads += 1;
      return reading.then(async (record) => { await gate; return record; });
    });
    const frames = [];
    let observer;
    const originalCall = bridge.call;
    bridge.call = vi.fn((method, params) => {
      if (method !== "thread.page") return originalCall(method, params);
      calls.push({ method, params });
      return { thread_id: params.thread_id, items: [], has_more: false, thread_last_sequence: 1 };
    });
    try {
      // A real return from overview resets the reader after the existing rail
      // has settled its owner and already painted this canonical history.
      await waitForRailPaint(() => expect(railHost().querySelector('[data-bubble="agent"][data-agent="ag-1"]')).not.toBeNull());
      railHost().querySelector('[data-bubble="agent"][data-agent="ag-1"]').click();
      await vi.waitFor(() => expect(actualSeedReads).toBe(1));
      expect(railHost().querySelector("#rail-body")?.textContent).toContain("Unbroken warm cached paint");
      frames.push(railHost().querySelector("#rail-body").textContent);
      observer = new MutationObserver(() => frames.push(railHost().querySelector("#rail-body")?.textContent || ""));
      observer.observe(railHost(), { childList: true, subtree: true, characterData: true });
      expect(callsTo("thread.page")).toHaveLength(0);
      lazy.enabled = true;
      feedSubscribers.forEach((subscriber) => subscriber(feedSnapshot));
      expect(actualSeedReads).toBe(1);
      releaseRead();
      await settleCapturedConversationReads();
      expect(callsTo("thread.page")).toHaveLength(1);
      expect(railHost().querySelector("#rail-body")?.textContent).toContain("Unbroken warm cached paint");
      expect(frames.every((text) => text.includes("Unbroken warm cached paint"))).toBe(true);
    } finally {
      releaseRead();
      await settleCapturedConversationReads();
      observer?.disconnect();
      readSpy.mockRestore();
      conversationReadReceipts.enabled = false;
    }
  });

  it("finishes an in-flight cache seed after the selected hidden chat resets its reader", async () => {
    lazy.enabled = true;
    conversationReadReceipts.enabled = true;
    payload = branchRow({ agents: [agent({ watched: true })] });
    const cachedItems = [said(1, "Seeded while the chat is hidden")];
    await writeRailWorkItem(payload);
    await writeRailThread("run-3", "ag-1", { items: cachedItems });
    const cache = await import("../src/core/localCache.js");
    const originalRead = cache.readCached;
    let releaseRead;
    const readGate = new Promise((resolve) => { releaseRead = resolve; });
    const heldReads = [];
    const readSpy = vi.spyOn(cache, "readCached").mockImplementation((address) => {
      const read = originalRead(address);
      if (address.entityId !== "run-3" || address.kind !== "thread" || address.sub !== "ag-1") return read;
      return read.then(async (record) => {
        heldReads.push(record);
        await readGate;
        return record;
      });
    });
    const hidden = vi.spyOn(document, "hidden", "get");
    try {
      rail = mountAgentRail(railHost(), railAddress({ openAgentId: "ag-1", panelOpen: true }));
      await vi.waitFor(() => expect(conversationReadReceipts.seeds.length).toBeGreaterThan(0));
      await vi.waitFor(() => expect(heldReads.length).toBeGreaterThan(0));
      const boundHistory = chatRepository.history("ag-1").threadCache;
      expect(boundHistory.readWindow()).toBeNull();
      const seeded = Promise.allSettled(conversationReadReceipts.seeds.map(({ promise }) => promise));
      hidden.mockReturnValue(true);
      railHost().querySelector(".rail-overview-toggle").click();
      await waitForRailPaint(() => expect(panel()?.querySelector(".rail-overview-list")).not.toBeNull());
      // This is a real same-agent openConversation reset. Hidden chat painting
      // returns before binding a replacement, leaving the old read in flight.
      railHost().querySelector('[data-bubble="agent"][data-agent="ag-1"]').click();
      expect(railHost().querySelector('[data-bubble="agent"][data-agent="ag-1"]').classList.contains("active")).toBe(true);
      releaseRead();
      expect((await seeded).every(({ status }) => status === "fulfilled")).toBe(true);
      expect(boundHistory.readWindow()?.items).toEqual(cachedItems);
      expect(callsTo("thread.page")).toHaveLength(0);
    } finally {
      releaseRead();
      await Promise.allSettled(conversationReadReceipts.seeds.map(({ promise }) => promise));
      await Promise.allSettled(conversationReadReceipts.windows);
      readSpy.mockRestore();
      hidden.mockRestore();
      conversationReadReceipts.enabled = false;
    }
  });

  const delayedRosterHandoff = async (rosterArrival, threadId = null, replyThreadId = threadId, activateLazy = false, expectedReads = 1) => {
    lazy.enabled = !activateLazy;
    conversationReadReceipts.enabled = true;
    chatRepository.railView("workspace:ws-delayed-roster").chooseAgent("ag-1");
    await writeRailBoard({
      projects: [{ project_id: "p1", name: "build" }],
      workspaces: [{ id: "ws-delayed-roster", project_id: "p1", name: "Quiet work", entity_id: "run-3" }],
    });
    await writeRailThread("run-3", "ag-1", { items: [said(1, "Cached before the roster")], ...(threadId ? { thread_id: threadId } : {}) });
    let deliverPage;
    const delayedPage = new Promise((resolve) => { deliverPage = resolve; });
    const original = bridge.call;
    bridge.call = vi.fn((method, params) => {
      if (method !== "thread.page") return original(method, params);
      calls.push({ method, params });
      return delayedPage;
    });
    const releasePage = () => deliverPage({ items: [said(2, "Fresh open-time words")], has_more: false, thread_last_sequence: 2, ...(replyThreadId ? { thread_id: replyThreadId } : {}) });
    const frames = [];
    let observer;
    try {
      rail = mountAgentRail(railHost(), railAddress({ kind: "workspace", projectId: "p1", workspaceId: "ws-delayed-roster" }));
      await waitForRailPaint(() => expect(railHost().querySelector("#rail-body")?.textContent).toContain("Cached before the roster"));
      observer = new MutationObserver(() => {
        const body = railHost().querySelector("#rail-body");
        frames.push({ empty: !body || !!body.querySelector(".thread-empty"), text: body?.textContent || "" });
      });
      observer.observe(railHost(), { childList: true, subtree: true, characterData: true });
      if (activateLazy) {
        const mountedReader = conversationReadReceipts.caches.at(-1).cache;
        expect(callsTo("thread.page")).toHaveLength(0);
        lazy.enabled = true;
        // Repaint the existing cached conversation as ownership becomes lazy;
        // no roster or replacement reader has been supplied by the greeting.
        feedSubscribers.forEach((subscriber) => subscriber(feedSnapshot));
        await vi.waitFor(() => expect(callsTo("thread.page").length).toBeGreaterThan(0));
        expect(conversationReadReceipts.caches.at(-1).cache).toBe(mountedReader);
      } else await vi.waitFor(() => expect(callsTo("thread.page").length).toBeGreaterThan(0));
      if (rosterArrival === "after") {
        releasePage();
        await waitForRailPaint(() => expect(railHost().querySelector("#rail-body")?.textContent).toContain("Fresh open-time words"));
        await Promise.all(conversationReadReceipts.windows);
      }
      const firstReader = conversationReadReceipts.seeds.at(-1).cache;
      const seedCount = conversationReadReceipts.seeds.length;
      // Publishing the roster replaces the transient history with its canonical
      // controller, while the visible conversation and opening stay the same.
      await writeRailWorkItem({ run_id: "run-3", project_id: "p1", agents: [agent({ watched: false, ...(replyThreadId ? { thread_id: replyThreadId } : {}) })] });
      await vi.waitFor(() => expect(conversationReadReceipts.seeds.slice(seedCount).some(({ cache }) => cache !== firstReader)).toBe(true));
      // watchConversation registered its await before this test. Once the real
      // canonical seed resolves, its continuation has entered any new read.
      await Promise.all(conversationReadReceipts.seeds.slice(seedCount).map(({ promise }) => promise));
      await waitForRailPaint(() => expect(headWho()).toBe(TOPICS["ag-1"]));
      await waitForRailPaint(() => expect(railHost().querySelector("#railinput")).not.toBeNull());
      expect(callsTo("workspace.get")).toHaveLength(0);
      expect(railHost().querySelector("#rail-body")?.textContent).toContain(rosterArrival === "before" ? "Cached before the roster" : "Fresh open-time words");
      expect(callsTo("thread.page")).toHaveLength(expectedReads);
      releasePage();
      await Promise.all(conversationReadReceipts.windows);
      await waitForRailPaint(() => expect(railHost().querySelector("#rail-body")?.textContent).toContain("Fresh open-time words"));
      expect(callsTo("thread.page")).toHaveLength(expectedReads);
      expect(frames.length).toBeGreaterThan(0);
      expect(frames.some((frame) => frame.empty || !/Cached before the roster|Fresh open-time words/.test(frame.text))).toBe(false);
    } finally {
      releasePage();
      await Promise.allSettled(conversationReadReceipts.windows);
      observer?.disconnect();
      conversationReadReceipts.enabled = false;
    }
  };

  it.each(["before", "after"])("revalidates one logical conversation opening when its roster arrives %s the delayed first page", async (rosterArrival) => {
    await delayedRosterHandoff(rosterArrival);
  });

  it.each(["before", "after"])("revalidates one cached incarnation when its matching roster arrives %s the delayed first page", async (rosterArrival) => {
    await delayedRosterHandoff(rosterArrival, "cached-thread-a");
    expect(callsTo("thread.page")[0].params.thread_id).toBe("cached-thread-a");
  });

  it.each(["before", "after"])("revalidates once when lazy ownership activates before the matching roster arrives %s the first reply", async (rosterArrival) => {
    await delayedRosterHandoff(rosterArrival, "activated-thread-a", "activated-thread-a", true);
    expect(callsTo("thread.page")[0].params.thread_id).toBe("activated-thread-a");
  });

  it.each(["before", "after"])("holds an id-less cached window without relabelling when the roster arrives %s the first reply", async (arrival) => {
    lazy.enabled = true;
    conversationReadReceipts.enabled = true;
    chatRepository.railView("workspace:ws-legacy-opening").chooseAgent("ag-1");
    await writeRailBoard({
      projects: [{ project_id: "p1", name: "build" }],
      workspaces: [{ id: "ws-legacy-opening", project_id: "p1", name: "Quiet work", entity_id: "run-3" }],
    });
    const address = { deviceId: "dev-1", entityId: "run-3", kind: "thread", sub: "ag-1" };
    await writeRailThread("run-3", "ag-1", { items: [said(100, "Unversioned cached paint")] });
    let release;
    const page = new Promise((resolve) => { release = () => resolve({
      thread_id: "roster-thread-b", items: [said(101, "Arriving legacy words")],
      thread_last_sequence: 101, has_more: false,
    }); });
    const original = bridge.call;
    bridge.call = vi.fn((method, params) => {
      if (method !== "thread.page") return original(method, params);
      calls.push({ method, params });
      return page;
    });
    const frames = [];
    let observer;
    try {
      rail = mountAgentRail(railHost(), railAddress({ kind: "workspace", projectId: "p1", workspaceId: "ws-legacy-opening" }));
      await waitForRailPaint(() => expect(railHost().querySelector("#rail-body")?.textContent).toContain("Unversioned cached paint"));
      await vi.waitFor(() => expect(callsTo("thread.page")).toHaveLength(1));
      observer = new MutationObserver(() => {
        const body = railHost().querySelector("#rail-body");
        frames.push({ empty: !body || !!body.querySelector(".thread-empty"), text: body?.textContent || "" });
      });
      observer.observe(railHost(), { childList: true, subtree: true, characterData: true });
      if (arrival === "after") {
        release();
        await Promise.all(conversationReadReceipts.windows);
        const beforeRoster = (await readCached(address)).value;
        expect(beforeRoster.thread_id).toBeUndefined();
        expect(beforeRoster.items.some(({ data }) => data.sequence === 100)).toBe(true);
      }
      const oldReader = conversationReadReceipts.seeds.at(-1).cache;
      const seedCount = conversationReadReceipts.seeds.length;
      await writeRailWorkItem({ run_id: "run-3", project_id: "p1", agents: [agent({ watched: false, thread_id: "roster-thread-b" })] });
      await vi.waitFor(() => expect(conversationReadReceipts.seeds.slice(seedCount).some(({ cache }) => cache !== oldReader)).toBe(true));
      await Promise.all(conversationReadReceipts.seeds.slice(seedCount).map(({ promise }) => promise));
      expect(railHost().querySelector("#rail-body")?.textContent).toMatch(/Unversioned cached paint|Arriving legacy words/);
      release();
      await Promise.all(conversationReadReceipts.windows);
      await vi.waitFor(async () => expect((await readCached(address)).value.items.some(({ data }) => data.sequence === 101)).toBe(true));
      await Promise.all(conversationReadReceipts.windows);
      expect(callsTo("thread.page").length).toBeLessThanOrEqual(2);
      expect(callsTo("thread.page").map(({ params }) => params.thread_id)).toEqual([undefined, "roster-thread-b"]);
      const stored = (await readCached(address)).value;
      expect(stored.thread_id).toBeUndefined();
      expect(stored.items.some(({ data }) => data.sequence === 100)).toBe(true);
      expect(frames.length).toBeGreaterThan(0);
      expect(frames.some((frame) => frame.empty || !/Unversioned cached paint|Arriving legacy words/.test(frame.text))).toBe(false);
    } finally {
      release();
      await Promise.allSettled(conversationReadReceipts.windows);
      observer?.disconnect();
      conversationReadReceipts.enabled = false;
    }
  });

  it("reads a different incarnation when the roster replaces a cached thread", async () => {
    lazy.enabled = true;
    conversationReadReceipts.enabled = true;
    chatRepository.railView("workspace:ws-changed-thread").chooseAgent("ag-1");
    await writeRailBoard({
      projects: [{ project_id: "p1", name: "build" }],
      workspaces: [{ id: "ws-changed-thread", project_id: "p1", name: "Quiet work", entity_id: "run-3" }],
    });
    await writeRailThread("run-3", "ag-1", { items: [said(1, "Cached incarnation A")], thread_id: "cached-thread-a", thread_generation_revision: 1 });
    const original = bridge.call;
    bridge.call = vi.fn((method, params) => {
      if (method !== "thread.page") return original(method, params);
      calls.push({ method, params });
      return { thread_id: params.thread_id, thread_generation_revision: params.thread_id === "cached-thread-a" ? 1 : 2,
        items: [said(2, params.thread_id === "cached-thread-a" ? "Fresh incarnation A" : "Fresh incarnation B")], has_more: false, thread_last_sequence: 2 };
    });
    try {
      rail = mountAgentRail(railHost(), railAddress({ kind: "workspace", projectId: "p1", workspaceId: "ws-changed-thread" }));
      await waitForRailPaint(() => expect(railHost().querySelector("#rail-body")?.textContent).toContain("Fresh incarnation A"));
      await Promise.all(conversationReadReceipts.windows);
      // A reset's authoritative generation publication precedes the new page;
      // threadSync must continue refusing foreign B pages over a held A record.
      await writeRailThread("run-3", "ag-1", { items: [], thread_id: "roster-thread-b", thread_generation_revision: 2 });
      await writeRailWorkItem({ run_id: "run-3", project_id: "p1", agents: [agent({ watched: false, thread_id: "roster-thread-b", thread_generation_revision: 2 })] });
      await vi.waitFor(() => expect(callsTo("thread.page")).toHaveLength(2));
      await Promise.all(conversationReadReceipts.windows);
      await waitForRailPaint(() => expect(railHost().querySelector("#rail-body")?.textContent).toContain("Fresh incarnation B"));
      expect(callsTo("thread.page").map(({ params }) => params.thread_id)).toEqual(["cached-thread-a", "roster-thread-b"]);
      expect((await readCached({ deviceId: "dev-1", entityId: "run-3", kind: "thread", sub: "ag-1" })).value.thread_id).toBe("roster-thread-b");
    } finally {
      await Promise.allSettled(conversationReadReceipts.windows);
      conversationReadReceipts.enabled = false;
    }
  });

  it("reads history when another tab repairs a stale transcript under the same roster", async () => {
    lazy.enabled = true;
    payload = branchRow({ agents: [agent({ thread_id: "thread-next", thread_generation_revision: 2 })] });
    await writeRailThread("run-3", "ag-1", { items: [said(1, "Old history")], thread_id: "thread-old", thread_generation_revision: 1 });
    const original = bridge.call;
    bridge.call = vi.fn((method, params) => {
      if (method !== "thread.page") return original(method, params);
      calls.push({ method, params });
      return { thread_id: "thread-next", thread_generation_revision: 2, items: [said(1, "New history")], thread_last_sequence: 1 };
    });

    await mount({ openAgentId: "ag-1", panelOpen: true });
    expect(callsTo("thread.page")).toHaveLength(0);
    await writeRailThread("run-3", "ag-1", { items: [], thread_id: "thread-next", thread_generation_revision: 2 });

    await vi.waitFor(() => expect(railHost().querySelector("#rail-body")?.textContent).toContain("New history"));
    expect(callsTo("thread.page").map(({ params }) => params.thread_id)).toEqual(["thread-next"]);
  });

  it("keeps the cached window when an old reader reports a real cache reread while canonical seed waits", async () => {
    lazy.enabled = true;
    conversationReadReceipts.enabled = true;
    chatRepository.railView("workspace:ws-late-seed").chooseAgent("ag-1");
    await writeRailBoard({
      projects: [{ project_id: "p1", name: "build" }],
      workspaces: [{ id: "ws-late-seed", project_id: "p1", name: "Quiet work", entity_id: "run-3" }],
    });
    const retainedText = "Retained while canonical seed waits";
    await writeRailThread("run-3", "ag-1", { items: [said(1, retainedText)] });
    let releasePage, releaseNotification, releaseCanonical;
    const page = new Promise((resolve) => { releasePage = () => resolve({ items: [said(2, "Fresh late-seed reply")], has_more: false, thread_last_sequence: 2 }); });
    const notificationGate = new Promise((resolve) => { releaseNotification = resolve; });
    const canonicalGate = new Promise((resolve) => { releaseCanonical = resolve; });
    const original = bridge.call;
    bridge.call = vi.fn((method, params) => {
      if (method !== "thread.page") return original(method, params);
      calls.push({ method, params });
      return page;
    });
    try {
      rail = mountAgentRail(railHost(), railAddress({ kind: "workspace", projectId: "p1", workspaceId: "ws-late-seed" }));
      await waitForRailPaint(() => expect(railHost().querySelector("#rail-body")?.textContent).toContain(retainedText));
      await vi.waitFor(() => expect(callsTo("thread.page")).toHaveLength(1));
      const oldReader = conversationReadReceipts.caches.at(-1);
      oldReader.notificationGate = notificationGate;
      // A real subscribed cache write performs the old reader's reread. Hold
      // only its resulting notification until the replacement reader exists.
      await writeRailThread("run-3", "ag-1", { items: [said(1, retainedText + " after cache write")] });
      await vi.waitFor(() => expect(oldReader.notifications.length).toBeGreaterThan(0));
      const cacheCount = conversationReadReceipts.caches.length;
      conversationReadReceipts.seedGate = canonicalGate;
      await writeRailWorkItem({ run_id: "run-3", project_id: "p1", agents: [agent({ watched: false })] });
      await vi.waitFor(() => expect(conversationReadReceipts.caches.length).toBeGreaterThan(cacheCount));
      const canonical = conversationReadReceipts.caches.at(-1);
      await vi.waitFor(() => expect(conversationReadReceipts.seeds.some(({ cache }) => cache === canonical.cache)).toBe(true));
      releaseNotification();
      await Promise.all(oldReader.notifications);
      expect(railHost().querySelector("#rail-body")?.textContent).toContain(retainedText);
      expect(railHost().querySelector("#rail-body .thread-empty")).toBeNull();
      releaseCanonical();
      await Promise.all(conversationReadReceipts.seeds.map(({ promise }) => promise));
      releasePage();
      await Promise.all(conversationReadReceipts.windows);
      await waitForRailPaint(() => expect(railHost().querySelector("#rail-body")?.textContent).toContain("Fresh late-seed reply"));
      expect(callsTo("thread.page")).toHaveLength(1);
    } finally {
      releaseNotification(); releaseCanonical(); releasePage();
      await Promise.allSettled(conversationReadReceipts.seeds.map(({ promise }) => promise));
      await Promise.allSettled(conversationReadReceipts.windows);
      conversationReadReceipts.enabled = false;
    }
  });

  it("uses the new cached incarnation after the device session changes without a roster", async () => {
    lazy.enabled = true;
    conversationReadReceipts.enabled = true;
    chatRepository.railView("workspace:ws-session-incarnation").chooseAgent("ag-1");
    await writeRailBoard({
      projects: [{ project_id: "p1", name: "build" }],
      workspaces: [{ id: "ws-session-incarnation", project_id: "p1", name: "Quiet work", entity_id: "run-3" }],
    });
    await writeRailThread("run-3", "ag-1", { items: [said(1, "Session A cache")], thread_id: "session-thread-a" });
    const original = bridge.call;
    bridge.call = vi.fn((method, params) => {
      if (method !== "thread.page") return original(method, params);
      calls.push({ method, params });
      return { thread_id: params.thread_id, items: [], has_more: false, thread_last_sequence: 1 };
    });
    try {
      rail = mountAgentRail(railHost(), railAddress({ kind: "workspace", projectId: "p1", workspaceId: "ws-session-incarnation" }));
      await vi.waitFor(() => expect(callsTo("thread.page")).toHaveLength(1));
      await Promise.all(conversationReadReceipts.windows);
      const priorSession = contextFor("dev-1").session;
      adoptBridgeSelection(adoptDeviceSession(sessionAnswering(bridge)), { version: "2.0.0" }, null);
      expect(contextFor("dev-1").session).not.toBe(priorSession);
      await writeRailThread("run-3", "ag-1", { items: [said(1, "Session B cache")], thread_id: "session-thread-b" });
      await vi.waitFor(() => expect(callsTo("thread.page")).toHaveLength(2));
      await Promise.all(conversationReadReceipts.windows);
      expect(callsTo("thread.page").map(({ params }) => params.thread_id)).toEqual(["session-thread-a", "session-thread-b"]);
      expect(railHost().querySelector("#rail-body")?.textContent).toContain("Session B cache");
    } finally {
      await Promise.allSettled(conversationReadReceipts.windows);
      conversationReadReceipts.enabled = false;
    }
  });

  it("forgets an evicted cached incarnation on a genuine no-roster reopen", async () => {
    lazy.enabled = true;
    conversationReadReceipts.enabled = true;
    chatRepository.railView("workspace:ws-evicted-thread").chooseAgent("ag-1");
    await writeRailBoard({
      projects: [{ project_id: "p1", name: "build" }],
      workspaces: [{ id: "ws-evicted-thread", project_id: "p1", name: "Quiet work", entity_id: "run-3" }],
    });
    await writeRailThread("run-3", "ag-1", { items: [said(1, "Paint retained after eviction")], thread_id: "evicted-thread-a" });
    const original = bridge.call;
    bridge.call = vi.fn((method, params) => {
      if (method !== "thread.page") return original(method, params);
      calls.push({ method, params });
      return { ...(params.thread_id ? { thread_id: params.thread_id } : {}), items: [], has_more: false, thread_last_sequence: 1 };
    });
    try {
      rail = mountAgentRail(railHost(), railAddress({ kind: "workspace", projectId: "p1", workspaceId: "ws-evicted-thread" }));
      await waitForRailPaint(() => expect(railHost().querySelector("#rail-body")?.textContent).toContain("Paint retained after eviction"));
      await vi.waitFor(() => expect(callsTo("thread.page")).toHaveLength(1));
      await Promise.all(conversationReadReceipts.windows);
      await evictEntity("dev-1", "run-3");
      expect(await readCached({ deviceId: "dev-1", entityId: "run-3", kind: "thread", sub: "ag-1" })).toBeFalsy();
      rail.collapse();
      await waitForRailPaint(() => expect(panel()?.getAttribute("aria-hidden")).toBe("true"));
      bubbles()[0].click();
      await vi.waitFor(() => expect(callsTo("thread.page")).toHaveLength(2));
      await Promise.all(conversationReadReceipts.windows);
      expect(callsTo("thread.page")[1].params.thread_id).toBeUndefined();
      expect(railHost().querySelector("#rail-body")?.textContent).toContain("Paint retained after eviction");
    } finally {
      await Promise.allSettled(conversationReadReceipts.windows);
      conversationReadReceipts.enabled = false;
    }
  });

  const mountLazyCachedConversations = async () => {
    lazy.enabled = true;
    payload = branchRow({ agents: [agent({ watched: true }), agent({ id: "ag-2", ordinal: 2, watched: true })] });
    await writeRailThread("run-3", "ag-1", { items: [said(1, "First cached conversation")] });
    await writeRailThread("run-3", "ag-2", { items: [said(1, "Second cached conversation")] });
    const original = bridge.call;
    bridge.call = vi.fn((method, params) => {
      if (method !== "thread.page") return original(method, params);
      calls.push({ method, params });
      return { items: [], has_more: false, thread_last_sequence: 1 };
    });
    await mount({ openAgentId: "ag-1", panelOpen: true });
    await vi.waitFor(() => expect(callsTo("thread.page")).toHaveLength(1));
    await waitForRailPaint(() => expect(railHost().querySelector("#rail-body")?.textContent).toContain("First cached conversation"));
  };

  it("revalidates a genuine conversation reselection after leaving its cached address", async () => {
    await mountLazyCachedConversations();
    railHost().querySelector('[data-bubble="agent"][data-agent="ag-2"]').click();
    await vi.waitFor(() => expect(callsTo("thread.page")).toHaveLength(2));
    await waitForRailPaint(() => expect(railHost().querySelector("#rail-body")?.textContent).toContain("Second cached conversation"));
    railHost().querySelector('[data-bubble="agent"][data-agent="ag-1"]').click();
    await vi.waitFor(() => expect(callsTo("thread.page")).toHaveLength(3));
    await waitForRailPaint(() => expect(railHost().querySelector("#rail-body")?.textContent).toContain("First cached conversation"));
    expect(callsTo("thread.page").map(({ params }) => params.agent_id)).toEqual(["ag-1", "ag-2", "ag-1"]);
  });

  it("revalidates a conversation selected again after roster replacement", async () => {
    await mountLazyCachedConversations();
    await writeRailWorkItem(branchRow({ agents: [agent({ id: "ag-2", ordinal: 2, watched: true })] }));
    await vi.waitFor(() => expect(callsTo("thread.page")).toHaveLength(2));
    await waitForRailPaint(() => expect(railHost().querySelector("#rail-body")?.textContent).toContain("Second cached conversation"));
    await writeRailWorkItem(branchRow({ agents: [agent({ watched: true })] }));
    await vi.waitFor(() => expect(callsTo("thread.page")).toHaveLength(3));
    await waitForRailPaint(() => expect(railHost().querySelector("#rail-body")?.textContent).toContain("First cached conversation"));
    expect(callsTo("thread.page").map(({ params }) => params.agent_id)).toEqual(["ag-1", "ag-2", "ag-1"]);
  });

  it("revalidates a reopened cached conversation on the same agent", async () => {
    await mountLazyCachedConversations();
    rail.collapse();
    await waitForRailPaint(() => expect(panel()?.getAttribute("aria-hidden")).toBe("true"));
    railHost().querySelector('[data-bubble="agent"][data-agent="ag-1"]').click();
    await vi.waitFor(() => expect(callsTo("thread.page")).toHaveLength(2));
    expect(callsTo("thread.page").map(({ params }) => params.agent_id)).toEqual(["ag-1", "ag-1"]);
  });

  it("revalidates a collapsed conversation reopened by dropping a file", async () => {
    await mountLazyCachedConversations();
    rail.collapse();
    await waitForRailPaint(() => expect(panel()?.getAttribute("aria-hidden")).toBe("true"));
    const drop = new Event("drop", { bubbles: true, cancelable: true });
    drop.dataTransfer = { files: [new File(["notes"], "reopen.txt", { type: "text/plain" })], items: [], types: ["Files"] };
    railHost().querySelector('[data-bubble="agent"][data-agent="ag-1"]').dispatchEvent(drop);
    await waitForRailPaint(() => expect(panel()?.getAttribute("aria-hidden")).toBe("false"));
    await waitForRailPaint(() => expect(tileName(panel()?.querySelector(".composer-chip"))).toBe("reopen.txt"));
    await vi.waitFor(() => expect(callsTo("thread.page")).toHaveLength(2));
    expect(callsTo("thread.page").map(({ params }) => params.agent_id)).toEqual(["ag-1", "ag-1"]);
  });

  it("revalidates a cached conversation after its actual device session is replaced", async () => {
    await mountLazyCachedConversations();
    const previous = contextFor("dev-1").session;
    adoptBridgeSelection(adoptDeviceSession(sessionAnswering(bridge)), { version: "2.0.0" }, null);
    expect(contextFor("dev-1").session).not.toBe(previous);
    await writeRailWorkItem(payload);
    await vi.waitFor(() => expect(callsTo("thread.page")).toHaveLength(2));
    expect(callsTo("thread.page").map(({ params }) => params.agent_id)).toEqual(["ag-1", "ag-1"]);
  });

  it("revalidates a cached conversation when its thread incarnation changes", async () => {
    await mountLazyCachedConversations();
    payload = branchRow({ agents: [agent({ watched: false, thread_id: "thread-next", thread_generation_revision: 1 })] });
    await writeRailWorkItem(payload);
    await vi.waitFor(() => expect(callsTo("thread.page")).toHaveLength(2));
    expect(callsTo("thread.page")[1].params.thread_id).toBe("thread-next");
  });

  it.each([false, true])("paints and revalidates a cached unwatched conversation under lazy ownership (%s)", async (enabled) => {
    lazy.enabled = enabled;
    await wipeCache();
    await wipeUiRecords();
    chatRepository.railView("workspace:ws-unwatched").chooseAgent("ag-1");
    const hiddenRun = { run_id: "run-3", project_id: "p1", agents: [agent({ watched: false })] };
    await writeRailBoard({
      projects: [{ project_id: "p1", name: "build" }],
      workspaces: [{ id: "ws-unwatched", project_id: "p1", name: "Quiet work", entity_id: "run-3" }],
    });
    await writeCached({ deviceId: "dev-1", entityId: "", kind: "feed" }, {
      items: [], runs: [hiddenRun], projects: [], workspaces: [],
    });
    await writeRailThread("run-3", "ag-1", { items: [said(1, "A full cached conversation")] });

    rail = mountAgentRail(railHost(), railAddress({ kind: "workspace", projectId: "p1", workspaceId: "ws-unwatched" }));
    // Board, feed and conversation are each a cache read: wait for what they
    // paint, not a count of turns.
    await waitForRailPaint(() => expect(railHost().querySelector("#rail-body").textContent).toContain("A full cached conversation"));
    await waitForRailPaint(() => expect(headWho()).toBe(TOPICS["ag-1"]));
    expect(railHost().querySelector("#railinput")).not.toBeNull();
    expect(callsTo("workspace.get")).toHaveLength(0);
    if (enabled) await vi.waitFor(() => expect(callsTo("thread.page")).toHaveLength(1));
  });

  it("paints the selected agent's cached watch value and follows a push", async () => {
    const { greetBridge, resetChangeEvents } = await import("../src/core/changeEvents.js");
    await greetBridge(async () => WATCHING_GREETING, { deviceId: "dev-1" });
    try {
      payload = branchRow({ agents: [agent({ watched: false })] });
      await writeRailWorkItem(payload);
      rail = mountAgentRail(railHost(), railAddress());
      await waitForRailPaint(() => expect(watchItem()?.getAttribute("aria-checked")).toBe("false"));
      expect(watchItem().querySelector(".md").textContent).toBe("Not watching");

      payload = branchRow({ agents: [agent({ watched: true })] });
      await writeRailWorkItem(payload);
      await waitForRailPaint(() => expect(watchItem()?.getAttribute("aria-checked")).toBe("true"));
      expect(watchItem().querySelector(".md").textContent).toBe("Watching");

      pressWatch();
      await vi.waitFor(() => expect(callsTo("conversation.unwatch")[0]?.params).toEqual({ entity_id: "run-3", agent_id: "ag-1" }));
    } finally {
      resetChangeEvents();
    }
  });

  it("offers a cached conversation's watch switch before the bridge greets and restores it after an unsupported command", async () => {
    payload = branchRow({ agents: [agent({ watched: true, watchers: 2 })] });
    await mount();
    const switchButton = () => watchItem();
    expect(switchButton()?.getAttribute("aria-checked")).toBe("true");
    expect(switchButton()?.querySelector(".md")?.textContent).toBe("Watching · 2");

    bridge.call = vi.fn(async (method, params) => {
      calls.push({ method, params });
      if (method === "conversation.unwatch") {
        throw Object.assign(new Error("unknown method: conversation.unwatch"), { code: "unknown_method" });
      }
      return {};
    });
    pressWatch();
    await vi.waitFor(() => expect(callsTo("conversation.unwatch")).toHaveLength(1));
    await vi.waitFor(() => expect(switchButton().getAttribute("aria-checked")).toBe("true"));
    expect(switchButton().querySelector(".md").textContent).toBe("Watching · 2");
    expect(notifyError).toHaveBeenCalledWith("This device does not support changing who watches this chat.");
  });

  it("keeps B's cached watch state when A's earlier watch is refused", async () => {
    const { greetBridge, resetChangeEvents } = await import("../src/core/changeEvents.js");
    await greetBridge(async () => WATCHING_GREETING, { deviceId: "dev-1" });
    const originalCall = bridge.call;
    let refuseA;
    bridge.call = vi.fn((method, params) => method === "conversation.watch" && params.agent_id === "ag-1"
      ? new Promise((_, reject) => { refuseA = reject; })
      : originalCall(method, params));
    try {
      payload = branchRow({ agents: [agent({ watched: false }), agent({ id: "ag-2", ordinal: 2, watched: true })] });
      await writeRailWorkItem(payload);
      rail = mountAgentRail(railHost(), railAddress({ openAgentId: "ag-1" }));
      await waitForRailPaint(() => expect(watchItem()?.querySelector(".md")?.textContent).toBe("Not watching"));

      pressWatch();
      await vi.waitFor(() => expect(bridge.call).toHaveBeenCalledWith("conversation.watch", { entity_id: "run-3", agent_id: "ag-1" }));
      railHost().querySelector('[data-bubble="agent"][data-agent="ag-2"]').click();
      await vi.waitFor(() => {
        expect(headWho()).toBe(TOPICS["ag-2"]);
        expect(watchItem()?.querySelector(".md")?.textContent).toBe("Watching");
      });

      refuseA(new Error("A's watch was refused"));
      await flush();
      expect(watchItem().getAttribute("aria-checked")).toBe("true");
      expect(watchItem().querySelector(".md").textContent).toBe("Watching");
      expect(watchItem().hasAttribute("aria-disabled")).toBe(false);
      expect(notifyError).not.toHaveBeenCalled();
      // A was left unwatched, so its bubble went with it (#105); the overview
      // is the way back to it.
      expect(railHost().querySelector('[data-bubble="agent"][data-agent="ag-1"]')).toBeNull();
      railHost().querySelector(".rail-overview-toggle").click();
      await waitForRailPaint(() => expect(railHost().querySelector('.rail-overview-row[data-overview-agent="ag-1"]')).toBeTruthy());
      railHost().querySelector('.rail-overview-row[data-overview-agent="ag-1"]').click();
      await waitForRailPaint(() => expect(watchItem()?.querySelector(".md")?.textContent).toBe("Not watching"));
    } finally {
      resetChangeEvents();
    }
  });

  it("ignores a workspace watch refusal after the rail swaps to a watched project agent", async () => {
    const { greetBridge, resetChangeEvents } = await import("../src/core/changeEvents.js");
    await greetBridge(async () => WATCHING_GREETING, { deviceId: "dev-1" });
    const originalCall = bridge.call;
    let refuseWorkspace;
    bridge.call = vi.fn((method, params) => method === "conversation.watch" && params.agent_id === "ag-one"
      ? new Promise((_, reject) => { refuseWorkspace = reject; })
      : originalCall(method, params));
    try {
      payload = { kind: "workspace", workspace_id: "ws-one", entity_id: "run-one", project_id: "p1",
        agents: [agent({ id: "ag-one", watched: false })] };
      await writeRailBoard({
        projects: [{ project_id: "p1", name: "build", entity_id: "run-project" }],
        workspaces: [{ id: "ws-one", project_id: "p1", name: "First workspace", entity_id: "run-one" }],
        items: [payload, { kind: "project", project_id: "p1", entity_id: "run-project",
          agents: [agent({ id: "ag-project", name: "Project agent", watched: true })] }],
      });
      rail = mountAgentRail(railHost(), railAddress({ kind: "workspace", workspaceId: "ws-one",
        projectAgent: { projectId: "p1", entityId: "run-project" } }));
      await waitForRailPaint(() => expect(watchItem()?.querySelector(".md")?.textContent).toBe("Not watching"));

      pressWatch();
      await vi.waitFor(() => expect(bridge.call).toHaveBeenCalledWith("conversation.watch",
        { entity_id: "run-one", agent_id: "ag-one" }));
      railHost().querySelector('[data-bubble="project"]').click();
      await vi.waitFor(() => {
        expect(panel().querySelector(".rail-who-name").textContent).toBe("Project agent");
        expect(watchItem()?.querySelector(".md")?.textContent).toBe("Watching");
      });

      refuseWorkspace(new Error("Workspace watch was refused"));
      await flush();
      expect(watchItem().getAttribute("aria-checked")).toBe("true");
      expect(watchItem().querySelector(".md").textContent).toBe("Watching");
      expect(watchItem().hasAttribute("aria-disabled")).toBe(false);
      expect(notifyError).not.toHaveBeenCalled();
    } finally {
      resetChangeEvents();
    }
  });

  it("redraws the remembered workspace head and composer when its hidden run reaches the cache", async () => {
    await wipeCache();
    await wipeUiRecords();
    chatRepository.railView("workspace:ws-unwatched").chooseAgent("ag-1");
    await writeRailBoard({
      workspaces: [{ id: "ws-unwatched", project_id: "p1", name: "Quiet work", entity_id: "run-3" }],
    });
    await writeRailThread("run-3", "ag-1", { items: [said(1, "Already cached words")] });
    rail = mountAgentRail(railHost(), railAddress({ kind: "workspace", projectId: "p1", workspaceId: "ws-unwatched" }));
    await flush();
    expect(headWho()).toBe("Agent");
    expectHeldComposer();

    await writeCached({ deviceId: "dev-1", entityId: "", kind: "feed" }, {
      items: [], runs: [{ run_id: "run-3", project_id: "p1", agents: [agent({ watched: false })] }],
    });
    await flush();

    expect(railHost().querySelector("#rail-body").textContent).toContain("Already cached words");
    expect(headWho()).toBe(TOPICS["ag-1"]);
    expect(railHost().querySelector("#railinput")).not.toBeNull();
  });

  it("keeps a project agent usable when its run is absent from inbox items", async () => {
    await wipeCache();
    await wipeUiRecords();
    await writeRailBoard({ projects: [{ project_id: "p1", name: "build", entity_id: "run-3" }] });
    await writeCached({ deviceId: "dev-1", entityId: "", kind: "feed" }, {
      items: [], runs: [{ run_id: "run-3", project_id: "p1", agents: [agent({ watched: false })] }],
    });
    await writeRailThread("run-3", "ag-1", { items: [said(1, "Project conversation words")] });

    rail = mountAgentRail(railHost(), railAddress({
      kind: "project", projectId: "p1", entityId: "run-3", openAgentId: "ag-1",
    }));
    await waitForRailPaint(() => expect(railHost().querySelector("#rail-body")?.textContent).toContain("Project conversation words"));

    expect(headWho()).toBe(TOPICS["ag-1"]);
    expect(railHost().querySelector("#railinput")).not.toBeNull();
  });

  it("shows a paused start in a terminal-less project agent's chat", async () => {
    const startError = "Automatic restarts paused. Send another message to retry.";
    await wipeCache();
    await wipeUiRecords();
    await writeRailBoard({ projects: [{ project_id: "p1", name: "build", entity_id: "run-3" }] });
    await writeCached({ deviceId: "dev-1", entityId: "", kind: "feed" }, {
      items: [], runs: [{ run_id: "run-3", project_id: "p1", agents: [
        agent({ watched: false, provider: "claude_adk", has_terminal: false, state: "exited", start_error: startError }),
      ] }],
    });
    await writeRailThread("run-3", "ag-1", { items: [said(1, "Project conversation words")] });
    rail = mountAgentRail(railHost(), railAddress({
      kind: "project", projectId: "p1", entityId: "run-3", openAgentId: "ag-1",
    }));
    await waitForRailPaint(() => expect(railHost().querySelector("#rail-body")?.textContent).toContain("Project conversation words"));

    const status = railHost().querySelector("#rail-footer #rail-start-error[role=status]");
    expect(status).not.toBeNull();
    expect(status.textContent).toContain(startError);
    expect(status.closest("[hidden]")).toBeNull();
    expect(railHost().querySelector("#railinput")).not.toBeNull();
  });

  it("turns a stale remembered workspace conversation into the new-agent view after an authoritative empty roster", async () => {
    await wipeCache();
    await wipeUiRecords();
    chatRepository.railView("workspace:ws-empty").chooseAgent("ag-removed");
    await writeRailBoard({
      projects: [{ project_id: "p1", name: "build" }],
      workspaces: [{ id: "ws-empty", project_id: "p1", name: "empty", entity_id: "run-3" }],
    });
    await writeRailThread("run-3", "ag-removed", { items: [said(1, "removed agent words")] });

    rail = mountAgentRail(railHost(), railAddress({ kind: "workspace", projectId: "p1", workspaceId: "ws-empty" }));
    await flush();
    const body = railHost().querySelector("#rail-body");
    expect(body.textContent).toContain("removed agent words");

    await writeRailWorkItem(branchRow({ agents: [] }));
    await flush();
    expect(railHost().querySelector("#rail-body")).toBe(body);
    expect(body.querySelector(".rail-newagent")).not.toBeNull();
    expect(headWho()).toBe("New agent");
    expect(railHost().querySelector("#railinput")).not.toBeNull();
  });
});

describe("a workspace held for manual recovery", () => {
  const said = (sequence, body) => ({ type: "message", data: { sequence, role: "agent", body } });
  const listed = (status) => ({ items: [], projects: [], workspaces: [
    { id: "ws-held", workspace_id: "ws-held", project_id: "p1", name: "Held", entity_id: "run-3", status },
  ] });
  const mountWorkspace = async (status, agents, over = {}) => {
    feedSnapshot = listed(status);
    await writeRailBoard({ projects: [{ project_id: "p1", name: "build", entity_id: "run-project" }],
      workspaces: listed(status).workspaces });
    await writeRailWorkItem(branchRow({ agents }));
    await writeRailThread("run-3", "ag-1", { items: [said(1, "words said before")] });
    rail = mountAgentRail(railHost(), railAddress({ kind: "workspace", projectId: "p1", workspaceId: "ws-held", ...over }));
    await flush();
  };
  const addBubble = () => railHost().querySelector('[data-bubble="add"]');
  const composer = () => railHost().querySelector("#railinput");
  const refusal = () => railHost().querySelector(".rail-no-new-agent");

  it("keeps the agents it has readable and follows the cached status for another", async () => {
    await mountWorkspace("recovery_blocked", [agent()]);
    expect(addBubble()).toBeNull();
    expect(railHost().querySelector("#rail-body").textContent).toContain("words said before");

    await pushFeed(listed("ready"));
    expect(addBubble()).not.toBeNull();

    await pushFeed(listed("recovery_blocked"));
    expect(addBubble()).toBeNull();
    expect(railHost().querySelector("#rail-body").textContent).toContain("words said before");
  });

  it("says why nobody can start in an empty one, and offers the form once it is ready", async () => {
    await mountWorkspace("recovery_blocked", []);
    expect(refusal().textContent).toContain("Needs manual recovery");
    expect(railHost().querySelector(".rail-newagent")).toBeNull();
    expect(composer()).toBeNull();

    await pushFeed(listed("ready"));
    expect(refusal()).toBeNull();
    expect(railHost().querySelector(".rail-newagent")).not.toBeNull();
    expect(composer()).not.toBeNull();
  });

  it("closes a new-agent form that was open when the workspace became blocked", async () => {
    await mountWorkspace("ready", [agent()]);
    addBubble().click();
    await flush();
    expect(railHost().querySelector(".rail-newagent")).not.toBeNull();

    await pushFeed(listed("recovery_blocked"));
    expect(railHost().querySelector(".rail-newagent")).toBeNull();
    expect(composer()).toBeNull();
    expect(refusal()).not.toBeNull();

    railHost().querySelector('[data-bubble="agent"]').click();
    await flush();
    expect(railHost().querySelector("#rail-body").textContent).toContain("words said before");
  });

  it("does not open the form from a new-agent link", async () => {
    await mountWorkspace("recovery_blocked", [agent()], { addingAgent: true });
    expect(railHost().querySelector(".rail-newagent")).toBeNull();
    expect(composer()).toBeNull();
    expect(refusal()).not.toBeNull();
  });

  it("offers no + in the overview until the cached status is ready", async () => {
    await mountWorkspace("recovery_blocked", [agent()]);
    railHost().querySelector(".rail-overview-toggle").click();
    const section = () => railHost().querySelector('.rail-overview-section[aria-label="Held"]');
    await waitForRailPaint(() => expect(section()).toBeTruthy());
    expect(section().querySelector(".rail-overview-add")).toBeNull();

    await pushFeed(listed("ready"));
    expect(section().querySelector(".rail-overview-add")).not.toBeNull();
  });

  it("withholds the + from the project agent's side of the workspace", async () => {
    payload = { kind: "project", entity_id: "run-project", project_id: "p1", agents: [agent({ id: "ag-project" })] };
    await mountWorkspace("recovery_blocked", [agent()], { projectAgent: { projectId: "p1", entityId: "run-project", name: "build" } });
    await vi.waitFor(() => expect(railHost().querySelector('[data-bubble="project"]')).toBeTruthy());
    railHost().querySelector('[data-bubble="project"]').click();
    await flush();
    expect(railHost().querySelector('[data-bubble="agent"]')).not.toBeNull();
    expect(addBubble()).toBeNull();

    await pushFeed(listed("ready"));
    expect(addBubble()).not.toBeNull();
  });
});

describe("the bubble strip", () => {
  it("wires a cache-backed grouped navigator while thread payloads are late", async () => {
    payload = branchRow({ run: { run_id: "run-3", thread: { sessions: [], items: [
      { type: "message", data: { sequence: 1, role: "user", body: "Find my question", created_at: "2026-09-22T12:00:00Z" } },
      { type: "message", data: { sequence: 2, role: "agent", body: "Here is the answer" } },
    ] } } });
    const originalCall = bridge.call;
    bridge.call = (method, params) => method === "thread.page"
      ? new Promise(() => {}) : originalCall(method, params);
    await mount();

    const navigator = railHost().querySelector(".thread-user-nav");
    const tick = navigator.querySelector(".thread-user-tick");
    const row = railHost().querySelector(".thread-items > .thread-message.user");
    expect(tick.closest(".thread-message")).toBeNull();
    const body = railHost().querySelector("#rail-body");
    body.scrollTo = vi.fn();
    tick.click();
    expect(body.scrollTo).toHaveBeenCalledWith({ top: 0, behavior: "smooth" });

    await pushRailThreadItems("run-3", "ag-1", [
      { type: "message", data: { sequence: 3, role: "user", body: "One more question", created_at: "2026-09-22T13:00:00Z" } },
    ]);
    await flush();
    expect(navigator.querySelectorAll(".thread-user-tick")).toHaveLength(2);
    expect(railHost().querySelector(".thread-items").textContent).toContain("One more question");
  });

  it("slides the twelve-tick window when a cached user message arrives", async () => {
    const userMessage = (index) => ({
      type: "message", data: { sequence: index + 1, role: "user", body: `Cached question ${index + 1}` },
    });
    payload = branchRow({ run: { run_id: "run-3", thread: { sessions: [], items: Array.from({ length: 13 }, (_, index) => userMessage(index)) } } });
    const originalCall = bridge.call;
    bridge.call = (method, params) => method === "thread.page"
      ? new Promise(() => {}) : originalCall(method, params);
    await writeRailWorkItem(payload);
    rail = mountAgentRail(railHost(), railAddress());

    const body = () => railHost().querySelector("#rail-body");
    const indexes = () => [...(body()?.querySelectorAll(".thread-user-tick") || [])]
      .map((tick) => Number(tick.dataset.userTickIndex));
    await vi.waitFor(() => {
      expect(indexes()).toEqual(Array.from({ length: 12 }, (_, index) => index + 1));
      expect(body()?.querySelector(".thread-user-tick.active")?.dataset.userTickIndex).toBe("12");
      expect(body()?.querySelector(".thread-items")?.textContent).toContain("Cached question 13");
    }, { timeout: 5000 });

    await pushRailThreadItems("run-3", "ag-1", [userMessage(13)]);
    await vi.waitFor(() => {
      expect(indexes()).toEqual(Array.from({ length: 12 }, (_, index) => index + 2));
      expect(body()?.querySelector(".thread-user-tick.active")?.dataset.userTickIndex).toBe("13");
      expect(body()?.querySelector(".thread-items")?.textContent).toContain("Cached question 14");
    }, { timeout: 5000 });
  });

  it("opens a cache-backed agent overview and returns to the chosen chat", async () => {
    payload = branchRow({ agents: [
      agent({ id: "ag-1", name: "First agent", working: true }),
      agent({ id: "ag-2", name: "Second agent", ordinal: 2, unread_count: 1, read_through_sequence: 0 }),
    ] });
    await writeRailThread("run-3", "ag-1", { items: [
      { type: "event", data: { sequence: 1, event: "tool_use", summary: "Checking the build" } },
    ] });
    await writeRailThread("run-3", "ag-2", { items: [
      { type: "message", data: { sequence: 2, role: "agent", body: "The diff is ready" } },
    ] });
    const originalCall = bridge.call;
    bridge.call = (method, params) => method === "thread.page"
      ? new Promise(() => {}) : originalCall(method, params);
    await mountOverviewReady();

    railHost().querySelector(".rail-overview-toggle").click();
    const rows = () => [...railHost().querySelectorAll(".rail-overview-row")];
    const rowFor = (agentId) => rows().find((row) => row.dataset.overviewAgent === agentId);
    await vi.waitFor(() => {
      expect(rowFor("ag-1")?.textContent).toContain("Checking the build");
      expect(rowFor("ag-2")?.textContent).toContain("The diff is ready");
    });
    expect(rowFor("ag-1").textContent).toContain("Checking the build");
    expect(rowFor("ag-2").textContent).toContain("The diff is ready");
    expect(panel().contains(rowFor("ag-1"))).toBe(true);
    expect(panel().getAttribute("aria-hidden")).toBe("false");

    await writeRailThread("run-3", "ag-1", { items: [
      { type: "event", data: { sequence: 3, event: "tool_use", summary: "Running tests" } },
    ] });
    await vi.waitFor(() => expect(rowFor("ag-1")?.textContent).toContain("Running tests"));

    rowFor("ag-2").click();
    await waitForRailPaint(() => expect(railHost().querySelector(".rail-overview-list")).toBeNull());
    expect(panel().querySelector(".rail-who-name").textContent).toBe("Second agent");
    expect(panel().getAttribute("aria-hidden")).toBe("false");
  });

  it("shows project and other workspace agents on a project page, with an add button in each workspace heading", async () => {
    payload = { kind: "project", entity_id: "run-project", project_id: "p1", agents: [
      agent({ id: "ag-project", name: "Project agent" }),
    ] };
    await writeRailBoard({
      projects: [{ project_id: "p1", name: "build", entity_id: "run-project" }],
      workspaces: [
        { id: "ws-one", project_id: "p1", name: "First workspace", entity_id: "run-one" },
        { id: "ws-two", project_id: "p1", name: "Second workspace", entity_id: "run-two" },
        { id: "ws-other", project_id: "another-project", name: "Outside workspace", entity_id: "run-other" },
      ],
      items: [
        { kind: "workspace", workspace_id: "ws-one", project_id: "p1", entity_id: "run-one",
          agents: [agent({ id: "ag-one", name: "First workspace agent" })] },
        { kind: "workspace", workspace_id: "ws-two", project_id: "p1", entity_id: "run-two",
          agents: [agent({ id: "ag-two", name: "Second workspace agent" })] },
        { kind: "workspace", workspace_id: "ws-other", project_id: "another-project", entity_id: "run-other",
          agents: [agent({ id: "ag-outside", name: "Outside agent" })] },
      ],
    });
    await mountOverviewReady({ kind: "project", projectId: "p1", entityId: "run-project" });

    railHost().querySelector(".rail-overview-toggle").click();
    await waitForRailPaint(() => expect(railHost().querySelectorAll(".rail-overview-section")).toHaveLength(3));
    const sections = [...railHost().querySelectorAll(".rail-overview-section")];
    expect(sections.map((section) => section.getAttribute("aria-label"))).toEqual([
      "Project agents", "First workspace", "Second workspace",
    ]);
    expect(sections.map((section) => [...section.querySelectorAll(".rail-overview-name")]
      .map((name) => name.textContent))).toEqual([
      ["Project agent"], ["First workspace agent"], ["Second workspace agent"],
    ]);
    expect(railHost().textContent).not.toContain("Outside agent");
    expect(sections[0].querySelector(".rail-overview-add")).toBeNull();
    for (const section of sections.slice(1)) {
      const add = section.querySelector(".rail-overview-section-head > .rail-overview-add");
      expect(add).toBeTruthy();
      expect(add.textContent).toBe("+");
      expect(add.getAttribute("aria-label")).toBe(`Add an agent to ${section.getAttribute("aria-label")}`);
    }

    const beforeRoute = window.location.href;
    const navigated = new Promise((resolve) => window.addEventListener("hashchange", resolve, { once: true }));
    sections[2].querySelector(".rail-overview-add").click();
    await navigated;
    expect(window.location.hash).toContain("/workspace/ws-two/changes");
    expect(window.location.hash).toContain("newAgent=1");
    window.history.replaceState({}, "", beforeRoute);
  });

  it("keeps workspace-page scope after switching to the project agent", async () => {
    payload = { kind: "workspace", workspace_id: "ws-one", entity_id: "run-one", project_id: "p1",
      agents: [agent({ id: "ag-one", name: "First workspace agent" })] };
    await writeRailBoard({
      projects: [{ project_id: "p1", name: "build", entity_id: "run-project" }],
      workspaces: [
        { id: "ws-one", project_id: "p1", name: "First workspace", entity_id: "run-one" },
        { id: "ws-two", project_id: "p1", name: "Second workspace", entity_id: "run-two" },
      ],
      items: [
        payload,
        { kind: "project", project_id: "p1", entity_id: "run-project",
          agents: [agent({ id: "ag-project", name: "Project agent" })] },
        { kind: "workspace", workspace_id: "ws-two", project_id: "p1", entity_id: "run-two",
          agents: [agent({ id: "ag-two", name: "Second workspace agent" })] },
      ],
    });
    await mountOverviewReady({ kind: "workspace", workspaceId: "ws-one",
      projectAgent: { projectId: "p1", entityId: "run-project" } });
    await waitForRailPaint(() => expect(railHost().querySelector('[data-bubble="project"][data-agent="run-project"]')).toBeTruthy());

    railHost().querySelector('[data-bubble="project"]').click();
    await waitForRailPaint(() => expect(panel().querySelector(".rail-who-name").textContent).toBe("Project agent"));
    railHost().querySelector(".rail-overview-toggle").click();
    await waitForRailPaint(() => expect(railHost().querySelectorAll(".rail-overview-section")).toHaveLength(2));
    const sections = [...railHost().querySelectorAll(".rail-overview-section")];
    expect(sections[0].getAttribute("aria-label")).toBe("Project agents");
    expect(sections[1].querySelector('[data-overview-workspace="ws-one"]')).toBeTruthy();
    expect(railHost().textContent).not.toContain("Second workspace agent");
  });

  it("gives the overview a chat header with only a working pin", async () => {
    await mountOverviewReady();
    railHost().querySelector(".rail-overview-toggle").click();
    await waitForRailPaint(() => expect(panel().querySelector(".rail-overview-list")).toBeTruthy());
    const head = panel().querySelector(".rail-head");
    expect(head.querySelector(".rail-who").textContent).toContain("Agents");
    expect([...head.querySelectorAll("button")].map((button) => button.className)).toEqual([
      expect.stringContaining("pinbtn"),
    ]);
    const pinButton = head.querySelector(".pinbtn");
    expect(pinButton.getAttribute("aria-pressed")).toBe("true");
    pinButton.click();
    await vi.waitFor(() => expect(pinButton.getAttribute("aria-pressed")).toBe("false"));
    expect(await pinnedValue()).toBe(false);
    pinButton.click();
    await vi.waitFor(() => expect(pinButton.getAttribute("aria-pressed")).toBe("true"));
    expect(await pinnedValue()).toBe(true);
  });

  // #148: the overview opens and closes with the panel's own motion, and what
  // leaves is the overview — never the conversation that was open before it.
  it("closes and reopens the overview with the panel's own motion", async () => {
    await mountOverviewReady();
    const toggle = () => railHost().querySelector(".rail-overview-toggle");
    const shown = panel();
    const animations = recordAnimations();
    try {
      toggle().click();
      await vi.waitFor(() => expect(shown.querySelector(".rail-overview-list")).toBeTruthy());
      expect(animations).toHaveLength(0);

      toggle().click();
      expect(panel()).toBe(shown);
      expect(shown.getAttribute("aria-hidden")).toBe("true");
      expect(shown.hasAttribute("inert")).toBe(true);
      expect(shown.querySelector(".rail-overview-list")).toBeTruthy();
      await vi.waitFor(() => expect(shown.classList.contains("rail-panel-concealed")).toBe(true));

      toggle().click();
      expect(panel()).toBe(shown);
      await vi.waitFor(() => expect(animations.some((run) => run.element === shown)).toBe(true));
      const opening = animations.find((run) => run.element === shown);
      expect(opening.options.duration).toBe(160);
      expect(opening.keyframes[0]).toMatchObject({ opacity: "0" });
      expect(opening.keyframes[1]).toMatchObject({ opacity: "1", transform: "none" });
      expect(shown.getAttribute("aria-hidden")).toBe("false");
      expect(shown.querySelector(".rail-overview-list")).toBeTruthy();
      opening.onfinish();
    } finally {
      stopRecordingAnimations();
    }
  });

  it("opens and closes the overview immediately when reduced motion is requested", async () => {
    await mountOverviewReady();
    const originalMatchMedia = window.matchMedia;
    window.matchMedia = (query) => ({ matches: query === "(prefers-reduced-motion: reduce)" });
    const animations = recordAnimations();
    try {
      const toggle = () => railHost().querySelector(".rail-overview-toggle");
      toggle().click();
      toggle().click();
      expect(panel().classList.contains("rail-panel-concealed")).toBe(true);
      toggle().click();
      expect(panel().getAttribute("aria-hidden")).toBe("false");
      expect(panel().querySelector(".rail-overview-list")).toBeTruthy();
      expect(animations).toHaveLength(0);
    } finally {
      window.matchMedia = originalMatchMedia;
      stopRecordingAnimations();
    }
  });

  // #117: the overview's control is a bare icon right after the `+`, not a
  // bubble at the strip's far end — and #148: it is selected as a bubble is.
  it("puts the chat overview control right after the + as a bare, labelled icon", async () => {
    payload = branchRow({ agents: [agent(), agent({ id: "ag-2", ordinal: 2 })] });
    await mountOverviewReady();
    const toggle = railHost().querySelector(".rail-overview-toggle");
    expect(toggle.tagName).toBe("BUTTON");
    expect(toggle.previousElementSibling.dataset.bubble).toBe("add");
    expect(toggle.nextElementSibling).toBeNull();
    expect(toggle.classList.contains("rail-bubble")).toBe(false);
    expect(toggle.querySelector("svg.lucide-messages-square")).toBeTruthy();
    expect(toggle.getAttribute("aria-label")).toBe("Chat overview");
    expect(toggle.title).toBe("Chat overview");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.getAttribute("aria-controls")).toBe("rail-panel");

    const rule = shellCss.match(/\.rail-overview-toggle \{([^}]*)\}/)[1];
    expect(rule).toMatch(/border:0/);
    expect(rule).toMatch(/background:none/);
    expect(rule).not.toMatch(/margin-(top|left):auto/);
    expect(shellCss).toMatch(/\.rail-overview-toggle:focus-visible \{ outline:2px solid var\(--accent\)/);
    expect(shellCss).toMatch(/\.rail-overview-toggle\.active \{ color:var\(--accent\); \}/);

    toggle.click();
    await vi.waitFor(() => {
      const open = railHost().querySelector(".rail-overview-toggle");
      expect(open.classList.contains("active")).toBe(true);
      expect(open.getAttribute("aria-label")).toBe("Chat overview");
      expect(open.getAttribute("aria-expanded")).toBe("true");
    });
  });

  describe("moving between a workspace's chat overview and the project's (#117)", () => {
    const named = (id, name, over = {}) => agent({ id, name, ...over });
    const sectionNames = () => [...railHost().querySelectorAll(".rail-overview-section")]
      .map((section) => section.getAttribute("aria-label"));
    const sectionNamed = (name) => [...railHost().querySelectorAll(".rail-overview-section")]
      .find((section) => section.getAttribute("aria-label") === name);
    const rowNames = (section) => [...section.querySelectorAll(".rail-overview-name")].map((one) => one.textContent);
    const scopeOut = () => panel()?.querySelector(".rail-head .rail-overview-up");
    const openOverview = () => railHost().querySelector(".rail-overview-toggle").click();

    const writeProjectBoard = async (current) => {
      const busy = Array.from({ length: 5 }, (_, index) => named(`ag-busy-${index + 1}`, `Busy agent ${index + 1}`,
        { ordinal: index + 1 }));
      await writeRailBoard({
        projects: [{ project_id: "p1", name: "build", entity_id: "run-project" }],
        workspaces: [
          { id: "ws-one", project_id: "p1", name: "First workspace", entity_id: "run-one" },
          { id: "ws-two", project_id: "p1", name: "Second workspace", entity_id: "run-two" },
          { id: "ws-busy", project_id: "p1", name: "Busy workspace", entity_id: "run-busy" },
        ],
        items: [
          current,
          { kind: "project", project_id: "p1", entity_id: "run-project", agents: [named("ag-project", "Project agent")] },
          { kind: "workspace", workspace_id: "ws-two", project_id: "p1", entity_id: "run-two",
            agents: [named("ag-two", "Second workspace agent")] },
          { kind: "workspace", workspace_id: "ws-busy", project_id: "p1", entity_id: "run-busy", agents: busy },
        ],
      });
      // The busy workspace's agents answered in order, so the overview's own
      // order — newest agent message first — is 5, 4, 3, 2, 1.
      for (let index = 1; index <= 5; index += 1) {
        await writeRailThread("run-busy", `ag-busy-${index}`, { items: [{ type: "message", data: {
          sequence: 1, role: "agent", body: `Reply ${index}`, created_at: `2026-09-2${index}T10:00:00Z` } }] });
      }
    };

    const mountWorkspacePage = async () => {
      payload = { kind: "workspace", workspace_id: "ws-one", entity_id: "run-one", project_id: "p1",
        agents: [named("ag-one", "First workspace agent")] };
      // The page's own workspace is named by the feed the rail subscribes to.
      feedSnapshot = { items: [], projects: [], workspaces: [{ id: "ws-one", workspace_id: "ws-one", name: "First workspace" }] };
      await writeProjectBoard(payload);
      await mountOverviewReady({ kind: "workspace", workspaceId: "ws-one",
        projectAgent: { projectId: "p1", entityId: "run-project" } });
    };

    const mountProjectPage = async () => {
      payload = { kind: "project", entity_id: "run-project", project_id: "p1", agents: [named("ag-project", "Project agent")] };
      await writeProjectBoard(payload);
      await mountOverviewReady({ kind: "project", projectId: "p1", entityId: "run-project" });
    };

    it("gives a workspace's overview an arrow out to the project's, which lists every workspace", async () => {
      await mountWorkspacePage();
      openOverview();
      await vi.waitFor(() => expect(sectionNames()).toEqual(["Project agents", "First workspace"]));
      const out = scopeOut();
      expect(out.tagName).toBe("BUTTON");
      expect(out.classList.contains("scope-link")).toBe(true);
      expect(out.textContent.trim()).toBe("All workspaces");
      expect(out.querySelector("svg.lucide-arrow-up-right")).toBeTruthy();
      expect(out.previousElementSibling.classList.contains("rail-who")).toBe(true);

      out.click();
      await vi.waitFor(() => expect(sectionNames()).toEqual(expect.arrayContaining([
        "Project agents", "First workspace", "Second workspace", "Busy workspace",
      ])));
      expect(scopeOut()).toBeNull();
      expect(document.activeElement).toBe(railHost().querySelector(".rail-overview-list"));
    });

    it("opens a workspace's own overview from its heading on the project's", async () => {
      await mountProjectPage();
      openOverview();
      await vi.waitFor(() => expect(sectionNamed("Second workspace")).toBeTruthy());
      expect(scopeOut()).toBeNull();
      const heading = sectionNamed("Second workspace").querySelector(".rail-overview-section-head h2 > button.rail-overview-open");
      expect(heading.textContent.trim()).toBe("Second workspace");
      expect(heading.querySelector("svg.lucide-chevron-right")).toBeTruthy();
      expect(sectionNamed("Project agents").querySelector(".rail-overview-open")).toBeNull();

      heading.click();
      await vi.waitFor(() => expect(sectionNames()).toEqual(["Project agents", "Second workspace"]));
      expect(rowNames(sectionNamed("Second workspace"))).toEqual(["Second workspace agent"]);
      expect(sectionNamed("Second workspace").querySelector(".rail-overview-open")).toBeNull();
      expect(scopeOut()).toBeTruthy();

      scopeOut().click();
      await vi.waitFor(() => expect(sectionNamed("Busy workspace")).toBeTruthy());
    });

    it("shows three agents a workspace on the project's overview, with See all only past three", async () => {
      await mountProjectPage();
      openOverview();
      await vi.waitFor(() => expect(rowNames(sectionNamed("Busy workspace") || document.createElement("div")))
        .toEqual(["Busy agent 5", "Busy agent 4", "Busy agent 3"]));
      expect(sectionNamed("Project agents").querySelector(".rail-overview-see-all")).toBeNull();
      expect(sectionNamed("Second workspace").querySelector(".rail-overview-see-all")).toBeNull();
      const seeAll = sectionNamed("Busy workspace").querySelector(".rail-overview-see-all");
      expect(seeAll.textContent).toBe("See all 5");
      expect(seeAll.getAttribute("aria-label")).toBe("See all 5 agents in Busy workspace");

      seeAll.click();
      await vi.waitFor(() => expect(sectionNames()).toEqual(["Project agents", "Busy workspace"]));
      expect(rowNames(sectionNamed("Busy workspace"))).toEqual([
        "Busy agent 5", "Busy agent 4", "Busy agent 3", "Busy agent 2", "Busy agent 1",
      ]);
      expect(railHost().querySelector(".rail-overview-see-all")).toBeNull();
    });

    it("lists a workspace with no agents on the project's overview, and keeps one whose last agent left", async () => {
      await mountProjectPage();
      await writeRailBoard({
        projects: [{ project_id: "p1", name: "build", entity_id: "run-project" }],
        workspaces: [
          { id: "ws-one", project_id: "p1", name: "First workspace", entity_id: "run-one" },
          { id: "ws-two", project_id: "p1", name: "Second workspace", entity_id: "run-two" },
          { id: "ws-busy", project_id: "p1", name: "Busy workspace", entity_id: "run-busy" },
          { id: "ws-idle", project_id: "p1", name: "Idle workspace", entity_id: "run-idle" },
          { id: "ws-bare", project_id: "p1", name: "Bare workspace" },
        ],
        items: [{ kind: "workspace", workspace_id: "ws-idle", project_id: "p1", entity_id: "run-idle", agents: [] }],
      });
      openOverview();
      await vi.waitFor(() => expect(sectionNames()).toEqual(expect.arrayContaining(["Idle workspace", "Bare workspace"])));
      for (const name of ["Idle workspace", "Bare workspace"]) {
        const section = sectionNamed(name);
        expect(rowNames(section)).toEqual([]);
        expect(section.querySelector(".rail-overview-open").textContent.trim()).toBe(name);
        expect(section.querySelector(".rail-overview-add").getAttribute("aria-label")).toBe(`Add an agent to ${name}`);
      }

      await writeRailRow({ kind: "workspace", workspace_id: "ws-two", project_id: "p1", entity_id: "run-two", agents: [] });
      await vi.waitFor(() => expect(rowNames(sectionNamed("Second workspace"))).toEqual([]));
      expect(sectionNamed("Second workspace").querySelector(".rail-overview-add")).toBeTruthy();

      sectionNamed("Bare workspace").querySelector(".rail-overview-open").click();
      await vi.waitFor(() => expect(sectionNames()).toEqual(["Project agents", "Bare workspace"]));
      expect(sectionNamed("Bare workspace").querySelector(".rail-overview-add")).toBeTruthy();
    });

    it("keeps the scope the reader chose across a remount", async () => {
      await mountWorkspacePage();
      openOverview();
      await vi.waitFor(() => expect(scopeOut()).toBeTruthy());
      scopeOut().click();
      await vi.waitFor(() => expect(sectionNamed("Busy workspace")).toBeTruthy());
      await vi.waitFor(async () => expect((await readUiRecord(uiAddress({ deviceId: "dev-1", entityId: "p1",
        view: "agent-rail", kind: "overview-scope", sub: "workspace:ws-one" })))?.value).toEqual({ kind: "project" }));

      rail.dispose();
      document.body.innerHTML = bodyHtml;
      rail = mountAgentRail(railHost(), railAddress({ kind: "workspace", workspaceId: "ws-one",
        projectAgent: { projectId: "p1", entityId: "run-project" } }));
      // The overview was what this page was left on, so it is what comes back.
      await vi.waitFor(() => expect(sectionNamed("Busy workspace")).toBeTruthy());
      expect(scopeOut()).toBeNull();
    });
  });

  it("is one bubble per agent plus the one that adds another", async () => {
    payload = branchRow({ agents: [agent(), agent({ id: "ag-2", ordinal: 2, unread_count: 4, working: true })] });
    await mount();
    expect(bubbles().map((b) => b.dataset.bubble)).toEqual(["agent", "agent", "add"]);
    expect(countOn(bubbles()[1]).textContent).toBe("4");
    expect(bubbles()[1].classList.contains("working")).toBe(true);
  });

  it("opens the agent it is pressed on, and closes on a second press", async () => {
    payload = branchRow({ agents: [agent(), agent({ id: "ag-2", ordinal: 2 })] });
    await mount();
    bubbles()[1].click();
    await flush();
    expect(headWho(panel())).toBe("Polish the rail");
    expect(bubbles()[1].classList.contains("active")).toBe(true);
    bubbles()[1].click();
    await flush();
    expect(panel().getAttribute("aria-hidden")).toBe("true");
    // …and the strip is still there with the panel shut.
    expect(bubbles().length).toBe(3);
  });

  it("collapses and restores the same pinned panel without changing the pin choice", async () => {
    await mount();
    const standing = panel();
    const input = standing.querySelector("#railinput");
    input.value = "kept draft";
    input.focus();

    bubbles()[0].click();
    await flush();
    expect(panel()).toBe(standing);
    expect(panel().getAttribute("aria-hidden")).toBe("true");
    expect(bubbles()[0].getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(bubbles()[0]);
    expect(await pinnedValue()).toBeUndefined();

    bubbles()[0].click();
    await flush();
    expect(panel()).toBe(standing);
    expect(panel().getAttribute("aria-hidden")).toBe("false");
    expect(panel().querySelector("#railinput").value).toBe("kept draft");
    expect(bubbles()[0].getAttribute("aria-expanded")).toBe("true");
    expect(railHost().classList.contains("rail-unpinned")).toBe(false);
  });

  // A file dragged onto another agent's bubble is for that agent: the drop
  // opens its conversation with the file already in the box, ready to send.
  it("takes a file dropped on a bubble into that agent's composer", async () => {
    payload = branchRow({ agents: [agent(), agent({ id: "ag-2", ordinal: 2 })] });
    await mount();
    expect(headWho(panel())).toBe("Fix login redirect");
    const png = new File(["png"], "shot.png", { type: "image/png" });
    const over = new Event("dragover", { bubbles: true, cancelable: true });
    over.dataTransfer = { files: [], items: [], types: ["Files"], dropEffect: "none" };
    bubbles()[1].dispatchEvent(over);
    expect(over.defaultPrevented).toBe(true);
    expect(bubbles()[1].classList.contains("is-dropping")).toBe(true);
    const drop = new Event("drop", { bubbles: true, cancelable: true });
    drop.dataTransfer = { files: [png], items: [], types: ["Files"] };
    bubbles()[1].dispatchEvent(drop);
    await flush();
    expect(drop.defaultPrevented).toBe(true);
    expect(bubbles()[1].classList.contains("is-dropping")).toBe(false);
    expect(headWho(panel())).toBe("Polish the rail");
    expect(bubbles()[1].classList.contains("active")).toBe(true);
    expect(panel().getAttribute("aria-hidden")).toBe("false");
    const chips = [...panel().querySelectorAll(".composer-chip")];
    expect(chips.map(tileName)).toEqual(["shot.png"]);
    expect(callsTo("thread.attach")[0].params).toMatchObject({ entity_id: "run-3", filename: "shot.png" });
  });

  it("ignores a file dropped on the + bubble", async () => {
    await mount();
    const drop = new Event("drop", { bubbles: true, cancelable: true });
    drop.dataTransfer = { files: [new File(["x"], "x.txt")], items: [], types: ["Files"] };
    (await waitForAddBubble()).dispatchEvent(drop);
    await flush();
    expect(drop.defaultPrevented).toBe(false);
    expect(panel().querySelectorAll(".composer-chip")).toHaveLength(0);
    expect(callsTo("thread.attach")).toEqual([]);
  });

  it("repaints the header icon when a provider update arrives", async () => {
    await mount();
    expect(panel().querySelector(".rail-harness-icon").dataset.harnessIcon).toBe("claude_adk");

    payload = branchRow({ agents: [agent({ provider: "codex_app_server", topic: "" })] });
    await pushRow();

    expect(panel().querySelector(".rail-harness-icon").dataset.harnessIcon).toBe("codex_app_server");
    expect(panel().querySelector(".rail-who-name").textContent).toBe("Agent 1");
  });

  // The rail reads the row every 1.6s and nearly every read says the same
  // thing. A rewrite then swaps the button a press is landing on for an
  // identical one, and the press is swallowed.
  it("leaves the bubbles alone on a tick that reads the same agents", async () => {
    payload = branchRow({ agents: [agent(), agent({ id: "ag-2", ordinal: 2 })] });
    await mount();
    const before = bubbles();

    await pushRow();

    const after = bubbles();
    expect(after).toHaveLength(before.length);
    expect(after.every((bubble, index) => bubble === before[index])).toBe(true);
  });

  // What a bubble SAYS — its unread count, whether it is working, which one is
  // open — is written onto the button that is already there. The element only
  // changes when the AGENTS do. That is what lets a paused pattern animation
  // keep the frame it stopped on: replacing the element would restart it.
  it("writes a bubble's news onto the button already there, rather than replacing it", async () => {
    await mount();
    const before = bubbles()[0];
    payload = branchRow({ agents: [agent({ unread_count: 3, working: true })] });

    await pushRow();

    expect(bubbles()[0]).toBe(before);
    expect(countOn(bubbles()[0]).textContent).toBe("3");
    expect(countOn(bubbles()[0]).hidden).toBe(false);
    expect(bubbles()[0].classList.contains("working")).toBe(true);
    // Working outranks the unread it left before this run (#201); the count says it.
    expect(bubbleTooltip(bubbles()[0]).status).toBe("working");
    expect(bubbles()[0].getAttribute("aria-label")).toContain("3 unread");

    // …and back again: the count goes, the animation stops where it was.
    payload = branchRow({ agents: [agent()] });
    await pushRow();
    expect(bubbles()[0]).toBe(before);
    expect(countOn(bubbles()[0]).hidden).toBe(true);
    expect(bubbles()[0].classList.contains("working")).toBe(false);
  });

  it("keeps each bubble's element when another agent joins the strip", async () => {
    await mount();
    const before = bubbles()[0];
    const painter = livePainters()[0];
    payload = branchRow({ agents: [agent(), agent({ id: "ag-2", ordinal: 2 })] });

    await pushRow();

    expect(bubbles()).toHaveLength(3);
    expect(bubbles()[0]).toBe(before);
    expect(painter.destroyed).toBe(false);
  });

  it("wears a painted pattern instead of a number", async () => {
    payload = branchRow({ agents: [agent(), agent({ id: "ag-2", ordinal: 2 })] });
    await mount();
    const [first, second, add] = bubbles();
    expect(first.querySelector("canvas.rail-glyph")).toBeTruthy();
    expect(first.dataset.pattern).toBe("1");
    expect(second.dataset.pattern).toBe("2");
    expect(first.textContent.trim()).toBe("");
    // The `+` speaks in a glyph, not a pattern, so it gets no canvas at all.
    expect(add.querySelector("canvas")).toBe(null);
    expect(add.textContent.trim()).toBe("+");
    // The name is still said where a name belongs — the tooltip and the
    // accessible name — and it is the work the agent named itself, not a
    // harness and a number.
    expect(first.getAttribute("aria-label")).toBe("Fix login redirect");
    expect(second.getAttribute("aria-label")).toBe("Polish the rail");
  });

  // The corner badge is gone: an unread count is the whole face now, over a
  // pattern dropped back far enough to read it against.
  it("carries no corner badge", async () => {
    payload = branchRow({ agents: [agent({ unread_count: 2 })] });
    await mount();
    expect(railHost().querySelector(".rail-badge")).toBe(null);
  });

  it("shows a single ghost where no agent has been born yet", async () => {
    payload = branchRow({ run_id: null, run: null, agents: [] });
    await mount();
    expect(bubbles().map((b) => b.dataset.bubble)).toEqual(["ghost"]);
  });

  it("offers no second agent on a task", async () => {
    payload = { task_id: "plan-1", project_id: "p1", agents: [agent()], thread: { items: [] } };
    await mount({ kind: "task", projectId: "p1", taskId: "plan-1" });
    // The strip holds a ghost until the task's roster lands.
    await waitForRailPaint(() => expect(bubbles().map((b) => b.dataset.bubble)).toEqual(["agent"]));
  });

  const openHarnessChooser = async (provider) => {
    await mount({}, async () => {
      const add = await waitForAddBubble();
      add.click();
    });
    await painted((root) => {
      const chooser = root.querySelector(".rail-newagent");
      const chosen = chooser?.querySelector(".rail-harness-choice.chosen");
      // This provider is offered by the device catalog, not the fallback.
      return chooser?.querySelector('.rail-harness-choice[data-provider="codex"]')
        && chosen && (!provider || chosen.dataset.provider === provider) && root.querySelector("#railinput");
    }, railHost());
  };

  // The reviewer's screenshot: pressing + created an agent silently on the
  // stored default and landed in its empty chat — no harness selector. The +
  // opens the chooser now, seeded with the stored preference; the send is
  // what creates, exactly as on a branch with no agents at all.
  it("opens the harness chooser instead of creating an agent outright", async () => {
    localStorage.setItem("build.agentDefaults", JSON.stringify({ provider: "codex", model: "", effort: "" }));
    await openHarnessChooser("codex");
    expect(callsTo("agent.add")).toEqual([]);
    const chooser = railHost().querySelector(".rail-newagent");
    expect(chooser).toBeTruthy();
    expect(chooser.querySelector(".rail-harness-choice.chosen").dataset.provider).toBe("codex");
    expect(headWho()).toBe("New agent");
    expect(railHost().querySelector("#railinput").placeholder).toContain("start an agent");
  });

  it("creates on the first message, with the chosen harness, and opens the new chat", async () => {
    localStorage.setItem("build.agentDefaults", JSON.stringify({ provider: "codex", model: "", effort: "" }));
    await openHarnessChooser("codex");
    typeMessage("start here");
    railHost().querySelector("#railsend").click();
    await called(refreshFeed);
    expect(callsTo("agent.add")[0].params).toMatchObject({ entity_id: "run-3", provider: "codex" });
    expect(callsTo("agent.add")[0].params).not.toHaveProperty("made_by_agent");
    expect(callsTo("thread.post")[0].params).toMatchObject({ entity_id: "run-3", agent_id: "ag-2", body: "start here" });
    expect(railHost().querySelector(".rail-newagent")).toBeNull();
  });

  // A browser-local preference naming the carrier no surface offers any more.
  // It is a record, and the offer is where it clamps — the chooser highlights
  // the agent every other surface would have created, not one nobody can pick.
  it("clamps a stored preference for the other claude carrier in the chooser", async () => {
    localStorage.setItem("build.agentDefaults", JSON.stringify({ provider: "claude", model: "", effort: "" }));
    await openHarnessChooser("claude_adk");
    expect(railHost().querySelector(".rail-newagent .rail-harness-choice.chosen").dataset.provider).toBe("claude_adk");
  });

  it("backs out of the chooser onto whichever bubble is pressed", async () => {
    await openHarnessChooser();
    expect(railHost().querySelector(".rail-newagent")).toBeTruthy();
    bubbles()[0].click();
    await waitForRailPaint(() => expect(railHost().querySelector(".rail-newagent")).toBeNull());
    expect(callsTo("agent.add")).toEqual([]);
  });

  it("publishes which agent is open, so the surfaces beside it ask about the same one", async () => {
    payload = branchRow({ agents: [agent(), agent({ id: "ag-2", ordinal: 2 })] });
    const selection = createAgentSelection();
    await mount({ kind: "branch", projectId: "p1", branch: "build/login", selection });
    // The rail opens on the first agent, and the surfaces beside it hear so.
    expect(selection.get()).toBe("ag-1");
    await pushRow();
    expect(selection.get()).toBe("ag-1");

    bubbles()[1].click();
    await flush();
    expect(selection.get()).toBe("ag-2");
    // A row arriving does not move the reader off the bubble they opened.
    await pushRow();
    expect(selection.get()).toBe("ag-2");
  });

  it("lets go of an agent the work item no longer has, instead of holding a bubble nobody answers for", async () => {
    payload = branchRow({ agents: [agent(), agent({ id: "ag-2", ordinal: 2 })] });
    const selection = createAgentSelection();
    await mount({ kind: "branch", projectId: "p1", branch: "build/login", selection });
    bubbles()[1].click();
    await flush();
    expect(selection.get()).toBe("ag-2");

    // The run behind the branch was replaced: its row names another agent, and
    // the one the reader had open is not on the work item any more.
    await pushRow(branchRow({ agents: [agent()] }));

    expect(selection.get()).toBe("ag-1");
    expect(bubbles().map((bubble) => bubble.dataset.agent)).toEqual(["ag-1", ""]);
  });
});

// The bubble's face is painted, not styled: core/agentCanvas.js draws a tiling
// into the canvas and the rail owns one painter per bubble. What the rail owes
// it is a lifecycle and three switches — working, ink, dimmed.
// The strip carries the agents the reader watches (#105). One they do not
// watch gets a bubble only while its conversation is open — marked unwatched,
// and gone when they leave it unless they watched it in the meantime.
describe("the strip's watched agents (#105)", () => {
  const stripIds = () => bubbles().filter((node) => node.dataset.bubble === "agent").map((node) => node.dataset.agent);
  const bubbleOf = (agentId) => railHost().querySelector(`[data-bubble="agent"][data-agent="${agentId}"]`);
  const overviewRow = (agentId) => railHost().querySelector(`.rail-overview-row[data-overview-agent="${agentId}"]`);
  const threeAgents = (over = {}) => branchRow({ agents: [
    agent({ id: "ag-1", watched: true, ...over["ag-1"] }),
    agent({ id: "ag-2", ordinal: 2, watched: false, ...over["ag-2"] }),
    agent({ id: "ag-3", ordinal: 3, watched: false, name: "Third agent", ...over["ag-3"] }),
  ] });
  const openFromOverview = async (agentId) => {
    railHost().querySelector(".rail-overview-toggle").click();
    await vi.waitFor(() => expect(overviewRow(agentId)).toBeTruthy());
    overviewRow(agentId).click();
    await vi.waitFor(() => expect(bubbleOf(agentId)?.classList.contains("active")).toBe(true));
  };

  beforeEach(async () => {
    await greetWatchingBridge(async () => WATCHING_GREETING, { deviceId: "dev-1" });
  });
  afterEach(() => forgetGreetings());

  it("carries only the watched agents", async () => {
    payload = threeAgents();
    await mountOverviewReady();
    await waitForRailPaint(() => expect(stripIds()).toEqual(["ag-1"]));
    expect(railHost().querySelector('[data-bubble="add"]')).toBeTruthy();
  });

  it("adds a marked bubble for an unwatched agent opened from the overview, and takes it away on leaving", async () => {
    payload = threeAgents();
    await mountOverviewReady();
    await openFromOverview("ag-2");
    expect(stripIds()).toEqual(["ag-1", "ag-2"]);
    expect(bubbleOf("ag-2").classList.contains("rail-bubble-unwatched")).toBe(true);
    expect(bubbleOf("ag-2").getAttribute("aria-label")).toMatch(/Not watching$/);
    expect(bubbleOf("ag-1").classList.contains("rail-bubble-unwatched")).toBe(false);

    bubbleOf("ag-1").click();
    await waitForRailPaint(() => expect(stripIds()).toEqual(["ag-1"]));
  });

  it("takes the temporary bubble away when the overview is what the reader goes to", async () => {
    payload = threeAgents();
    await mountOverviewReady();
    await openFromOverview("ag-2");
    railHost().querySelector(".rail-overview-toggle").click();
    await waitForRailPaint(() => expect(stripIds()).toEqual(["ag-1"]));
  });

  it("keeps an agent watched from its header on the strip after the reader leaves it", async () => {
    payload = threeAgents();
    await mountOverviewReady();
    await openFromOverview("ag-2");
    pressWatch();
    await vi.waitFor(() => {
      expect(callsTo("conversation.watch")[0]?.params).toEqual({ entity_id: "run-3", agent_id: "ag-2" });
      expect(bubbleOf("ag-2").classList.contains("rail-bubble-unwatched")).toBe(false);
    });
    await pushRow(threeAgents({ "ag-2": { watched: true } }));

    bubbleOf("ag-1").click();
    await vi.waitFor(() => expect(bubbleOf("ag-1").classList.contains("active")).toBe(true));
    expect(stripIds()).toEqual(["ag-1", "ag-2"]);
  });

  it("keeps an agent unwatched from its header until the reader leaves it", async () => {
    payload = threeAgents({ "ag-2": { watched: true } });
    await mountOverviewReady();
    bubbleOf("ag-2").click();
    await waitForRailPaint(() => expect(watchItem()?.getAttribute("aria-checked")).toBe("true"));
    pressWatch();
    await vi.waitFor(() => expect(callsTo("conversation.unwatch")).toHaveLength(1));
    await pushRow(threeAgents());
    await vi.waitFor(() => expect(bubbleOf("ag-2")?.classList.contains("rail-bubble-unwatched")).toBe(true));
    expect(stripIds()).toEqual(["ag-1", "ag-2"]);

    bubbleOf("ag-1").click();
    await waitForRailPaint(() => expect(stripIds()).toEqual(["ag-1"]));
  });

  it("opens an unwatched agent a link names, with its temporary bubble", async () => {
    payload = threeAgents();
    await writeRailWorkItem(payload);
    rail = mountAgentRail(railHost(), railAddress({ openAgentId: "ag-3" }));
    await vi.waitFor(() => {
      expect(stripIds()).toEqual(["ag-1", "ag-3"]);
      expect(bubbleOf("ag-3").classList.contains("active")).toBe(true);
      expect(panel().querySelector(".rail-who-name").textContent).toBe("Third agent");
    });
  });

  it("does not bring a left unwatched agent back on a mount handed its row, as a swap is", async () => {
    payload = threeAgents();
    chatRepository.railView("branch:p1:build/login").chooseAgent("ag-2");
    await writeRailWorkItem(payload);
    rail = mountAgentRail(railHost(), railAddress({ payload }));
    expect(stripIds()).toEqual(["ag-1"]);
    await vi.waitFor(() => expect(bubbleOf("ag-1").classList.contains("active")).toBe(true));
  });

  it("keeps Watch in the cache when the rail closes in the same turn", async () => {
    payload = threeAgents();
    await mountOverviewReady();
    await openFromOverview("ag-2");
    const address = { deviceId: "dev-1", entityId: "run-3", kind: "row" };
    const watched = announced((hear) => subscribeCache(address, hear), async () => {
      const row = await readCached(address);
      return row?.value?.agents?.find((one) => one.id === "ag-2")?.watched === true;
    });

    pressWatch();
    rail.dispose();
    rail = null;

    await waitForCall("conversation.watch");
    expect(callsTo("conversation.watch")[0].params).toEqual({ entity_id: "run-3", agent_id: "ag-2" });
    await watched;
  });

  it("keeps a watch the bridge took after the reader left, before its push lands", async () => {
    let answerWatch;
    const originalCall = bridge.call;
    bridge.call = vi.fn((method, params) => (method === "conversation.watch"
      ? new Promise((answer) => { answerWatch = () => answer({ agent_id: params.agent_id, watched: true }); })
      : originalCall(method, params)));
    payload = threeAgents();
    await mountOverviewReady();
    await openFromOverview("ag-2");
    pressWatch();
    await vi.waitFor(() => expect(answerWatch).toBeTypeOf("function"));

    rail.dispose();
    rail = null;
    answerWatch();
    await vi.waitFor(async () => expect((await readCached({ deviceId: "dev-1", entityId: "run-3", kind: "row" }))?.value?.agents?.find((one) => one.id === "ag-2")?.watched).toBe(true));

    rail = mountAgentRail(railHost(), railAddress());
    await vi.waitFor(() => {
      expect(stripIds()).toEqual(["ag-1", "ag-2"]);
      expect(bubbleOf("ag-2").classList.contains("rail-bubble-unwatched")).toBe(false);
    });
    bubbleOf("ag-1").click();
    await vi.waitFor(() => expect(bubbleOf("ag-1").classList.contains("active")).toBe(true));
    expect(stripIds()).toEqual(["ag-1", "ag-2"]);
  });

  it("writes nothing into a device's cache that retires while the accepted watch is on its way to disk", async () => {
    let answerWatch;
    const originalCall = bridge.call;
    bridge.call = vi.fn((method, params) => (method === "conversation.watch"
      ? new Promise((answer) => { answerWatch = () => answer({ agent_id: params.agent_id, watched: true }); })
      : originalCall(method, params)));
    payload = threeAgents();
    await mountOverviewReady();
    await openFromOverview("ag-2");
    pressWatch();
    await vi.waitFor(() => expect(answerWatch).toBeTypeOf("function"));
    rail.dispose();
    rail = null;

    // The device retires as the next write opens its transaction: after
    // anything the rail asked before it wrote, before the write itself.
    const openTransaction = IDBDatabase.prototype.transaction;
    let retiredDuring = null;
    IDBDatabase.prototype.transaction = function transaction(names, mode, ...rest) {
      const opened = openTransaction.call(this, names, mode, ...rest);
      if (mode === "readwrite" && !retiredDuring) {
        releaseScope("dev-1");
        retiredDuring = new Promise((settled) => { opened.addEventListener("complete", settled); opened.addEventListener("abort", settled); });
      }
      return opened;
    };
    try {
      answerWatch();
      await vi.waitFor(() => expect(retiredDuring).toBeTruthy());
      await retiredDuring;
    } finally {
      IDBDatabase.prototype.transaction = openTransaction;
    }
    const cached = await readCached({ deviceId: "dev-1", entityId: "run-3", kind: "row" });
    expect(cached.value.agents.find((one) => one.id === "ag-2").watched).toBe(false);
  });

  describe("the project's agent above the line", () => {
    const projectBubble = () => railHost().querySelector('[data-bubble="project"]');
    const mountWorkspace = async (projectWatched, moreProjectAgents = [], ready = () =>
      vi.waitFor(() => expect(bubbleOf("ag-one")?.classList.contains("active")).toBe(true))) => {
      payload = { kind: "workspace", workspace_id: "ws-one", entity_id: "run-one", project_id: "p1",
        agents: [agent({ id: "ag-one", name: "Workspace agent", watched: true })] };
      await writeRailBoard({
        projects: [{ project_id: "p1", name: "build", entity_id: "run-project" }],
        workspaces: [{ id: "ws-one", project_id: "p1", name: "First workspace", entity_id: "run-one" }],
        items: [payload, { kind: "project", project_id: "p1", entity_id: "run-project",
          agents: [agent({ id: "ag-project", name: "Project agent", watched: projectWatched }), ...moreProjectAgents] }],
      });
      rail = mountAgentRail(railHost(), railAddress({ kind: "workspace", workspaceId: "ws-one",
        projectAgent: { projectId: "p1", entityId: "run-project" } }));
      await ready();
    };

    it("carries a watched project agent's bubble and the line under it", async () => {
      await mountWorkspace(true);
      await vi.waitFor(() => expect(projectBubble()).toBeTruthy());
      expect(projectBubble().classList.contains("rail-bubble-unwatched")).toBe(false);
      expect(railHost().querySelector('.rail-sep')).toBeTruthy();
    });

    it("reads the known project's roster when its name arrives before the workspace roster", async () => {
      const cache = await import("../src/core/localCache.js");
      const read = cache.readCached;
      const workspaceRead = Promise.withResolvers();
      const releaseWorkspace = Promise.withResolvers();
      const reads = vi.spyOn(cache, "readCached").mockImplementation(async (address) => {
        if (address.kind === "row" && address.entityId === "run-one") {
          workspaceRead.resolve();
          await releaseWorkspace.promise;
        }
        return read(address);
      });
      try {
        await mountWorkspace(false, [], () => workspaceRead.promise);
        await waitForRailPaint(() => expect(projectBubble()).toBeNull());
        expect(bubbleOf("ag-one")).toBeNull();
      } finally {
        releaseWorkspace.resolve();
        reads.mockRestore();
      }
    });

    it("leaves an unwatched project agent off the strip until it is opened, and takes it away on leaving", async () => {
      await mountWorkspace(false);
      await waitForRailPaint(() => {
        expect(railHost().querySelector(".rail-overview-toggle")).toBeTruthy();
        expect(projectBubble()).toBeNull();
        expect(railHost().querySelector('.rail-sep')).toBeNull();
      });

      railHost().querySelector(".rail-overview-toggle").click();
      await vi.waitFor(() => expect(overviewRow("ag-project")).toBeTruthy());
      overviewRow("ag-project").click();
      await vi.waitFor(() => {
        expect(panel().querySelector(".rail-who-name").textContent).toBe("Project agent");
        expect(projectBubble()?.classList.contains("active")).toBe(true);
        expect(projectBubble().classList.contains("rail-bubble-unwatched")).toBe(true);
      });
      expect(bubbleTooltip(projectBubble()).purpose).toBe("Project agent");

      bubbleOf("ag-one").click();
      await waitForRailPaint(() => expect(panel().querySelector(".rail-who-name").textContent).toBe("Workspace agent"));
      await vi.waitFor(() => expect(projectBubble()).toBeNull());
    });

    it("marks the project's bubble while an unwatched one of its agents is open beside a watched one", async () => {
      await mountWorkspace(true, [agent({ id: "ag-helper", ordinal: 2, name: "Project helper", watched: false })]);
      await vi.waitFor(() => expect(projectBubble()).toBeTruthy());
      expect(projectBubble().classList.contains("rail-bubble-unwatched")).toBe(false);

      railHost().querySelector(".rail-overview-toggle").click();
      await vi.waitFor(() => expect(overviewRow("ag-helper")).toBeTruthy());
      overviewRow("ag-helper").click();
      await vi.waitFor(() => {
        expect(panel().querySelector(".rail-who-name").textContent).toBe("Project helper");
        expect(projectBubble()?.classList.contains("active")).toBe(true);
        expect(projectBubble().classList.contains("rail-bubble-unwatched")).toBe(true);
      });
      expect(bubbleTooltip(projectBubble()).purpose).toBe("Project agent");

      bubbleOf("ag-one").click();
      await waitForRailPaint(() => expect(panel().querySelector(".rail-who-name").textContent).toBe("Workspace agent"));
      await vi.waitFor(() => expect(projectBubble()?.classList.contains("rail-bubble-unwatched")).toBe(false));
    });

    it("keeps an unwatched project agent's bubble once it is watched from its header", async () => {
      let answerWatch;
      const originalCall = bridge.call;
      bridge.call = vi.fn((method, params) => (method === "conversation.watch"
        ? new Promise((answer) => { answerWatch = () => answer({ agent_id: params.agent_id, watched: true }); })
        : originalCall(method, params)));
      await mountWorkspace(false);
      railHost().querySelector(".rail-overview-toggle").click();
      await vi.waitFor(() => expect(overviewRow("ag-project")).toBeTruthy());
      overviewRow("ag-project").click();
      await vi.waitFor(() => {
        expect(projectBubble()?.classList.contains("rail-bubble-unwatched")).toBe(true);
        expect(watchItem()?.getAttribute("aria-checked")).toBe("false");
      });

      // The press moves the mark before the bridge answers; the answer is what
      // keeps the bubble once the reader leaves.
      pressWatch();
      await vi.waitFor(() => expect(bridge.call).toHaveBeenCalledWith("conversation.watch", { entity_id: "run-project", agent_id: "ag-project" }));
      await vi.waitFor(() => expect(projectBubble().classList.contains("rail-bubble-unwatched")).toBe(false));
      answerWatch();
      await vi.waitFor(async () => expect((await readCached({ deviceId: "dev-1", entityId: "run-project", kind: "row" }))
        ?.value?.agents?.[0]?.watched).toBe(true));

      bubbleOf("ag-one").click();
      await waitForRailPaint(() => expect(panel().querySelector(".rail-who-name").textContent).toBe("Workspace agent"));
      expect(projectBubble()).toBeTruthy();
    });
  });

  it("does not bring a left unwatched agent back when the page is opened again", async () => {
    payload = threeAgents();
    chatRepository.railView("branch:p1:build/login").chooseAgent("ag-2");
    await writeRailWorkItem(payload);
    rail = mountAgentRail(railHost(), railAddress());
    await vi.waitFor(() => {
      expect(stripIds()).toEqual(["ag-1"]);
      expect(bubbleOf("ag-1").classList.contains("active")).toBe(true);
    });
  });
});

describe("the painter behind a bubble", () => {
  it("makes one painter per patterned bubble, on the pattern that bubble wears", async () => {
    payload = branchRow({ agents: [agent(), agent({ id: "ag-2", ordinal: 2 })] });
    await mount();
    expect(livePainters().map((painter) => painter.options.patternIndex)).toEqual([1, 2]);
  });

  // The same agent has to look like itself for as long as the tab is open, and
  // like something else the next time it is opened — so the seed is the agent's
  // id turned by a salt that lives as long as the page does.
  it("seeds each agent differently, and the same agent the same way all session", async () => {
    payload = branchRow({ agents: [agent(), agent({ id: "ag-2", ordinal: 2 })] });
    await mount();
    const [first, second] = livePainters().map((painter) => painter.options.seed);
    expect(first).not.toBe(second);

    rail.dispose();
    painters.length = 0;
    await mount();
    expect(livePainters()[0].options.seed).toBe(first);
  });

  it("runs the painter while the agent works and stops it when it does not", async () => {
    await mount();
    expect(livePainters()[0].working).toBe(false);

    payload = branchRow({ agents: [agent({ working: true })] });
    await pushRow();
    expect(livePainters()[0].working).toBe(true);

    payload = branchRow({ agents: [agent()] });
    await pushRow();
    expect(livePainters()[0].working).toBe(false);
  });

  // An unread count is drawn ON the face: the pattern drops back, turns amber,
  // and the number sits centred over it.
  it("turns the face amber and dim under an unread count, and back again", async () => {
    await mount();
    const painter = livePainters()[0];
    const resting = painter.ink;
    expect(painter.dimmed).toBe(false);
    expect(countOn(bubbles()[0]).hidden).toBe(true);

    payload = branchRow({ agents: [agent({ unread_count: 2 })] });
    await pushRow();
    expect(painter.dimmed).toBe(true);
    expect(painter.ink).toBeTruthy();
    expect(painter.ink).not.toBe(resting);
    expect(countOn(bubbles()[0]).hidden).toBe(false);
    expect(countOn(bubbles()[0]).textContent).toBe("2");

    payload = branchRow({ agents: [agent()] });
    await pushRow();
    expect(painter.dimmed).toBe(false);
    expect(painter.ink).toBe(resting);
    expect(countOn(bubbles()[0]).hidden).toBe(true);
  });

  // Same invariant as the buttons themselves: a painter is made when its
  // element is, and a tick that only changes what a bubble SAYS must not make
  // another — that would rewind the pattern to its first frame.
  it("keeps the same painter through a tick that only changes the news", async () => {
    await mount();
    const painter = livePainters()[0];
    payload = branchRow({ agents: [agent({ working: true, unread_count: 1 })] });

    await pushRow();

    expect(livePainters()).toEqual([painter]);
  });

  it("lets go of the painter for an agent that left the strip", async () => {
    payload = branchRow({ agents: [agent(), agent({ id: "ag-2", ordinal: 2 })] });
    await mount();
    const [, second] = livePainters();

    payload = branchRow({ agents: [agent()] });
    await pushRow();

    expect(second.destroyed).toBe(true);
    expect(livePainters()).toHaveLength(1);
  });

  it("lets go of every painter when the rail comes down", async () => {
    payload = branchRow({ agents: [agent(), agent({ id: "ag-2", ordinal: 2 })] });
    await mount();
    expect(livePainters()).toHaveLength(2);

    rail.dispose();
    rail = null;
    expect(livePainters()).toHaveLength(0);
  });
});

describe("taking an agent back off the branch", () => {
  const twoAgents = (over = {}) => branchRow({ agents: [agent(), agent({ id: "ag-2", ordinal: 2 })], ...over });
  const removeButton = () => panel().querySelector(".rail-remove");
  const confirmModal = () => document.querySelector(".confirm-popover");

  const openSecondAgent = async () => {
    payload = twoAgents();
    await mount({}, () => vi.waitFor(() => expect(bubbles()[1]?.dataset.agent).toBe("ag-2")));
    bubbles()[1].click();
    await flush();
  };

  const holdRemove = () => {
    const answering = bridge.call;
    let refuse = null;
    bridge.call = vi.fn(async (method, params) => {
      calls.push({ method, params });
      if (method === "agent.remove") return new Promise((_, reject) => { refuse = reject; });
      return answering(method, params);
    });
    return { refuse: (error) => refuse(error) };
  };
  const railBodyNow = () => railHost().querySelector("#rail-body");
  const confirmEveryModal = () => {
    document.querySelectorAll(".modal-scrim, .confirm-popover").forEach((dialog) => {
      const ok = dialog.querySelector("[data-confirm-ok]");
      if (ok) ok.click();
    });
  };

  it("offers removal on every agent, the first and the only one included", async () => {
    payload = twoAgents();
    await mount();
    // The rail opens on the first agent, and that one may go too.
    expect(removeButton()).toBeTruthy();
    bubbles()[1].click();
    await flush();
    expect(removeButton()).toBeTruthy();
  });

  it("leaves a branch whose last agent went with the view that asks for a new one", async () => {
    await mount();
    removeButton().click();
    await flush();
    confirmModal().querySelector("[data-confirm-ok]").click();
    payload = branchRow({ agents: [] });
    await flush();
    // An answer that loses the agents has to say it twice — a poll hiccup must
    // not close the conversation under a reader. A real remove-all says it
    // every tick.
    await pushRow();

    expect(callsTo("agent.remove")[0].params).toEqual({ entity_id: "run-3", agent_id: "ag-1" });
    // A working branch, not a broken one: the strip drops to its ghost and the
    // panel head offers to start a new agent.
    expect(bubbles().map((b) => b.dataset.bubble)).toEqual(["ghost"]);
    expect(headWho(panel())).toBe("New agent");
    expect(panel().querySelector("#railinput")).toBeTruthy();
    expect(notifyError).not.toHaveBeenCalled();
  });

  it("offers no removal on a task's one agent", async () => {
    payload = { task_id: "plan-1", project_id: "p1", agents: [agent()], thread: { items: [] } };
    await mount({ kind: "task", projectId: "p1", taskId: "plan-1" });
    expect(removeButton()).toBe(null);
  });

  // The button says what it will take away in the agent's own words, and the
  // question behind it says the same ones.
  it("names the agent it removes by the topic that agent set", async () => {
    await openSecondAgent();
    expect(removeButton().title).toBe('Remove "Polish the rail" from this branch');
    expect(removeButton().getAttribute("aria-label")).toBe('Remove "Polish the rail" from this branch');
    removeButton().click();
    await flush();
    expect(confirmModal().textContent).toContain('Remove "Polish the rail" from this branch?');
  });

  // A topic arriving keeps the head mounted — it is the title that moves, not
  // the controls — so the button re-reads its wording on the title's beat
  // rather than waiting for a rebuild that has no reason to happen.
  it("points at an agent that has named nothing yet, and picks the name up when it arrives", async () => {
    payload = branchRow({ agents: [agent({ topic: "" })] });
    await mount();
    const standing = removeButton();
    expect(standing.title).toBe("Remove this Claude Code agent from this branch");

    payload = branchRow({ agents: [agent({ topic: "Unify prompt delivery" })] });
    await pushRow();

    expect(removeButton()).toBe(standing);
    expect(standing.title).toBe('Remove "Unify prompt delivery" from this branch');
    expect(standing.getAttribute("aria-label")).toBe('Remove "Unify prompt delivery" from this branch');
  });

  // Two agents on one harness with nothing named yet read the same in every
  // word the head has: the panel is open on an id, not on a name, and the
  // button takes away the agent whose bubble is lit.
  it("removes the agent the strip is lit on, even beside its twin", async () => {
    payload = branchRow({ agents: [agent({ topic: "" }), agent({ id: "ag-2", ordinal: 2, topic: "" })] });
    await mount();
    expect(panel().querySelector(".rail-who-name").textContent).toBe("Agent 1");
    bubbles()[1].click();
    await flush();
    expect(panel().querySelector(".rail-who-name").textContent).toBe("Agent 2");

    removeButton().click();
    await flush();
    confirmModal().querySelector("[data-confirm-ok]").click();
    await flush();

    expect(callsTo("agent.remove")[0].params).toEqual({ entity_id: "run-3", agent_id: "ag-2" });
  });

  it("asks before it removes, and does nothing at all when the answer is no", async () => {
    await openSecondAgent();
    removeButton().click();
    await flush();
    expect(confirmModal()).toBeTruthy();
    expect(document.getElementById("confirm-scrim")).toBeNull();
    confirmModal().querySelector("[data-confirm-cancel]").click();
    await flush();
    expect(callsTo("agent.remove")).toEqual([]);
  });

  it("cancels the question when the conversation changes", async () => {
    await openSecondAgent();
    removeButton().click();
    await flush();
    expect(confirmModal()).toBeTruthy();

    bubbles()[0].click();
    await flush();

    expect(confirmModal()).toBeNull();
    expect(headWho(panel())).toBe("Fix login redirect");
    expect(callsTo("agent.remove")).toEqual([]);
  });

  it("cancels the question when the rail is disposed", async () => {
    await mount();
    removeButton().click();
    await flush();
    rail.dispose();
    rail = null;
    await flush();

    expect(confirmModal()).toBeNull();
    expect(callsTo("agent.remove")).toEqual([]);
  });

  it("removes the agent the panel is open on, and falls back to the one that is left", async () => {
    await openSecondAgent();
    removeButton().click();
    await flush();
    confirmModal().querySelector("[data-confirm-ok]").click();
    // The agent is gone from the work item the next read answers with.
    payload = branchRow();
    await flush();

    expect(callsTo("agent.remove")[0].params).toEqual({ entity_id: "run-3", agent_id: "ag-2" });
    expect(headWho(panel())).toBe("Fix login redirect");
    expect(bubbles().map((b) => b.dataset.agent)).toEqual(["ag-1", ""]);
    expect(notifyError).not.toHaveBeenCalled();
  });

  it("tells which agent it removed to the surfaces beside it, so they stop asking after it", async () => {
    payload = twoAgents();
    const selection = createAgentSelection();
    await mount({ kind: "branch", projectId: "p1", branch: "build/login", selection });
    bubbles()[1].click();
    await flush();
    expect(selection.get()).toBe("ag-2");

    removeButton().click();
    await flush();
    confirmModal().querySelector("[data-confirm-ok]").click();
    payload = branchRow();
    await flush();
    expect(selection.get()).toBe("ag-1");
  });

  // An older bridge binary has no agent.remove at all. The rail must say so the
  // standard way and stay exactly as it was, not break under the refusal.
  it("raises the standard error notice when the daemon does not know the method", async () => {
    await openSecondAgent();
    const answering = bridge.call;
    bridge.call = vi.fn(async (method, params) => {
      calls.push({ method, params });
      if (method === "agent.remove") throw new Error("unknown method: agent.remove");
      return answering(method, params);
    });

    removeButton().click();
    await flush();
    confirmModal().querySelector("[data-confirm-ok]").click();
    await flush();

    expect(notifyError).toHaveBeenCalledWith("Could not remove the agent", "unknown method: agent.remove");
    // Still open on the agent it failed to remove, still offering to try again.
    expect(headWho(panel())).toBe("Polish the rail");
    expect(removeButton()).toBeTruthy();
    expect(bubbles().map((b) => b.dataset.agent)).toEqual(["ag-1", "ag-2", ""]);
  });

  it("takes the agent off the moment the answer is yes, before the daemon replies", async () => {
    payload = twoAgents();
    // Only the second agent has said anything, so dropping to the first is a
    // different conversation and an empty one.
    await writeRailThread("run-3", "ag-2", {
      items: [{ id: "m-1", type: "message", data: { sequence: 1, role: "agent", body: "words from the second agent" } }],
    });
    await mount();
    bubbles()[1].click();
    await flush();
    expect(railBodyNow().querySelectorAll(".thread-body")).toHaveLength(1);
    holdRemove();

    removeButton().click();
    await flush();
    confirmModal().querySelector("[data-confirm-ok]").click();
    await flush();

    expect(payload.agents.map((each) => each.id)).toEqual(["ag-1", "ag-2"]);
    expect(bubbles().map((b) => b.dataset.agent)).toEqual(["ag-1", ""]);
    expect(headWho(panel())).toBe("Fix login redirect");
    expect(railBodyNow().querySelectorAll(".thread-body")).toHaveLength(0);
    expect(callsTo("agent.remove")[0].params).toEqual({ entity_id: "run-3", agent_id: "ag-2" });
    expect(notifyError).not.toHaveBeenCalled();
  });

  it("drops to the ghost when the agent it took off was the only one, before the daemon replies", async () => {
    await mount();
    holdRemove();

    removeButton().click();
    await flush();
    confirmModal().querySelector("[data-confirm-ok]").click();
    await flush();

    expect(payload.agents.map((each) => each.id)).toEqual(["ag-1"]);
    expect(bubbles().map((b) => b.dataset.bubble)).toEqual(["ghost"]);
    expect(headWho(panel())).toBe("New agent");
    expect(panel().querySelector("#railinput")).toBeTruthy();
    expect(notifyError).not.toHaveBeenCalled();
  });

  it("does not resurrect the agent when a row lands mid-flight still listing it", async () => {
    await openSecondAgent();
    holdRemove();
    removeButton().click();
    await flush();
    confirmModal().querySelector("[data-confirm-ok]").click();
    await flush();

    // The board has not caught up with a removal the daemon has not answered
    // for yet; the reader is not shown the bubble they just took off.
    await pushRow(twoAgents());

    expect(bubbles().map((b) => b.dataset.agent)).toEqual(["ag-1", ""]);
    expect(notifyError).not.toHaveBeenCalled();
  });

  it("puts the agent and its conversation back when the daemon refuses, and says so once", async () => {
    payload = twoAgents({
      run: {
        run_id: "run-3",
        thread: { items: [{ id: "m-1", type: "message", data: { sequence: 1, role: "agent", body: "words from the second agent" } }], sessions: [] },
      },
    });
    await mount();
    bubbles()[1].click();
    await flush();
    expect(railBodyNow().querySelectorAll(".thread-body")).toHaveLength(1);
    const held = holdRemove();
    removeButton().click();
    await flush();
    confirmModal().querySelector("[data-confirm-ok]").click();
    await flush();
    expect(bubbles().map((b) => b.dataset.agent)).toEqual(["ag-1", ""]);

    held.refuse(new Error("agent is mid-spawn"));
    await flush();

    expect(bubbles().map((b) => b.dataset.agent)).toEqual(["ag-1", "ag-2", ""]);
    expect(headWho(panel())).toBe("Polish the rail");
    expect(railBodyNow().querySelectorAll(".thread-body")).toHaveLength(1);
    expect(removeButton()).toBeTruthy();
    expect(notifyError).toHaveBeenCalledTimes(1);
    expect(notifyError).toHaveBeenCalledWith("Could not remove the agent", "agent is mid-spawn");
  });

  it("stands the refused removal back up without waiting for a read that never answers", async () => {
    await openSecondAgent();
    const held = holdRemove();
    removeButton().click();
    await flush();
    confirmModal().querySelector("[data-confirm-ok]").click();
    await flush();
    // Standing the conversation back up reads its latest page off the wire;
    // that read never answers here. The rail puts the agent back from what it
    // already holds, not from the page.
    const answering = bridge.call;
    bridge.call = vi.fn(async (method, params) => {
      calls.push({ method, params });
      if (method === "thread.page") return new Promise(() => {});
      return answering(method, params);
    });
    const readsBefore = callsTo("thread.page").length;

    held.refuse(new Error("agent is mid-spawn"));
    await called(bridge.call, () => callsTo("thread.page").slice(readsBefore).some(({ params }) => params.agent_id === "ag-2"));
    await waitForRailPaint(() => {
      expect(bubbles()[1]?.classList.contains("active")).toBe(true);
      expect(headWho(panel())).toBe("Polish the rail");
      expect(removeButton()).toBeTruthy();
    });

    expect(callsTo("thread.page").slice(readsBefore).map((call) => call.params.agent_id)).toContain("ag-2");
    expect(bubbles().map((b) => b.dataset.agent)).toEqual(["ag-1", "ag-2", ""]);
  });

  it("removes an agent the create record still names", async () => {
    payload = branchRow({ agents: [] });
    await mount();
    typeMessage("start here");
    panel().querySelector("#railsend").click();
    await flush();
    expect(bubbles()[0].dataset.agent).toBe("ag-2");

    removeButton().click();
    await flush();
    confirmModal().querySelector("[data-confirm-ok]").click();
    await flush();

    expect(callsTo("agent.remove")[0].params).toEqual({ entity_id: "run-3", agent_id: "ag-2" });
    expect(bubbles().map((b) => b.dataset.bubble)).toEqual(["ghost"]);
  });

  it("refuses a second removal of the same agent while the first is in flight", async () => {
    await openSecondAgent();
    holdRemove();

    removeButton().click();
    removeButton().click();
    await flush();
    confirmEveryModal();
    await flush();

    expect(callsTo("agent.remove")).toHaveLength(1);
  });
});

describe("the conversation panel", () => {
  it("closes its bubble tooltip when the machine's conversation repository retires", async () => {
    await mount();
    bubbles()[0].dispatchEvent(new Event("pointerenter"));
    expect(document.querySelector(".rail-bubble-tooltip")).toBeTruthy();
    chatRepository.dispose();
    expect(document.querySelector(".rail-bubble-tooltip")).toBeNull();
  });

  it("animates only the work line while preserving the name, header and focused controls", async () => {
    payload = branchRow({ agents: [agent({ topic: "" })] });
    await mount();
    const standingHead = panel().querySelector(".rail-head");
    const standingTitle = standingHead.querySelector(".rail-who");
    const standingName = standingTitle.querySelector(".rail-who-name");
    const standingPin = standingHead.querySelector(".pinbtn");
    expect(standingName.textContent).toBe("Agent 1");
    const work = standingTitle.querySelector(".rail-who-work");
    expect(work.textContent).toBe("Starting");
    expect(work.classList.contains("rail-who-starting")).toBe(true);
    standingPin.focus();

    // An unchanged poll neither rebuilds the head nor starts title motion.
    vi.advanceTimersByTime(1600);
    await flush();
    expect(panel().querySelector(".rail-head")).toBe(standingHead);
    expect(standingTitle.querySelector(".rail-who-work")).toBe(work);
    expect(document.activeElement).toBe(standingPin);

    payload = branchRow({ agents: [agent({ topic: "Unify prompt delivery" })] });
    await pushRow();

    expect(panel().querySelector(".rail-head")).toBe(standingHead);
    expect(panel().querySelector(".pinbtn")).toBe(standingPin);
    expect(panel().querySelector(".rail-who")).toBe(standingTitle);
    expect(document.activeElement).toBe(standingPin);
    expect(standingTitle.querySelector(".rail-who-work")).toBe(work);
    expect(work.dataset.titleMotion).toBe("erasing");
    expect(standingName.textContent).toBe("Agent 1");
    expect(standingName.dataset.titleMotion).toBeUndefined();

    await finishTitleMotion(work);
    expect(work.textContent).toBe("Unify prompt delivery");
    expect(work.classList.contains("rail-who-starting")).toBe(false);
    expect(standingName.textContent).toBe("Agent 1");

    payload = branchRow({ agents: [agent({ topic: "" })] });
    await pushRow();
    expect(work.dataset.titleMotion).toBe("erasing");
    expect(standingTitle.querySelector(".rail-who-work")).toBe(work);
    expect(standingName.textContent).toBe("Agent 1");
    await finishTitleMotion(work);
    expect(work.textContent).toBe("Starting");
    expect(work.classList.contains("rail-who-starting")).toBe(true);
    expect(standingTitle.querySelector(".rail-who-work")).toBe(work);
  });

  it("carries the agent, the one way down to its screen, and a box to write in", async () => {
    await mountTerminalAgent();
    expect(headWho(panel())).toBe("Fix login redirect");
    const modes = [...panel().querySelectorAll(".rail-mode")];
    expect(modes).toHaveLength(1);
    expect(modes[0].textContent).toBe("TUI");
    expect(modes[0].getAttribute("aria-pressed")).toBe("false");
    expect(modes[0].classList.contains("on")).toBe(false);
    expect(modes[0].title).toBe("Show the terminal");
    expect(panel().querySelector("#railinput")).toBeTruthy();
  });

  it("offers no Chat chip and no mode group: the panel already lives in the conversation", async () => {
    await mount();
    expect(railHost().querySelector('[data-mode="chat"]')).toBe(null);
    expect(railHost().querySelector(".rail-modes")).toBe(null);
  });

  it("drops to the screen and comes back on the same button", async () => {
    await mountTerminalAgent();
    tuiToggle().click();
    await flush();
    expect(panel().querySelector("#railinput")).toBe(null);
    expect(tuiToggle().getAttribute("aria-pressed")).toBe("true");
    expect(tuiToggle().classList.contains("on")).toBe(true);
    expect(tuiToggle().title).toBe("Back to the conversation");

    tuiToggle().click();
    await flush();
    expect(panel().querySelector("#railinput")).toBeTruthy();
    expect(tuiToggle().getAttribute("aria-pressed")).toBe("false");
    expect(tuiToggle().classList.contains("on")).toBe(false);
  });

  it("keeps the terminal mounted when returning to the browser tab", async () => {
    await mountTerminalAgent();
    tuiToggle().click();
    await flush();
    const body = railHost().querySelector("#rail-body");
    const terminal = document.createElement("div");
    terminal.textContent = "live terminal";
    body.append(terminal);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(body.contains(terminal)).toBe(true);
    expect(body.querySelector(".thread-items")).toBeNull();
    expect(tuiToggle().getAttribute("aria-pressed")).toBe("true");
  });

  it("remembers the face per work item, reopening on the screen the reader left the branch on", async () => {
    await mountTerminalAgent();
    tuiToggle().click();
    await flush();
    rail.dispose();

    await mount();
    expect(tuiToggle().getAttribute("aria-pressed")).toBe("true");
    expect(panel().querySelector("#railinput")).toBe(null);
  });

  it("swaps the same panel onto the agent's screen, addressed by that agent", async () => {
    await mountTerminalAgent();
    tuiToggle().click();
    await flush();
    expect(mountAgentTab).toHaveBeenCalled();
    expect(mountAgentTab.mock.calls[0][1]).toEqual({ id: "run-3", agent_id: "ag-1" });
    expect(panel().querySelector("#railinput")).toBe(null);
  });

  it("mounts the agent's screen for the rail's own device, so its pane can name the transport", async () => {
    await mountTerminalAgent();
    tuiToggle().click();
    await flush();
    expect(mountAgentTab.mock.calls[0][2].deviceId).toBe("dev-1");
  });

  // The pane's offer is Resume, and resuming names no harness: the agent is
  // locked to the one it was created on, and its conversation is waiting there.
  it("resumes the agent the pane belongs to, on the harness it already has", async () => {
    payload = branchRow({ agents: [terminalAgent({ state: "exited" })] });
    await mount();
    tuiToggle().click();
    await flush();

    await mountAgentTab.mock.calls[0][2].onStart();

    expect(callsTo("agent.start")[0].params).toEqual({ id: "run-3", agent_id: "ag-1" });
  });

  // The daemon answers a start before the harness exists, so the reply cannot
  // say whether one came up. The bubble wears `starting` from the press until
  // the entity's own answer says the session is live.
  it("wears starting from the press until the entity says the session is live", async () => {
    payload = branchRow({ agents: [terminalAgent({ state: "exited" })] });
    await mount();
    tuiToggle().click();
    await flush();

    await mountAgentTab.mock.calls[0][2].onStart();

    expect(bubbles()[0].classList.contains("starting")).toBe(true);
    expect(bubbleTooltip(bubbles()[0]).status).toBe("starting");

    payload = branchRow({ agents: [terminalAgent({ state: "live" })] });
    await pushRow();

    expect(bubbles()[0].classList.contains("starting")).toBe(false);
  });

  // The other answer to a start. A spawn that never came up says nothing about
  // a session, so waiting on `live` alone left the ring on for the overlay's
  // whole 30 s grace and then dropped it silently, with the reason nowhere.
  it("takes the ring off and says why when the entity reports the start failed", async () => {
    payload = branchRow({ agents: [terminalAgent({ state: "exited" })] });
    await mount();
    tuiToggle().click();
    await flush();

    await mountAgentTab.mock.calls[0][2].onStart();
    expect(bubbles()[0].classList.contains("starting")).toBe(true);

    payload = branchRow({
      agents: [terminalAgent({ state: "idle", start_error: "could not reach the agent: no such worktree" })],
    });
    await pushRow();

    expect(bubbles()[0].classList.contains("starting")).toBe(false);
    expect(bubbleTooltip(bubbles()[0]).news).toContain("could not reach the agent");
    expect(notifyError).toHaveBeenCalledWith(
      "Could not start the agent",
      "could not reach the agent: no such worktree",
    );
  });

  // A start that names no agent is still a start: the entity names the agent it
  // opened on its next answer, and the rail reads it there.
  it("carries on when the start answers without naming the agent it opened", async () => {
    payload = branchRow({ agents: [terminalAgent({ state: "exited" })] });
    await mount();
    tuiToggle().click();
    await flush();
    const answering = bridge.call;
    bridge.call = vi.fn(async (method, params) => {
      if (method === "agent.start") {
        calls.push({ method, params });
        return {};
      }
      return answering(method, params);
    });

    await mountAgentTab.mock.calls[0][2].onStart();

    expect(notifyError).not.toHaveBeenCalled();
    expect(bubbles()[0].dataset.agent).toBe("ag-1");
    expect(bubbles()[0].classList.contains("starting")).toBe(true);
  });

  it("marks the agent starting the instant Resume is pressed, so a message behind it starts nothing twice", async () => {
    payload = branchRow({ agents: [terminalAgent({ state: "exited" })] });
    await mount();
    tuiToggle().click();
    await flush();
    const answering = bridge.call;
    bridge.call = vi.fn(async (method, params) => {
      if (method === "agent.start") {
        calls.push({ method, params });
        return new Promise(() => {});
      }
      return answering(method, params);
    });

    mountAgentTab.mock.calls[0][2].onStart();
    await flush();
    tuiToggle().click();
    await flush();
    pressSend("carry on");
    await called(refreshFeed);

    expect(callsTo("thread.post")).toHaveLength(1);
    expect(callsTo("agent.start")).toHaveLength(1);
  });

  // The common way a cold agent is started is a message, not the Resume press:
  // the post wakes the agent behind it. That row wears the same starting state
  // from the send, which is also what keeps a second send behind it from
  // opening a second harness.
  it("marks the agent starting from a message that wakes it, so a second message starts nothing twice", async () => {
    payload = branchRow({ agents: [agent({ state: "exited" })] });
    await mount();
    const answering = bridge.call;
    bridge.call = vi.fn(async (method, params) => {
      if (method === "agent.start") {
        calls.push({ method, params });
        return new Promise(() => {});
      }
      if (method === "thread.post") {
        calls.push({ method, params });
        // Each accepted send has its own sequence, as on the real bridge.
        return { posted_sequence: 6 + callsTo("thread.post").length };
      }
      return answering(method, params);
    });

    typeMessage("wake up");
    panel().querySelector("#railsend").click();
    await waitForRailPaint(() => expect(bubbles()[0].classList.contains("starting")).toBe(true));

    pressSend("and carry on");

    await waitForCall("agent.start");
    await called(refreshFeed);
    expect(callsTo("thread.post")).toHaveLength(2);
    expect(callsTo("agent.start")).toHaveLength(1);
    expect(bubbles()[0].classList.contains("starting")).toBe(true);
  });

  // The third answer to a start: the entity's session is over, so there is no
  // agent to open. The daemon says so on the agent, and the ring comes off the
  // way it does for a spawn that failed.
  it("takes the ring off a message-started agent when the entity says no session will open", async () => {
    payload = branchRow({ agents: [agent({ state: "exited" })] });
    await mount();

    typeMessage("wake up");
    panel().querySelector("#railsend").click();
    await flush();
    expect(bubbles()[0].classList.contains("starting")).toBe(true);

    payload = branchRow({
      agents: [agent({ state: "exited", start_error: "no session to open: this entity's session is over" })],
    });
    await pushRow();

    expect(bubbles()[0].classList.contains("starting")).toBe(false);
    expect(bubbleTooltip(bubbles()[0]).news).toContain("no session to open");
    expect(notifyError).toHaveBeenCalledWith(
      "Could not start the agent",
      "no session to open: this entity's session is over",
    );
  });

  // A start the browser stopped waiting for is not a refusal: the daemon is
  // spawning the harness behind the answer it already gave. Painting "could not
  // start the agent" over a session that is coming up is the same confusion the
  // other verbs were fixed for.
  it("leaves the bubble starting and says nothing when the start outlives the timer", async () => {
    payload = branchRow({ agents: [terminalAgent({ state: "exited" })] });
    await mount();
    tuiToggle().click();
    await flush();
    const answering = bridge.call;
    bridge.call = vi.fn(async (method, params) => {
      if (method === "agent.start") {
        calls.push({ method, params });
        const timedOut = new Error("agent.start timed out");
        timedOut.timedOut = true;
        timedOut.uncertain = true;
        throw timedOut;
      }
      return answering(method, params);
    });

    await expect(mountAgentTab.mock.calls[0][2].onStart()).resolves.toBeNull();

    expect(notifyError).not.toHaveBeenCalled();
    expect(bubbles()[0].classList.contains("starting")).toBe(true);
  });

  it("puts the agent back where it was and says why when the start is refused", async () => {
    payload = branchRow({ agents: [terminalAgent({ state: "exited" })] });
    await mount();
    tuiToggle().click();
    await flush();
    const answering = bridge.call;
    bridge.call = vi.fn(async (method, params) => {
      if (method === "agent.start") {
        calls.push({ method, params });
        throw new Error("no session could be spawned");
      }
      return answering(method, params);
    });

    await expect(mountAgentTab.mock.calls[0][2].onStart()).rejects.toThrow("no session could be spawned");
    expect(notifyError).not.toHaveBeenCalled();

    tuiToggle().click();
    await flush();
    pressSend("try again");
    await waitForCall("agent.start", 2);

    expect(callsTo("agent.start")).toHaveLength(2);
  });

  // The terminal is a capability, not a guarantee. A harness that reports its
  // own reasoning and tool calls is not opaque, so it has no basement to drop
  // into — and the rail is where that shows: no TUI button, and no way to ask
  // for one.
  it("offers the terminal only to an agent whose session has one", async () => {
    payload = branchRow({ agents: [terminalAgent({ has_terminal: false })] });
    await mount();
    expect(panel().querySelectorAll(".rail-mode")).toHaveLength(0);
    expect(panel().querySelector("#railinput")).toBeTruthy();
  });

  // An older bridge does not mention the field at all, and silence is not a
  // refusal: every agent had a terminal before this question could be asked.
  it("keeps the terminal for a digest that never mentions one", async () => {
    await mountTerminalAgent();
    expect(terminalAgent().has_terminal).toBe(undefined);
    expect(panel().querySelectorAll(".rail-mode")).toHaveLength(1);
  });

  // The face the panel wears is remembered per work item, so opening a
  // terminal-less agent's bubble arrives with "tui" in hand. It must land on
  // the conversation anyway, and attach nothing.
  it("puts the panel back on the conversation when a terminal-less agent is opened", async () => {
    payload = branchRow({ agents: [terminalAgent(), agent({ id: "ag-2", ordinal: 2, has_terminal: false })] });
    await mount();
    tuiToggle().click();
    await flush();
    expect(mountAgentTab).toHaveBeenCalledTimes(1);

    bubbles()[1].click();
    await flush();

    expect(headWho(panel())).toBe("Polish the rail");
    expect(panel().querySelectorAll(".rail-mode")).toHaveLength(0);
    expect(panel().querySelector("#railinput")).toBeTruthy();
    expect(mountAgentTab).toHaveBeenCalledTimes(1);

    // …and the choice is not spent: the agent that does have a terminal is
    // still where it was left.
    bubbles()[0].click();
    await flush();
    expect(tuiToggle()).toBeTruthy();
    expect(mountAgentTab).toHaveBeenCalledTimes(2);
  });

  // The digest can change its answer under a panel that is already open — an
  // agent is replaced by one of another shape on the same bubble. The screen
  // has to go with it.
  it("takes the terminal away from a panel standing on one when the agent loses it", async () => {
    await mountTerminalAgent();
    tuiToggle().click();
    await flush();
    expect(panel().querySelector("#railinput")).toBe(null);

    payload = branchRow({ agents: [terminalAgent({ has_terminal: false })] });
    await pushRow();

    expect(panel().querySelector(".rail-tui")).toBe(null);
    expect(panel().querySelector("#railinput")).toBeTruthy();
  });

  it("leaves a live screen alone while the rail keeps polling", async () => {
    await mountTerminalAgent();
    tuiToggle().click();
    await flush();
    expect(mountAgentTab).toHaveBeenCalledTimes(1);
    const before = panel();
    vi.advanceTimersByTime(5000);
    await flush();
    // The same panel element, the same pane: a poll must not re-attach a PTY.
    expect(panel()).toBe(before);
    expect(mountAgentTab).toHaveBeenCalledTimes(1);
  });

  it("tells the daemon how far down an agent's conversation it has read", async () => {
    payload = branchRow({
      agents: [agent({ unread_count: 2, unread_reason: "done", read_through_sequence: 0 })],
      run: {
        run_id: "run-3",
        thread: {
          sessions: [],
          items: [
            { type: "message", data: { sequence: 11, role: "agent", body: "asked" } },
            { type: "message", data: { sequence: 12, role: "agent", body: "and asked again" } },
          ],
        },
      },
    });
    await mount();
    // The floor is the oldest message the panel holds, and 12 is the newest its
    // viewport reached — which over a conversation that arrived whole is all of
    // it.
    await vi.waitFor(() => expect(markSeen).toHaveBeenCalledWith("run-3", "ag-1", 11, 12, undefined, "dev-1"), { timeout: 6000 });
  });

  // A desktop left showing a chat overnight: visible, nobody at it. A mark
  // would read the user's messages for them and keep their session alive.
  it("sends no read mark for a post arriving in a visible unfocused window, and sends it on focus", async () => {
    const said = (count) => ({ run_id: "run-3", sessions: [], items: [
      { id: "m-1", type: "message", data: { sequence: 1, role: "agent", body: "one" } },
      { id: "m-2", type: "message", data: { sequence: 2, role: "agent", body: "two" } },
    ].slice(0, count) });
    payload = branchRow({ agents: [agent({ unread_count: 0, read_through_sequence: 1 })], run: { run_id: "run-3", thread: said(1) } });
    const focused = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    try {
      await mount();
      expect(document.hidden).toBe(false);

      await pushRow(branchRow({
        agents: [agent({ unread_count: 1, unread_reason: "agent_message", read_through_sequence: 1 })],
        run: { run_id: "run-3", thread: said(2) },
      }));
      await waitForRailPaint(() => expect(panel().textContent).toContain("two"));
      expect(markSeen).not.toHaveBeenCalled();

      focused.mockReturnValue(true);
      window.dispatchEvent(new Event("focus"));
      await vi.waitFor(() => expect(markSeen).toHaveBeenCalledWith("run-3", "ag-1", 1, 2, undefined, "dev-1"));
    } finally {
      focused.mockRestore();
    }
  });

  it("says nothing about reading a conversation with nothing waiting", async () => {
    await mount();
    expect(markSeen).not.toHaveBeenCalled();
  });

  /// A conversation the reader has been away from, with the daemon's cursor
  /// saying where they got to.
  const conversationReadThrough = (cursor, unreadCount) => {
    payload = branchRow({
      agents: [agent({ unread_count: unreadCount, unread_reason: "agent_message", read_through_sequence: cursor })],
      run: {
        run_id: "run-3",
        thread: {
          sessions: [],
          items: [
            { type: "message", data: { sequence: 11, role: "agent", body: "the one you read" } },
            { type: "message", data: { sequence: 12, role: "agent", body: "the one you did not" } },
          ],
        },
      },
    });
  };

  it("reports visible messages ahead of the cursor even when the roster still says zero unread", async () => {
    conversationReadThrough(11, 0);
    await mount();
    await vi.waitFor(() => expect(markSeen).toHaveBeenCalledWith("run-3", "ag-1", 11, 12, undefined, "dev-1"), { timeout: 6000 });
  });

  it("retries a failed read report when the reader returns to the same viewport", async () => {
    conversationReadThrough(11, 1);
    markSeen.mockResolvedValue(false);
    await mount();
    await vi.waitFor(() => expect(markSeen).toHaveBeenCalledTimes(1), { timeout: 6000 });
    const attempts = markSeen.mock.calls.length;
    expect(attempts).toBeGreaterThan(0);
    markSeen.mockResolvedValue(true);
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 1000);
    try {
      window.dispatchEvent(new Event("focus"));
      await flush();
    } finally {
      clock.mockRestore();
    }
    expect(markSeen.mock.calls.length).toBeGreaterThan(attempts);
    expect(markSeen).toHaveBeenLastCalledWith("run-3", "ag-1", 11, 12, undefined, "dev-1");
  });

  it("bounds retries while a bridge keeps refusing read reports", async () => {
    conversationReadThrough(11, 1);
    const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
    markSeen.mockResolvedValue(false);
    try {
      await mount();
      await vi.waitFor(() => expect(markSeen).toHaveBeenCalledTimes(1), { timeout: 6000 });
      const attempts = markSeen.mock.calls.length;
      for (let i = 0; i < 5; i++) {
        railHost().querySelector("#rail-body").onscroll();
        window.dispatchEvent(new Event("focus"));
        await flush();
      }
      expect(markSeen).toHaveBeenCalledTimes(attempts);
      clock.mockReturnValue(2000);
      window.dispatchEvent(new Event("focus"));
      await flush();
      expect(markSeen).toHaveBeenCalledTimes(attempts + 1);
      clock.mockReturnValue(3000);
      window.dispatchEvent(new Event("focus"));
      await flush();
      expect(markSeen).toHaveBeenCalledTimes(attempts + 1);
    } finally {
      clock.mockRestore();
    }
  });

  it("does not repeat an in-flight read report on scroll or focus", async () => {
    conversationReadThrough(11, 1);
    let finish;
    markSeen.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    await mount();
    await vi.waitFor(() => expect(markSeen).toHaveBeenCalledTimes(1), { timeout: 6000 });
    railHost().querySelector("#rail-body").onscroll();
    window.dispatchEvent(new Event("focus"));
    await flush();
    expect(markSeen).toHaveBeenCalledTimes(1);
    finish(true);
    await flush();
    window.dispatchEvent(new Event("focus"));
    await flush();
    expect(markSeen).toHaveBeenCalledTimes(1);
  });

  it("rules a line above the first message the reader has not read", async () => {
    conversationReadThrough(11, 1);
    await mount();

    const line = railHost().querySelector(".thread-unread-line");
    expect(line).toBeTruthy();
    expect(line.nextElementSibling.textContent).toContain("the one you did not");
  });

  it("keeps New for 60 seconds after reading the latest agent reply", async () => {
    conversationReadThrough(11, 1);
    const geometry = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function () {
      return { top: 0, bottom: this.getAttribute("data-key") === "12" ? 100 : 0, height: 0, width: 0 };
    });
    try {
      await mount();
      await vi.waitFor(() => expect(markSeen).toHaveBeenCalled(), { timeout: 6000 });
    } finally {
      geometry.mockRestore();
    }
    vi.useFakeTimers();
    const body = railHost().querySelector("#rail-body");
    body.onscroll();
    vi.advanceTimersByTime(59_999);
    expect(railHost().querySelector(".thread-unread-line")).toBeTruthy();
    vi.advanceTimersByTime(1);
    expect(railHost().querySelector(".thread-unread-line")).toBeNull();
  });

  it("clears New when leaving mid-grace, including with a stale digest on reopening", async () => {
    conversationReadThrough(11, 1);
    await mount();
    await vi.waitFor(() => expect(markSeen).toHaveBeenCalled(), { timeout: 6000 });
    expect(railHost().querySelector(".thread-unread-line")).toBeTruthy();
    bubbles()[0].click();
    await flush();
    bubbles()[0].click();
    await flush();
    expect(railHost().querySelector(".thread-unread-line")).toBeNull();
  });

  it("rules no line over a conversation with nothing waiting in it", async () => {
    conversationReadThrough(12, 0);
    await mount();

    expect(railHost().querySelector(".thread-unread-line")).toBeNull();
  });

  // The reviewer's bug: pressing the second bubble moved the selection and the
  // remove button, and left the first agent's conversation on screen. The panel
  // waited for the poll to bring the other conversation — and with the bridge
  // pushing change events, that poll has stood down to a 60s safety read, so the
  // wrong words sat there for a minute.
  describe("switching between two agents", () => {
    const said = (who) => ({
      items: [{ type: "message", data: { sequence: 1, role: "agent", body: `words from ${who}`, seen_at: null } }],
      sessions: [],
    });

    /** Two conversations on one work item, each in its own record — which is
     *  how they are stored, and why pressing a bubble needs nothing off the
     *  wire to show what was said in it. */
    const twoAgents = async () => {
      payload = branchRow({ agents: [agent(), agent({ id: "ag-2", ordinal: 2 })] });
      await writeRailThread("run-3", "ag-1", said("ag-1"));
      await writeRailThread("run-3", "ag-2", said("ag-2"));
    };

    /** The first agent's words are drawn, however many turns the disk took. */
    const firstWords = async () => {
      await waitForRailPaint(() => expect(panel().textContent).toContain("words from ag-1"));
      await flush();
    };

    it("shows the conversation of the agent it switched to, off the disk, asking nothing", async () => {
      await twoAgents();
      await mount({}, firstWords);
      expect(panel().textContent).toContain("words from ag-1");
      const asked = calls.length;

      bubbles()[1].click();
      await flush();

      expect(headWho(panel())).toBe("Polish the rail");
      expect(panel().textContent).toContain("words from ag-2");
      expect(panel().textContent).not.toContain("words from ag-1");
      expect(calls.length).toBe(asked);
    });

    it("never shows one agent's words under another's name while the record is being opened", async () => {
      await twoAgents();
      await mount({}, firstWords);
      expect(panel().textContent).toContain("words from ag-1");

      // The press repaints before the record can be read. Whatever the panel
      // draws in that gap, it must not be the conversation of the agent left.
      bubbles()[1].click();
      expect(panel().textContent).not.toContain("words from ag-1");

      await flush();
      expect(panel().textContent).toContain("words from ag-2");
    });
  });
});

describe("reading back past the top of a paged conversation", () => {
  // A long conversation reaches the client as a page of its newest items, so
  // the top of the scroller is a floor rather than the start of anything. The
  // reader hitting it is the ask for the page above.
  const said = (sequence, body) => ({ type: "message", data: { sequence, role: "agent", body } });
  const firstPage = (hasMore) => ({
    sessions: [],
    items: [said(98, "second to last"), said(99, "the newest")],
    thread_total: 99,
    thread_last_sequence: 99,
    oldest_sequence: 98,
    has_more: hasMore,
  });
  const pageAbove = (hasMore) => ({
    items: [said(96, "the oldest we asked for"), said(97, "one before the window")],
    thread_total: 99,
    thread_last_sequence: 99,
    oldest_sequence: 96,
    has_more: hasMore,
  });
  const railBody = () => railHost().querySelector("#rail-body");

  // What the sync layer left on disk: a window over the newest items, saying
  // whether the conversation reaches back further than it does.
  const pagedConversation = (hasMore, moreAboveThatPage = true, agents = [agent()]) => {
    bridge.call = vi.fn(async (method, params) => {
      calls.push({ method, params });
      if (method === "models.list") return catalog;
      if (method === "thread.page") return pageAbove(moreAboveThatPage);
      return {};
    });
    payload = branchRow({ agents, run: { run_id: "run-3", thread: firstPage(hasMore) } });
  };

  it("asks the daemon for the page above the window when the reader reaches the top", async () => {
    pagedConversation(true);
    await mount();

    railBody().dispatchEvent(new Event("scroll"));
    await flush();

    expect(callsTo("thread.page").map((call) => call.params)).toEqual([
      { entity_id: "run-3", agent_id: "ag-1", before_sequence: 98 },
    ]);
  });

  it("folds the older items in above the ones already on screen", async () => {
    pagedConversation(true);
    await mount();
    expect(panel().textContent).not.toContain("one before the window");

    railBody().dispatchEvent(new Event("scroll"));
    await flush();

    const bodies = [...railBody().querySelectorAll(".thread-body")].map((node) => node.textContent);
    expect(bodies).toEqual([
      "the oldest we asked for",
      "one before the window",
      "second to last",
      "the newest",
    ]);
  });

  // The head names the harness a reader knows the agent by, not the carrier
  // it happens to run on, and the face beside it is that harness's mark.
  it("heads the agent's words with its harness's name and mark", async () => {
    pagedConversation(false, true, [agent({ provider: "codex_app_server" })]);
    await mount();

    const head = railBody().querySelector(".thread-message.agent");
    expect(head.querySelector(".chat-author").textContent).toBe("Codex");
    expect(head.querySelector(".chat-avatar.is-harness svg")).not.toBeNull();
  });

  it("asks nothing when the window already holds the start of the conversation", async () => {
    pagedConversation(false);
    await mount();

    railBody().dispatchEvent(new Event("scroll"));
    await flush();

    expect(callsTo("thread.page")).toEqual([]);
  });

  it("stops asking once a page answers that the window holds the start", async () => {
    // The page above is the start of the conversation, so there is nothing
    // left to fetch. The repaint that draws it folds the first-load page back
    // through the cache on its way — and that page still says there is more
    // above a floor the reader has now scrolled past.
    pagedConversation(true, false);
    await mount();

    railBody().dispatchEvent(new Event("scroll"));
    await flush();
    expect(callsTo("thread.page")).toHaveLength(1);

    railBody().dispatchEvent(new Event("scroll"));
    await flush();

    expect(callsTo("thread.page")).toHaveLength(1);
  });

  // The reviewer's bug: the scroller sitting at the bottom used to mean the
  // whole conversation had been shipped and could be read through. It now
  // means the reader reached the end of a window, so the read report says
  // where that window starts and the daemon keeps the badge up for a message
  // waiting below it.
  it("reports how much of the conversation it holds when it reports it read", async () => {
    pagedConversation(true, true, [agent({ unread_count: 1, unread_reason: "agent_message", read_through_sequence: 97 })]);
    await mount();

    await vi.waitFor(() => expect(markSeen).toHaveBeenCalledWith("run-3", "ag-1", 98, 99, undefined, "dev-1"), { timeout: 6000 });
  });

  it("moves the floor it reports down as the reader scrolls back", async () => {
    // A report the daemon dropped for history it could not vouch for is worth
    // making again once that history has landed, so a window reaching further
    // back is news even when the reader got no further down.
    pagedConversation(true, true, [agent({ unread_count: 1, unread_reason: "agent_message", read_through_sequence: 97 })]);
    await mount();
    markSeen.mockClear();

    railBody().dispatchEvent(new Event("scroll"));
    await flush();

    await vi.waitFor(() => expect(markSeen).toHaveBeenCalledWith("run-3", "ag-1", 96, 99, undefined, "dev-1"), { timeout: 6000 });
  });

  it("asks once for a page, however many scroll events the gesture fires", async () => {
    pagedConversation(true);
    await mount();

    railBody().dispatchEvent(new Event("scroll"));
    railBody().dispatchEvent(new Event("scroll"));
    railBody().dispatchEvent(new Event("scroll"));
    await flush();

    expect(callsTo("thread.page")).toHaveLength(1);
  });
});

// The number on a folded run is the bridge's count of the whole run, and the
// window is what carries it: a page says what each run totals, and every later
// paint — a poll's delta, a repaint of the payload in hand, the window read
// back after an agent switch — draws the same number rather than counting the
// rows that happen to be on screen.
describe("a message that raised an alert", () => {
  afterEach(() => cacheAlertSupport("dev-1", false));

  it("says how the alert ended as soon as it does, with nothing new in the thread", async () => {
    await cacheAlertSupport("dev-1");
    const alert = alertOf({ id: "al-rail", options: [{ id: "one", label: "Blue" }] });
    payload = branchRow({ run: { run_id: "run-3", thread: { sessions: [], thread_total: 1, thread_last_sequence: 1, items: [
      { type: "message", data: { id: "message-1", sequence: 1, role: "agent", body: "Which one?", options: alert.options, alert } },
    ] } } });
    const body = () => railHost().querySelector("#rail-body");
    await mount({}, () => waitForRailPaint(() => expect(body().textContent).toContain("Which one?")));
    expect(body().querySelector(".thread-option, .alert-outcome")).toBeNull();
    await writeAlerts("dev-1", [{ ...alert, state: "answered", revision: alert.revision + 1,
      resolution: { by: { kind: "user" }, option_ids: ["one"] } }]);
    await vi.waitFor(() => expect(body().querySelector(".alert-outcome")?.textContent).toBe("Answered by you: Blue"));
  });
});

describe("the count on a folded run of activity", () => {
  const toolCall = (sequence, summary) => ({
    type: "event",
    data: { sequence, event: "tool_use", summary, created_at: "2026-09-06T18:03:11.412Z" },
  });
  const digest = (from, through, toolCalls, lastToolCall = null) => ({
    from_sequence: from,
    through_sequence: through,
    tool_calls: toolCalls,
    rows: toolCalls,
    last_tool_call: lastToolCall,
  });
  const railBody = () => railHost().querySelector("#rail-body");
  const foldLabel = () => railBody().querySelector(".thread-activity-group-toggle").textContent;

  const bigRun = (over = {}) => ({
    sessions: [],
    items: [toolCall(1529, "Read spa/src/core/thread.js"), toolCall(1530, "Bash(cargo test)")],
    activity_digests: [digest(412, 1530, 1000, { sequence: 1530, summary: "Bash(cargo test)", outcome: "ok" })],
    thread_total: 1530,
    thread_last_sequence: 1530,
    oldest_sequence: 1529,
    has_more: true,
    ...over,
  });

  const conversationOf = (thread) => {
    payload = branchRow({ run: { run_id: "run-3", thread } });
    bridge.call = vi.fn(async (method, params) => {
      calls.push({ method, params });
      if (method === "models.list") return CATALOG;
      if (method === "thread.page") {
        return {
          items: [toolCall(400, "Read bridge/src/thread.rs")],
          activity_digests: [digest(300, 411, 40, { sequence: 400, summary: "Read bridge/src/thread.rs" })],
          thread_total: 1530,
          thread_last_sequence: 1530,
          oldest_sequence: 400,
          has_more: false,
        };
      }
      return {};
    });
  };

  const mountCountedRun = () => mount({}, () => waitForRailPaint(() => expect(foldLabel()).toBe("See 998 past actions")));

  it("counts actions outside the cached preview using the bridge census", async () => {
    conversationOf(bigRun());
    await mountCountedRun();

    expect(foldLabel()).toBe("See 998 past actions");
    expect(railBody().querySelector('.thread-activity-run-preview [data-sequence="1530"] .thread-activity-preview').textContent).toBe("Bash(cargo test)");
  });

  it("keeps the count through the repaints a poll and a feed snapshot make", async () => {
    conversationOf(bigRun());
    await mountCountedRun();

    await pushFeed({ items: [], projects: [] });
    expect(foldLabel()).toBe("See 998 past actions");
  });

  it("takes in the digest of the run an older page reaches back to", async () => {
    conversationOf(bigRun());
    await mountCountedRun();

    railBody().dispatchEvent(new Event("scroll"));
    await flush();

    // One run on screen now: the page above ended in a tool call, so what the
    // reader sees is a single fold over both bridge runs, counting both.
    expect(railBody().querySelectorAll(".thread-activity-group")).toHaveLength(1);
    expect(foldLabel()).toBe("See 1037 past actions");
  });
});

describe("focusing the composer on a freshly created branch", () => {
  // A branch fresh out of "New branch…" has no agent yet — the ghost state —
  // same as every test in this block below.
  const freshBranch = () => {
    payload = branchRow({ run_id: null, run: null, agents: [] });
  };

  it("focuses the composer as soon as it paints, when the view says to", async () => {
    freshBranch();
    await mount({ kind: "branch", projectId: "p1", branch: "build/login", autofocusComposer: true });
    expect(document.activeElement).toBe(panel().querySelector("#railinput"));
  });

  it("leaves focus alone on an ordinary mount", async () => {
    freshBranch();
    await mount();
    expect(document.activeElement).not.toBe(panel().querySelector("#railinput"));
  });

  it("expands a rail the human had collapsed, so there is a composer to focus at all", async () => {
    freshBranch();
    await writeUiRecord(pinnedAddress, { pinned: false });
    await mount({ kind: "branch", projectId: "p1", branch: "build/login", autofocusComposer: true });
    expect(panel()).toBeTruthy();
    expect(document.activeElement).toBe(panel().querySelector("#railinput"));
  });

  it("steals focus only once, not on every poll that repaints the same body", async () => {
    freshBranch();
    await mount({ kind: "branch", projectId: "p1", branch: "build/login", autofocusComposer: true });
    panel().querySelector("#railinput").blur();
    expect(document.activeElement).not.toBe(panel().querySelector("#railinput"));

    vi.advanceTimersByTime(1600);
    await flush();
    expect(document.activeElement).not.toBe(panel().querySelector("#railinput"));
  });
});

describe("the pinned status line above the composer", () => {
  // Every machine mints a `p1` with a `build/login` in it, and the feed holds
  // all of them at once. The rail is about one work item on one machine, so the
  // row it reports on comes out of that machine's slice.
  it("the rail reads the work item's row from its own device's slice of the feed", async () => {
    const theirs = {
      kind: "branch", project_id: "p1", branch: "build/login", deviceId: "dev-2",
      working: false, working_time: null, stat: { insertions: 4, deletions: 1, ahead: 2, behind: 0 },
    };
    const mine = {
      kind: "branch", project_id: "p1", branch: "build/login", deviceId: "dev-1",
      working: false, working_time: null, stat: { insertions: 99, deletions: 99, ahead: 0, behind: 0 },
    };
    await pushFeed({
      items: [mine, theirs],
      projects: [],
      devices: {
        "dev-1": { items: [mine], projects: [] },
        "dev-2": { items: [theirs], projects: [] },
      },
    });

    await mount({ deviceId: "dev-2" });

    expect(railStatus().textContent).toContain("+4");
    expect(railStatus().textContent).toContain("−1");
    expect(railStatus().textContent).not.toContain("99");
  });

  it("pins nothing when the feed row has nothing to report", async () => {
    await mount();
    expect(railStatus().hidden).toBe(true);
    expect(railStatus().textContent.trim()).toBe("");
  });

  it("pulses and clocks the turn while the branch is working", async () => {
    payload = branchRow({ agents: [agent({ working: true, working_time: { since: new Date(Date.now() - 750000).toISOString(), seconds: 750 } })] });
    await pushFeed({
      items: [{
        kind: "branch", project_id: "p1", branch: "build/login", deviceId: "dev-1",
        working: true, working_time: { since: new Date(Date.now() - 750000).toISOString(), seconds: 750 }, stat: null,
      }],
      projects: [],
    });
    await mount();
    expect(railRuntime().hidden).toBe(false);
    expect(railRuntime().className).toBe("rail-runtime rail-status-working");
    expect(railRuntime().textContent).toBe("12:30");
    expect(railRuntime().getAttribute("aria-label")).toMatch(/^Working · 12:30$/);
    // The clock is beside the message box, so the row has nothing left to say.
    expect(railStatus().hidden).toBe(true);
  });

  it("shows the diffstat and ahead/behind alongside, only when nonzero", async () => {
    await pushFeed({
      items: [{
        kind: "branch", project_id: "p1", branch: "build/login", deviceId: "dev-1",
        working: false, working_time: null, stat: { insertions: 4, deletions: 1, ahead: 2, behind: 0 },
      }],
      projects: [],
    });
    await mount();
    expect(railStatusLead().hidden).toBe(true);
    expect(railStatus().textContent).toContain("+4");
    expect(railStatus().textContent).toContain("−1");
    expect(railStatus().textContent).toContain("↑2");
    expect(railStatus().textContent).not.toContain("↓");
  });

  it("holds the git facts in one right-anchored group, clear of the timer's wobble", async () => {
    // The reviewer's screenshot: the sync and diffstat sat right after the
    // timer, so every tick that widened it ("9m 59s" → "10m 0s") shoved them
    // around. One group carries both, and the sheet anchors it to the row's end.
    await pushFeed({
      items: [{
        kind: "branch", project_id: "p1", branch: "build/login", deviceId: "dev-1",
        working: true, working_time: { since: new Date(Date.now() - 5000).toISOString(), seconds: 5 },
        stat: { insertions: 104, deletions: 38, ahead: 0, behind: 1 },
      }],
      projects: [],
    });
    await mount();
    const git = railStatus().querySelector(".rail-status-git");
    expect(git).toBeTruthy();
    expect(git.textContent).toBe("↓1+104−38");
    expect([...git.children].map((cell) => cell.getAttribute("data-cell"))).toEqual([
      "behind:glyph", "behind:d0",
      "insertions:glyph", "insertions:d2", "insertions:d1", "insertions:d0",
      "deletions:glyph", "deletions:d1", "deletions:d0",
    ]);
    expect(railStatus().lastElementChild).toBe(git);
    expect(railStatus().firstElementChild).toBe(railStatusLead());
  });

  it("shows the startup event in the working slot while no turn is in flight", async () => {
    payload = branchRow({
      run: {
        run_id: "run-3",
        thread: {
          sessions: [],
          items: [{ type: "event", data: { event: "run_started", created_at: new Date(Date.now() - 120000).toISOString(), sequence: 1 } }],
        },
      },
    });
    await mount();
    expect(railStatus().hidden).toBe(false);
    expect(railStatus().textContent).toContain("Run started · 2m ago");
    expect(railStatusLead().hidden).toBe(false);
    expect(railRuntime().hidden).toBe(true);

    await pushFeed({
      items: [{
        kind: "branch", project_id: "p1", branch: "build/login", deviceId: "dev-1",
        working: true, working_time: { since: new Date(Date.now() - 5000).toISOString(), seconds: 5 }, stat: null,
      }],
      projects: [],
    });
    payload = branchRow({
      ...payload,
      agents: [agent({ ...payload.agents[0], working: true, working_time: { since: new Date(Date.now() - 5000).toISOString(), seconds: 5 } })],
    });
    await pushRow();
    await motionSettled();
    expect(railRuntime().textContent).toBe("0:05");
    expect(railStatusLead().hidden).toBe(true);
  });

  it("names the session's start in the harness that raised it", async () => {
    payload = branchRow({
      agents: [agent({ provider: "codex" })],
      run: {
        run_id: "run-3",
        thread: {
          sessions: [],
          items: [{ type: "event", data: { event: "session_started", created_at: new Date(Date.now() - 120000).toISOString(), sequence: 1 } }],
        },
      },
    });
    await mount();
    expect(railStatus().textContent).toContain("Codex TUI session started");
  });

  it("ticks the elapsed time between feed reads", async () => {
    // The ticker's Date.now() has to move with the fake clock for this one, so
    // this test fakes Date too — the others read `since` off the real clock at
    // mount and never advance timers far enough to notice the difference.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    payload = branchRow({ agents: [agent({ working: true, working_time: { since: new Date(Date.now() - 5000).toISOString(), seconds: 5 } })] });
    await pushFeed({
      items: [{
        kind: "branch", project_id: "p1", branch: "build/login", deviceId: "dev-1",
        working: true, working_time: { since: new Date(Date.now() - 5000).toISOString(), seconds: 5 }, stat: null,
      }],
      projects: [],
    });
    await mount();
    expect(railRuntime().textContent).toBe("0:05");
    vi.advanceTimersByTime(3000);
    await flush();
    expect(railRuntime().textContent).toBe("0:08");
  });
});

describe("the first message", () => {
  it("posts to the agent that is there, and starts it when no session is live", async () => {
    payload = branchRow({ agents: [agent({ state: "idle" })] });
    await mount();
    typeMessage("please look at this");
    panel().querySelector("#railsend").click();
    await waitForCall("agent.start");
    expect(callsTo("agent.start")).toHaveLength(1);
    expect(callsTo("thread.post")[0].params).toMatchObject({
      entity_id: "run-3", agent_id: "ag-1", body: "please look at this",
    });
    expect(callsTo("agent.start")[0].params).toEqual({ id: "run-3", agent_id: "ag-1" });
  });

  // The answer to a post is a whole entity view, conversation and all, and
  // nothing here reads it — the refresh that follows is what paints. The page
  // is asked for anyway, because an answer nobody reads must still not grow
  // with the conversation, and asking for none fetches all of it.
  it("names a page on the post it is about to throw away", async () => {
    payload = branchRow({ agents: [agent({ state: "idle" })] });
    await mount();
    pressSend("one more word");
    await waitForCall("thread.post");
    expect(callsTo("thread.post")[0].params.thread_limit).toBe(FIRST_PAGE_ITEMS);
  });

  it("says nothing twice to an agent already listening", async () => {
    await mount();
    pressSend("hi");
    await called(refreshFeed);
    expect(callsTo("thread.post")).toHaveLength(1);
    expect(callsTo("agent.start")).toEqual([]);
  });

  // The rail is one of two surfaces on a branch that can mutate first, so the
  // view above it owns the adopter and hands it down. Adopting on its own here
  // would mint a second owner of the checkout the Changes review just claimed.
  it("adopts through the adopter the view hands it", async () => {
    payload = branchRow({ run_id: null, run: null, agents: [] });
    const shared = createAdoptingCall((method, params) => bridge.call(method, params), "p1", "wt-3");
    await shared.adopt();
    await mount({ kind: "branch", projectId: "p1", branch: "build/login", adopting: () => shared });

    typeMessage("start here");
    panel().querySelector("#railsend").click();
    await waitForCall("thread.post");

    expect(callsTo("run.adopt")).toHaveLength(1);
    expect(callsTo("thread.post")[0].params).toMatchObject({ entity_id: "run-9", body: "start here" });
  });

  it("leaves a task's first message to start its own planning agent", async () => {
    payload = { task_id: "plan-1", project_id: "p1", agents: [agent({ state: "idle" })], thread: { items: [] } };
    await mount({ kind: "task", projectId: "p1", taskId: "plan-1" });
    // Send once the task's roster has put its agent on the strip.
    await waitForRailPaint(() => expect(bubbles().map((b) => b.dataset.agent)).toEqual(["ag-1"]));
    typeMessage("plan this");
    panel().querySelector("#railsend").click();
    await called(refreshFeed);
    expect(callsTo("thread.post")).toHaveLength(1);
    expect(callsTo("thread.post")[0].params).toMatchObject({ entity_id: "plan-1", agent_id: "ag-1" });
    expect(callsTo("agent.start")).toEqual([]);
  });
});

// A branch starts with no agents at all, and so does one whose agents were all
// removed. Its chat tab is where an agent is created: the harnesses on offer,
// the account's default already highlighted, over the same composer every
// conversation has. Sending is the one act that creates one and speaks to it.
describe("the chat tab of a branch with no agent", () => {
  const agentless = () => branchRow({ agents: [] });
  const cards = () => [...railHost().querySelectorAll(".rail-newagent .rail-harness-choice")];
  const card = (provider) => cards().find((entry) => entry.dataset.provider === provider);
  const chosenCard = () => cards().find((entry) => entry.classList.contains("chosen"));
  const send = async (body) => {
    pressSend(body);
    await waitForCall("agent.start");
  };

  it("offers the two agents, with the account's default already chosen", async () => {
    payload = agentless();
    await mount();

    expect(cards().map((entry) => entry.dataset.provider)).toEqual(["claude_adk", "codex"]);
    expect(cards().map((entry) => entry.textContent.trim())).toEqual(["Claude Code", "Codex"]);
    expect(chosenCard().dataset.provider).toBe("claude_adk");
    // No conversation to show: there is no agent whose conversation it would be.
    expect(railHost().querySelector(".thread-items")).toBe(null);
    expect(panel().querySelector("#railinput").placeholder).toContain("start an agent");
  });

  describe("what the new agent brings the reader", () => {
    const levelChoice = () => panel().querySelector("[data-level-choice]");
    afterEach(() => cacheAlertSupport("dev-1", false));

    it("creates it at the level chosen", async () => {
      await cacheAlertSupport("dev-1");
      payload = agentless();
      await mount();
      expect(levelChoice().value).toBe("messages");
      levelChoice().value = "alerts";
      levelChoice().dispatchEvent(new Event("change", { bubbles: true }));
      await send("start here");
      expect(callsTo("agent.add")[0].params.level).toBe("alerts");
    });

    it("offers no level on an older device", async () => {
      payload = agentless();
      await mount();
      expect(levelChoice()).toBeNull();
      await send("start here");
      expect(callsTo("agent.add")[0].params).not.toHaveProperty("level");
    });
  });

  describe("the new agent's name", () => {
    const name = () => panel().querySelector("[data-new-agent-name]");
    const note = () => name().getAttribute("aria-describedby").split(" ").map((id) => document.getElementById(id).textContent);
    const type = (value) => {
      name().value = value;
      name().dispatchEvent(new Event("input", { bubbles: true }));
    };

    it("starts nothing while the name does not fit, and keeps the message", async () => {
      payload = agentless();
      await mount();
      expect(note()).toEqual(["2–24 characters", "0 of 24"]);
      type("a".repeat(25));
      expect(name().value).toBe("a".repeat(25));
      expect(note()).toEqual(["Too long. Use 2–24 characters.", "25 of 24"]);

      pressSend("start here");
      await flush();
      expect(callsTo("agent.add")).toEqual([]);
      expect(callsTo("thread.post")).toEqual([]);
      expect(panel().querySelector("#railinput").value).toBe("start here");
      expect(document.activeElement).toBe(name());

      type("  Prompt  &  tool polish ");
      await send("start here");
      expect(callsTo("agent.add")[0].params.name).toBe("Prompt & tool polish");
    });

    it("keeps a name that does not fit when another harness is chosen", async () => {
      payload = agentless();
      await mount();
      type("a".repeat(30));
      card("codex").click();
      await flush();
      expect(name().value).toBe("a".repeat(30));
      expect(note()).toEqual(["Too long. Use 2–24 characters.", "30 of 24"]);
    });

    it("names nothing when the field is left blank", async () => {
      payload = agentless();
      await mount();
      type("   ");
      await send("start here");
      expect(callsTo("agent.add")[0].params).not.toHaveProperty("name");
    });
  });

  it("creates the chosen agent, delivers to it, starts it, and opens its bubble", async () => {
    payload = agentless();
    await mount();

    await send("start here");

    expect(calls.filter((call) => call.method.startsWith("agent.") || call.method === "thread.post")
      .map((call) => call.method)).toEqual(["agent.add", "thread.post", "agent.start"]);
    expect(callsTo("agent.add")[0].params).toMatchObject({ entity_id: "run-3", provider: "claude_adk" });
    expect(callsTo("thread.post")[0].params).toMatchObject({
      entity_id: "run-3", agent_id: "ag-2", body: "start here",
    });
    expect(callsTo("agent.start")[0].params).toEqual({ id: "run-3", agent_id: "ag-2" });

    // The branch has the agent the send made, and the panel is open on it.
    payload = branchRow({ agents: [agent({ id: "ag-2", ordinal: 2 })] });
    await pushRow();
    expect(headWho(panel())).toBe("Polish the rail");
  });

  it("moves the highlight to the card that is pressed, and creates that one", async () => {
    payload = agentless();
    await mount();

    card("codex").click();
    await flush();
    expect(chosenCard().dataset.provider).toBe("codex");

    await send("start here");
    expect(callsTo("agent.add")[0].params).toMatchObject({ entity_id: "run-3", provider: "codex" });
  });

  it("creates Pi on its default model with its saved effort and names it in the header", async () => {
    catalog = {
      ...CATALOG,
      providers: [...CATALOG.providers, {
        id: "pi", label: "Pi", installed: true, models: [], efforts: ["off", "minimal", "low", "high"], cli_version: null,
      }],
    };
    localStorage.setItem("build.agentDefaults", JSON.stringify({
      provider: "claude_adk", harnesses: { pi: { model: "stale-model", effort: "high" } },
    }));
    payload = agentless();
    await mount();
    await vi.waitFor(() => expect(cards().map((entry) => entry.textContent.trim())).toEqual(["Claude Code", "Codex", "Pi"]));
    card("pi").click();
    await flush();
    expect(chosenCard().dataset.provider).toBe("pi");
    expect(standingSettings().effort).toBe("high");

    await send("start here");
    expect(callsTo("agent.add")[0].params).toMatchObject({ entity_id: "run-3", provider: "pi", effort: "high" });
    expect(callsTo("agent.add")[0].params).not.toHaveProperty("model");

    payload = branchRow({ agents: [agent({ id: "ag-2", provider: "pi", topic: "", model: "", requested_model: "" })] });
    await pushRow();
    expect(panel().querySelector(".rail-who-name").textContent).toBe("Agent 1");
  });

  it("keeps model and effort when the selected harness is pressed again", async () => {
    localStorage.setItem("build.agentDefaults", JSON.stringify({
      provider: "claude_adk", model: "claude-opus-5", effort: "high",
    }));
    payload = agentless();
    await mount();

    chosenCard().click();
    await flush();
    expect(document.activeElement).toBe(chosenCard());

    await send("start here");
    expect(callsTo("agent.add")[0].params).toMatchObject({
      provider: "claude_adk", model: "claude-opus-5", effort: "high",
    });
  });

  // Each harness has a preference of its own on the account page, so moving
  // the highlight brings that harness's model and effort with it rather than
  // starting from nothing — and the composer's menu says so at once.
  it("seeds a pressed harness with its own saved model and effort", async () => {
    localStorage.setItem("build.agentDefaults", JSON.stringify({
      provider: "codex",
      harnesses: { claude: { model: "claude-opus-5", effort: "high" }, codex: { model: "", effort: "" } },
    }));
    payload = agentless();
    await mount();
    expect(chosenCard().dataset.provider).toBe("codex");

    card("claude_adk").click();
    await flush();
    expect(chosenCard().dataset.provider).toBe("claude_adk");
    expect(modelButton().textContent.trim()).toBe("Opus");
    expect(standingSettings()).toEqual({ model: "claude-opus-5", effort: "high" });

    await send("start here");
    expect(callsTo("agent.add")[0].params).toMatchObject({
      provider: "claude_adk", model: "claude-opus-5", effort: "high",
    });
  });

  it("starts on the catalog's default harness with that harness's saved preference when none is chosen", async () => {
    localStorage.setItem("build.agentDefaults", JSON.stringify({
      provider: "",
      harnesses: { claude: { model: "claude-opus-5", effort: "high" } },
    }));
    payload = agentless();
    await mount();
    expect(chosenCard().dataset.provider).toBe("claude_adk");
    expect(modelButton().textContent.trim()).toBe("Opus");

    await send("start here");
    expect(callsTo("agent.add")[0].params).toMatchObject({
      provider: "claude_adk", model: "claude-opus-5", effort: "high",
    });
  });

  it("passes a custom saved model through for a compatible harness", async () => {
    localStorage.setItem("build.agentDefaults", JSON.stringify({
      provider: "claude_adk", model: "company-custom-model", effort: "custom",
    }));
    payload = agentless();
    await mount();

    await send("start here");
    expect(callsTo("agent.add")[0].params).toMatchObject({
      provider: "claude_adk", model: "company-custom-model", effort: "custom",
    });
  });

  it("adopts a checkout Build owns nothing in before it creates the agent", async () => {
    payload = branchRow({ run_id: null, run: null, agents: [] });
    await mount();

    await send("start here");

    expect(callsTo("run.adopt")[0].params).toMatchObject({ project_id: "p1", worktree_id: "wt-3" });
    expect(callsTo("agent.add")[0].params).toMatchObject({ entity_id: "run-9", provider: "claude_adk" });
    expect(callsTo("thread.post")[0].params).toMatchObject({ entity_id: "run-9", agent_id: "ag-2", body: "start here" });
    expect(callsTo("agent.start")[0].params).toEqual({ id: "run-9", agent_id: "ag-2" });
  });

  it("holds the model the menu chose until the send that creates the agent", async () => {
    payload = agentless();
    await mount();

    chooseSettings({ model: "claude-opus-5" });
    await flush();
    // Nothing on the wire: there is no agent yet to hold a choice, and this
    // checkout may never be adopted at all.
    expect(callsTo("agent.choose")).toEqual([]);
    expect(modelButton().textContent.trim()).toBe("Opus");

    await send("start here");
    expect(callsTo("agent.add")[0].params).toMatchObject({
      entity_id: "run-3", provider: "claude_adk", model: "claude-opus-5",
    });
  });

  // The account decides which carrier "Claude Code" means, and the card is
  // where that answer lands: one name, whichever carrier is behind it.
  it("gives the Claude Code card the carrier the account chose", async () => {
    catalog = { ...CATALOG, default_provider: "claude" };
    payload = agentless();
    await mount();

    expect(cards().map((entry) => entry.dataset.provider)).toEqual(["claude", "codex"]);
    expect(cards().map((entry) => entry.textContent.trim())).toEqual(["Claude Code", "Codex"]);
    expect(chosenCard().dataset.provider).toBe("claude");

    await send("start here");
    expect(callsTo("agent.add")[0].params).toMatchObject({ entity_id: "run-3", provider: "claude" });
  });

  // A choice held from before the account moved its default. The offer is where
  // a stale token clamps, so the view highlights the card it is showing —
  // never nothing at all.
  it("clamps a choice made under the other claude carrier onto the card on offer", async () => {
    catalog = { ...CATALOG, default_provider: "claude" };
    payload = agentless();
    await mount();
    card("claude").click();
    await flush();

    rail.dispose();
    catalog = CATALOG;
    await contextFor("dev-1").refreshModelCatalog();
    await mount();

    expect(cards().map((entry) => entry.dataset.provider)).toEqual(["claude_adk", "codex"]);
    expect(cards().filter((entry) => entry.classList.contains("chosen"))).toHaveLength(1);
    expect(chosenCard().dataset.provider).toBe("claude_adk");

    await send("start here");
    expect(callsTo("agent.add")[0].params).toMatchObject({ entity_id: "run-3", provider: "claude_adk" });
  });

  it("leaves the cards alone on a tick that says the same thing", async () => {
    payload = agentless();
    await mount();
    const before = cards();

    await pushRow();

    expect(cards().every((entry, index) => entry === before[index])).toBe(true);
  });
});

// The model menu sits on the composer's left, opposite the send. It edits what
// the agent's NEXT turn runs on — a live session keeps what it opened with —
// and it never asks which harness: the agent is locked to the one it was made
// on, so the menu asks only what is still a question.
describe("the composer's model menu", () => {
  const mountWithModels = () => mount({}, () => waitForModel("claude-haiku-4-5"));

  it("offers the open agent's own catalog, and says what the next turn runs on", async () => {
    payload = branchRow({ agents: [agent({ model: "claude-opus-5", effort: "low" })] });
    await mountWithModels();

    expect(modelButton().textContent.trim()).toBe("Opus");
    expect(standingSettings()).toEqual({ model: "claude-opus-5", effort: "low" });
    modelButton().click();
    expect(offered("model")).toEqual(["claude-opus-5", "claude-haiku-4-5"]);
    expect(offered("effort")).toEqual(["low", "high"]);
  });

  it("persists the choice on the entity, saying nothing about the harness", async () => {
    payload = branchRow({ agents: [agent()] });
    await mountWithModels();

    chooseSettings({ model: "claude-opus-5" });
    await flush();

    expect(callsTo("agent.choose")[0].params).toEqual({
      entity_id: "run-3", agent_id: "ag-1", model: "claude-opus-5", effort: "", expected_choice_revision: 0,
    });
  });

  it("keeps the effort put on top of a pick the bridge has not caught up with", async () => {
    payload = branchRow({ agents: [agent({ model: "", effort: "" })] });
    await mountWithModels();

    chooseSettings({ model: "claude-opus-5" });
    await flush();
    chooseSettings({ effort: "high" });
    await flush();

    payload = branchRow({ agents: [agent({ model: "claude-opus-5", effort: "high" })] });
    await pushRow();

    expect(modelButton().textContent.trim()).toBe("Opus");
    expect(standingSettings()).toEqual({ model: "claude-opus-5", effort: "high" });
  });

  it("says the model the open agent is actually running on, with no second round trip", async () => {
    payload = branchRow({ agents: [agent({ model: "", effort: "", active_model: "claude-opus-5", active_effort: "high" })] });
    await mountWithModels();

    expect(modelButton().textContent.trim()).toBe("Opus");
    expect(standingSettings()).toEqual({ model: "claude-opus-5", effort: "high" });
    expect(callsTo("agent.choose")).toEqual([]);
  });

  it("names the pending model beside it once the menu has chosen another", async () => {
    payload = branchRow({ agents: [agent({ model: "", effort: "", active_model: "claude-opus-5" })] });
    await mountWithModels();
    const answering = bridge.call;
    bridge.call = vi.fn(async (method, params) => {
      if (method === "agent.choose") {
        calls.push({ method, params });
        payload = branchRow({
          agents: [agent({ model: params.model, effort: "", active_model: "claude-opus-5" })],
        });
        return {};
      }
      return answering(method, params);
    });

    chooseSettings({ model: "claude-haiku-4-5" });
    await flush();

    expect(callsTo("agent.choose")[0].params).toEqual({
      entity_id: "run-3", agent_id: "ag-1", model: "claude-haiku-4-5", effort: "", expected_choice_revision: 0,
    });
    expect(modelSaid()).toContain("Running Claude Opus 5. Claude Haiku 4.5 at the next start.");
    expect(standingSettings().model).toBe("claude-haiku-4-5");
  });

  it("says the harness's defaults stand when an agent has never run and chose nothing", async () => {
    payload = branchRow({ agents: [agent({ model: "", effort: "", active_model: "" })] });
    await mountWithModels();

    expect(modelButton().textContent.trim()).toBe("Model");
    expect(standingSettings()).toEqual({ model: null, effort: null });
  });

  it("moves the label the instant a model is picked, before agent.choose answers", async () => {
    payload = branchRow({ agents: [agent({ model: "claude-opus-5" })] });
    await mountWithModels();
    const answering = bridge.call;
    bridge.call = vi.fn(async (method, params) => {
      if (method === "agent.choose") {
        calls.push({ method, params });
        return new Promise(() => {});
      }
      return answering(method, params);
    });

    chooseSettings({ model: "claude-haiku-4-5" });

    expect(modelButton().textContent.trim()).toBe("Haiku");
    expect(callsTo("agent.choose")).toHaveLength(1);
    await flush();
    expect(modelButton().textContent.trim()).toBe("Haiku");
  });

  it("does not send with the old model while a newly picked model is still applying", async () => {
    payload = branchRow({ agents: [agent({ model: "claude-opus-5" })] });
    await mountWithModels();
    const answering = bridge.call;
    let acknowledgeChoice;
    bridge.call = vi.fn(async (method, params) => {
      if (method === "agent.choose") {
        calls.push({ method, params });
        return new Promise((resolve) => { acknowledgeChoice = resolve; });
      }
      return answering(method, params);
    });

    chooseSettings({ model: "claude-haiku-4-5" });
    const composer = panel().querySelector("#railinput");
    composer.value = "use the new model";
    composer.dispatchEvent(new Event("input", { bubbles: true }));
    panel().querySelector("#railsend").click();

    expect(callsTo("thread.post")).toEqual([]);
    expect(panel().querySelector("#railsend").disabled).toBe(true);
    expect(panel().querySelector("#railhint").textContent).toContain("Applying model…");

    acknowledgeChoice({
      entity_id: "run-3",
      agent_id: "ag-1",
      provider: "claude_adk",
      model: "claude-haiku-4-5",
      effort: "",
      choice_revision: 1,
    });
    await flush();
    expect(panel().querySelector("#railsend").disabled).toBe(false);
    panel().querySelector("#railsend").click();
    await waitForCall("thread.post");

    expect(callsTo("thread.post")[0].params).toMatchObject({
      agent_id: "ag-1",
      choice_revision: 1,
      body: "use the new model",
    });
  });

  it("uses model and reasoning changes made in an existing conversation on the next send", async () => {
    payload = branchRow({
      agents: [agent({ model: "claude-opus-5", effort: "low", active_model: "claude-opus-5" })],
    });
    await mountWithModels();

    chooseSettings({ model: "claude-haiku-4-5" });
    await flush();
    chooseSettings({ model: "claude-opus-5" });
    await flush();
    chooseSettings({ effort: "high" });
    await flush();

    const composer = panel().querySelector("#railinput");
    composer.value = "continue with these settings";
    composer.dispatchEvent(new Event("input", { bubbles: true }));
    panel().querySelector("#railsend").click();
    await waitForCall("thread.post");

    expect(callsTo("agent.choose").at(-1).params).toMatchObject({
      agent_id: "ag-1",
      model: "claude-opus-5",
      effort: "high",
    });
    expect(callsTo("thread.post")[0].params).toMatchObject({
      agent_id: "ag-1",
      choice_revision: 3,
      body: "continue with these settings",
    });
  });

  // The rail reads its row off the cache, so the stale answer is a row landing
  // there while agent.choose is still out. It moves the topic too, and the
  // head showing that topic is what says the row was read before the menu is
  // looked at: a tick that lands nothing proves nothing (#258).
  it("keeps the pick through a row that still names the old model", async () => {
    payload = branchRow({ agents: [agent({ model: "claude-opus-5" })] });
    await mountWithModels();
    const answering = bridge.call;
    bridge.call = vi.fn(async (method, params) => {
      if (method === "agent.choose") {
        calls.push({ method, params });
        return new Promise(() => {});
      }
      return answering(method, params);
    });

    chooseSettings({ model: "claude-haiku-4-5" });
    await flush();
    expect(callsTo("agent.choose")).toHaveLength(1);

    await pushRow(branchRow({ agents: [agent({ model: "claude-opus-5", topic: "Still on the old model" })] }));
    await waitForRailPaint(() => expect(headWho()).toBe("Still on the old model"));

    expect(modelButton().textContent.trim()).toBe("Haiku");
    expect(standingSettings().model).toBe("claude-haiku-4-5");
  });

  it("says a refusal the standard way and puts the menu back on what the bridge holds", async () => {
    payload = branchRow({ agents: [agent({ model: "claude-opus-5" })] });
    await mountWithModels();
    const answering = bridge.call;
    bridge.call = vi.fn(async (method, params) => {
      calls.push({ method, params });
      if (method === "agent.choose") throw new Error("agent.choose: the agent is locked to Claude Code");
      return answering(method, params);
    });

    chooseSettings({ model: "claude-haiku-4-5" });
    await flush();

    expect(notifyError).toHaveBeenCalledWith(
      "Could not set the model",
      "agent.choose: the agent is locked to Claude Code",
    );
    expect(modelButton().textContent.trim()).toBe("Opus");
  });
});

// An empty composer stops an interruptible active turn. As soon as there is a
// draft, the same stable control sends it instead.
describe("interrupting the turn", () => {
  const send = () => panel().querySelector("#railsend");

  it("offers the plain send to an agent whose turn cannot be stopped", async () => {
    payload = branchRow({ agents: [agent({ working: true })] });
    await mount();
    expect(send().dataset.action).toBe("send");
  });

  it("offers the plain send to an agent that is not working, whatever it can do", async () => {
    payload = branchRow({ agents: [agent({ working: false, can_interrupt: true })] });
    await mount();
    expect(send().dataset.action).toBe("send");
  });

  it("shows stop for a working agent that announced the interrupt", async () => {
    payload = branchRow({ agents: [agent({ working: true, can_interrupt: true })] });
    await mount();
    expect(send().dataset.action).toBe("stop-agent");
    expect(send().getAttribute("aria-label")).toBe("Stop agent");
  });

  it("invokes the standalone interrupt when stop is pressed", async () => {
    payload = branchRow({ agents: [agent({ working: true, can_interrupt: true })] });
    await mount();
    send().click();
    await flush();
    expect(callsTo("agent.interrupt")[0].params).toMatchObject({
      entity_id: "run-3", agent_id: "ag-1", conversation_id: "ag-1",
    });
  });

  it("changes stop back to send as soon as the user types", async () => {
    payload = branchRow({ agents: [agent({ working: true, can_interrupt: true })] });
    await mount();
    const input = panel().querySelector("#railinput");
    input.value = "when you get a moment";
    input.dispatchEvent(new Event("input"));
    expect(send().dataset.action).toBe("send");
    send().click();
    await waitForCall("thread.post");
    expect(callsTo("thread.post")[0].params.body).toBe("when you get a moment");
    expect(callsTo("agent.interrupt")).toHaveLength(0);
  });

  // The condition changes every time an agent starts or finishes a turn, which
  // on a 1.6s poll is often. Rebuilding the composer to swap the control would
  // take the draft and the focus with it, mid-sentence.
  it("swaps the control in place, keeping the box and the words in it", async () => {
    payload = branchRow({ agents: [agent({ working: true })] });
    await mount();
    const input = panel().querySelector("#railinput");
    typeMessage("half a sent");
    expect(send().dataset.action).toBe("send");

    payload = branchRow({ agents: [agent({ working: true, can_interrupt: true })] });
    await pushRow();

    expect(send().dataset.action).toBe("send");
    expect(panel().querySelector("#railinput")).toBe(input);
    expect(input.value).toBe("half a sent");

    // …and back to the plain button when the turn it could have stopped ends.
    payload = branchRow({ agents: [agent({ working: false, can_interrupt: true })] });
    await pushRow();
    expect(send().dataset.action).toBe("send");
    expect(panel().querySelector("#railinput")).toBe(input);
    expect(input.value).toBe("half a sent");
  });
});

describe("the conversation's local cache", () => {
  const feedItems = [{ kind: "branch", project_id: "p1", branch: "build/login", run_id: "run-3", worktree_id: "wt-3", deviceId: "dev-1" }];
  const threadItem = (sequence, body) => ({
    id: `m-${sequence}`,
    type: "message",
    data: { sequence, role: "user", body, created_at: "2026-08-30T12:00:00Z" },
  });

  it("prioritizes the shared newest window when the selected conversation is cold", async () => {
    const address = { deviceId: "dev-1", entityId: "run-3", kind: "thread", sub: "ag-1" };
    expect(await readCached(address)).toBeUndefined();
    feedSnapshot = { items: feedItems, projects: [] };
    bridge.call = vi.fn(async (method, params) => {
      calls.push({ method, params });
      if (method === "models.list") return catalog;
      if (method === "thread.page") {
        return {
          items: [threadItem(269, "almost latest"), threadItem(270, "cold first paint")],
          has_more: true,
          thread_total: 270,
          thread_last_sequence: 270,
        };
      }
      return {};
    });

    await mount();

    // Mount's timer turns do not finish the row/selection/seed reads. The
    // returned window painting proves the cold read and its cache write landed.
    await waitForRailPaint(() => expect(railHost().querySelector("#rail-body")?.textContent).toContain("cold first paint"));
    expect(callsTo("thread.page").map((call) => call.params)).toEqual([
      { entity_id: "run-3", agent_id: "ag-1", limit: LATEST_THREAD_ITEMS },
    ]);
    const record = await readCached(address);
    expect(record.value).toMatchObject({ deliveredSequence: 270, knownTotalItems: 270, olderItemsRemain: true });
  });

  it("opens the saved window, and asks the bridge for nothing at all", async () => {
    await writeCached(
      { deviceId: "dev-1", entityId: "run-3", kind: "thread", sub: "ag-1" },
      { items: [threadItem(1, "what was said before")], olderItemsRemain: false, deliveredSequence: 1, knownTotalItems: 1 },
    );
    feedSnapshot = { items: feedItems, projects: [] };
    await mount({}, () => waitForRailPaint(() => expect(panel()?.textContent).toContain("what was said before")));
    // The conversation is on the disk; the wire is only ever asked for the
    // harnesses this machine offers.
    await waitForModel("claude-opus-5");
    expect(calls.map((call) => call.method)).toEqual(["models.list"]);
  });

  // The count on a folded run comes off the window, so the window on disk
  // carries it: the seeded paint can count hidden actions even if the disk
  // holds only one preview row.
  it("seeds the digests with the window, so the fold's count survives the visit", async () => {
    await writeCached(
      { deviceId: "dev-1", entityId: "run-3", kind: "thread", sub: "ag-1" },
      {
        items: [{
          id: "e-1530",
          type: "event",
          data: { sequence: 1530, event: "tool_use", summary: "Bash(cargo test)", created_at: "2026-08-30T12:00:00Z" },
        }],
        olderItemsRemain: true,
        deliveredSequence: 1530,
        knownTotalItems: 1530,
        activityDigests: [{ from_sequence: 412, through_sequence: 1530, tool_calls: 1000, rows: 1000, last_tool_call: null }],
      },
    );
    feedSnapshot = { items: feedItems, projects: [] };
    await mount();
    await flush();

    expect(railHost().querySelector(".thread-activity-group-toggle").textContent).toBe("See 999 past actions");
  });

  // The panel writes to the record only for what the reader does: a message
  // they send stands on it until the wire carries it back. Everything else in
  // there is the sync layer's.
  it("writes what the reader sends into the window, and nothing else", async () => {
    feedSnapshot = { items: feedItems, projects: [] };
    payload = branchRow({
      run: {
        run_id: "run-3",
        thread: { items: [threadItem(2, "fresh words")], has_more: false, thread_total: 1, thread_last_sequence: 2, sessions: [] },
      },
    });
    await mount();
    typeMessage("and mine");
    panel().querySelector("#railsend").click();
    await called(refreshFeed);

    const record = await readCached({ deviceId: "dev-1", entityId: "run-3", kind: "thread", sub: "ag-1" });
    expect(record.value.items.map((entry) => entry.data.body)).toEqual(["fresh words", "and mine"]);
    expect(record.value.items[1].data.sequence).toBe(7); // the sequence thread.post answered with
  });
});

describe("revisiting a conversation", () => {
  const feedItems = [{ kind: "branch", project_id: "p1", branch: "build/login", run_id: "run-3", worktree_id: "wt-3", deviceId: "dev-1" }];
  const historyThread = () => ({
    items: [{ id: "m-1", type: "message", data: { sequence: 1, role: "user", body: "the history", created_at: "2026-08-30T12:00:00Z" } }],
    has_more: false,
    thread_total: 1,
    thread_last_sequence: 1,
    sessions: [],
  });

  it("stands the strip and the saved conversation up with the machine saying nothing", async () => {
    await writeCached(
      { deviceId: "dev-1", entityId: "run-3", kind: "thread", sub: "ag-1" },
      { items: historyThread().items, olderItemsRemain: false, deliveredSequence: 1, knownTotalItems: 1 },
    );
    feedSnapshot = { items: [{ ...feedItems[0], agents: [agent()] }], projects: [] };
    // Nothing this rail needs is on the wire: every read it makes is answered
    // by a machine that never replies.
    bridge.call = vi.fn(async (method, params) => {
      calls.push({ method, params });
      return new Promise(() => {});
    });
    await mount();
    await flush();
    expect(bubbles().length).toBeGreaterThan(0);
    expect(railHost().querySelector("#rail-body").textContent).toContain("the history");
  });

  // The deployed bug: the rail remembers which agent was open across remounts,
  // and the revisit blanked the conversation the disk was already holding
  // until a read came back. There is no read to wait for now, and a row
  // arriving that says nothing about the conversation must not take it away.
  it("paints the saved history at once, and a row that says nothing does not blank it", async () => {
    feedSnapshot = { items: feedItems, projects: [] };
    payload = branchRow({ run: { run_id: "run-3", thread: historyThread() } });
    await mount();
    await flush();
    rail.dispose();
    rail = null;

    await mount();
    await flush();
    await pushRow(branchRow({ agents: [agent({ unread_count: 1 })] }));

    const body = railHost().querySelector("#rail-body");
    expect(body.textContent).toContain("the history");
    expect(body.textContent).not.toContain("No conversation yet");
  });
});

describe("the agent's surfaces, carried by the status row", () => {
  const shellSurfaces = {
    shells: [{ id: "sh-1", description: "cargo test", state: "running", tail: ["running 12 tests"] }],
  };

  const openPanelWithSurfaces = async () => {
    payload = branchRow({ agents: [agent({ surfaces: shellSurfaces })] });
    await mount({}, () => painted(() => activityPill("shells"), railHost()));
  };

  it("mounts the clock beside the message box and the pill outside the footer", async () => {
    await openPanelWithSurfaces();

    const block = railHost().querySelector(".rail-footer");
    expect([...block.children].map((child) => child.id)).toEqual([
      "rail-observation",
      // No tasks host: what this agent is carrying on the board is a surface
      // now (#34), drawn behind the pill under the header like every other
      // kind rather than as a block of its own down here.
      "rail-status",
      "rail-alerts",
      "rail-start-error",
      "rail-chat-recovery",
      "rail-composer",
      "rail-runtime",
    ]);
    expect(activityPill("shells")).not.toBe(null);
    expect(block.contains(activityPanel())).toBe(false);
    expect(block.querySelector(":scope > #rail-composer #railinput")).not.toBe(null);
  });

  it("opens a viewer with no row menu, leaving the draft and the focus alone", async () => {
    await openPanelWithSurfaces();
    const input = railHost().querySelector("#railinput");
    typeMessage("half a sentence", input);
    input.focus();

    await openSurfacePill("shells");
    // The frame exists while the viewer is still reading its saved folds.
    const row = await painted((root) => root.querySelector(".surface-shells .surface-row"), railHost());
    expect(row.querySelector(".splitbtn")).toBe(null);
    expect(callsTo("thread.post")).toEqual([]);
    expect(railHost().querySelector("#railinput").value).toBe("half a sentence");
    expect(document.activeElement).toBe(input);
  });

  it("says so when the call a subagent row points at is outside the loaded conversation", async () => {
    payload = branchRow({
      agents: [
        agent({
          surfaces: {
            subagents: [{ id: "s1", label: "parser reviewer", state: "running", call_sequence: 9999 }],
          },
        }),
      ],
    });
    await mount();

    await pressSubagentCall();

    await called(notifyError);
    expect(notifyError).toHaveBeenCalledTimes(1);
    expect(notifyError.mock.calls[0][0]).toContain("not in the loaded conversation");
  });
});

describe("the agent's surfaces, seeded from the local cache", () => {
  const generation = "surface-session-1";
  const feedItems = [{
    kind: "branch", project_id: "p1", branch: "build/login", run_id: "run-3", worktree_id: "wt-3", deviceId: "dev-1",
    agents: [agent(), agent({ id: "ag-2", ordinal: 2 })],
  }];
  const railContext = () => railAddress();
  const shellsRunning = (...descriptions) => ({
    shells: descriptions.map((description, index) => ({ id: `sh-${index}`, description, state: "running", tail: [] })),
  });
  const aChecklist = { checklist: [{ id: "t-1", subject: "wire the seed", state: "in_progress" }] };
  const surfacesAddress = (sub) => surfacesCacheAddress({ deviceId: "dev-1", entityId: "run-3", agentId: sub });
  const saveSurfaces = (sub, surfaces) => writeCached(surfacesAddress(sub), surfacesRecord(surfaces, generation));
  const saveSurfacesLongAgo = async (sub, surfaces) => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() - SURFACE_PILL_GRACE_MS - 1);
    await saveSurfaces(sub, surfaces);
    clock.mockRestore();
  };
  const savedSurfaces = (sub) => readCached(surfacesAddress(sub));
  const savedDescription = async (sub) => (await savedSurfaces(sub)).value.surfaces.shells[0].description;
  /// The SURFACE rows of the conversation's ⋮, which also carries the detail
  /// and compaction settings.
  const menuKinds = () =>
    [...railHost().querySelectorAll(".rail-surface-menu .mi")]
      .map((item) => item.dataset.action)
      .filter((action) => !/^(detail|compact|conversation):/.test(action));
  const pillKinds = () =>
    [...activityPanel().querySelectorAll(".floating-pill")].map((pill) => pill.dataset.floatingPanel);
  const pillCount = (kind) =>
    activityPill(kind).querySelector(".floating-pill-count").textContent.trim();
  const openTasks = () => openSurfacePill("checklist");
  const answerNothing = () => {
    bridge.call = vi.fn(async (method, params) => {
      calls.push({ method, params });
      if (method === "models.list") return CATALOG;
      return {};
    });
  };

  beforeEach(() => {
    feedSnapshot = { items: feedItems, projects: [] };
    payload = branchRow({ agents: [agent(), agent({ id: "ag-2", ordinal: 2 })] });
  });

  it("paints the saved pills before the first read answers", async () => {
    await saveSurfaces("ag-1", shellsRunning("cargo test"));
    answerNothing();
    await mount();
    await waitForRailPaint(() => expect(pillKinds()).toEqual(["shells"]));
  });

  it("paints no pill for an agent the cache never saw", async () => {
    answerNothing();
    await mount();
    expect(pillKinds()).toEqual([]);
  });

  it("seeds no kind a live tab answers for from a snapshot older than the grace", async () => {
    await saveSurfacesLongAgo("ag-1", {
      ...shellsRunning("cargo test"),
      ...aChecklist,
      subagents: [{ id: "s-1", label: "reviewer", state: "running" }],
    });
    answerNothing();
    await mount();
    // The seed is a cache read, and the viewer paints its rows once its own
    // fold record is read: wait on each, not on a count of turns.
    await waitForRailPaint(() => expect(pillKinds()).toEqual(["checklist"]));
    await openTasks();
    await waitForRailPaint(() => expect(railHost().querySelector(".surface-checklist").textContent).toContain("wire the seed"));
    expect(pillKinds()).toEqual(["checklist"]);
  });

  it("seeds the same snapshot whole while the grace still holds", async () => {
    await saveSurfaces("ag-1", { ...shellsRunning("cargo test"), ...aChecklist });
    answerNothing();
    await mount();
    await waitForRailPaint(() => expect(pillKinds()).toEqual(["shells", "checklist"]));
    await openTasks();
    await waitForRailPaint(() => expect(railHost().querySelector(".surface-checklist-context").textContent).toContain("Last known"));
  });

  it("offers the seeded kinds in the header menu before the first read answers", async () => {
    await saveSurfaces("ag-1", { ...shellsRunning("cargo test"), ...aChecklist });
    answerNothing();
    await mount();
    await waitForRailPaint(() => expect(menuKinds()).toEqual(["shells", "checklist"]));
  });

  it("opens the remembered kind's viewer on the saved snapshot", async () => {
    await writeUiRecord(uiAddress({ entityId: "run-3:ag-1", view: "agent-surfaces", kind: "menu" }), { kind: "shells" });
    await saveSurfaces("ag-1", shellsRunning("cargo test"));
    answerNothing();
    await mount();
    // The remembered kind, the snapshot and the viewer's fold are three cache
    // reads: wait for the rows they paint, not a count of turns.
    await waitForRailPaint(() => expect(activityPanel().textContent).toContain("cargo test"));
  });

  it("repaints an open surface when its local cache record changes externally", async () => {
    await saveSurfaces("ag-1", shellsRunning("cargo test"));
    answerNothing();
    await mount();
    const address = uiAddress({ entityId: "run-3:ag-1", view: "agent-surfaces", kind: "menu" });
    await writeUiRecord(address, { kind: "shells" });
    await waitForRailPaint(() => expect(railHost().querySelector(".surface-shells")?.textContent).toContain("cargo test"));
    await writeUiRecord(address, { kind: null });
    await waitForRailPaint(() => expect(activityPill("shells")?.getAttribute("aria-expanded")).toBe("false"));
  });

  const shapelessRecords = [{ surfaces: "boom" }, { surfaces: { shells: "boom" } }, {}];
  for (const shapeless of shapelessRecords) {
    it(`paints the conversation and no pill for a record holding ${JSON.stringify(shapeless)}`, async () => {
      await writeCached(surfacesAddress("ag-1"), shapeless);
      await writeCached(
        { deviceId: "dev-1", entityId: "run-3", kind: "thread", sub: "ag-1" },
        {
          items: [{ id: "m-1", type: "message", data: { sequence: 1, role: "user", body: "the history", created_at: "2026-08-30T12:00:00Z" } }],
          olderItemsRemain: false,
          deliveredSequence: 1,
          knownTotalItems: 1,
        },
      );
      answerNothing();
      await mount();
      // The saved conversation paints after both cache records have been read.
      await waitForRailPaint(() => expect(railHost().querySelector("#rail-body").textContent).toContain("the history"));
      expect(pillKinds()).toEqual([]);
      expect(menuKinds()).toEqual([]);
      expect(notifyError).not.toHaveBeenCalled();
    });
  }

  it("seeds the agent switched to, not the one left behind", async () => {
    await saveSurfaces("ag-1", shellsRunning("cargo test"));
    await saveSurfaces("ag-2", aChecklist);
    answerNothing();
    await mount();
    const secondAgent = await painted((root) => root.querySelector('[data-bubble="agent"][data-agent="ag-2"]'), railHost());
    secondAgent.click();
    await waitForRailPaint(() => expect(pillKinds()).toEqual(["checklist"]));
    await openTasks();
    await waitForRailPaint(() => expect(railHost().querySelector(".surface-checklist")?.textContent).toContain("wire the seed"));
  });

  it("drops a seed whose agent was left while the read was in flight", async () => {
    await saveSurfaces("ag-1", shellsRunning("cargo test"));
    answerNothing();
    rail = mountAgentRail(railHost(), railContext());
    bubbles()[1].click(); // ag-1's seed is still in flight
    await flush();
    expect(pillKinds()).toEqual([]);
  });

  // A snapshot is the row's to carry while the session that observed it is
  // alive, and the record's once it is not. Which of the two the panel paints
  // is decided by the generation: a restarted process inherits nothing.
  it("drops a mounted cached observation when a row arrives on another generation", async () => {
    await saveSurfaces("ag-1", {
      checklist: [{ id: "t-1", subject: "old process step", state: "in_progress" }],
      observations: { checklist: { support: "supported", freshness: "current", coverage: "complete" } },
    });
    answerNothing();
    await mount();
    await waitForRailPaint(() => expect(pillKinds()).toEqual(["checklist"]));
    await openTasks();
    await waitForRailPaint(() => expect(railHost().querySelector(".surface-checklist").textContent).toContain("old process step"));

    await pushRow(branchRow({
      agents: [agent({ surface_session_generation: "surface-session-2", surfaces: null })],
    }));

    await waitForRailPaint(() => expect(pillKinds()).toEqual([]));
    expect(railHost().textContent).not.toContain("old process step");
  });

  it("replaces the seeded pills with what the row's agent is observing now", async () => {
    await saveSurfaces("ag-1", shellsRunning("cargo test", "cargo clippy"));
    answerNothing();
    await mount();
    await waitForRailPaint(() => expect(pillCount("shells")).toBe("2"));

    await pushRow(branchRow({ agents: [agent({ surfaces: shellsRunning("cargo test") })] }));

    await waitForRailPaint(() => expect(pillCount("shells")).toBe("1"));
  });

  it("leaves no seed landing after the rail is gone", async () => {
    await saveSurfaces("ag-1", shellsRunning("cargo test"));
    answerNothing();
    rail = mountAgentRail(railHost(), railContext());
    rail.dispose();
    rail = null;
    await flush();
    expect(railHost().querySelector(".floating-pill")).toBe(null);
    expect(notifyError).not.toHaveBeenCalled();
  });
});

describe("task completion notifications", () => {
  const checklistAgent = (state, epoch) => agent({
    surfaces: {
      checklist: [{ id: "turn-1:0", subject: "Ship the release", state }],
      observations: { checklist: { support: "supported", freshness: "current", coverage: "complete" } },
      checklist_provenance: {
        source: "turn_plan", provider_session_generation: 1, turn_id: "turn-1",
        collection_epoch: epoch, carried_from_prior_turn: false,
      },
    },
  });

  it("announces a live transition once and removes the toast with the rail", async () => {
    payload = branchRow({ agents: [checklistAgent("in_progress", 1)] });
    await mount();
    bubbles()[0].getBoundingClientRect = () => ({ left: 900, right: 932, top: 100, bottom: 132, width: 32, height: 32 });
    expect(document.querySelector(".task-completion-toast")).toBe(null);

    payload = branchRow({ agents: [checklistAgent("completed", 2)] });
    await pushRow();
    expect(document.querySelector(".task-completion-toast")?.textContent).toContain("Ship the release");

    await pushRow();
    expect(document.querySelectorAll(".task-completion-toast")).toHaveLength(1);
    rail.dispose();
    rail = null;
    expect(document.querySelector(".task-completion-toast")).toBe(null);
  });
});

// The bridge behind these is the machine's own, handed over mid-test: a
// workspace whose checkout this bridge holds no run for answers differently,
// it is not another machine.
describe("a workspace's conversation", () => {
  // A workspace is not addressed by its own id: the conversation it holds is
  // its entity, and the two lists are what say which. The rail finds its row
  // the way the sync layer finds the workspace to watch.
  it("finds the row the workspace's conversation is on, and posts through it", async () => {
    bridge.call = vi.fn(async (method, params) => {
      calls.push({ method, params });
      if (method === "models.list") return CATALOG;
      if (method === "thread.post") return {
        entity_id: "run-3", agent_id: "ag-workspace", conversation_id: "conversation-workspace", posted_sequence: 7,
      };
      return {};
    });
    payload = branchRow({
      agents: [agent({ id: "ag-workspace", conversation_id: "conversation-workspace", state: "live" })],
    });
    await writeRailBoard({
      items: [payload],
      projects: [{ project_id: "p1", name: "build" }],
      workspaces: [{ id: "ws-1", project_id: "p1", name: "login", status: "ready", entity_id: "run-3" }],
    });

    await mount({ kind: "workspace", projectId: "p1", workspaceId: "ws-1", sourceId: "root" });
    const input = railHost().querySelector("#railinput");
    expect(input).not.toBeNull();
    typeMessage("fix the deployed workspace", input);
    railHost().querySelector("#railsend").click();

    await waitForCall("thread.post");
    expect(callsTo("thread.post")[0].params).toMatchObject({
      entity_id: "run-3",
      agent_id: "ag-workspace",
      conversation_id: "conversation-workspace",
      body: "fix the deployed workspace",
    });
  });

  it("shows the shared new-conversation composer without creating storage on open", async () => {
    bridge.call = vi.fn(async (method, params) => {
      calls.push({ method, params });
      if (method === "models.list") return CATALOG;
      if (method === "workspace.get") return { workspace: { id: "workspace-1", project_id: "p1", entity_id: null, agents: [] } };
      return {};
    });

    await mount({ kind: "workspace", projectId: "p1", workspaceId: "workspace-1" });
    if (!panel()) {
      railHost().querySelector('[data-bubble="ghost"]').click();
      await flush();
    }

    expect(railHost().querySelector(".rail-newagent")).not.toBeNull();
    expect(railHost().querySelector("#railinput")).not.toBeNull();
    expect(callsTo("workspace.ensure_conversation")).toEqual([]);
    expect(callsTo("agent.add")).toEqual([]);
  });

  it("creates the workspace conversation on first send and uses saved defaults", async () => {
    localStorage.setItem("build.agentDefaults", JSON.stringify({
      provider: "claude_adk", model: "claude-opus-5", effort: "high",
    }));
    bridge.call = vi.fn(async (method, params) => {
      calls.push({ method, params });
      if (method === "models.list") return CATALOG;
      if (method === "workspace.get") return { workspace: { id: "workspace-1", project_id: "p1", entity_id: null, agents: [] } };
      if (method === "workspace.ensure_conversation") return { workspace_id: "workspace-1", entity_id: "run-workspace" };
      if (method === "agent.add") return { entity_id: "run-workspace", agent: agent({ id: "ag-workspace", ordinal: 1, state: "idle" }) };
      if (method === "thread.post") return { posted_sequence: 1 };
      if (method === "agent.start") return { agent_id: "ag-workspace" };
      return {};
    });

    await mount({ kind: "workspace", projectId: "p1", workspaceId: "workspace-1", autofocusComposer: true });
    typeMessage("start in this workspace");
    railHost().querySelector("#railsend").click();
    await waitForCall("agent.start");

    expect(calls.filter((entry) => ["workspace.ensure_conversation", "agent.add", "thread.post", "agent.start"].includes(entry.method))
      .map((entry) => entry.method)).toEqual(["workspace.ensure_conversation", "agent.add", "thread.post", "agent.start"]);
    expect(callsTo("workspace.ensure_conversation")[0].params).toEqual({ workspace_id: "workspace-1" });
    expect(callsTo("agent.add")[0].params).toMatchObject({
      entity_id: "run-workspace", provider: "claude_adk", model: "claude-opus-5", effort: "high",
    });
    expect(callsTo("thread.post")[0].params).toMatchObject({
      entity_id: "run-workspace", agent_id: "ag-workspace", body: "start in this workspace",
    });
    expect(callsTo("agent.start")[0].params).toEqual({ id: "run-workspace", agent_id: "ag-workspace" });
  });

  it("restores the draft and retries workspace creation after ensure fails", async () => {
    let ensureAttempts = 0;
    bridge.call = vi.fn(async (method, params) => {
      calls.push({ method, params });
      if (method === "models.list") return CATALOG;
      if (method === "workspace.get") return { workspace: { id: "workspace-1", project_id: "p1", entity_id: null, agents: [] } };
      if (method === "workspace.ensure_conversation") {
        ensureAttempts += 1;
        if (ensureAttempts === 1) throw new Error("workspace unavailable");
        return { entity_id: "run-workspace" };
      }
      if (method === "agent.add") return { agent: agent({ id: "ag-workspace", state: "idle" }) };
      return {};
    });

    await mount({ kind: "workspace", projectId: "p1", workspaceId: "workspace-1", autofocusComposer: true });
    typeMessage("keep this draft");
    railHost().querySelector("#railsend").click();
    await flush();
    expect(railHost().querySelector("#railinput").value).toBe("keep this draft");
    expect(railHost().querySelector(".rail-newagent")).not.toBeNull();
    expect(callsTo("agent.add")).toEqual([]);
    expect(callsTo("thread.post")).toEqual([]);
    expect(callsTo("agent.start")).toEqual([]);
    expect(notifyError).toHaveBeenCalledWith("Could not start the agent", "workspace unavailable");

    railHost().querySelector("#railsend").click();
    await waitForCall("agent.add");
    expect(callsTo("workspace.ensure_conversation")).toHaveLength(2);
    expect(callsTo("agent.add")).toHaveLength(1);
  });

  it("sends the restored workspace draft while the failed creation is refreshing", async () => {
    const refreshStarted = Promise.withResolvers();
    const heldRefresh = Promise.withResolvers();
    const started = Promise.withResolvers();
    const answer = bridge.call;
    bridge.call = vi.fn(async (method, params) => {
      if (method === "workspace.ensure_conversation") {
        calls.push({ method, params });
        if (callsTo(method).length === 1) throw new Error("workspace unavailable");
        return { entity_id: "run-workspace" };
      }
      const reply = await answer(method, params);
      if (method === "agent.start") started.resolve();
      return reply;
    });

    await mount({ kind: "workspace", projectId: "p1", workspaceId: "workspace-1", autofocusComposer: true },
      () => waitForRailPaint(() => expect(railHost().querySelector("#railinput")).toBeTruthy()));
    refreshFeed.mockImplementationOnce(() => {
      refreshStarted.resolve();
      return heldRefresh.promise;
    });
    try {
      typeMessage("keep this draft");
      railHost().querySelector("#railsend").click();
      await refreshStarted.promise;
      expect(notifyError).toHaveBeenCalledWith("Could not start the agent", "workspace unavailable");
      expect(railHost().querySelector("#railinput").value).toBe("keep this draft");

      railHost().querySelector("#railsend").click();
      expect(bubbles().some((bubble) => bubble.dataset.bubble === "agent")).toBe(true);
      await started.promise;
      expect(callsTo("workspace.ensure_conversation")).toHaveLength(2);
      expect(callsTo("thread.post").map(({ params }) => params)).toEqual([
        expect.objectContaining({ entity_id: "run-workspace", agent_id: "ag-2", body: "keep this draft" }),
      ]);
    } finally {
      heldRefresh.resolve([]);
    }
  });

  it.each(["immediate retry", "queued send"])("recovers a refused %s alongside newer workspace text", async (kind) => {
    const queued = kind === "queued send";
    const refreshStarted = Promise.withResolvers();
    const heldRefresh = Promise.withResolvers();
    const retryStarted = Promise.withResolvers();
    const retryReply = Promise.withResolvers();
    const refusalReported = Promise.withResolvers();
    const recoveredPosts = [Promise.withResolvers(), Promise.withResolvers()];
    const creationSettled = Promise.withResolvers();
    const answer = bridge.call;
    const typeDraft = (body) => {
      const input = railHost().querySelector("#railinput");
      input.value = body;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    };
    const send = () => railHost().querySelector("#railsend").click();
    const retryRecovery = (body) => {
      const row = [...railHost().querySelectorAll(".chat-recovery-entry")].find((entry) => entry.textContent.includes(body));
      expect(row?.textContent ?? "").toContain("retry refused");
      row.querySelector('[data-recovery-action="retry"]').click();
    };
    const attach = async (name) => {
      const drop = new Event("drop", { bubbles: true, cancelable: true });
      drop.dataTransfer = { files: [new File(["notes"], name, { type: "text/plain" })] };
      railHost().querySelector("#railinput").dispatchEvent(drop);
      await waitForRailPaint(() => expect(tileName(railHost().querySelector(".composer-chip.ready"))).toBe(name));
    };
    bridge.call = vi.fn(async (method, params) => {
      if (method === "workspace.ensure_conversation") return { entity_id: "run-workspace" };
      if (method === "thread.attach") return { path: `uploads/${params.filename}`, name: params.filename };
      if (method === "agent.add" && callsTo(method).length < 2) {
        calls.push({ method, params });
        if (callsTo(method).length === 1) throw new Error("first refusal");
        retryStarted.resolve();
        return retryReply.promise;
      }
      if (method === "agent.start" && !callsTo(method).length) {
        refreshFeed.mockImplementationOnce(async () => {
          creationSettled.resolve();
          return [];
        });
      }
      const reply = await answer(method, params);
      if (method === "thread.post") recoveredPosts[callsTo(method).length - 1]?.resolve(params);
      return reply;
    });
    notifyError.mockImplementation((heading, reason) => {
      if (heading === (queued ? "Message failed" : "Could not start the agent") && reason === "retry refused") {
        refusalReported.resolve();
      }
    });

    try {
      await mount({ kind: "workspace", projectId: "p1", workspaceId: "workspace-1", autofocusComposer: true },
        () => waitForRailPaint(() => expect(railHost().querySelector("#railinput")).toBeTruthy()));
      refreshFeed.mockImplementationOnce(() => {
        refreshStarted.resolve();
        return heldRefresh.promise;
      });
      typeDraft("draft to retry");
      await attach("retry.txt");
      send();
      await refreshStarted.promise;
      expect(railHost().querySelector("#railinput").value).toBe("draft to retry");
      expect(tileName(railHost().querySelector(".composer-chip.ready"))).toBe("retry.txt");

      send();
      await retryStarted.promise;
      if (queued) {
        typeDraft("queued draft");
        await attach("queued.txt");
        send();
      }
      typeDraft("newer unsent text");
      retryReply.reject(new Error("retry refused"));
      await refusalReported.promise;

      expect(railHost().querySelector("#railinput").value).toBe("newer unsent text");
      expect(callsTo("thread.post")).toEqual([]);
      const body = queued ? "queued draft" : "draft to retry";
      const filename = queued ? "queued.txt" : "retry.txt";
      retryRecovery(body);
      expect(await recoveredPosts[0].promise).toMatchObject({
        body, attachments: [{ path: `uploads/${filename}`, name: filename }],
      });
      if (queued) {
        await creationSettled.promise;
        retryRecovery("draft to retry");
        expect(await recoveredPosts[1].promise).toMatchObject({
          agent_id: "ag-2", body: "draft to retry", attachments: [{ path: "uploads/retry.txt", name: "retry.txt" }],
        });
        expect(callsTo("agent.add")).toHaveLength(3);
      }
      expect(railHost().querySelector("#railinput").value).toBe("newer unsent text");
    } finally {
      notifyError.mockReset();
      heldRefresh.resolve([]);
    }
  });

  it("keeps recovery pending when a separate queued send repaints the rail", async () => {
    const initialAdd = Promise.withResolvers();
    const initialReply = Promise.withResolvers();
    const refusal = Promise.withResolvers();
    const recoveryAdd = Promise.withResolvers();
    const recoveryReply = Promise.withResolvers();
    const recoveryPost = Promise.withResolvers();
    const postReply = Promise.withResolvers();
    const queuedPost = Promise.withResolvers();
    const answer = bridge.call;
    const created = { agent: agent({ id: "ag-2", state: "idle" }) };
    const type = (body) => {
      const input = railHost().querySelector("#railinput");
      input.value = body;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    };
    const send = () => railHost().querySelector("#railsend").click();
    const retry = () => railHost().querySelector('[data-recovery-action="retry"]');
    bridge.call = vi.fn(async (method, params) => {
      if (method === "workspace.ensure_conversation") return { entity_id: "run-workspace" };
      if (method === "agent.add") {
        calls.push({ method, params });
        if (callsTo(method).length === 1) {
          initialAdd.resolve();
          return initialReply.promise;
        }
        recoveryAdd.resolve();
        return recoveryReply.promise;
      }
      if (method === "thread.post" && params.body === "recovered draft") {
        calls.push({ method, params });
        recoveryPost.resolve();
        return postReply.promise;
      }
      const reply = await answer(method, params);
      if (method === "thread.post") queuedPost.resolve();
      return reply;
    });
    notifyError.mockImplementation((_heading, reason) => {
      if (reason === "first refusal") refusal.resolve();
    });

    try {
      await mount({ kind: "workspace", projectId: "p1", workspaceId: "workspace-1", autofocusComposer: true },
        () => waitForRailPaint(() => expect(railHost().querySelector("#railinput")).toBeTruthy()));
      type("recovered draft");
      send();
      await initialAdd.promise;
      type("separate queued draft");
      initialReply.reject(new Error("first refusal"));
      await refusal.promise;

      const firstButton = retry();
      firstButton.click();
      await recoveryAdd.promise;
      send();
      expect(retry()).not.toBe(firstButton);
      expect(retry()?.disabled).toBe(true);
      expect(retry()?.textContent).toBe("Retrying…");
      retry().click();

      recoveryReply.resolve(created);
      await recoveryPost.promise;
      expect(retry()?.disabled).toBe(true);
      retry().click();
      postReply.resolve({ posted_sequence: 6 });
      await queuedPost.promise;
      expect(callsTo("agent.add")).toHaveLength(2);
      expect(callsTo("thread.post").map(({ params }) => params.body)).toEqual(["recovered draft", "separate queued draft"]);
    } finally {
      recoveryReply.resolve(created);
      postReply.resolve({ posted_sequence: 6 });
      notifyError.mockReset();
    }
  });
});

describe("creating an agent, before the daemon has answered for it", () => {
  const agentless = () => branchRow({ agents: [] });
  const composer = () => railHost().querySelector("#railinput");
  const timeline = () => railHost().querySelector(".thread-items");

  const holdAgentAdd = () => {
    let release = null;
    const held = new Promise((resolve) => {
      release = resolve;
    });
    const answer = bridge.call;
    bridge.call = vi.fn(async (method, params) => {
      if (method !== "agent.add") return answer(method, params);
      calls.push({ method, params });
      await held;
      return { entity_id: "run-3", agent: agent({ id: "ag-2", ordinal: 2, state: "idle" }) };
    });
    return release;
  };

  const refuseCall = (refused, message) => {
    const answer = bridge.call;
    bridge.call = vi.fn(async (method, params) => {
      if (method !== refused) return answer(method, params);
      calls.push({ method, params });
      throw new Error(message);
    });
  };

  const press = async (body) => {
    pressSend(body);
    await flush();
  };

  it("paints a pending agent the daemon has not answered for yet", async () => {
    payload = agentless();
    await mount();
    let release = null;
    const held = new Promise((resolve) => {
      release = resolve;
    });
    const running = chatRepository.optimisticStore().runOptimistic({
      scope: `${chatRepository.scopeKey}:agents:branch:p1:build/login`,
      records: [insertRecord("ag-7", agent({ id: "ag-7", ordinal: 1 }))],
      call: () => held,
      failureSummary: "Could not start the agent",
    });
    await flush();

    expect(bubbles().map((bubble) => bubble.dataset.agent)).toEqual(["ag-7", ""]);

    vi.advanceTimersByTime(3200);
    await flush();
    expect(bubbles().map((bubble) => bubble.dataset.agent)).toEqual(["ag-7", ""]);

    release();
    await running;
  });

  it("paints the agent, its conversation and a cleared box in the same tick as the press", async () => {
    payload = agentless();
    await mount();
    const release = holdAgentAdd();

    pressSend("start here");
    await waitForCall("agent.add");

    expect(bubbles().map((bubble) => bubble.dataset.bubble)).toEqual(["agent", "add"]);
    expect(bubbles()[0].classList.contains("active")).toBe(true);
    expect(panel().querySelector(".rail-who-name").textContent).toBe("Agent 1");
    expect(timeline().textContent).toContain("start here");
    expect(composer().value).toBe("");
    expect(callsTo("agent.add")).toHaveLength(1);
    expect(callsTo("thread.post")).toEqual([]);

    release();
    await waitForCall("agent.start");
  });

  it("renames the bubble to the agent the daemon made, without rebuilding anything", async () => {
    payload = agentless();
    await mount();
    const release = holdAgentAdd();
    pressSend("start here");
    await waitForCall("agent.add");
    const bubble = bubbles()[0];
    const painter = livePainters().at(-1);
    const body = railHost().querySelector("#rail-body");
    const input = composer();
    input.focus();

    release();
    await waitForCall("agent.start");

    expect(bubbles()[0]).toBe(bubble);
    expect(bubble.dataset.agent).toBe("ag-2");
    expect(painter.destroyed).toBe(false);
    expect(railHost().querySelector("#rail-body")).toBe(body);
    expect(composer()).toBe(input);
    expect(document.activeElement).toBe(input);
    expect(callsTo("thread.post")[0].params).toMatchObject({
      entity_id: "run-3", agent_id: "ag-2", body: "start here",
    });
    expect(callsTo("agent.start")[0].params).toEqual({ id: "run-3", agent_id: "ag-2" });
  });

  it("keeps the sent message on screen while the post behind it is still in flight", async () => {
    payload = agentless();
    await mount();
    let releasePost = null;
    const answer = bridge.call;
    bridge.call = vi.fn(async (method, params) => {
      if (method !== "thread.post") return answer(method, params);
      calls.push({ method, params });
      await new Promise((resolve) => {
        releasePost = resolve;
      });
      return { posted_sequence: 7 };
    });

    pressSend("start here");
    await waitForCall("thread.post");

    expect(bubbles()[0].dataset.agent).toBe("ag-2");
    expect(timeline().textContent).toContain("start here");

    releasePost();
    await called(refreshFeed);
    expect(timeline().textContent).toContain("start here");
  });

  it("keeps the bubble it painted when the read that names the real agent lands", async () => {
    payload = agentless();
    await mount();
    await press("start here");
    const bubble = bubbles()[0];
    const painter = livePainters().at(-1);
    bubble.focus();
    payload = branchRow({ agents: [agent({ id: "ag-2", ordinal: 2, state: "idle" })] });

    await pushRow();

    expect(bubbles()[0]).toBe(bubble);
    expect(painter.destroyed).toBe(false);
    expect(document.activeElement).toBe(bubble);
  });

  it("leaves the optimistic agent standing when a row lands mid-flight", async () => {
    payload = agentless();
    await mount();
    const release = holdAgentAdd();
    await press("start here");
    const bubble = bubbles()[0];

    // The board has not heard of the agent this tab is creating; the bubble
    // the reader is typing into is not taken off them for that.
    await pushRow(agentless());

    expect(bubbles()[0]).toBe(bubble);
    expect(bubbles()).toHaveLength(2);

    release();
    await flush();
  });

  it("puts the message back in the box when the agent could not be created", async () => {
    payload = agentless();
    await mount();
    refuseCall("agent.add", "no room");

    await press("start here");

    expect(bubbles().map((bubble) => bubble.dataset.bubble)).toEqual(["ghost"]);
    expect(railHost().querySelector(".rail-newagent")).toBeTruthy();
    expect(composer().value).toBe("start here");
    expect(document.activeElement).not.toBe(composer());
    expect(notifyError).toHaveBeenCalledTimes(1);
    expect(notifyError).toHaveBeenCalledWith("Could not start the agent", "no room");
  });

  it("leaves the overview a reader opened while the agent was being made when making it fails (#148)", async () => {
    payload = agentless();
    await mount();
    let refuse = null;
    const answer = bridge.call;
    bridge.call = vi.fn(async (method, params) => {
      if (method !== "agent.add") return answer(method, params);
      calls.push({ method, params });
      return new Promise((resolve, reject) => {
        refuse = reject;
      });
    });
    const overviewControl = () => railHost().querySelector('[data-bubble="overview"]');
    const active = () => [...railHost().querySelectorAll(".rail-strip > .active")].map((one) => one.dataset.bubble);

    await press("start here");
    overviewControl().click();
    await flush();
    expect(active()).toEqual(["overview"]);
    expect(panel().dataset.body).toBe("overview");

    refuse(new Error("no room"));
    await flush();

    // The failure reports itself, and takes nothing the reader chose since.
    expect(notifyError).toHaveBeenCalledWith("Could not start the agent", "no room");
    expect(active()).toEqual(["overview"]);
    expect(panel().dataset.body).toBe("overview");
    expect(panel().getAttribute("aria-hidden")).toBe("false");
    expect(panel().querySelector(".rail-overview-list")).toBeTruthy();
    expect(railHost().querySelector(".rail-newagent")).toBeNull();
    expect(bubbles().map((bubble) => bubble.dataset.bubble)).toEqual(["ghost"]);

    // The draft is where the send left it: back in the chooser's box.
    railHost().querySelector('[data-bubble="ghost"]').click();
    await flush();
    expect(railHost().querySelector(".rail-newagent")).toBeTruthy();
    expect(composer().value).toBe("start here");
  });

  it("keeps the agent when only the message was refused", async () => {
    payload = agentless();
    await mount();
    refuseCall("thread.post", "no conversation");

    await press("start here");

    expect(bubbles().map((bubble) => bubble.dataset.bubble)).toEqual(["agent", "add"]);
    expect(bubbles()[0].dataset.agent).toBe("ag-2");
    expect(timeline().textContent).not.toContain("start here");
    expect(composer().value).toBe("start here");
    expect(notifyError).toHaveBeenCalledTimes(1);
    expect(notifyError).toHaveBeenCalledWith("Could not start the agent", "no conversation");
  });

  it("posts a message typed before the agent existed to the agent that now does", async () => {
    payload = agentless();
    const answer = bridge.call;
    let postedSequence = 6;
    bridge.call = vi.fn(async (method, params) => {
      if (method !== "thread.post") return answer(method, params);
      const sequence = ++postedSequence;
      await answer(method, params);
      return { posted_sequence: sequence };
    });
    await mount();
    const release = holdAgentAdd();
    pressSend("start here");
    await waitForCall("agent.add");
    pressSend("and this too");

    release();
    await waitForCall("thread.post", 2);

    const posts = callsTo("thread.post");
    expect(posts.map((call) => call.params.body)).toEqual(["start here", "and this too"]);
    expect(posts.every((call) => call.params.agent_id === "ag-2")).toBe(true);
  });
});

describe("sending to an agent that is already there", () => {
  const composer = () => railHost().querySelector("#railinput");
  const timeline = () => railHost().querySelector(".thread-items");
  const copiesOf = (body) => (timeline() ? timeline().textContent.split(body).length - 1 : 0);

  const holdThreadPost = () => {
    let release = null;
    const held = new Promise((resolve) => {
      release = resolve;
    });
    const answer = bridge.call;
    bridge.call = vi.fn(async (method, params) => {
      if (method !== "thread.post") return answer(method, params);
      calls.push({ method, params });
      const posted_sequence = 6 + callsTo("thread.post").length;
      await held;
      return { posted_sequence };
    });
    return release;
  };

  const refuseThreadPost = (message) => {
    const answer = bridge.call;
    bridge.call = vi.fn(async (method, params) => {
      if (method !== "thread.post") return answer(method, params);
      calls.push({ method, params });
      throw new Error(message);
    });
  };

  const press = async (body) => {
    pressSend(body);
    await flush();
  };

  const option = () => timeline()?.querySelector('[data-option-id="inspect"]');
  const sendChoice = () => timeline()?.querySelector(".thread-options-send");
  const pendingChoice = () => timeline()?.querySelector('[data-delivery-status="sending"]');
  const mountOptionOffer = async () => {
    await writeRailThread("run-3", "ag-1", { items: [{
      type: "message",
      data: {
        id: "offer-1", sequence: 1, role: "agent", body: "What should I do next?",
        options: [{ id: "inspect", label: "Inspect the log" }],
      },
    }] });
    await mount({}, () => waitForRailPaint(() => expect(option()?.disabled).toBe(false)));
  };

  it("reopens a refused suggested option so the same choice can be sent again", async () => {
    const firstReply = Promise.withResolvers();
    const answer = bridge.call;
    bridge.call = vi.fn(async (method, params) => {
      if (method !== "thread.post" || callsTo(method).length) return answer(method, params);
      calls.push({ method, params });
      return firstReply.promise;
    });
    await mountOptionOffer();

    option().click();
    sendChoice().click();
    expect(option().disabled).toBe(true);
    expect(sendChoice().disabled).toBe(true);
    await waitForCall("thread.post");
    await waitForRailPaint(() => expect(pendingChoice()).toBeTruthy());
    expect(option().disabled).toBe(true);
    firstReply.reject(new Error("Option reply refused"));
    await called(refreshFeed);
    expect(notifyError).toHaveBeenCalledWith("Message failed", "Option reply refused");

    await waitForRailPaint(() => expect(pendingChoice()).toBeNull());
    expect(option().disabled).toBe(false);
    expect(option().getAttribute("aria-pressed")).toBe("true");
    expect(sendChoice().disabled).toBe(false);
    sendChoice().click();
    await waitForCall("thread.post", 2);
    expect(callsTo("thread.post").map(({ params }) => params.option_reply)).toEqual([
      { message_id: "offer-1", option_ids: ["inspect"] },
      { message_id: "offer-1", option_ids: ["inspect"] },
    ]);
    await called(refreshFeed, () => refreshFeed.mock.calls.length >= 2);
  });

  it("reopens a suggested option when the ledger confirms its refused retry is absent", async () => {
    const firstReply = Promise.withResolvers();
    const answer = bridge.call;
    bridge.call = vi.fn(async (method, params) => {
      if (method === "thread.operation") {
        calls.push({ method, params });
        throw Object.assign(new Error("Unknown operation"), { error_code: "not_found" });
      }
      if (method !== "thread.post") return answer(method, params);
      calls.push({ method, params });
      if (callsTo(method).length === 1) return firstReply.promise;
      if (callsTo(method).length === 2) throw new Error("Option retry refused");
      const { operation_id, entity_id, agent_id, conversation_id } = params;
      return { operation_id, entity_id, agent_id, conversation_id, posted_sequence: 7, operation_status: "queued" };
    });
    chatRepository.configureCapabilities({ api_version: "3.24.0", capabilities: ["threads.postOperations"] });
    await mountOptionOffer();

    option().click();
    sendChoice().click();
    await waitForCall("thread.post");
    await waitForRailPaint(() => expect(pendingChoice()).toBeTruthy());
    firstReply.reject(Object.assign(new Error("thread.post timed out"), { timedOut: true, uncertain: true }));
    await called(refreshFeed);
    await waitForRailPaint(() => expect(pendingChoice()).toBeNull());

    const relevantCalls = calls.filter(({ method }) => method === "thread.post" || method === "thread.operation");
    expect(relevantCalls.map(({ method }) => method)).toEqual(["thread.post", "thread.operation", "thread.post", "thread.operation"]);
    const firstPost = relevantCalls[0].params;
    expect(relevantCalls.map(({ params }) => params.operation_id)).toEqual(Array(4).fill(firstPost.operation_id));
    expect(relevantCalls[2].params.option_reply).toEqual(firstPost.option_reply);
    expect({
      optionDisabled: option().disabled,
      selected: option().getAttribute("aria-pressed"),
      sendDisabled: sendChoice().disabled,
    }).toEqual({ optionDisabled: false, selected: "true", sendDisabled: false });

    sendChoice().click();
    await waitForCall("thread.post", 3);
    const newPost = callsTo("thread.post")[2].params;
    expect(newPost.operation_id).not.toBe(firstPost.operation_id);
    expect(newPost.option_reply).toEqual({ message_id: "offer-1", option_ids: ["inspect"] });
    await called(refreshFeed, () => refreshFeed.mock.calls.length >= 2);
  });

  it("keeps an accepted suggested option closed when waking the agent fails", async () => {
    payload = branchRow({ agents: [agent({ state: "exited" })] });
    const wakeReply = Promise.withResolvers();
    const answer = bridge.call;
    bridge.call = vi.fn(async (method, params) => {
      if (method !== "agent.start") return answer(method, params);
      calls.push({ method, params });
      return wakeReply.promise;
    });
    await mountOptionOffer();

    option().click();
    sendChoice().click();
    await waitForCall("agent.start");
    await waitForRailPaint(() => expect(timeline().querySelector('[data-delivery-status="queued"]')).toBeTruthy());
    expect(sendChoice().disabled).toBe(true);
    wakeReply.reject(new Error("No session could be spawned"));
    await called(refreshFeed);

    expect(notifyError).toHaveBeenCalledWith("Message failed", "No session could be spawned");
    expect(option().disabled).toBe(true);
    expect(sendChoice().disabled).toBe(true);
    expect(callsTo("thread.post").map(({ params }) => params.option_reply)).toEqual([
      { message_id: "offer-1", option_ids: ["inspect"] },
    ]);
  });

  // Task #58: the device's limit remains visible while the conversation
  // still delivers messages.
  it("shows a usage limit without attributing a queued message to it", async () => {
    resetUsageLimits();
    const resetsAt = new Date(Date.now() + 34 * 60_000).toISOString();
    setUsageLimits("dev-1", [{
      harness: "claude_adk",
      since: new Date().toISOString(),
      resets_at: resetsAt,
      said: "You've hit your session limit · resets 6:20pm (America/New_York)",
    }]);
    payload = branchRow({ agents: [agent({ state: "live" })] });
    await mount();

    const banner = panel().querySelector(".usage-limit-banner");
    expect(banner.textContent).toContain("Claude session limit reached · resets in 34 min");
    expect(banner.querySelector(".usage-limit-said").textContent).toContain("You've hit your session limit");
    expect(composer().disabled).toBe(false);

    const release = holdThreadPost();
    pressSend("are you still on this?");
    await waitForCall("thread.post");
    expect(callsTo("thread.post")).toHaveLength(1);
    expect(callsTo("thread.post")[0].params.body).toBe("are you still on this?");
    await vi.waitFor(() => expect(timeline().querySelector('[data-delivery-status="sending"]')).not.toBeNull());
    const sending = timeline().querySelector('[data-delivery-status="sending"]');
    expect(sending.hasAttribute("title")).toBe(false);

    setUsageLimits("dev-1", []);
    expect(panel().querySelector(".usage-limit-banner")).toBeNull();
    expect(timeline().querySelector('[data-delivery-status="sending"]').hasAttribute("title")).toBe(false);
    release();
    await flush();
  });

  it("shows the message and clears the box before thread.post answers", async () => {
    payload = branchRow({ agents: [agent({ state: "live" })] });
    await mount();
    const release = holdThreadPost();

    pressSend("look at the login flow");
    await waitForCall("thread.post");

    // IndexedDB publication is asynchronous; the still-held RPC is the
    // boundary this test promises to beat, rather than a fixed timer count.
    await vi.waitFor(() => expect(timeline().textContent).toContain("look at the login flow"));
    expect(timeline().querySelector('[data-delivery-status="sending"]').textContent).toBe("Sending");
    expect(composer().value).toBe("");
    // The box is free though the RPC is not: only its emptiness holds Send.
    expect(railHost().querySelector("#railsend").disabled).toBe(true);
    typeMessage("and the logout one");
    expect(railHost().querySelector("#railsend").disabled).toBe(false);
    expect(callsTo("thread.post")).toHaveLength(1);

    release();
    await flush();
  });

  it("moves the failed message and its task chip from the timeline to the composer", async () => {
    const viewing_context = { version: 1, items: [{ kind: "task", task_id: "task-12", number: 12, title: "Login" }] };
    const failed = provisionalThreadItem({ operationId: "failed-post", deliveryStatus: "failed",
      message: { body: "tighten the login flow", viewing_context } });
    payload = branchRow();
    await mount();
    await writeRailThread("run-3", "ag-1", { items: [failed] });
    const action = () => timeline().querySelector('[data-thread-post-action="edit-failed"]');
    await vi.waitFor(() => expect(action()?.textContent).toBe("Edit"));
    action().click();

    await vi.waitFor(() => {
      expect(action()).toBeNull();
      expect(timeline().textContent).not.toContain("tighten the login flow");
      expect(composer().value).toBe("tighten the login flow");
      expect(railHost().querySelector('#railinputcontext [data-context-kind="task"]')?.textContent).toContain("#12");
      expect(document.activeElement).toBe(composer());
    });
    expect(composer().selectionStart).toBe("tighten the login flow".length);
    expect(callsTo("thread.post")).toHaveLength(0);
  });

  it("sends two new messages once each and in order when the second follows before the first completes", async () => {
    payload = branchRow({ agents: [agent({ state: "live" })] });
    await mount();
    const release = holdThreadPost();
    // Nothing is awaited between the two: the box must take the second at once.
    pressSend("first new message");
    pressSend("second new message");
    expect(composer().value).toBe("");
    await waitForCall("thread.post");
    const bodies = () => callsTo("thread.post").map(({ params }) => params.body);
    expect(bodies()).toEqual(["first new message"]);

    release();
    await vi.waitFor(() => expect(bodies()).toEqual(["first new message", "second new message"]));
    await flush();
    expect(bodies()).toEqual(["first new message", "second new message"]);
    expect(new Set(callsTo("thread.post").map(({ params }) => params.operation_id)).size).toBe(2);
  });

  it("sends the edited text once and leaves a deleted waiting message off the wire", async () => {
    payload = branchRow({ agents: [agent({ state: "live" })] });
    await mount();
    const release = holdThreadPost();
    pressSend("first on the wire");
    await waitForCall("thread.post");
    await press("edit this before sending");
    await press("delete this before sending");
    const rows = () => [...timeline().querySelectorAll("[data-thread-local-post]")];
    await vi.waitFor(() => expect(rows()).toHaveLength(2));
    expect(callsTo("thread.post")).toHaveLength(1);

    const editor = rows()[0].querySelector("details");
    editor.open = true;
    editor.querySelector("textarea").value = "edited on the wire";
    await editor.querySelector("form").onsubmit(new Event("submit"));
    rows()[1].querySelector('[data-thread-post-action="delete"]').click();
    await vi.waitFor(() => expect(rows()).toHaveLength(1));

    release();
    // The deleted send also settles after its turn on the send queue.
    await called(refreshFeed, () => refreshFeed.mock.calls.length >= 3);
    await waitForRailPaint(() => expect(rows()).toHaveLength(0));
    expect(callsTo("thread.post").map(({ params }) => params.body))
      .toEqual(["first on the wire", "edited on the wire"]);
  });

  it.each([
    ["an open editor and an empty draft", "", false],
    ["an open editor and a newer draft", "a newer draft", false],
    ["a stale Save and a newer draft", "a newer draft", true],
  ])("keeps a losing inline edit with %s", async (_scenario, existingDraft, staleSave) => {
    payload = branchRow({ agents: [agent({ state: "live" })] });
    await mount({}, () => painted(() => timeline() && composer(), railHost()));
    const release = holdThreadPost();
    pressSend("first on the wire");
    await waitForCall("thread.post");
    pressSend("original message");
    // The first post can briefly have an editor while its sending state is
    // being painted. Open the editor belonging to the queued second post.
    const editorOf = () => [...timeline().querySelectorAll(".thread-post-editor")]
      .find((editor) => editor.querySelector("textarea").defaultValue === "original message");
    const editor = await painted(editorOf, railHost());
    const input = editor.querySelector("textarea");
    const focused = announced((listener) => {
      railHost().addEventListener("focusin", listener);
      return () => railHost().removeEventListener("focusin", listener);
    }, () => document.activeElement === input);
    editor.querySelector("summary").click();
    await focused;
    const typeEdit = () => {
      input.value = "late revision";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    };
    if (!staleSave) typeEdit();
    composer().value = existingDraft;
    composer().dispatchEvent(new Event("input", { bubbles: true }));

    release();
    await waitForCall("thread.post", 2);
    expect(callsTo("thread.post").map(({ params }) => params.body))
      .toEqual(["first on the wire", "original message"]);
    if (staleSave) {
      await waitForRailPaint(() => expect(editorOf()).toBeUndefined());
      typeEdit();
      await editor.querySelector("form").onsubmit(new Event("submit"));
    }
    await waitForRailPaint(() => expect(timeline().textContent).toContain("Sent with the original text."));
    const copy = () => timeline().querySelector('[data-thread-post-action="copy-edit"]');
    if (existingDraft) {
      expect(composer().value).toBe(existingDraft);
      expect(copy().textContent).toBe("Copy to draft");
      composer().value = "";
      composer().dispatchEvent(new Event("input", { bubbles: true }));
      copy().click();
    }
    expect(composer().value).toBe("late revision");
    expect(copy()).toBeNull();
  });

  it("keeps the sent message standing through a read that does not carry it yet", async () => {
    payload = branchRow({ agents: [agent({ state: "live" })] });
    await mount();
    const release = holdThreadPost();
    await press("look at the login flow");

    await pushRow();

    await vi.waitFor(() => expect(copiesOf("look at the login flow")).toBe(1));

    release();
    await flush();
  });

  it("rekeys the sent message onto the sequence thread.post names, without a second copy", async () => {
    payload = branchRow({ agents: [agent({ state: "live" })] });
    await mount();
    await press("look at the login flow");
    await vi.waitFor(() => expect(copiesOf("look at the login flow")).toBe(1));

    payload = branchRow({
      agents: [agent({ state: "live" })],
      run: {
        run_id: "run-3",
        thread: {
          items: [{ type: "message", data: { sequence: 7, role: "user", body: "look at the login flow" } }],
          sessions: [],
        },
      },
    });
    await pushRow();

    await vi.waitFor(() => expect(copiesOf("look at the login flow")).toBe(1));
  });

  it("leaves a delivered message where it landed when only the wake is refused", async () => {
    payload = branchRow({ agents: [agent({ state: "exited" })] });
    await mount();
    const answer = bridge.call;
    bridge.call = vi.fn(async (method, params) => {
      if (method !== "agent.start") return answer(method, params);
      calls.push({ method, params });
      throw new Error("no session could be spawned");
    });

    pressSend("look at the login flow");
    await called(notifyError);

    expect(callsTo("thread.post")).toHaveLength(1);
    await waitForRailPaint(() => expect(copiesOf("look at the login flow")).toBe(1));
    expect(composer().value).toBe("");
    expect(notifyError).toHaveBeenCalledTimes(1);
  });

  // The post landed. A start behind it that outlives the timer says nothing
  // about the post, so raising "Message failed" would be an error about a
  // message that is on the thread.
  it("keeps a delivered message, and raises nothing, when only the wake outlives the timer", async () => {
    payload = branchRow({ agents: [agent({ state: "exited" })] });
    await mount();
    const answer = bridge.call;
    bridge.call = vi.fn(async (method, params) => {
      if (method !== "agent.start") return answer(method, params);
      calls.push({ method, params });
      const timedOut = new Error("agent.start timed out");
      timedOut.timedOut = true;
      timedOut.uncertain = true;
      throw timedOut;
    });

    pressSend("look at the login flow");
    await called(refreshFeed);

    expect(callsTo("thread.post")).toHaveLength(1);
    await vi.waitFor(() => expect(copiesOf("look at the login flow")).toBe(1));
    expect(callsTo("agent.start")).toHaveLength(1);
    expect(composer().value).toBe("");
    expect(notifyError).not.toHaveBeenCalled();
  });

  // The turn is durable the moment the daemon takes it; the answer can outlive
  // the browser's timer behind a cold spawn. Handing the draft back would have
  // the human send the same turn twice and the agent hear it twice.
  it("keeps the message on the thread when the post itself outlives the timer", async () => {
    payload = branchRow({ agents: [agent({ state: "live" })] });
    await mount();
    const answer = bridge.call;
    bridge.call = vi.fn(async (method, params) => {
      if (method !== "thread.post") return answer(method, params);
      calls.push({ method, params });
      const timedOut = new Error("thread.post timed out");
      timedOut.timedOut = true;
      timedOut.uncertain = true;
      throw timedOut;
    });

    pressSend("look at the login flow");
    await called(refreshFeed);

    await vi.waitFor(() => expect(copiesOf("look at the login flow")).toBe(1));
    expect(composer().value).toBe("");
    expect(notifyError).not.toHaveBeenCalled();
  });

  // ...and the conversation carrying it is what takes the stand-in away. The
  // item names the operation that made it (bridge `ThreadMessage.operation_id`,
  // on the page and on the push alike), which is the only thing that can say
  // so: the browser never heard a sequence to wait under.
  it("takes the stand-in away when the conversation carries a timed-out post's message", async () => {
    payload = branchRow({ agents: [agent({ state: "live" })] });
    await mount();
    const answer = bridge.call;
    bridge.call = vi.fn(async (method, params) => {
      if (method !== "thread.post") return answer(method, params);
      calls.push({ method, params });
      const timedOut = new Error("thread.post timed out");
      timedOut.timedOut = true;
      timedOut.uncertain = true;
      throw timedOut;
    });

    pressSend("look at the login flow");
    await called(refreshFeed);
    await vi.waitFor(() => expect(copiesOf("look at the login flow")).toBe(1));

    const operationId = callsTo("thread.post")[0].params.operation_id;
    expect(operationId).toBeTruthy();
    await pushRailThreadItems("run-3", "ag-1", [{
      type: "message",
      data: { sequence: 7, role: "user", body: "look at the login flow", operation_id: operationId },
    }]);
    await vi.waitFor(() => {
      expect(timeline().querySelector('.thread-message.user[data-sequence="7"]')).not.toBeNull();
      expect(copiesOf("look at the login flow")).toBe(1);
    });
  });

  it("puts the words back in the box and says why when thread.post is refused", async () => {
    payload = branchRow({ agents: [agent({ state: "live" })] });
    await mount();
    refuseThreadPost("the conversation is gone");

    pressSend("look at the login flow");
    await called(notifyError);

    await vi.waitFor(() => expect(copiesOf("look at the login flow")).toBe(0));
    expect(composer().value).toBe("look at the login flow");
    expect(document.activeElement).not.toBe(composer());
    expect(notifyError).toHaveBeenCalledTimes(1);
    expect(notifyError).toHaveBeenCalledWith("Message failed", "the conversation is gone");
  });
});

describe("the one status row", () => {
  // The clock reads Date.now() against the turn's `since`; on a slow machine
  // a second passes between writing the row and painting it. Its digits are
  // what these cases read, so the clock stands still under them.
  beforeEach(() => vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] }));

  const checklistSurfaces = (state = "in_progress") => ({
    checklist: [{ id: "c1", subject: "Land the fold", state }],
  });

  const aTurnInFlight = () =>
    (payload = branchRow({
      ...payload,
      agents: [agent({ ...payload.agents?.[0], working: true, working_time: { since: new Date(Date.now() - 85000).toISOString(), seconds: 85 } })],
    }), pushFeed({
      items: [{
        kind: "branch", project_id: "p1", branch: "build/login", deviceId: "dev-1",
        working: true, working_time: { since: new Date(Date.now() - 85000).toISOString(), seconds: 85 },
        stat: { insertions: 4, deletions: 1, ahead: 2, behind: 0 },
      }],
      projects: [],
    }));

  it("lays the row out lead then git — and wears no dot anywhere", async () => {
    payload = branchRow({ agents: [agent({ surfaces: checklistSurfaces() })] });
    await aTurnInFlight();
    await mount();

    expect([...railStatus().children].map((child) => child.id)).toEqual([
      "rail-status-lead",
      "rail-status-git",
    ]);
    expect(activityPill("checklist")).toBeTruthy();
    expect(railHost().querySelector(".sdot")).toBe(null);
  });

  it("fills its host at every width, so a phone needs no rule of its own", () => {
    const panelRules = [...shellCss.matchAll(/(?:^|[\s,}])\.rail-panel \{([^}]*)\}/g)].map((rule) => rule[1]);
    expect(panelRules).toHaveLength(1);
    expect(panelRules[0]).toContain("position:relative");
    expect(panelRules[0]).toContain("flex:1 1 auto");
    expect(panelRules[0]).not.toMatch(/(?:^|[;\s])(?:left|right|bottom|width):/);
    expect(shellCss).not.toContain("--console-space");
  });

  it("keeps the clock's digits fixed in width so a tick never nudges what is beside it", () => {
    const clockRule = shellCss.match(/^\.rail-status-text \{[^}]*\}/m);
    expect(clockRule).not.toBe(null);
    expect(clockRule[0]).toContain("font-variant-numeric:tabular-nums");
    expect(clockRule[0]).toContain("min-width:5ch");
    expect(clockRule[0]).toContain("display:inline-block");
  });

  // The head of a conversation whose agent has not named its work yet is
  // mid-something too, so it wears the same shimmer as the clocks rather than
  // a copy of it — one rule, one keyframe, one reduced-motion answer.
  it("shimmers the status clock, every ticking row clock and a starting head through one rule, holding still under reduced motion", () => {
    expect(shellCss.match(/@keyframes clock-shimmer/g)).toHaveLength(1);
    expect(shellCss.match(/linear-gradient\(100deg/g)).toHaveLength(1);
    const shimmering = /\.rail-status-working, \.surface-row-clock\[data-running-since\], \.rail-who-starting/;
    const shimmerRule = shellCss.match(new RegExp(`\\n${shimmering.source} \\{ color:transparent;[^}]*\\}`));
    expect(shimmerRule[0]).toContain("animation:clock-shimmer");
    expect(shimmerRule[0]).toContain("background-clip:text");
    expect(shimmerRule[0]).toContain("var(--clock-ink)");
    const stillRule = shellCss.match(
      new RegExp(`@media \\(prefers-reduced-motion: reduce\\) \\{\\n?\\s*${shimmering.source} \\{[^}]*\\}`),
    );
    expect(stillRule).not.toBe(null);
    expect(stillRule[0]).toContain("animation:none");
    // Each wearer brings its own ink: the working clock the accent, a starting
    // head the dim.
    expect(shellCss).toContain(".rail-who-starting { --clock-ink:var(--dim); font-weight:500; }");
  });

  it("wears the working colour on the status clock and grey on a row clock, holding its digits still", () => {
    expect(shellCss).toContain('[data-work-mode="background"] { --working-ink:var(--amber); }');
    expect(shellCss).toContain('--clock-ink:var(--working-ink)');
    const rowClockRule = shellCss.match(/\n\.surface-row-clock \{[^}]*\}/);
    expect(rowClockRule[0]).toContain("--clock-ink:var(--dim)");
    expect(rowClockRule[0]).toContain("font-variant-numeric:tabular-nums");
    expect(rowClockRule[0]).toContain("min-width:4ch");
  });

  it("shows the time alone and says Working to a screen reader", async () => {
    await aTurnInFlight();
    await mount();
    await motionSettled();

    expect(railRuntime().textContent).toBe("1:25");
    expect(railRuntime().getAttribute("aria-label")).toBe("Working · 1:25");
  });

  it("grows the row and the clock into place, and shrinks them out when the agent falls quiet", async () => {
    const started = recordAnimations();
    const movesOn = (element) => started.filter((run) => run.element === element);
    try {
      await aTurnInFlight();
      await mount();
      await settleMotion();

      expect(railStatus().hidden).toBe(false);
      expect(movesOn(railStatus())[0].keyframes[0]).toEqual({ height: "0px", opacity: 0 });
      expect(movesOn(railRuntime())[0].keyframes[0]).toEqual({ width: "0px", opacity: 0 });
      expect(movesOn(railStatusLead())).toEqual([]);
      // The git facts are not a box that grows: their characters cascade in one
      // at a time, so nothing animates the group itself.
      expect(movesOn(railStatusGit())).toEqual([]);
      expect(railStatusGit().textContent).toBe("↑2+4−1");

      started.length = 0;
      payload = branchRow({ agents: [agent({ working_time: null })] });
      await pushRow();
      await pushFeed({ items: [], projects: [] });
      await settleMotion();

      expect(movesOn(railRuntime())[0].keyframes[1]).toEqual({ width: "0px", opacity: 0 });
      expect(railRuntime().hidden).toBe(true);
      expect(railStatusGit().textContent).toBe("");
      expect(movesOn(railStatus())[0].keyframes[1]).toEqual({ height: "0px", opacity: 0 });
      expect(railStatus().hidden).toBe(true);
    } finally {
      stopRecordingAnimations();
    }
  });
});

describe("the activity panel under the conversation's header", () => {
  it("overlays the transcript from a host of its own, so opening it cannot reflow it", async () => {
    payload = branchRow({
      agents: [agent({ surfaces: { shells: [{ id: "sh-1", description: "cargo test", state: "running", tail: [] }] } })],
    });
    await mount();

    const [head, activity, body, footer] = panel().children;
    expect(panel().children).toHaveLength(4);
    expect(head.classList.contains("rail-head")).toBe(true);
    expect(activity).toBe(activityPanel());
    expect(body.classList.contains("rail-body")).toBe(true);
    expect(footer.classList.contains("rail-footer")).toBe(true);
    expect(activityPill("shells").getAttribute("aria-expanded")).toBe("false");
  });

  it("leaves the footer laid over the transcript", () => {
    expect(shellCss.match(/\.rail-footer \{[^}]*\}/)[0]).toMatch(/position:absolute/);
  });
});

// A folded run of activity is a head until the reader presses it, and what it
// opens onto is not always in hand: the daemon caps how much of one run a page
// carries and says in a digest how far the whole of it reaches.
describe("a run of activity in the rail", () => {
  const toolCall = (sequence, summary) => ({
    type: "event",
    data: { sequence, event: "tool_use", summary },
  });

  const said = (sequence, body) => ({ type: "message", data: { sequence, id: `m-${sequence}`, role: "agent", body } });

  const conversation = (items, digests) => branchRow({
    run: {
      run_id: "run-3",
      thread: {
        sessions: [],
        items,
        has_more: false,
        thread_total: items.length,
        thread_last_sequence: items[items.length - 1].data.sequence,
        activity_digests: digests,
      },
    },
  });

  const runToggle = () => railHost().querySelector(".thread-activity-group-toggle");
  const runBox = () => railHost().querySelector(".thread-activity-group");
  const runRows = () => [...railHost().querySelectorAll(".thread-activity-group-list > .thread-activity")];
  const mountSparseTail = async () => {
    await mount({}, () => waitForRailPaint(() => expect(runToggle()).not.toBeNull()));
    await vi.waitFor(() => expect(callsTo("thread.activity").map(({ params }) => params.limit)).toEqual([5]));
  };

  const answering = (activityPage) => {
    bridge.call.mockImplementation(async (method, params) => {
      calls.push({ method, params });
      if (method === "models.list") return CATALOG;
      if (method === "thread.activity") return activityPage;
      return {};
    });
  };

  it("shows a throbber immediately on a newest-only fold until fetched rows paint", async () => {
    payload = conversation([said(1, "Start"), toolCall(51, "Read newest.js"), said(52, "Done")], [
      { from_sequence: 10, through_sequence: 51, rows: 40, tool_calls: 40 },
    ]);
    let answer;
    answering(new Promise((resolve) => { answer = resolve; }));
    await mount();
    expect(railHost().querySelector(".thread-activity-group-toggle").textContent).toBe("See 40 past actions");
    expect(runToggle().getAttribute("aria-expanded")).toBe("false");
    runToggle().click();
    expect(runBox().querySelector('[role="status"] .throbber')).not.toBeNull();
    await vi.waitFor(() => expect(callsTo("thread.activity")).toHaveLength(1));
    expect(runBox().querySelector(".throbber")).not.toBeNull();
    answer({ items: [toolCall(10, "Read oldest.js"), toolCall(51, "Read newest.js")], has_more: false });
    await vi.waitFor(() => expect(runRows().map((row) => row.dataset.sequence)).toEqual(["10", "51"]));
    expect(runBox().querySelector(".throbber")).toBeNull();
    runToggle().click();
    await flush();
    runToggle().click();
    await flush();
    expect(callsTo("thread.activity")).toHaveLength(1);
  });

  it.each([true, false])("opens a warm closed run with its first row held after lean=%s catch-up", async (lean) => {
    payload = conversation([said(1, "Start"), toolCall(2, "Read 2.js")], [
      { from_sequence: 2, through_sequence: 2, rows: 1, tool_calls: 1 },
    ]);
    let answer;
    answering(new Promise((resolve) => { answer = resolve; }));
    await mount();
    const address = { deviceId: "dev-1", entityId: "run-3", kind: "thread", sub: "ag-1" };
    const allActivity = Array.from({ length: 99 }, (_, index) => toolCall(index + 2, `Read ${index + 2}.js`));
    const held = (await readCached(address)).value;
    await writeCached(address, threadWindow(held, {
      items: [...(lean ? allActivity.slice(-1) : allActivity.slice(1)), said(101, "Done")],
      thread_last_sequence: 101, has_more: lean,
      activity_digests: [{ from_sequence: 2, through_sequence: 100, rows: 99, tool_calls: 99 }],
    }, { newest: true, lean }));
    await waitForRailPaint(() => expect(railHost().querySelector(".thread-activity-group-toggle").textContent).toBe("See 99 past actions"));
    runToggle().click();
    if (lean) {
      expect(runBox().querySelector('[role="status"] .throbber')).not.toBeNull();
      await vi.waitFor(() => expect(callsTo("thread.activity")).toHaveLength(1));
      expect(callsTo("thread.activity")[0].params).toMatchObject({ from_sequence: 2, through_sequence: 100 });
      answer({ items: allActivity, has_more: false });
    }
    await vi.waitFor(() => expect(runRows().map((row) => Number(row.dataset.sequence))).toEqual(allActivity.map((item) => item.data.sequence)));
    expect(runBox().querySelector(".throbber")).toBeNull();
    expect(callsTo("thread.activity")).toHaveLength(lean ? 1 : 0);
  });

  it.each([2, 100])("keeps a warm sparse tail window-backed after row %s updates", async (updatedRow) => {
    const activities = [toolCall(2, "Read 2.js"), toolCall(100, "Read 100.js")];
    const updated = activities.find((item) => item.data.sequence === updatedRow);
    updated.data = { ...updated.data, updated_sequence: 101, outcome: "ok" };
    payload = conversation([said(1, "Start"), ...activities], [
      { from_sequence: 2, through_sequence: 100, rows: 99, tool_calls: 99 },
    ]);
    payload.run.thread.thread_last_sequence = 101;
    answering({ items: [], has_more: false });
    await mountSparseTail();
    runToggle().click();
    expect(runBox().querySelector(".throbber")).toBeNull();
    await flush();
    expect(runRows().map((row) => row.dataset.sequence)).toEqual(["2", "100"]);
    expect(callsTo("thread.activity").map(({ params }) => params.limit)).toEqual([5]);
    const address = { deviceId: "dev-1", entityId: "run-3", kind: "thread", sub: "ag-1" };
    const cached = (await readCached(address)).value;
    await writeCached(address, { ...cached, deliveredSequence: 102, items: [
      said(1, "Start"), activities[0],
      { ...activities[1], data: { ...activities[1].data, updated_sequence: 102, outcome: "ok", summary: "Read 100.js\n→ Tool finished" } },
    ] });
    await vi.waitFor(() => expect(runBox().querySelector('[data-sequence="100"] .thread-activity-outcome').dataset.outcome).toBe("ok"));
    await vi.waitFor(() => expect(runBox().textContent).toContain("Tool finished"));
    expect(callsTo("thread.activity").map(({ params }) => params.limit)).toEqual([5]);
  });

  it("offers an inline retry when opening a newest-only run fails", async () => {
    payload = conversation([said(1, "Start"), toolCall(51, "Read newest.js"), said(52, "Done")], [
      { from_sequence: 10, through_sequence: 51, rows: 40, tool_calls: 40 },
    ]);
    answering(Promise.resolve({ items: [toolCall(10, "Read oldest.js")], has_more: false }));
    const answer = bridge.call.getMockImplementation();
    let refused = false;
    bridge.call.mockImplementation(async (method, params) => {
      if (method === "thread.activity" && !refused) { refused = true; throw new Error("try again"); }
      return answer(method, params);
    });
    await mount();
    runToggle().click();
    await vi.waitFor(() => expect(runBox().querySelector("[data-activity-retry]")).not.toBeNull());
    expect(runBox().textContent).toContain("Could not load this activity");
    expect(runBox().querySelector(".throbber")).toBeNull();
    runBox().querySelector("[data-activity-retry]").click();
    expect(runBox().querySelector(".throbber")).not.toBeNull();
    await vi.waitFor(() => expect(runRows().map((row) => row.dataset.sequence)).toEqual(["10", "51"]));
    expect(runBox().querySelector("[data-activity-retry]")).toBeNull();
  });

  it("opens a newest-only live tail from the window and keeps following arrivals", async () => {
    payload = conversation([said(1, "Start"), toolCall(51, "Read newest.js")], [
      { from_sequence: 10, through_sequence: 51, rows: 40, tool_calls: 40 },
    ]);
    await mountSparseTail();
    runToggle().click();
    await flush();
    expect(runRows().map((row) => row.dataset.sequence)).toEqual(["51"]);
    await pushRailThreadItems("run-3", "ag-1", [toolCall(52, "Read live.js")]);
    await flush();
    expect(runRows().map((row) => row.dataset.sequence)).toEqual(["51", "52"]);
    expect(callsTo("thread.activity").map(({ params }) => params.limit)).toEqual([5]);
    expect(runBox().querySelector(".throbber")).toBeNull();
  });

  it("draws a shut run as a head, and its rows on the press that opens it", async () => {
    payload = conversation([said(1, "Have a look."), toolCall(2, "Read a.js"), toolCall(3, "Read b.js"), said(4, "Done.")], [
      { from_sequence: 2, through_sequence: 3, tool_calls: 2, rows: 2, last_tool_call: null },
    ]);
    await mount();

    expect(railHost().querySelector(".thread-activity-group-toggle").textContent).toBe("See 2 past actions");
    expect(runRows()).toHaveLength(0);
    expect(runToggle().getAttribute("aria-expanded")).toBe("false");

    runToggle().click();
    await flush();

    expect(runRows()).toHaveLength(2);
    expect(runToggle().getAttribute("aria-expanded")).toBe("true");
    expect(callsTo("thread.activity")).toEqual([]);

    runToggle().click();
    await flush();

    expect(runRows()).toHaveLength(0);
    expect(runToggle().getAttribute("aria-expanded")).toBe("false");
  });

  it("asks for the half of a cut run the window never held, once", async () => {
    payload = conversation(
      [said(1, "Have a look."), toolCall(50, "Read y.js"), toolCall(51, "Read z.js"), said(52, "Done.")],
      [{ from_sequence: 10, through_sequence: 51, tool_calls: 40, rows: 40, last_tool_call: null }],
    );
    answering({ items: [toolCall(10, "Read a.js")], oldest_sequence: 10, has_more: false });
    await mount();

    runToggle().click();
    await vi.waitFor(() => expect(runRows().map((row) => row.dataset.sequence)).toEqual(["10", "50", "51"]));

    expect(callsTo("thread.activity").map((call) => call.params)).toEqual([{
      entity_id: "run-3",
      agent_id: "ag-1",
      from_sequence: 10,
      through_sequence: 51,
      limit: 200,
    }]);
    runToggle().click();
    await vi.waitFor(() => expect(runToggle().getAttribute("aria-expanded")).toBe("false"));
    runToggle().click();
    await vi.waitFor(() => {
      expect(runToggle().getAttribute("aria-expanded")).toBe("true");
      expect(runRows().map((row) => row.dataset.sequence)).toEqual(["10", "50", "51"]);
    });

    expect(callsTo("thread.activity")).toHaveLength(1);
  });

  it("opens a cut run from its cached body without waiting for an activity pull", async () => {
    payload = conversation(
      [said(1, "Have a look."), toolCall(50, "Read y.js"), said(60, "Done.")],
      [{ from_sequence: 10, through_sequence: 50, tool_calls: 40, rows: 40, last_tool_call: null }],
    );
    await writeCached(
      { deviceId: "dev-1", entityId: "run-3", kind: ACTIVITY_RECORD_KIND, sub: "ag-1:10" },
      { items: [toolCall(10, "Read cached.js")] },
    );
    await mount();

    runToggle().click();
    await flush();

    expect(callsTo("thread.activity")).toEqual([]);
    expect(runRows().map((row) => row.dataset.sequence)).toEqual(["10", "50"]);
    expect(railHost().textContent).toContain("Read cached.js");
  });

  it("repaints an open run from a real activity-record announcement", async () => {
    payload = conversation(
      [said(1, "Have a look."), toolCall(50, "Read y.js"), said(60, "Done.")],
      [{ from_sequence: 10, through_sequence: 50, tool_calls: 40, rows: 40, last_tool_call: null }],
    );
    let answerActivity;
    answering(new Promise((resolveAnswer) => {
      answerActivity = resolveAnswer;
    }));
    await mount();

    runToggle().click();
    await flush();
    expect(callsTo("thread.activity")).toHaveLength(1);

    await writeCached(
      { deviceId: "dev-1", entityId: "run-3", kind: ACTIVITY_RECORD_KIND, sub: "ag-1:10" },
      { items: [toolCall(10, "Read announced.js")] },
    );
    await flush();

    expect(runRows().map((row) => row.dataset.sequence)).toEqual(["10", "50"]);
    expect(railHost().textContent).toContain("Read announced.js");

    answerActivity({ items: [toolCall(10, "Read late.js")], oldest_sequence: 10, has_more: false });
    await flush();
    expect(railHost().textContent).toContain("Read announced.js");
    expect(railHost().textContent).not.toContain("Read late.js");
  });

  // The tail run is the one still being written, and a record is kept until the
  // entity is evicted — so freezing a live run into one would hide every call it
  // grew afterwards. The window is where the tail's rows land instead.
  it("bounds reads for the run at the end of the conversation to its preview", async () => {
    payload = conversation([said(1, "Have a look."), toolCall(50, "Read y.js"), toolCall(51, "Read z.js")], [
      { from_sequence: 10, through_sequence: 51, tool_calls: 40, rows: 40, last_tool_call: null },
    ]);
    answering({ items: [toolCall(10, "Read a.js")], oldest_sequence: 10, has_more: false });
    await mountSparseTail();

    runToggle().click();
    await flush();

    expect(callsTo("thread.activity").map(({ params }) => params.limit)).toEqual([5]);
    expect(runRows().map((row) => row.dataset.sequence)).toEqual(["10", "50", "51"]);
  });

  // The digest that says how far a run reaches is cut on a PAGED answer, and no
  // forward delta refreshes it — while the newest sequence of the conversation
  // moves on every delta. So one tool call landing on the live tail run leaves
  // the digest behind the end of the conversation, and the digest alone would
  // then call a run that is still being written historical.
  it("bounds reads for a tail run that has grown past its digest", async () => {
    payload = conversation([said(1, "Have a look."), toolCall(50, "Read y.js"), toolCall(51, "Read z.js")], [
      { from_sequence: 10, through_sequence: 51, tool_calls: 40, rows: 40, last_tool_call: null },
    ]);
    answering({ items: [toolCall(10, "Read a.js")], oldest_sequence: 10, has_more: false });
    await mountSparseTail();

    await pushRailThreadItems("run-3", "ag-1", [toolCall(52, "Read q.js")]);
    await flush();

    runToggle().click();
    await flush();

    expect(callsTo("thread.activity").map(({ params }) => params.limit)).toEqual([5]);
    expect(
      await readCached({ deviceId: "dev-1", entityId: "run-3", kind: ACTIVITY_RECORD_KIND, sub: "ag-1:10" }),
    ).toBeUndefined();
    expect(runRows().map((row) => row.dataset.sequence)).toEqual(["10", "50", "51", "52"]);
  });

  // What to fetch is decided over the digests the TIMELINE was painted from,
  // not over whatever the window holds at the moment of the press: the two part
  // company for a frame whenever the record moves under an open panel, and
  // reading the window instead leaves that press asking for nothing.
  it("asks over the digests the timeline was painted from, not the window's", async () => {
    payload = conversation(
      [said(1, "Have a look."), toolCall(50, "Read y.js"), toolCall(51, "Read z.js"), said(60, "Done.")],
      [{ from_sequence: 10, through_sequence: 51, tool_calls: 40, rows: 40, last_tool_call: null }],
    );
    answering({ items: [toolCall(10, "Read a.js")], oldest_sequence: 10, has_more: false });
    await mount();

    // A row arrives saying nothing about the conversation; the digests the
    // timeline was drawn with are still what the press is answered over.
    await pushRow(branchRow({ agents: [agent({ unread_count: 1 })] }));

    runToggle().click();
    await flush();

    expect(callsTo("thread.activity").map((call) => call.params.from_sequence)).toEqual([10]);
  });

  it("opens the run a surface's call is folded into before reaching for the row", async () => {
    payload = conversation([said(1, "Have a look."), toolCall(2, "Task(review the parser)")], [
      { from_sequence: 2, through_sequence: 2, tool_calls: 1, rows: 1, last_tool_call: null },
    ]);
    payload.agents = [agent({ surfaces: { subagents: [{ id: "s1", label: "parser reviewer", state: "running", call_sequence: 2 }] } })];
    await mount();

    await pressSubagentCall();
    await flush();

    expect(notifyError).not.toHaveBeenCalled();
    expect(railHost().querySelector('[data-sequence="2"]')).not.toBe(null);
  });

  // The reader pressed a fold and the daemon could not answer: the box still
  // opens onto the rows the window holds, and what did not arrive is said out
  // loud rather than left as an empty box.
  it("says so when the half of a run it asked for does not arrive", async () => {
    payload = conversation(
      [said(1, "Have a look."), toolCall(50, "Read y.js"), said(52, "Done.")],
      [{ from_sequence: 10, through_sequence: 50, tool_calls: 40, rows: 40, last_tool_call: null }],
    );
    bridge.call.mockImplementation(async (method, params) => {
      calls.push({ method, params });
      if (method === "models.list") return CATALOG;
      if (method === "thread.activity") throw new Error("entity is not loaded");
      return {};
    });
    await mount();

    runToggle().click();
    await flush();

    expect(notifyError).toHaveBeenCalledWith("Could not load this activity", "entity is not loaded");
    expect(runRows().map((row) => row.dataset.sequence)).toEqual(["50"]);
  });

  // A run the page cut holds calls no row in the window stands for, and the
  // reference a surface carries can point at one of them. What says which run a
  // sequence belongs to is the digest's span, not the oldest row in hand.
  it("reaches a call in the half of a cut run the window never held", async () => {
    payload = conversation(
      [said(1, "Have a look."), toolCall(50, "Read z.js"), said(60, "Done.")],
      [{ from_sequence: 10, through_sequence: 50, tool_calls: 40, rows: 40, last_tool_call: null }],
    );
    payload.agents = [agent({ surfaces: { subagents: [{ id: "s1", label: "parser reviewer", state: "running", call_sequence: 12 }] } })];
    answering({
      items: [toolCall(12, "Task(review the parser)")],
      oldest_sequence: 12,
      has_more: false,
    });
    await mount();

    await pressSubagentCall();
    await waitForRailPaint(() => expect(railHost().querySelector('[data-sequence="12"]')).not.toBe(null));

    await flush();
    expect(notifyError).not.toHaveBeenCalled();
  });
});

// The conversation repaints on every poll and every event, and most of those
// ticks resolve exactly what the last one did.
describe("a chat paint with nothing to say", () => {
  const said = (sequence, body) => ({ type: "message", data: { sequence, id: `m-${sequence}`, role: "agent", body } });

  const conversationOf = (items) => branchRow({
    run: {
      run_id: "run-3",
      thread: {
        sessions: [],
        items,
        has_more: false,
        thread_total: items.length,
        thread_last_sequence: items[items.length - 1].data.sequence,
      },
    },
  });

  // A repaint writes every row it disagrees with, and a mark nobody rendered
  // is a disagreement — so a mark left on a row survives exactly the ticks the
  // paint skipped.
  const markTheFirstRow = () => railHost().querySelector(".thread-items").firstElementChild.setAttribute("data-probe", "1");
  const markSurvived = () => railHost().querySelector('[data-probe="1"]') !== null;

  it("builds nothing on a tick that moved none of its inputs", async () => {
    payload = conversationOf([said(1, "the first thing said")]);
    await mount();
    markTheFirstRow();

    await pushRow();

    expect(markSurvived()).toBe(true);
  });

  it("skips timeline rebuilding for unrelated roster activity but repaints model and effort changes", async () => {
    const sender = agent({ id: "sender", name: "Planner", model: "gpt-6-astra", effort: "low" });
    const other = agent({ id: "other", model: "claude-opus-5-5", working_time: { seconds: 1 } });
    const feed = (agents) => ({ items: [{ projectKey: "dev-1/p1", entity_id: "run-other", agents }], projects: [] });
    feedSnapshot = feed([sender, other]);
    const message = said(1, "**Ready for review**");
    message.data.role = "user";
    message.data.from_agent = { id: sender.id, name: sender.name, owner: { kind: "workspace", id: "ws-other" } };
    payload = conversationOf([message]);
    await mount();
    const badge = () => railHost().querySelector(".thread-items .agent-model-badge");
    expect(badge().title).toBe("6 Astra · low");
    timelineEntries.mockClear();
    markTheFirstRow();

    for (const update of [
      { working_time: { seconds: 2 } },
      { last_context_tokens: 100 },
      { working: true, state: "idle" },
    ]) {
      await pushFeed(feed([sender, { ...other, ...update }]));
      expect(timelineEntries).not.toHaveBeenCalled();
      expect(markSurvived()).toBe(true);
    }

    await pushFeed(feed([other, sender]));
    expect(timelineEntries).not.toHaveBeenCalled();
    expect(markSurvived()).toBe(true);

    await pushFeed(feed([other, { ...sender, active_model: "gpt-6-sol" }]));
    expect(timelineEntries).toHaveBeenCalledTimes(1);
    expect(markSurvived()).toBe(false);
    expect(badge().textContent).toBe("Sol");
    expect(badge().title).toBe("6 Sol · low");
    timelineEntries.mockClear();

    await pushFeed(feed([other, { ...sender, active_model: "gpt-6-sol", active_effort: "high" }]));
    expect(timelineEntries).toHaveBeenCalledTimes(1);
    expect(badge().title).toBe("6 Sol · high");
  });

  it("paints again the moment one of them does", async () => {
    payload = conversationOf([said(1, "the first thing said")]);
    await mount();
    markTheFirstRow();

    payload = conversationOf([said(1, "the first thing said"), said(2, "and the next")]);
    await pushRow();

    expect(markSurvived()).toBe(false);
    expect(railHost().querySelector(".thread-items").textContent).toContain("and the next");
  });

  // A reference resolves against the app-wide index (core/referenceIndex.js),
  // which can learn a name after the line is painted — here another project's
  // workspace — and nothing on the rail itself moves when it does (#231).
  it("paints again when the reference index learns a name the chat wrote", async () => {
    const index = await import("../src/core/referenceIndex.js");
    try {
      payload = conversationOf([said(1, "Look at @workspace:Elsewhere")]);
      await mount();
      expect(railHost().querySelector(".thread-items a.md-ref")).toBe(null);

      index.holdReferenceSources({
        feed: { workspaces: [{ projectKey: "device-9/p9", workspace_id: "ws-9", name: "Elsewhere" }], projects: [], items: [] },
        tasks: {},
      });
      await flush();

      expect(railHost().querySelector(".thread-items a.md-ref")?.textContent).toContain("Elsewhere");
    } finally {
      index.holdReferenceSources({});
    }
  });
});

// The rail merges every device's rows, and every machine mints a `p1`. The work
// item the rail is standing on is on one machine — the home device's, until a
// route can name its own — so the row it seeds and reports from is that
// device's, not whichever `p1` the merge happens to list first.
describe("an account with more than one device", () => {
  let resetDeviceContexts;

  afterEach(() => {
    if (resetDeviceContexts) resetDeviceContexts();
    resetDeviceContexts = null;
    App.devices = [];
    App.selectedDeviceId = null;
  });

  it("seeds its strip from the home device's row", async () => {
    const contexts = await import("../src/core/deviceContexts.js");
    resetDeviceContexts = contexts.resetDeviceContexts;
    App.devices = [
      { id: "dev-2", name: "Desktop", status: "online" },
      { id: "dev-1", name: "This device", status: "online" },
    ];
    App.selectedDeviceId = "dev-1"; // home is the device the pick names
    contexts.adoptDeviceSession({
      deviceId: "dev-1",
      call: (...args) => bridge.call(...args),
      close: () => {},
      peer: () => {},
      onCarrier: () => {},
    });
    // The desktop's own build/login sorts first in the merge.
    const theirs = { ...branchRow({ agents: [agent({ id: "ag-9", ordinal: 9 })] }), deviceId: "dev-2" };
    const mine = { ...branchRow(), deviceId: "dev-1" };
    feedSnapshot = {
      items: [theirs, mine],
      projects: [],
      devices: { "dev-2": { items: [theirs], projects: [] }, "dev-1": { items: [mine], projects: [] } },
    };
    // The seed is what the mount paints in its own frame, before the row
    // record is read a turn later. So nothing goes on the cache, and the strip
    // is read before any turn passes: a row read off disk would put ag-1 there
    // whichever row seeded it (#258).
    rail = mountAgentRail(railHost(), railAddress());

    const strip = bubbles().filter((bubble) => bubble.dataset.bubble === "agent");
    expect(strip.map((bubble) => bubble.dataset.agent)).toEqual(["ag-1"]);
  });
});

// The two bodies a conversation points at rather than carries: the bytes of an
// attachment, and the contents of a diff revision. Neither is in the cache —
// they are immutable and they are big — so they are fetched when the reader
// asks and held in memory for the session.
describe("what the conversation points at", () => {
  const revisionMessage = {
    id: "m-1",
    type: "message",
    data: {
      sequence: 1,
      role: "user",
      body: "looks right",
      created_at: "2026-08-30T12:00:00Z",
      resolved_by_revision: "revision-2",
    },
  };

  it("reads a revision once, however often the reader opens it", async () => {
    payload = branchRow({ run: { run_id: "run-3", thread: { items: [revisionMessage], sessions: [] } } });
    bridge.call = vi.fn(async (method, params) => {
      calls.push({ method, params });
      if (method === "models.list") return CATALOG;
      if (method === "thread.revision") return { revision_id: "revision-2", contents: "+renamed" };
      return {};
    });
    await mount();

    const open = async () => {
      railHost().querySelector(".thread-revision-link").click();
      await flush();
    };
    await open();
    expect(railHost().querySelector(".thread-revision-view").textContent).toContain("+renamed");

    railHost().querySelector(".thread-revision-view button").click();
    await open();

    expect(railHost().querySelector(".thread-revision-view").textContent).toContain("+renamed");
    expect(callsTo("thread.revision")).toHaveLength(1);
  });
});

// The project's rail: the agent you talk to ABOUT a project, whose conversation
// stands in a scratch directory of its own. What a NEW one starts on is the
// DEVICE's project-agent setting (core/projectAgentSetting.js) — the project
// agent is the one agent that talks about a project instead of working in a
// checkout, and the harness for that job is often not the one coding work
// leads with. The setting is persistent, so no browser is asked at first use.
// On the project's own page the bubbles ARE the project's agent, so they wear
// what that agent wears above the line on a workspace's strip: the project's
// initial in a squared-off bubble, not a work item's pattern.
describe("the project's own page", () => {
  it("dresses the project's agent in the project's initial", async () => {
    bridge.call = vi.fn(async (method, params) => {
      calls.push({ method, params });
      return method === "models.list" ? CATALOG : {};
    });
    payload = { entity_id: "run-project", project_id: "p1", agents: [agent({ id: "ag-project", ordinal: 1, state: "idle" })] };
    await writeRailBoard({ items: [payload], projects: [{ project_id: "p1", name: "build" }] });
    await mount({ kind: "project", projectId: "p1", entityId: "run-project" });
    await flush();

    const bubble = railHost().querySelector('[data-bubble="agent"]');
    expect(bubble.classList.contains("rail-bubble-project")).toBe(true);
    expect(bubble.querySelector(".rail-bubble-label").textContent).toBe("B");
    expect(bubble.querySelector("canvas")).toBeNull();
  });

  it("dresses the ghost the same way before the agent is born", async () => {
    bridge.call = vi.fn(async (method) => (method === "models.list" ? CATALOG : {}));
    payload = { entity_id: "run-project", project_id: "p1", agents: [] };
    await writeRailBoard({ items: [payload], projects: [{ project_id: "p1", name: "build" }] });
    await mount({ kind: "project", projectId: "p1", entityId: "run-project" });
    await flush();

    const ghost = railHost().querySelector('[data-bubble="ghost"]');
    expect(ghost.classList.contains("rail-bubble-project")).toBe(true);
    expect(ghost.querySelector(".rail-bubble-label").textContent).toBe("B");
  });
});

describe("a new agent on a project's rail", () => {
  const cards = () => [...railHost().querySelectorAll(".rail-newagent .rail-harness-choice")];
  const card = (provider) => cards().find((entry) => entry.dataset.provider === provider);
  const chosenCard = () => cards().find((entry) => entry.classList.contains("chosen"));

  const mountProjectRail = async (settings = {}) => {
    bridge.call = vi.fn(async (method, params) => {
      calls.push({ method, params });
      if (method === "models.list") return CATALOG;
      if (method === "settings.get") return { default_harness: "claude_adk", ...settings };
      if (method === "agent.add") {
        return { entity_id: "run-project", agent: agent({ id: "ag-project", ordinal: 1, state: "idle" }) };
      }
      if (method === "thread.post") return { posted_sequence: 1 };
      if (method === "agent.start") return { agent_id: "ag-project" };
      return {};
    });
    // The project's conversation is a row on this machine like any other: the
    // page mints the owner, the sync layer writes the row, the rail reads it.
    payload = { entity_id: "run-project", project_id: "p1", agents: [] };
    await mount({ kind: "project", projectId: "p1", entityId: "run-project" });
  };

  const send = async (body) => {
    pressSend(body);
    await waitForCall("agent.start");
  };

  it("starts on the harness, model and effort the device chose for project agents", async () => {
    // The browser's own defaults are about coding work and say nothing here.
    localStorage.setItem("build.agentDefaults", JSON.stringify({
      provider: "claude_adk", harnesses: { claude: { model: "claude-opus-5", effort: "high" } },
    }));
    await mountProjectRail({ project_agent: { provider: "codex", model: "gpt-5.6-sol", effort: "medium" } });

    // The row and the machine's settings.get both land after mount's turns
    // under load: wait for the card the setting chose, and for the call.
    await vi.waitFor(() => expect(chosenCard()?.dataset.provider).toBe("codex"));
    await send("what is in this project?");
    expect(callsTo("agent.add")).toHaveLength(1);
    expect(callsTo("agent.add")[0].params).toMatchObject({
      entity_id: "run-project", provider: "codex", model: "gpt-5.6-sol", effort: "medium",
    });
  });

  it("falls back to the device's own default harness while the setting names none", async () => {
    localStorage.setItem("build.agentDefaults", JSON.stringify({
      provider: "codex", harnesses: { codex: { model: "gpt-5.6-sol", effort: "medium" } },
    }));
    await mountProjectRail();

    expect(chosenCard().dataset.provider).toBe("claude_adk");
    await send("what is in this project?");
    const { params } = callsTo("agent.add")[0];
    expect(params).toMatchObject({ entity_id: "run-project", provider: "claude_adk" });
    // Nothing else is named: the harness's own model and effort stand.
    expect(params.model).toBeUndefined();
    expect(params.effort).toBeUndefined();
  });

  // Pressing a card is a change of harness, and a model belongs to its harness:
  // the device's model comes along only on the harness the device chose.
  it("carries the device's model only onto the harness the device named", async () => {
    await mountProjectRail({ project_agent: { provider: "claude_adk", model: "claude-haiku-4-5" } });
    expect(chosenCard().dataset.provider).toBe("claude_adk");

    card("codex").click();
    await flush();
    expect(chosenCard().dataset.provider).toBe("codex");
    card("claude_adk").click();
    await flush();

    await send("what is in this project?");
    expect(callsTo("agent.add")[0].params).toMatchObject({
      provider: "claude_adk", model: "claude-haiku-4-5",
    });
  });
});

// A rail can stand over a machine's records before that machine has answered
// in this tab (core/surfaceContext.js). What the machine offers to start work
// with is one of those records: the rail offers it from disk while the machine
// is being dialled, and takes the machine's own answer once it has greeted.
describe("the models a machine that has not answered yet offers", () => {
  /** A cold reload: nothing has answered in this tab, and the page stood a
   *  session-less context up over the machine's records. */
  const mountOverStandIn = async () => {
    resetDeviceContexts();
    const standIn = knownDeviceContext("dev-1");
    payload = branchRow({ agents: [agent({ model: "claude-opus-5", effort: "low" })] });
    await mount({ call: standIn.rpc, chatRepository: standIn.chatRepository },
      () => waitForRailPaint(() => expect(modelButton()).toBeTruthy()));
    return standIn;
  };

  /** The machine's session lands, and its bridge greets. */
  const land = (standIn) => {
    adoptDeviceSession(sessionAnswering(bridge));
    adoptBridgeSelection(standIn, { version: "2.0.0" }, null);
  };

  it("offers the models the last session left on disk, asking the machine nothing", async () => {
    const [claude, ...otherProviders] = CATALOG.providers;
    await writeCached(deviceModelsAddress("dev-1"), {
      ...CATALOG,
      providers: [{ ...claude, models: claude.models.slice(0, 1) }, ...otherProviders],
    });
    const standIn = await mountOverStandIn();
    await waitForModel("claude-opus-5");

    expect(offeredModels()).toContain("claude-opus-5");
    expect(callsTo("models.list")).toEqual([]);

    land(standIn);
    await waitForModel("claude-haiku-4-5");
    expect(offeredModels()).toContain("claude-opus-5");
  });

  it("offers what the machine answers once it has greeted, when nothing was on disk", async () => {
    const standIn = await mountOverStandIn();
    expect(offeredModels()).not.toContain("claude-opus-5");
    expect(callsTo("models.list")).toEqual([]);

    const answer = Promise.withResolvers();
    catalog = answer.promise;
    land(standIn);
    await waitForCall("models.list");
    expect(offeredModels()).not.toContain("claude-opus-5");
    answer.resolve(CATALOG);
    await waitForModel("claude-opus-5");
    expect(callsTo("models.list")).toHaveLength(1);
    expect(offeredModels()).toContain("claude-opus-5");
  });
});

// A conversation the reader has read far back into is held whole in the cache,
// and the panel used to draw every entry of it on open, inside the opening
// animation (#158). It draws the newest entries now, and more as asked.
describe("a long conversation held in the cache", () => {
  const HELD = 500;
  const said = (sequence, role = "agent") => ({
    type: "message",
    data: { sequence, id: `m-${sequence}`, role, body: `said ${sequence}` },
  });
  /** Every tenth message is the reader's, so there are ticks above the slice. */
  const held = (count = HELD) => Array.from({ length: count }, (_, index) =>
    said(index + 1, index % 10 === 0 ? "user" : "agent"));
  const heldConversation = (hasMore = false, agents = [agent()], count = HELD) => {
    payload = branchRow({
      agents,
      run: {
        run_id: "run-3",
        thread: { sessions: [], items: held(count), has_more: hasMore, thread_total: count, thread_last_sequence: count },
      },
    });
  };
  const railBody = () => railHost().querySelector("#rail-body");
  const timelineRows = () => [...railHost().querySelectorAll(".thread-items > [data-key]")];
  const drawnSequences = () => [...railHost().querySelectorAll(".thread-items > [data-sequence]")]
    .map((row) => Number(row.dataset.sequence));
  const earlierRow = () => railHost().querySelector(".thread-items .thread-earlier");

  it("paints the newest entries and a row above them, not everything it holds", async () => {
    heldConversation();
    await mount();

    // Sixty entries and the one chrome row above them.
    expect(timelineRows().length).toBeLessThanOrEqual(61);
    expect(drawnSequences().at(-1)).toBe(HELD);
    expect(drawnSequences()[0]).toBe(HELD - 59);
    expect(earlierRow().textContent).toBe("Show earlier messages");
  });

  it("appends what a push brings without dropping the top of what is drawn", async () => {
    heldConversation();
    await mount();
    const top = drawnSequences()[0];

    await pushRailThreadItems("run-3", "ag-1", [said(HELD + 1), said(HELD + 2)]);
    await flush();

    expect(drawnSequences()[0]).toBe(top);
    expect(drawnSequences().at(-1)).toBe(HELD + 2);
    expect(drawnSequences()).toHaveLength(62);
  });

  it("keeps the expanded slice while a pending send settles and its echo arrives", async () => {
    heldConversation();
    await mount();
    earlierRow().click();
    await flush();
    const first = timelineRows()[1];
    const address = { deviceId: "dev-1", entityId: "run-3", kind: "thread", sub: "ag-1" };
    const { writeProvisionalMessage, acknowledgeProvisionalMessage } = await import("../src/core/conversationCache.js");
    await writeProvisionalMessage(address, "settling-send", { body: "pending send" });
    await flush();
    await pushRailThreadItems("run-3", "ag-1", [said(502)]);
    await flush();
    await acknowledgeProvisionalMessage(address, "settling-send", 501, "sent");
    await flush();
    expect(drawnSequences()).toEqual(Array.from({ length: 122 }, (_, i) => i + 381));
    expect(timelineRows()[1]).toBe(first);
    const echo = said(501, "user");
    Object.assign(echo.data, { operation_id: "settling-send", body: "confirmed send", delivery_status: "seen" });
    await pushRailThreadItems("run-3", "ag-1", [echo]);
    await flush();
    expect(drawnSequences()).toEqual(Array.from({ length: 122 }, (_, i) => i + 381));
    expect(timelineRows()[1]).toBe(first);
    expect(railBody().textContent).toContain("confirmed send");
    expect(railBody().textContent).not.toContain("pending send");
  });

  it("repaints edits and delivery changes without losing revealed rows", async () => {
    heldConversation();
    await mount();
    earlierRow().click();
    await flush();
    const first = timelineRows()[1];
    const edit = said(490);
    edit.data.body = "edited drawn message";
    await pushRailThreadItems("run-3", "ag-1", [edit]);
    await flush();
    expect(railBody().textContent).toContain("edited drawn message");
    const delivery = said(491, "user");
    delivery.data.delivery_status = "queued";
    await pushRailThreadItems("run-3", "ag-1", [delivery]);
    await flush();
    expect(railBody().querySelector('[data-sequence="491"] [data-delivery-status="queued"]')).not.toBeNull();
    delivery.data.delivery_status = "seen";
    await pushRailThreadItems("run-3", "ag-1", [delivery]);
    await flush();
    expect(railBody().querySelector('[data-sequence="491"] [data-delivery-status="seen"]')).not.toBeNull();
    expect(drawnSequences()).toEqual(Array.from({ length: 120 }, (_, i) => i + 381));
    expect(timelineRows()[1]).toBe(first);
  });

  it("opens synchronously from held cache without reading connection state or waiting for the bridge", async () => {
    heldConversation();
    await mount();
    // The pinned panel can be shut and reopened while its conversation stays
    // in memory. The bubble's click must paint before returning to the caller.
    bubbles()[0].click();
    await flush();
    // Discard the previous frame so the assertion requires a fresh paint.
    railBody().replaceChildren();
    expect(drawnSequences()).toHaveLength(0);
    const reads = vi.fn(() => { throw new Error("paint read connection state"); });
    const { existingDeviceLifecycle } = await import("../src/core/deviceContexts.js");
    const snapshot = vi.spyOn(existingDeviceLifecycle("dev-1"), "snapshot").mockImplementation(reads);
    bridge.call = vi.fn(() => new Promise(() => {}));
    try {
      bubbles()[0].click();
      expect(drawnSequences()).toHaveLength(60);
      expect(drawnSequences()[0]).toBe(441);
      expect(reads).not.toHaveBeenCalled();
      expect(callsTo("thread.page")).toEqual([]);
    } finally {
      snapshot.mockRestore();
    }
  });

  it("shows the next entries from the cache when pressed, asking the bridge nothing", async () => {
    heldConversation(true);
    await mount();

    earlierRow().click();
    await flush();

    expect(drawnSequences()[0]).toBe(HELD - 119);
    expect(callsTo("thread.page")).toEqual([]);
  });

  it("shows the next entries from the cache when the reader scrolls to the top", async () => {
    heldConversation(true);
    await mount();

    railBody().dispatchEvent(new Event("scroll"));
    await flush();

    expect(drawnSequences()[0]).toBe(HELD - 119);
    expect(callsTo("thread.page")).toEqual([]);
  });

  it("falls through to the page above once the cache is drawn to its start", async () => {
    // Three slices exercise cache paging and its boundary without repeatedly
    // rendering hundreds of rows. The deep-history cases keep the larger cache.
    const count = 121;
    const atSequence = (sequence) => () => expect(drawnSequences()[0]).toBe(sequence);
    heldConversation(true, [agent()], count);
    await mount({}, () => waitForRailPaint(atSequence(62)));

    for (const sequence of [2, 1]) {
      earlierRow().click();
      await waitForRailPaint(atSequence(sequence));
      expect(callsTo("thread.page")).toEqual([]);
    }
    expect(drawnSequences()).toEqual(Array.from({ length: count }, (_, index) => index + 1));

    earlierRow().click();
    await waitForCall("thread.page");

    expect(callsTo("thread.page").map((call) => call.params)).toEqual([
      { entity_id: "run-3", agent_id: "ag-1", before_sequence: 1 },
    ]);
  });

  it("draws no row above a conversation it holds from its start", async () => {
    payload = branchRow({
      run: { run_id: "run-3", thread: { sessions: [], items: held(40), has_more: false, thread_total: 40 } },
    });
    await mount();

    expect(drawnSequences()).toHaveLength(40);
    expect(earlierRow()).toBeNull();
  });

  it("draws down to a call a surface points at above the slice, then goes to it", async () => {
    heldConversation(false, [agent({
      surfaces: { subagents: [{ id: "s1", label: "parser reviewer", state: "running", call_sequence: 12 }] },
    })]);
    await mount();
    expect(railHost().querySelector('[data-sequence="12"]')).toBeNull();
    const scrollTo = railBody().scrollTo;
    scrollTo.mockClear();

    await pressSubagentCall();
    await flush();

    expect(notifyError).not.toHaveBeenCalled();
    expect(railHost().querySelector('.thread-items [data-sequence="12"]')).not.toBeNull();
    expect(drawnSequences().at(-1)).toBe(HELD);
    expect(scrollTo).toHaveBeenCalled();
  });

  it("maps every message of the reader's in the tick column, and a tick above the slice draws down to it", async () => {
    heldConversation();
    await mount();
    const ticks = railHost().querySelector(".thread-user-nav-source").content.children;
    expect(ticks).toHaveLength(HELD / 10);

    // The first tick is the reader's first message, far above the slice.
    const list = railHost().querySelector(".thread-user-nav-list");
    list.dataset.windowStart = "";
    railHost().querySelector(".thread-user-nav-list").replaceChildren(ticks[0].cloneNode(true));
    list.querySelector(".thread-user-tick").click();
    await flush();

    expect(drawnSequences()[0]).toBe(1);
  });

  it("rules the unread line in, however far above the slice it falls", async () => {
    heldConversation(false, [agent({ unread_count: 450, read_through_sequence: 50 })]);
    await mount();

    // The line stands above the first agent message past the cursor, which is
    // hundreds of entries above where the slice would otherwise stop.
    const line = railHost().querySelector(".thread-unread-line");
    expect(line).not.toBeNull();
    expect(Number(line.closest("[data-key]").nextElementSibling.dataset.sequence)).toBe(52);
    expect(drawnSequences()[0]).toBeLessThanOrEqual(52);
  });

  it("reports read from the top of what it drew, not the top of what it holds", async () => {
    heldConversation(false, [agent({ unread_count: 1, unread_reason: "agent_message", read_through_sequence: HELD - 1 })]);
    await mount();

    await vi.waitFor(() => expect(markSeen).toHaveBeenCalled(), { timeout: 6000 });
    const [[, , floor]] = markSeen.mock.calls;
    expect(floor).toBe(drawnSequences()[0]);
  });
});

// A subagent's calls fold under the call that spawned it wherever they land,
// so one run's span can reach across another's. Which run a call is in is what
// the held items say owns it, never which drawn run's numbers cover it (#158).
describe("a deep link to a call another run reaches across", () => {
  const said = (sequence) => ({ type: "message", data: { sequence, id: `m-${sequence}`, role: "agent", body: `said ${sequence}` } });
  const call = (sequence, parent_sequence) => ({ type: "event", data: { sequence, parent_sequence, event: "tool_use", summary: `call ${sequence}` } });
  const saidFrom = (from, through) => Array.from({ length: through - from + 1 }, (_, index) => said(from + index));
  const pointingAt = (callSequence, items) => {
    const last = items[items.length - 1].data.sequence;
    payload = branchRow({
      agents: [agent({ surfaces: { subagents: [{ id: "s1", label: "child call", state: "running", call_sequence: callSequence }] } })],
      run: { run_id: "run-3", thread: { sessions: [], items, has_more: false, thread_total: items.length, thread_last_sequence: last } },
    });
  };
  const pressSurface = async () => {
    await pressSubagentCall();
    await flush();
  };

  // Astra's reproduction from the #158 review: the slice draws run 90, whose
  // span reaches 110, and hides run 1, which owns 100.
  it("draws down to the hidden run that owns a call, past a drawn run whose span covers it", async () => {
    pointingAt(100, [call(1), ...saidFrom(2, 89), call(90), ...saidFrom(91, 99), call(100, 1), ...saidFrom(101, 109), call(110, 90), ...saidFrom(111, 150)]);
    await mount();
    expect(railHost().querySelector('.thread-items > [data-key="90"]')).not.toBeNull();
    expect(railHost().querySelector('.thread-items > [data-key="1"]')).toBeNull();

    await pressSurface();

    expect(notifyError).not.toHaveBeenCalled();
    expect(railHost().querySelector('.thread-items > [data-key="1"] > .thread-activity-group-list [data-sequence="100"]')).not.toBeNull();
  });

  it("opens the group around a status line to reach it, and one line stands for all of it", async () => {
    const done = { type: "event", data: { sequence: 3, event: "done", summary: "Reported done" } };
    const notice = { type: "message", data: { sequence: 4, id: "m-4", role: "user", from_build: true, body: "Approved review #459 is waiting to be merged." } };
    pointingAt(3, [said(1), call(2), done, notice, call(5), said(6)]);
    await mount();
    expect([...railHost().querySelectorAll(".thread-items > [data-key]:not([data-key^='date'])")].map((row) => row.dataset.key))
      .toEqual(["1", "2", "6"]);

    await pressSurface();

    expect(notifyError).not.toHaveBeenCalled();
    expect(railHost().querySelector('.thread-items > [data-key="2"] > .thread-activity-group-list [data-sequence="3"]')).not.toBeNull();
  });

  it("opens the run that owns a call, not an older drawn run whose span covers it", async () => {
    pointingAt(110, [call(1), said(2), call(90), said(91), call(110, 90), said(111), call(120, 1), said(121)]);
    await mount();

    await pressSurface();

    expect(notifyError).not.toHaveBeenCalled();
    expect(railHost().querySelector('.thread-items > [data-key="90"] > .thread-activity-group-list [data-sequence="110"]')).not.toBeNull();
    expect(railHost().querySelector('.thread-items > [data-key="1"] .thread-activity-group-toggle').getAttribute("aria-expanded")).toBe("false");
  });

  it("opens no run for a call the window never held, whatever drawn run's span covers it", async () => {
    pointingAt(95, [call(1), said(2), call(90), said(91), call(110, 90), said(111)]);
    await mount();

    await pressSurface();

    expect(railHost().querySelector('.thread-items > [data-key="90"] .thread-activity-group-toggle').getAttribute("aria-expanded")).toBe("false");
    expect(notifyError).toHaveBeenCalledWith("That call is not in the loaded conversation", expect.any(String));
  });
});

describe("a deep link past everything the cache holds", () => {
  const said = (sequence) => ({ type: "message", data: { sequence, id: `m-${sequence}`, role: "agent", body: `said ${sequence}` } });

  it("draws nothing more for a call the cache never held, and says so", async () => {
    payload = branchRow({
      agents: [agent({ surfaces: { subagents: [{ id: "s1", label: "parser reviewer", state: "running", call_sequence: 12 }] } })],
      run: {
        run_id: "run-3",
        thread: {
          sessions: [],
          items: Array.from({ length: 300 }, (_, index) => said(index + 101)),
          has_more: true,
          thread_total: 400,
          thread_last_sequence: 400,
        },
      },
    });
    await mount();
    const drawn = railHost().querySelectorAll(".thread-items > [data-sequence]").length;

    await pressSubagentCall();
    await flush();

    expect(railHost().querySelectorAll(".thread-items > [data-sequence]")).toHaveLength(drawn);
    expect(notifyError).toHaveBeenCalledWith("That call is not in the loaded conversation", expect.any(String));
  });

  // Astra's reproduction from the #158 review: the call a subagent's row points
  // at is folded under the call that spawned it, and that call's run sits above
  // the slice. The slice reaches the run, which is the entry that draws it.
  it("reaches a call folded under a run above the slice, and opens the run on it", async () => {
    const items = [
      { type: "event", data: { sequence: 1, event: "tool_use", summary: "Task(parent)" } },
      { type: "event", data: { sequence: 2, parent_sequence: 1, event: "tool_use", summary: "Read child.js" } },
      ...Array.from({ length: 100 }, (_, index) => said(index + 3)),
    ];
    payload = branchRow({
      agents: [agent({ surfaces: { subagents: [{ id: "s1", label: "child call", state: "running", call_sequence: 2 }] } })],
      run: { run_id: "run-3", thread: { sessions: [], items, has_more: false, thread_total: 102, thread_last_sequence: 102 } },
    });
    await mount();
    expect(railHost().querySelector('.thread-items [data-sequence="1"]')).toBeNull();

    await pressSubagentCall();
    await flush();

    expect(notifyError).not.toHaveBeenCalled();
    expect(railHost().querySelector('.thread-items [data-sequence="2"]')).not.toBeNull();
  });
});

// Astra's round-three reproduction: the actual provisional cache write must
// append to the 120 rows the reader revealed, preserving their first element.
describe("review158 provisional append", () => {
  it("keeps the expanded slice while a just-sent message awaits its sequence", async () => {
    const items = Array.from({ length: 500 }, (_, i) => ({
      type: "message", data: { sequence: i + 1, id: `provisional-review-${i + 1}`, role: "agent", body: `said ${i + 1}` },
    }));
    payload = branchRow({ run: { run_id: "run-3", thread: { sessions: [], items, has_more: false, thread_total: 500, thread_last_sequence: 500 } } });
    await mount();
    railHost().querySelector(".thread-earlier").click();
    await flush();
    const rows = () => [...railHost().querySelectorAll(".thread-items > .thread-message")];
    const before = rows();
    const first = before[0].dataset.sequence;
    expect(before).toHaveLength(120);
    expect(first).toBe("381");
    const { writeProvisionalMessage } = await import("../src/core/conversationCache.js");
    await writeProvisionalMessage({ deviceId: "dev-1", entityId: "run-3", kind: "thread", sub: "ag-1" }, "review-pending-send", { body: "pending send" });
    await flush();
    expect(rows().some((row) => row.textContent.includes("pending send"))).toBe(true);
    expect(rows()[0].dataset.sequence).toBe(first);
    expect(rows()).toHaveLength(before.length + 1);
    expect(rows()[0]).toBe(before[0]);
  });
});

// The additional ownership cases from Astra's third-round review harness.
describe("review158 independent ownership cases", () => {
  const msg = (sequence) => ({ type: "message", data: { sequence, id: `nested-${sequence}`, role: "agent", body: `said ${sequence}` } });
  const call = (sequence, parent_sequence) => ({ type: "event", data: { sequence, parent_sequence, event: "tool_use", summary: `call ${sequence}` } });
  const range = (from, through) => Array.from({ length: through - from + 1 }, (_, i) => msg(from + i));
  const pointing = (target, items, digests = []) => {
    payload = branchRow({
      agents: [agent({ surfaces: { subagents: [{ id: "s1", label: "nested call", state: "running", call_sequence: target }] } })],
      run: { run_id: "run-3", thread: { sessions: [], items, has_more: false, activity_digests: digests, thread_total: items.length, thread_last_sequence: items.at(-1).data.sequence } },
    });
  };
  const press = async () => {
    await pressSubagentCall();
    await flush();
  };

  it("resolves a hidden nested owner whose top-level call is not first in its run", async () => {
    pointing(120, [call(1), call(2), ...range(3, 89), call(90), ...range(91, 99), call(100, 2), ...range(101, 109), call(110, 90), ...range(111, 119), call(120, 100), ...range(121, 160)]);
    await mount();
    await press();
    // Reaching the owner reads the conversation's cache record: wait for the
    // opened run to hold the call, not a count of turns.
    await waitForRailPaint(() => expect(railHost().querySelector('[data-key="1"] > .thread-activity-group-list [data-sequence="120"]')).not.toBeNull());
    expect(notifyError).not.toHaveBeenCalled();
  });

  it("resolves a top-level call within a hidden multievent run", async () => {
    pointing(2, [call(1), call(2), ...range(3, 130)]);
    await mount();
    await press();
    expect(notifyError).not.toHaveBeenCalled();
    expect(railHost().querySelector('[data-key="1"] > .thread-activity-group-list [data-sequence="2"]')).not.toBeNull();
  });

  it("reveals a hidden cut run then fetches its omitted prefix", async () => {
    pointing(12, [msg(1), call(50), ...range(51, 160)], [{ from_sequence: 10, through_sequence: 50, tool_calls: 41, rows: 41, last_tool_call: null }]);
    const previous = bridge.call.getMockImplementation();
    bridge.call.mockImplementation(async (method, params) => method === "thread.activity"
      ? { items: [call(12), call(50)], oldest_sequence: 12, has_more: false } : previous(method, params));
    await mount();
    await press();
    // Opening this run reads another cache record after the bridge replies.
    // Wait for that observable result, rather than a fixed number of turns.
    await waitForRailPaint(() => expect(railHost().querySelector('[data-key="50"] > .thread-activity-group-list [data-sequence="12"]')).not.toBeNull());
    expect(notifyError).not.toHaveBeenCalled();
  });
});

// #200, Zech: "A chat notification should deeplink to and open the chat if
// necessary." The link names the agent; the shell stands the rail on it with
// `landOnLatest` (core/shell.js). A rail left collapsed comes up with the panel
// out on that agent, at the message the notification was about — the latest —
// on the unread line, just like a bubble press.
describe("a conversation opened by a notification's link", () => {
  const atWidth = (width) => Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
  const HEIGHT = 2400;
  let geometry;

  beforeEach(() => {
    atWidth(390); // unpinned: the strip alone until something opens the panel
    payload = branchRow({
      agents: [
        agent({ unread_count: 2, unread_reason: "agent_message", read_through_sequence: 11 }),
        agent({ id: "ag-2", ordinal: 2 }),
      ],
      run: { run_id: "run-3", thread: { sessions: [], items: [
        { type: "message", data: { sequence: 11, role: "agent", body: "the one you read" } },
        { type: "message", data: { sequence: 12, role: "agent", body: "the first you did not" } },
        { type: "message", data: { sequence: 13, role: "agent", body: "the latest, which the push was about" } },
      ] } },
    });
    const body = (element) => element.id === "rail-body";
    geometry = [
      vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function () {
        if (this.id === "rail-body") return { top: 0, bottom: 300 };
        const offset = this.matches(".thread-unread-line") ? 800 : 0;
        return { top: offset - (this.closest("#rail-body")?.scrollTop || 0), bottom: 0 };
      }),
      vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function () { return body(this) ? HEIGHT : 0; }),
      vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function () { return body(this) ? 300 : 0; }),
    ];
  });

  afterEach(() => {
    geometry.forEach((spy) => spy.mockRestore());
    atWidth(1024);
  });

  const scroller = () => railHost().querySelector("#rail-body");

  it("opens a collapsed rail on the agent it names, scrolled to the unread line", async () => {
    await mount();
    expect(panel()).toBeNull();
    rail.dispose();

    await mount({ openAgentId: "ag-1", landOnLatest: true });
    await vi.waitFor(() => {
      expect(panel()).toBeTruthy();
      expect(headWho()).toBe(TOPICS["ag-1"]);
      expect(panel().textContent).toContain("the latest, which the push was about");
      expect(railHost().querySelector(".thread-unread-line")).toBeTruthy();
    });
    expect(railHost().querySelector('[data-bubble="agent"][data-agent="ag-1"]').classList.contains("active")).toBe(true);
    expect(scroller().scrollTop).toBe(788);
  });

  it("moves off the agent the rail was open on", async () => {
    await mount({ openAgentId: "ag-2" });
    await waitForRailPaint(() => expect(headWho()).toBe(TOPICS["ag-2"]));
    rail.dispose();

    await mount({ openAgentId: "ag-1", landOnLatest: true });
    await waitForRailPaint(() => expect(panel().textContent).toContain("the latest, which the push was about"));
    expect(headWho()).toBe(TOPICS["ag-1"]);
    expect(scroller().scrollTop).toBe(788);
  });

  it("lands at the unread line on a workspace's rail, the project's agent beside it", async () => {
    payload = { kind: "workspace", workspace_id: "ws-one", entity_id: "run-3", project_id: "p1",
      agents: [agent({ unread_count: 2, unread_reason: "agent_message", read_through_sequence: 11 })],
      run: payload.run };
    await writeRailBoard({
      projects: [{ project_id: "p1", name: "build", entity_id: "run-project" }],
      workspaces: [{ id: "ws-one", project_id: "p1", name: "First workspace", entity_id: "run-3" }],
      items: [payload, { kind: "project", project_id: "p1", entity_id: "run-project",
        agents: [agent({ id: "ag-project", name: "Project agent", watched: true })] }],
    });
    await writeRailWorkItem(payload);
    rail = mountAgentRail(railHost(), railAddress({ kind: "workspace", workspaceId: "ws-one",
      projectAgent: { projectId: "p1", entityId: "run-project" }, openAgentId: "ag-1", landOnLatest: true }));
    await vi.waitFor(() => {
      expect(panel()?.textContent).toContain("the latest, which the push was about");
      expect(railHost().querySelector(".thread-unread-line")).toBeTruthy();
    });
    expect(scroller().scrollTop).toBe(788);
  });
});


describe("every chat opening lands before reporting read (#472)", () => {
  const scroller = () => railHost().querySelector("#rail-body");
  const transcript = () => ({ items: Array.from({ length: 5 }, (_, i) => ({
    type: "message", data: { sequence: 10 + i, role: "agent", body: `message ${10 + i}` },
  })), has_more: false });
  const unreadAgent = (over = {}) => agent({ read_through_sequence: 11, unread_count: 3, ...over });
  let geometry;
  let frames;
  let viewportHeight;
  beforeEach(() => {
    frames = [];
    viewportHeight = 300;
    vi.stubGlobal("requestAnimationFrame", (callback) => { frames.push(callback); return frames.length; });
    geometry = [
      vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function () { return this.id === "rail-body" ? 2020 : 0; }),
      vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function () { return this.id === "rail-body" ? viewportHeight : 0; }),
      vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function () {
        const body = this.closest("#rail-body");
        if (!body || this === body) return { top: 0, bottom: viewportHeight };
        const line = this.closest(".thread-unread-line");
        const sequence = Number(this.closest("[data-sequence]")?.dataset.sequence);
        const unreadSequence = Number(body.querySelector(".thread-unread-line")?.nextElementSibling?.dataset.sequence || Infinity);
        const offset = line ? (unreadSequence - 10) * 400 : (sequence - 10) * 400 + (sequence >= unreadSequence ? 20 : 0);
        return { top: offset - body.scrollTop, bottom: offset + (line ? 20 : 400) - body.scrollTop };
      }),
    ];
  });
  afterEach(() => {
    geometry.forEach((spy) => spy.mockRestore());
    vi.unstubAllGlobals();
  });

  const expectLandedAndReported = async () => {
    await vi.waitFor(() => expect(scroller()?.scrollTop).toBe(788));
    expect(markSeen).not.toHaveBeenCalled();
    while (frames.length) frames.shift()();
    await vi.waitFor(() => expect(markSeen).toHaveBeenCalled());
    expect(markSeen.mock.calls.at(-1)[3]).toBe(11);
    expect(markSeen.mock.calls.every((call) => call[3] <= 11)).toBe(true);
  };

  const messageRange = (from, through) => Array.from({ length: through - from + 1 }, (_, i) => ({
    type: "message", data: { sequence: from + i, role: "agent", body: `message ${from + i}` },
  }));
  const openingOlderPages = () => callsTo("thread.page").filter(({ params }) => params.before_sequence === 10);
  const useOpeningReadClock = () => {
    vi.useRealTimers();
    // Advance the read timeout without advancing interval-driven polling.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
  };
  const openUnknownCursorWithPage = async (page = { items: messageRange(5, 9), has_more: false }) => {
    viewportHeight = 500;
    geometry[0].mockImplementation(function () {
      return this.id === "rail-body" ? this.querySelectorAll(".thread-message").length * 400 : 0;
    });
    geometry[2].mockImplementation(function () {
      const body = this.closest("#rail-body");
      if (!body || this === body) return { top: 0, bottom: viewportHeight };
      const sequence = Number(this.closest("[data-sequence]")?.dataset.sequence);
      const floor = Number(body.querySelector(".thread-message")?.dataset.sequence);
      const offset = (sequence - floor) * 400;
      return { top: offset - body.scrollTop, bottom: offset + 400 - body.scrollTop };
    });
    payload = branchRow({ agents: [agent({ unread_count: 10 }), agent({ id: "ag-2", ordinal: 2 })] });
    await writeRailThread("run-3", "ag-2", { items: messageRange(30, 34), has_more: false });
    await writeRailThread("run-3", "ag-1", { items: messageRange(10, 14), has_more: true });
    const original = bridge.call;
    bridge.call = vi.fn(async (method, params) => {
      if (method !== "thread.page" || params.before_sequence !== 10) return original(method, params);
      calls.push({ method, params });
      return page;
    });
    await mount({ openAgentId: "ag-2" });
    while (frames.length) frames.shift()();
    markSeen.mockClear(); // #473 also reports the previously open, zero-unread chat.
    scroller().scrollTop = 1200;
    bubbles()[0].click();
    await vi.waitFor(() => expect(scroller().querySelector(".thread-message").dataset.sequence).toBe("10"));
    while (frames.length) frames.shift()();
    // #1211: a window that cannot reach the cursor opens at the end, unruled.
    expect(scroller().scrollTop).toBe(scroller().scrollHeight);
    expect(scroller().querySelector(".thread-unread-line")).toBeNull();
    expect(markSeen).not.toHaveBeenCalled();
    scroller().dispatchEvent(new Event("scroll"));
    await Promise.resolve();
    expect(openingOlderPages()).toHaveLength(0);
  };

  it("lands a reload/first paint after the cached transcript fills its empty frame, then reports", async () => {
    payload = branchRow({ agents: [unreadAgent()] });
    await mount();
    markSeen.mockClear();
    await writeRailThread("run-3", "ag-1", transcript());
    await expectLandedAndReported();
  });

  it("lands chat switches from the previous bottom or history, then reports", async () => {
    payload = branchRow({ agents: [unreadAgent(), unreadAgent({ id: "ag-2", ordinal: 2 })] });
    await writeRailThread("run-3", "ag-1", transcript());
    await writeRailThread("run-3", "ag-2", transcript());
    await mount();
    for (const [index, previousTop] of [[1, 1720], [0, 100]]) {
      scroller().scrollTop = previousTop;
      markSeen.mockClear();
      bubbles()[index].click();
      await expectLandedAndReported();
    }
  });

  it("lands a workspace switch after its transcript arrives, then reports", async () => {
    await mount();
    rail.dispose();
    payload = { kind: "workspace", workspace_id: "ws-next", entity_id: "run-next", project_id: "p1", agents: [unreadAgent({ id: "ag-next" })] };
    await writeRailBoard({ workspaces: [{ id: "ws-next", project_id: "p1", entity_id: "run-next" }], items: [payload] });
    await mount({ kind: "workspace", workspaceId: "ws-next", openAgentId: "ag-next" });
    markSeen.mockClear();
    await writeRailThread("run-next", "ag-next", transcript());
    await vi.waitFor(() => expect(scroller()?.textContent).toContain("message 14"));
    await vi.waitFor(() => expect(scroller()?.querySelector(".thread-unread-line")).toBeTruthy());
    await expectLandedAndReported();
  });

  it("lands a notification link on New, then reports", async () => {
    payload = branchRow({ agents: [unreadAgent()] });
    await writeRailThread("run-3", "ag-1", transcript());
    await mount({ openAgentId: "ag-1", landOnLatest: true });
    await expectLandedAndReported();
  });

  it("relands when the roster supplies the delayed cursor", async () => {
    payload = branchRow({ agents: [agent({ unread_count: 3 })] });
    await writeRailThread("run-3", "ag-1", transcript());
    await mount();
    expect(markSeen).not.toHaveBeenCalled();
    await pushRow(branchRow({ agents: [unreadAgent()] }));
    await expectLandedAndReported();
  });


  it("opens an unknown cursor at the end with no New line, even past the default slice (#1211)", async () => {
    payload = branchRow({ agents: [agent({ unread_count: 70 })] });
    const items = Array.from({ length: 70 }, (_, i) => ({
      type: "message", data: { sequence: 10 + i, role: "agent", body: `message ${10 + i}` },
    }));
    await writeRailThread("run-3", "ag-1", { items, has_more: false });
    await mount();
    while (frames.length) frames.shift()();
    expect(scroller().scrollTop).toBe(scroller().scrollHeight);
    expect(scroller().querySelector(".thread-unread-line")).toBeNull();
    expect(markSeen).not.toHaveBeenCalled();
  });

  it("releases the read wait after 5 seconds and reports only the unknown-cursor tail it showed", async () => {
    useOpeningReadClock();
    // Five 400 px messages in a 500 px viewport, scrolled as far as a browser
    // lets it: only 13 (in part) and 14 are on screen; 10–12 never were.
    viewportHeight = 500;
    geometry[0].mockImplementation(function () { return this.id === "rail-body" ? 2000 : 0; });
    geometry[2].mockImplementation(function () {
      const body = this.closest("#rail-body");
      if (!body || this === body) return { top: 0, bottom: viewportHeight };
      const scrolled = Math.min(body.scrollTop, 2000 - viewportHeight);
      const offset = (Number(this.closest("[data-sequence]")?.dataset.sequence) - 10) * 400;
      return { top: offset - scrolled, bottom: offset + 400 - scrolled };
    });
    payload = branchRow({ agents: [agent({ unread_count: 3 })] });
    await writeRailThread("run-3", "ag-1", transcript());
    await mount();
    while (frames.length) frames.shift()();
    expect(markSeen).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5000);
    expect(markSeen).toHaveBeenCalled();
    expect(scroller().scrollTop).toBe(scroller().scrollHeight);
    expect(scroller().querySelector(".thread-unread-line")).toBeNull();
    expect(markSeen.mock.calls.at(-1)[3]).toBe(14);
    // The cursor is unknown, so the report starts at the first row on screen and
    // the bridge decides whether 10–12 are still unread: nothing off screen is
    // reported read.
    expect(markSeen.mock.calls.every(([, , from]) => from >= 13)).toBe(true);
  });

  it("keeps an unknown cursor at the end with older history held back, asking for no opening page", async () => {
    useOpeningReadClock();
    await openUnknownCursorWithPage();
    await vi.advanceTimersByTimeAsync(5000);
    expect(markSeen).toHaveBeenCalled();
    expect(scroller().scrollTop).toBe(scroller().scrollHeight);
    expect(scroller().querySelector(".thread-message").dataset.sequence).toBe("10");
    expect(openingOlderPages()).toHaveLength(0);
  });

  it("keeps the reader's visible message when an older page they scrolled for arrives", async () => {
    let releasePage;
    const page = new Promise((resolve) => { releasePage = resolve; });
    await openUnknownCursorWithPage(page);
    scroller().dispatchEvent(new WheelEvent("wheel"));
    scroller().scrollTop = 0;
    scroller().dispatchEvent(new Event("scroll"));
    await vi.waitFor(() => expect(openingOlderPages()).toHaveLength(1));
    const heldOffset = scroller().querySelector('.thread-message[data-sequence="12"]').getBoundingClientRect().top;
    releasePage({ items: messageRange(5, 9), has_more: false });
    await vi.waitFor(() => expect(scroller().querySelector(".thread-message").dataset.sequence).toBe("5"));
    while (frames.length) frames.shift()();
    expect(scroller().querySelector('.thread-message[data-sequence="12"]').getBoundingClientRect().top).toBe(heldOffset);
    expect(scroller().querySelector(".thread-unread-line")).toBeNull();
    expect(openingOlderPages()).toHaveLength(1);
  });

  it("loads back from a partial unread window and moves the line to its actual first unread message", async () => {
    payload = branchRow({ agents: [agent({ read_through_sequence: 10, unread_count: 4 })] });
    const partial = { ...transcript(), items: transcript().items.slice(2), has_more: true };
    await writeRailThread("run-3", "ag-1", partial);
    const original = bridge.call;
    bridge.call = vi.fn(async (method, params) => {
      if (method !== "thread.page") return original(method, params);
      calls.push({ method, params });
      return { items: transcript().items.slice(0, 2), has_more: false };
    });
    await mount();
    await vi.waitFor(() => expect(callsTo("thread.page")).toHaveLength(1));
    await vi.waitFor(() => expect(scroller().querySelector(".thread-unread-line").nextElementSibling.dataset.sequence).toBe("11"));
    while (frames.length) frames.shift()();
    expect(scroller().scrollTop).toBe(388);
    expect(markSeen).toHaveBeenCalled();
  });

  it("preserves a reader's scroll when the divider arrives late", async () => {
    payload = branchRow({ agents: [agent({ unread_count: 3 })] });
    await writeRailThread("run-3", "ag-1", transcript());
    await mount();
    scroller().dispatchEvent(new WheelEvent("wheel"));
    scroller().scrollTop = 100;
    scroller().dispatchEvent(new Event("scroll"));
    await pushRow(branchRow({ agents: [unreadAgent()] }));
    expect(scroller().scrollTop).toBe(100);
    expect(scroller().querySelector(".thread-unread-line")).toBeTruthy();
  });

  it("opens again on New when returning from the background", async () => {
    payload = branchRow({ agents: [unreadAgent()] });
    await writeRailThread("run-3", "ag-1", transcript());
    await mount();
    scroller().scrollTop = 100;
    const hidden = vi.spyOn(document, "hidden", "get");
    hidden.mockReturnValue(true);
    document.dispatchEvent(new Event("visibilitychange"));
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event("visibilitychange"));
    markSeen.mockClear();
    await expectLandedAndReported();
    hidden.mockRestore();
  });
});

it("re-reports the now-safe tail after returning from overview to the same conversation", async () => {
  const attention = Array.from({ length: 120 }, (_, index) => index + 1);
  const items = attention.map((sequence) => ({ type: "message", data: {
    sequence, id: `hidden-probe-${sequence}`, role: "agent", body: `message ${sequence}`,
  } }));
  payload = branchRow({
    // Match #473: transcript is ahead of a cached zero-unread roster.
    agents: [agent({ unread_count: 0, unread_reason: null, read_through_sequence: 0 })],
    run: { run_id: "run-3", thread: { sessions: [], items, has_more: false, thread_total: 120, thread_last_sequence: 120 } },
  });
  let cursor = 0;
  const reports = [];
  markSeen.mockImplementation(async (_entityId, _agentId, floor, read) => {
    const hiddenBelow = attention.some((sequence) => sequence > cursor && sequence < floor);
    if (!hiddenBelow) cursor = Math.max(cursor, Math.min(read, 120));
    reports.push({ read, floor, hiddenBelow, cursor });
    return true;
  });
  let viewportThrough = Infinity;
  const geometry = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function () {
    const sequence = Number(this.getAttribute("data-sequence"));
    const bottom = sequence > viewportThrough ? 200 : 0;
    return { top: bottom, bottom, left: 0, right: 0, height: 0, width: 0 };
  });
  const sequences = () => [...railHost().querySelectorAll(".thread-items > [data-sequence]")]
    .map((row) => Number(row.dataset.sequence));
  try {
    await mount();
    expect(sequences()[0]).toBe(61);
    await vi.waitFor(() => expect(reports).toEqual([{ read: 120, floor: 61, hiddenBelow: true, cursor: 0 }]), { timeout: 6000 });
    viewportThrough = 60;
    railHost().querySelector(".thread-earlier").click();
    await flush();
    expect(sequences()[0]).toBe(1);
    expect(cursor).toBe(60);
    expect(reports[1]).toEqual({ read: 60, floor: 1, hiddenBelow: false, cursor: 60 });
    await pushRow({ ...payload, agents: [agent({ unread_count: 60, unread_reason: "agent_message", read_through_sequence: 60 })] });
    railHost().querySelector('[data-bubble="overview"]').click();
    await flush();
    expect(railHost().querySelector(".thread-items")).toBeNull();
    viewportThrough = Infinity;
    railHost().querySelector('[data-bubble="agent"][data-agent="ag-1"]').click();
    await flush();
    expect(sequences()[0]).toBe(61);
    expect(sequences().at(-1)).toBe(120);
    window.dispatchEvent(new Event("focus"));
    await flush();
    await vi.waitFor(() => {
      expect(reports).toHaveLength(3);
      expect(cursor).toBe(120);
    }, { timeout: 6000 });
  } finally {
    geometry.mockRestore();
  }
});

describe("cached project worker rail", () => {
  const owner = "run-project";
  const pin = () => agent({ id: "project-pin", conversation_id: "pin-chat", project_role: "coordinator", name: "Coordinator" });
  const worker = (id = "project-worker") => agent({ id, conversation_id: `${id}-chat`, project_role: "worker", name: "Source worker", ordinal: 2 });
  const workerBubble = () => railHost().querySelector('[data-agent="project-worker"][data-bubble="agent"]');
  const workspaceBubble = () => railHost().querySelector('[data-agent="workspace-agent"]');
  const projectBubble = () => railHost().querySelector('[data-bubble="project"]');
  const writeRoster = async (agents = [worker(), pin()]) => {
    await writeCached({ deviceId: "dev-1", entityId: owner, kind: "project-agents" }, { entity_id: owner, pinned_agent_id: "project-pin", agents });
    await flush();
  };
  const mountWorkers = async () => {
    payload = { kind: "project", entity_id: owner, project_id: "p1", agents: [pin()] };
    await writeCached({ deviceId: "dev-1", entityId: "", kind: "project-agents-support" }, { projectWorkers: true });
    await writeRoster();
    await mount({ kind: "project", entityId: owner, openAgentId: "project-worker" },
      () => waitForRailPaint(() => expect(workerBubble()).toBeTruthy()));
  };

  it("paints cached workers before any worker-capable greeting and keeps legacy summaries separate", async () => {
    await mountWorkers();
    expect(workerBubble()).toBeTruthy();
    expect(bubbleTooltip(workerBubble()).name).toBe("Source worker");
    expect(railHost().querySelector(".rail-strip").children[1].getAttribute("role") === "separator").toBe(true);
    expect(railHost().querySelector('[data-bubble="add"]')).toBeTruthy();
    await pushRow({ ...payload, agents: [pin()] });
    expect(workerBubble()).toBeTruthy();
    await writeCached({ deviceId: "dev-1", entityId: "", kind: "project-agents-support" }, { projectWorkers: false });
    await waitForRailPaint(() => expect(workerBubble()).toBeNull());
    expect(railHost().querySelector('[data-bubble="add"]')).toBeNull();
  });

  it("sends on the exact worker conversation and preserves sibling drafts when it leaves", async () => {
    await mountWorkers();
    await waitForRailPaint(() => expect(panel()?.querySelector("#railinput")).toBeTruthy());
    typeMessage("edit original source");
    panel().querySelector("#railsend").click();
    await waitForCall("thread.post");
    expect(callsTo("thread.post")).toHaveLength(1);
    expect(callsTo("thread.post")[0].params).toMatchObject({ entity_id: owner, agent_id: "project-worker", conversation_id: "project-worker-chat" });
    railHost().querySelector('[data-agent="project-pin"][data-bubble="agent"]').click();
    await flush();
    const draft = panel().querySelector("#railinput");
    draft.value = "coordinator draft";
    draft.dispatchEvent(new Event("input", { bubbles: true }));
    workerBubble().click();
    await flush();
    await writeRoster([pin()]);
    await waitForRailPaint(() => {
      expect(workerBubble()).toBeNull();
      expect(panel()?.querySelector("#railinput")?.value).toBe("coordinator draft");
    });
  });

  it("a delayed cached roster read cannot repaint workers after a support downgrade", async () => {
    await mountWorkers();
    const cache = await import("../src/core/localCache.js");
    const readMany = cache.readCachedMany;
    let release;
    const spy = vi.spyOn(cache, "readCachedMany").mockImplementation(async (addresses) => {
      const records = await readMany(addresses);
      if (!release && addresses[0]?.kind === "project-agents-support") {
        await new Promise((resolve) => { release = resolve; });
      }
      return records;
    });
    try {
      await writeRoster();
      await vi.waitFor(() => expect(release).toBeTypeOf("function"));
      await writeCached({ deviceId: "dev-1", entityId: "", kind: "project-agents-support" }, { projectWorkers: false });
      await vi.waitFor(() => expect(workerBubble()).toBeNull());
      release();
      await flush();
      expect(workerBubble()).toBeNull();
    } finally { release?.(); spy.mockRestore(); }
  });

  it("names the project pin exactly Project agent", async () => {
    await mountWorkers();
    expect(bubbleTooltip(railHost().querySelector('[data-agent="project-pin"]')).purpose).toBe("Project agent");
  });

  it("keeps Project agent as the unnamed pin's header and tooltip identity", async () => {
    await mountWorkers();
    await writeRoster([worker(), { ...pin(), name: null }]);
    const pinBubble = railHost().querySelector('[data-agent="project-pin"]');
    await vi.waitFor(() => expect(bubbleTooltip(pinBubble).name).toBe("Project agent"));
    pinBubble.click();
    await waitForRailPaint(() => expect(panel().querySelector(".rail-who-name").textContent).toBe("Project agent"));
  });

  it("adds the cached old-bridge notice without replacing the pin conversation", async () => {
    await mountWorkers();
    railHost().querySelector('[data-agent="project-pin"]').click();
    await flush();
    const input = panel().querySelector("#railinput");
    const thread = panel().querySelector(".thread-items");
    input.value = "keep this draft";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.focus();
    const notice = () => panel().querySelector(".rail-project-agents-update");
    expect(notice()).toBeNull();
    await writeCached({ deviceId: "dev-1", entityId: "", kind: "project-agents-support" }, { projectWorkers: false });
    await vi.waitFor(() => expect(notice()?.textContent).toBe("Update this device to use project agents."));
    expect(panel().querySelector("#railinput")).toBe(input);
    expect(panel().querySelector(".thread-items")).toBe(thread);
    expect(input.value).toBe("keep this draft");
    expect(document.activeElement).toBe(input);
    await writeCached({ deviceId: "dev-1", entityId: "", kind: "project-agents-support" }, { projectWorkers: true });
    await vi.waitFor(() => expect(notice()).toBeNull());
    expect(panel().querySelector("#railinput")).toBe(input);
    expect(panel().querySelector(".thread-items")).toBe(thread);
    expect(document.activeElement).toBe(input);
  });

  it("does not call an unknown cached bridge outdated", async () => {
    payload = { kind: "project", entity_id: owner, project_id: "p1", agents: [pin()] };
    await mount({ kind: "project", entityId: owner, openAgentId: "project-pin" },
      () => waitForRailPaint(() => expect(panel()?.querySelector("#railinput")).toBeTruthy()));
    expect(panel().querySelector(".rail-project-agents-update")).toBeNull();
  });

  it("does not show a project agents update notice on a workspace host", async () => {
    await writeCached({ deviceId: "dev-1", entityId: "", kind: "project-agents-support" }, { projectWorkers: false });
    payload = { kind: "workspace", entity_id: "workspace-owner", project_id: "p1", agents: [agent({ id: "workspace-agent" })] };
    await writeRailBoard({ items: [payload, { kind: "project", entity_id: owner, project_id: "p1", agents: [pin()] }],
      projects: [{ project_id: "p1", name: "Project", entity_id: owner }],
      workspaces: [{ workspace_id: "ws", project_id: "p1", entity_id: "workspace-owner", name: "Child" }] });
    await mount({ kind: "workspace", workspaceId: "ws", openAgentId: "workspace-agent", projectAgent: { projectId: "p1", entityId: owner, name: "Project" } },
      () => waitForRailPaint(() => expect(bubbleTooltip(projectBubble()).name).toBe("Coordinator")));
    projectBubble().click();
    await waitForRailPaint(() => expect(panel()?.querySelector(".chat-head-scope")?.dataset.scope).toBe("project"));
    await waitForRailPaint(() => expect(panel()?.querySelector("#railinput")).toBeTruthy());
    expect(panel().querySelector(".rail-project-agents-update")).toBeNull();
  });

  it("remembers the project conversation owner after a rename on the project page", async () => {
    const projectsAddress = { deviceId: "dev-1", entityId: "", kind: "projects" };
    const project = { project_id: "p1", name: "Build", entity_id: owner };
    payload = { kind: "project", entity_id: owner, project_id: "p1", pinned_agent_id: "project-pin", agents: [pin()] };
    await writeRailBoard({
      items: [payload, { kind: "workspace", entity_id: "workspace-owner", project_id: "p1", workspace_id: "ws",
        agents: [agent({ id: "workspace-agent", topic: "Workspace work" })] }],
      projects: [project],
      workspaces: [{ workspace_id: "ws", project_id: "p1", entity_id: "workspace-owner", name: "Child" }],
    });
    const projectPage = { kind: "project", entityId: owner, openAgentId: "project-pin" };
    const workspacePage = railAddress({
      kind: "workspace", workspaceId: "ws", openAgentId: "project-pin", projectAgent: { projectId: "p1" },
    });
    const projectLink = () => panel()?.querySelector(".chat-head-project");
    await mount({ ...projectPage, projectName: project.name, hosted: true }, () => waitForRailPaint(() => {
      expect(railHost().querySelector('[data-agent="project-pin"]')).toBeTruthy();
      expect(projectLink()?.textContent).toBe("Build");
    }));

    expect(rail.retarget(workspacePage)).toBe(true);
    await waitForRailPaint(() => expect(workspaceBubble()).toBeTruthy());
    expect(rail.retarget(railAddress(projectPage))).toBe(true);
    await writeCached(projectsAddress, [{ ...project, name: "Renamed Build" }]);
    await waitForRailPaint(() => expect(projectLink()?.textContent).toBe("Renamed Build"));

    // Clear the list so the next swap must use the remembered owner.
    await writeCached(projectsAddress, []);
    expect(rail.retarget(workspacePage)).toBe(true);
    await waitForRailPaint(() => expect(workspaceBubble()).toBeTruthy());
    workspaceBubble().click();
    await waitForRailPaint(() => expect(headWho()).toBe("Workspace work"));
    expect(projectBubble()?.dataset.agent).toBe(owner);

    projectBubble().click();
    await waitForRailPaint(() => expect(panel()?.querySelector(".chat-head-scope")?.dataset.scope).toBe("project"));
    expect(projectLink()?.textContent).toBe("Renamed Build");
    expect(callsTo("project.ensure_conversation")).toEqual([]);
  });

  it("uses project-agent update copy when a cached chooser reaches an older bridge", async () => {
    await mountWorkers();
    (await waitForAddBubble()).click();
    await painted((root) => root.querySelector(".rail-newagent"), railHost());
    typeMessage("work in the original source");
    panel().querySelector("#railsend").click();
    await vi.waitFor(() => expect(notifyError).toHaveBeenCalledWith("Could not start the agent", "Update this device to use project agents."));
    expect(callsTo("agent.add")).toEqual([]);
    expect(callsTo("thread.post")).toEqual([]);
  });

  it.each([true, false])("explains shared source writes when adding a worker (workers present: %s)", async (workersPresent) => {
    await mountWorkers();
    if (!workersPresent) await writeRoster([pin()]);
    (await waitForAddBubble()).click();
    await painted((root) => root.querySelector(".rail-newagent"), railHost());
    expect(panel().querySelector(".rail-worker-notice")?.textContent).toBe("Works in the original project sources. Files, Git index and current branch are shared with you and other project workers.");
    expect(railHost().querySelector('[data-bubble="add"]').getAttribute("aria-label")).toBe("Add agent");
  });

  it("explains shared source writes when the roster lands after a new agent link's form", async () => {
    payload = { kind: "project", entity_id: owner, project_id: "p1", agents: [] };
    await writeCached({ deviceId: "dev-1", entityId: "", kind: "project-agents-support" }, { projectWorkers: true });
    await mount({ kind: "project", entityId: owner, addingAgent: true },
      () => waitForRailPaint(() => expect(panel()?.querySelector(".rail-newagent")).toBeTruthy()));
    expect(panel().querySelector(".rail-worker-notice")).toBeNull();
    const name = panel().querySelector("[data-new-agent-name]");
    name.value = "Docs";
    name.dispatchEvent(new Event("input", { bubbles: true }));
    await writeRoster();
    await vi.waitFor(() => expect(panel().querySelector(".rail-worker-notice")?.textContent).toContain("Works in the original project sources."));
    expect(panel().querySelector("[data-new-agent-name]").value).toBe("Docs");
  });

  it("keeps project workers out of a named workspace including worker deep links", async () => {
    await mountWorkers();
    rail.dispose();
    payload = { kind: "workspace", entity_id: "workspace-owner", project_id: "p1", agents: [agent({ id: "workspace-agent" })] };
    await writeRailBoard({ items: [payload, { kind: "project", entity_id: owner, project_id: "p1", agents: [pin()] }],
      projects: [{ project_id: "p1", name: "Project", entity_id: owner }],
      workspaces: [{ workspace_id: "ws", project_id: "p1", entity_id: "workspace-owner", name: "Child" }] });
    await mount({ kind: "workspace", workspaceId: "ws", openAgentId: "project-worker", projectAgent: { projectId: "p1", entityId: owner, name: "Project" } },
      () => waitForRailPaint(() => {
        expect(workspaceBubble()).toBeTruthy();
        expect(bubbleTooltip(projectBubble()).name).toBe("Coordinator");
      }));
    expect(workerBubble()).toBeNull();
  });
});

describe("a link to an agent the cached roster does not hold yet", () => {
  const NEW_AGENT = "ag-new";
  const newAgent = (over = {}) => agent({ id: NEW_AGENT, conversation_id: "new-chat", name: "New agent", ordinal: 2, watched: true, ...over });
  const openBubble = () => railHost().querySelector(".rail-strip > .active")?.dataset.agent ?? null;

  const projectPin = () => agent({ id: "project-pin", conversation_id: "pin-chat", project_role: "coordinator", name: "Coordinator" });
  const projectSide = {
    fallback: "project-pin",
    entityId: "run-project",
    fallbackAgent: () => projectPin(),
    inHand: () => ({ kind: "project", entity_id: "run-project", project_id: "p1", pinned_agent_id: "project-pin", agents: [projectPin()] }),
    async roster(agents = []) {
      await writeCached({ deviceId: "dev-1", entityId: "run-project", kind: "project-agents" },
        { entity_id: "run-project", pinned_agent_id: "project-pin", agents: [projectPin(), ...agents] });
      await flush();
    },
    async mount(context) {
      payload = { kind: "project", entity_id: "run-project", project_id: "p1", agents: [projectPin()] };
      await writeCached({ deviceId: "dev-1", entityId: "", kind: "project-agents-support" }, { projectWorkers: true });
      await this.roster();
      await mount({ kind: "project", entityId: "run-project", openAgentId: NEW_AGENT, ...context });
    },
  };

  const watchedAgent = () => agent({ id: "ag-watched", conversation_id: "watched-chat", name: "Watched agent", watched: true });
  const workspaceRow = (agents) => ({ kind: "workspace", entity_id: "workspace-owner", project_id: "p1", agents: [watchedAgent(), ...agents] });
  const workspaceSide = {
    fallback: "ag-watched",
    entityId: "workspace-owner",
    fallbackAgent: () => watchedAgent(),
    inHand: () => workspaceRow([]),
    roster: (agents = []) => pushRow(workspaceRow(agents)),
    async mount(context) {
      payload = workspaceRow([]);
      await writeRailBoard({ items: [payload], projects: [{ project_id: "p1", name: "Project" }],
        workspaces: [{ workspace_id: "ws", project_id: "p1", entity_id: "workspace-owner", name: "Child" }] });
      await mount({ kind: "workspace", workspaceId: "ws", openAgentId: NEW_AGENT, ...context });
    },
  };

  describe.each([["pinned project", projectSide], ["watched workspace", workspaceSide]])("%s", (_name, side) => {
    it("selects the linked agent when a delayed roster names it", async () => {
      const selection = createAgentSelection();
      await side.mount({ selection });
      await side.roster([newAgent({ project_role: "worker" })]);
      await vi.waitFor(() => expect(railHost().querySelector(`[data-agent="${NEW_AGENT}"]`)).toBeTruthy());
      expect({ selected: selection.get(), bubble: openBubble() }).toEqual({ selected: NEW_AGENT, bubble: NEW_AGENT });
    });

    /** Mount on the link, recording the place the rail last wrote to the URL. */
    const follow = async (context = {}) => {
      const selection = createAgentSelection();
      const place = { agent: NEW_AGENT };
      const route = { name: "project", deviceId: "dev-1", projectId: "p1" };
      await side.mount({ selection, place: () => ({ ...route, ...place }),
        replacePlace: (next) => { Object.assign(place, next); }, ...context });
      return { open: () => ({ selected: selection.get(), bubble: openBubble(), url: place.agent }) };
    };
    const at = (id) => ({ selected: id, bubble: id, url: id });
    const arrive = async () => {
      await side.roster([newAgent({ project_role: "worker" })]);
      await vi.waitFor(() => expect(railHost().querySelector(`[data-agent="${NEW_AGENT}"]`)).toBeTruthy());
    };
    const sendAttempt = () => {
      const input = panel()?.querySelector("#railinput");
      if (input) typeMessage("for the new agent", input);
      panel()?.querySelector("#railsend")?.click();
    };

    it("keeps the link when it mounts with a roster in hand that lacks the agent", async () => {
      const link = await follow({ payload: side.inHand() });
      expect(link.open().selected).toBe(NEW_AGENT);
      await arrive();
      expect(link.open()).toEqual(at(NEW_AGENT));
    });

    it("sends nothing to the fallback while the agent is missing, and keeps its draft", async () => {
      const first = await follow();
      railHost().querySelector(`[data-agent="${side.fallback}"]`).click();
      await flush();
      const input = panel().querySelector("#railinput");
      input.value = "half a thought";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await flush();
      expect(first.open()).toEqual(at(side.fallback));
      rail.dispose();

      await follow({ panelOpen: true });
      sendAttempt();
      await flush();
      expect(callsTo("thread.post")).toEqual([]);

      await arrive();
      // What the attempt wrote is the new agent's, and the fallback's draft is its own.
      await vi.waitFor(() => expect(panel().querySelector("#railinput").value).toBe("for the new agent"));
      railHost().querySelector(`[data-agent="${side.fallback}"]`).click();
      await vi.waitFor(() => expect(panel().querySelector("#railinput").value).toBe("half a thought"));
      expect(callsTo("thread.post")).toEqual([]);
    });

    it("keeps what was written for the missing agent, for that agent alone", async () => {
      await follow({ panelOpen: true });
      expectHeldComposer();
      const input = panel().querySelector("#railinput");
      input.value = "written while waiting";
      input.dispatchEvent(new Event("input", { bubbles: true }));

      railHost().querySelector(`[data-agent="${side.fallback}"]`).click();
      await vi.waitFor(() => expect(panel().querySelector("#railsend").title).toBe("Send message"));
      expect(panel().querySelector("#railinput").value).toBe("");

      await arrive();
      railHost().querySelector(`[data-agent="${NEW_AGENT}"]`).click();
      await vi.waitFor(() => expect(panel().querySelector("#railinput").value).toBe("written while waiting"));
      expect(callsTo("thread.post")).toEqual([]);
      expect(callsTo("agent.add")).toEqual([]);
    });

    it("keeps the agent the reader picked before the roster arrived", async () => {
      const link = await follow();
      railHost().querySelector(`[data-agent="${side.fallback}"]`).click();
      await flush();
      await arrive();
      expect(link.open()).toEqual(at(side.fallback));
    });

    it("asks for the roster once, however many reads lack the agent", async () => {
      await follow();
      const asked = refreshFeed.mock.calls.length;
      await side.roster();
      await side.roster();
      expect(asked).toBe(1);
      expect(refreshFeed).toHaveBeenCalledTimes(1);
    });

    it("gives a stale link up for the fallback when the wait runs out", async () => {
      const timers = vi.spyOn(globalThis, "setTimeout");
      try {
        const link = await follow();
        const waits = timers.mock.calls.filter(([, delay]) => delay === AWAITED_AGENT_MS);
        expect(waits).toHaveLength(1);
        expect(link.open().selected).toBe(NEW_AGENT);
        waits[0][0]();
        await flush();
        expect(link.open()).toMatchObject({ selected: side.fallback, bubble: side.fallback });
      } finally { timers.mockRestore(); }
    });

    it("leaves a panel the reader closed closed when the agent arrives", async () => {
      const link = await follow({ panelOpen: true });
      rail.collapse();
      await flush();
      expect(panel().getAttribute("aria-hidden")).toBe("true");
      await arrive();
      expect(panel().getAttribute("aria-hidden")).toBe("true");
      expect(link.open().selected).toBe(NEW_AGENT);
    });

    describe("while the agent's saved draft is still being read", () => {
      const SAVED_FILE = { name: "notes.txt", size: 12, mime: "text/plain", status: "ready",
        descriptor: { filename: "notes.txt", path: "attachments/notes.txt", mime: "text/plain", size: 12 }, error: "" };
      const BOTH = "earlier\n\nhello there";
      let deliverDraft = () => {};

      const box = () => panel().querySelector("#railinput");
      const draftOf = async (agentId, conversationId) => (await lateDraft.readNow(
        chatRepository.draftAddress({ entityId: side.entityId, agentId, conversationId })))?.value ?? null;
      const savedDraft = () => draftOf(NEW_AGENT, "new-chat");
      const pick = (agentId) => railHost().querySelector(`[data-agent="${agentId}"]`).click();
      /** The draft's own debounce and write, with room to spare. */
      const pastTheDraftWrite = () => new Promise((done) => setTimeout(done, 400));

      const expectBothOnce = async () => {
        await vi.waitFor(() => expect(box().value).toBe(BOTH));
        await vi.waitFor(async () => expect(await savedDraft()).toMatchObject({ body: BOTH, attachments: [SAVED_FILE] }));
        await vi.waitFor(() => expect(tileNames(panel())).toEqual([SAVED_FILE.name]));
      };

      /** Write "hello" for the agent before the roster names it, and go on to
       *  " there" in its own composer, its saved "earlier" not read yet. */
      const writeAcrossTheArrival = async () => {
        await follow({ panelOpen: true });
        const held = box();
        held.focus();
        typeMessage("hello", held);
        await arrive();
        await vi.waitFor(() => expect(box()).not.toBe(held));
        await vi.waitFor(() => expect(lateDraft.reads).toBeGreaterThan(0));
        expect(box().value).toBe("hello");
        expect(document.activeElement).toBe(box());
        typeMessage("hello there", box());
      };

      beforeEach(async () => {
        await writeUiRecord(chatRepository.draftAddress({ entityId: side.entityId, agentId: NEW_AGENT, conversationId: "new-chat" }),
          { body: "earlier", attachments: [SAVED_FILE], secrets: [], owner: "an earlier page" });
        const gate = new Promise((resolve) => { deliverDraft = () => { lateDraft.gate = null; resolve(); }; });
        Object.assign(lateDraft, { agentId: NEW_AGENT, gate, reads: 0 });
      });
      // A test that failed early must not leave the store waiting on it.
      afterEach(() => deliverDraft());

      it("keeps the saved draft, the held words and what is typed next, each once", async () => {
        await writeAcrossTheArrival();
        deliverDraft();
        await expectBothOnce();
        typeMessage(`${BOTH} again`, box());
        await vi.waitFor(async () => expect(await savedDraft()).toMatchObject({ body: `${BOTH} again`, attachments: [SAVED_FILE] }));
        expect(box().value).toBe(`${BOTH} again`);
        expect(callsTo("thread.post")).toEqual([]);
      });

      it("keeps the caret and focus in the words being written", async () => {
        await writeAcrossTheArrival();
        box().setSelectionRange(8, 8);
        deliverDraft();
        await vi.waitFor(() => expect(box().value).toBe(BOTH));
        const caret = "earlier\n\n".length + 8;
        expect([box().selectionStart, box().selectionEnd]).toEqual([caret, caret]);
        expect(document.activeElement).toBe(box());
      });

      it("writes nothing over the saved text and file before they are read", async () => {
        await writeAcrossTheArrival();
        await pastTheDraftWrite();
        const saved = await savedDraft();
        expect(saved.body).toContain("earlier");
        expect(saved.attachments).toEqual([SAVED_FILE]);
        deliverDraft();
        await expectBothOnce();
      });

      it("has both texts and the file when the page is opened again", async () => {
        await writeAcrossTheArrival();
        deliverDraft();
        await expectBothOnce();

        // A new page holds nothing in memory: only the store can answer it.
        rail.dispose();
        chatRepository.dispose();
        resetAgentRailMemory();
        chatRepository = createChatRepository({ scope: scopeFor("dev-1"), call: (method, params) => bridge.call(method, params) });
        await follow({ panelOpen: true });
        await arrive();
        await expectBothOnce();
      });

      it("joins them once when the conversation is reopened before the read", async () => {
        await writeAcrossTheArrival();
        rail.dispose();
        await follow({ panelOpen: true });
        await arrive();
        deliverDraft();
        await expectBothOnce();
      });

      it("keeps a file attached before the read beside the saved one", async () => {
        const answer = bridge.call;
        bridge.call = vi.fn(async (method, params) => (method === "thread.attach"
          ? { path: `uploads/${params.filename}`, name: params.filename } : answer(method, params)));
        await writeAcrossTheArrival();
        const drop = new Event("drop", { bubbles: true, cancelable: true });
        drop.dataTransfer = { files: [new File(["more"], "more.txt", { type: "text/plain" })] };
        box().dispatchEvent(drop);
        await vi.waitFor(() => expect(panel().querySelector(".composer-chip.ready")).toBeTruthy());
        box().setSelectionRange(8, 8);
        deliverDraft();
        await vi.waitFor(() => expect(box().value).toBe(BOTH));
        await vi.waitFor(() => expect(tileNames(panel())).toEqual([SAVED_FILE.name, "more.txt"]));
        expect(document.activeElement).toBe(box());
        expect(box().selectionStart).toBe("earlier\n\n".length + 8);
        typeMessage(`${BOTH} again`, box());
        await vi.waitFor(async () => {
          const saved = await savedDraft();
          expect(saved.body).toBe(`${BOTH} again`);
          expect(saved.attachments.map(({ name }) => name)).toEqual([SAVED_FILE.name, "more.txt"]);
        });
      });

      it("takes the saved file off for good once it has joined", async () => {
        await writeAcrossTheArrival();
        deliverDraft();
        await expectBothOnce();
        panel().querySelector(".composer-chip.ready").click();
        document.querySelector('[data-file-action="remove"]').click();
        await vi.waitFor(async () => expect(await savedDraft()).toMatchObject({ body: BOTH, attachments: [] }));
        expect(tileNames(panel())).toEqual([]);
      });

      it("sends what was written before the read and leaves the saved draft", async () => {
        await writeAcrossTheArrival();
        panel().querySelector("#railsend").click();
        await waitForCall("thread.post");
        expect(callsTo("thread.post").map(({ params }) => params)).toEqual([
          expect.objectContaining({ agent_id: NEW_AGENT, body: "hello there" }),
        ]);
        deliverDraft();
        await vi.waitFor(() => expect(box().value).toBe("earlier"));
        await vi.waitFor(() => expect(tileNames(panel())).toEqual([SAVED_FILE.name]));
        await pastTheDraftWrite();
        expect(await savedDraft()).toMatchObject({ body: "earlier", attachments: [SAVED_FILE] });
      });

      it("moves neither draft nor focus to another agent opened before the read", async () => {
        await writeAcrossTheArrival();
        const left = box();
        pick(side.fallback);
        await vi.waitFor(() => expect(box()).not.toBe(left));
        await vi.waitFor(() => expect(openBubble()).toBe(side.fallback));
        const other = box();
        const expectUntouched = () => {
          expect(box()).toBe(other);
          expect(other.value).toBe("");
          expect(document.activeElement).not.toBe(other);
          expect(tileNames(panel())).toEqual([]);
        };
        expectUntouched();
        deliverDraft();
        await pastTheDraftWrite();
        expectUntouched();
        const { id, conversation_id: conversationId } = side.fallbackAgent();
        expect((await draftOf(id, conversationId))?.body || "").toBe("");

        pick(NEW_AGENT);
        await expectBothOnce();
        expect(callsTo("thread.post")).toEqual([]);
      });
    });
  });

  it("keeps the agent + made when the roster takes longer than its pending row", async () => {
    const selection = createAgentSelection();
    await mount({ selection });
    (await waitForAddBubble()).click();
    await painted((root) => root.querySelector(".rail-newagent"), railHost());
    pressSend("start here");
    await waitForCall("thread.post");
    await flush();
    expect(selection.get()).toBe("ag-2");

    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 2 * AWAITED_AGENT_MS);
    try {
      await pushRow(branchRow({ agents: [agent({ unread_count: 1 })] }));
      expect(railHost().querySelector('[data-agent="ag-2"]')).toBeNull();
      expect(selection.get()).toBe("ag-2");
      await pushRow(branchRow({ agents: [agent(), agent({ id: "ag-2", ordinal: 2 })] }));
      expect({ selected: selection.get(), bubble: openBubble() }).toEqual({ selected: "ag-2", bubble: "ag-2" });
      expect(callsTo("agent.add")).toHaveLength(1);
    } finally { clock.mockRestore(); }
  });
});


describe("cached project worker task rows", () => {
  const workerId = "project-notice-worker";
  const projectKey = "dev-1/p1";
  const rosterProject = (key, name) => ({ projectKey: key, name: "Build", projectRoster: {
    entity_id: "run-project", pinned_agent_id: "project-pin", agents: [
      agent({ id: "project-pin", project_role: "coordinator" }),
      agent({ id: workerId, project_role: "worker", provider: "codex_app_server", name }),
    ],
  } });
  const snapshot = (name) => ({ items: [], workspaces: [], projects: [
    rosterProject(projectKey, name), rosterProject("dev-1/p2", "Other project worker"),
    rosterProject("dev-2/p1", "Other device worker"),
  ] });

  it("repaints the named task actor and assignee while keeping the comment link", async () => {
    const task = { task_id: "task-worker", number: 536, title: "Worker identity" };
    const notice = { type: "message", data: { id: "worker-notice", sequence: 1, role: "user", from_build: true,
      body: "Please keep the saved comment text on the task.", from_task: task,
      task_notice: { actor: workerId, action: "commented" } } };
    const action = { type: "message", data: { id: "worker-action", sequence: 2, role: "agent", body: "",
      task_action: { ...task, action: "assigned", assignee: { kind: "agent", agent_id: workerId } } } };
    payload = branchRow({ run: { run_id: "run-3", thread: { items: [notice, action], sessions: [] } } });
    await pushFeed(snapshot("Astra"));
    await mount({ openAgentId: "ag-1", panelOpen: true });
    const name = () => panel()?.querySelector('[data-task-action="task-worker"] .thread-task-who');
    const expectCommentLine = (actor) => {
      const line = panel().querySelector('[data-task-notice="task-worker"]');
      const href = "#/device/dev-1/project/p1/tasks/task-worker";
      expect(line.matches(`a[href="${href}"]`) || line.querySelector(`a[href="${href}"]`)).toBeTruthy();
      expect(line.title).toBe(`#536 comment from ${actor} — Worker identity`);
    };
    await vi.waitFor(() => expect(name()?.textContent).toBe("Astra"));
    expectCommentLine("Astra");
    await pushFeed(snapshot("Sol"));
    await vi.waitFor(() => expect(name()?.textContent).toBe("Sol"));
    expectCommentLine("Sol");
  });
});


it("opens the settings environment-secret intent in the coordinator composer without staging or sending", async () => {
  const { rememberSecretSupport } = await import("../src/core/secretSupport.js");
  await rememberSecretSupport("dev-1", { secrets: { attachments: true, sealedUpload: true, metadataEvents: true } });
  await writeCached({ deviceId: "dev-1", entityId: "", kind: "environment-support" }, { secrets: true });
  await writeRailBoard({ projects: [{ project_id: "p1", environment_id: "env-rail", name: "build", entity_id: "run-3" }] });
  payload = { kind: "project", project_id: "p1", entity_id: "run-3", agents: [agent({ thread_id: "thread-rail", conversation_id: "ag-1" })],
    run: { run_id: "run-3", thread: { items: [], sessions: [] } } };
  const cache = { upsert: vi.fn(), read: vi.fn(async () => []), subscribe: () => () => {}, track: () => () => {} };
  await mount({ kind: "project", projectId: "p1", entityId: "run-3", openAgentId: "ag-1", panelOpen: true,
    secretMetadataCache: cache, secretEnvironmentIntent: "env-rail" });
  await vi.waitFor(() => expect(document.querySelector('[name="secret-scope"][value="environment"]')?.checked).toBe(true));
  expect(callsTo("secrets.create")).toHaveLength(0); expect(callsTo("thread.post")).toHaveLength(0);
});

it("consumes the settings environment-secret intent before later linked workspace agent swaps", async () => {
  const { rememberSecretSupport } = await import("../src/core/secretSupport.js");
  await rememberSecretSupport("dev-1", { secrets: { attachments: true, sealedUpload: true, metadataEvents: true } });
  await writeCached({ deviceId: "dev-1", entityId: "", kind: "environment-support" }, { secrets: true });
  payload = { kind: "project", project_id: "p1", entity_id: "run-3", pinned_agent_id: "ag-1",
    agents: [agent({ project_role: "coordinator", thread_id: "thread-coordinator", conversation_id: "ag-1" })] };
  const workspace = { kind: "workspace", project_id: "p1", workspace_id: "ws-secret-swap", entity_id: "run-workspace",
    agents: [agent({ id: "ag-workspace", topic: "Workspace agent", thread_id: "thread-workspace", conversation_id: "ag-workspace" })] };
  await writeRailBoard({ items: [payload, workspace],
    projects: [{ project_id: "p1", environment_id: "env-rail", name: "build", entity_id: "run-3" }],
    workspaces: [{ id: "ws-secret-swap", project_id: "p1", name: "Child", entity_id: "run-workspace" }] });
  const cache = { upsert: vi.fn(), read: vi.fn(async () => []), subscribe: () => () => {}, track: () => () => {} };
  await mount({ kind: "project", projectId: "p1", entityId: "run-3", openAgentId: "ag-1", panelOpen: true,
    secretMetadataCache: cache, secretEnvironmentIntent: "env-rail" });
  await vi.waitFor(() => expect(document.querySelector('[name="secret-scope"][value="environment"]')?.checked).toBe(true));
  document.querySelector("[data-secret-cancel]").click();
  await vi.waitFor(() => expect(document.querySelector(".modal-secret")).toBeNull());
  expect(rail.retarget(railAddress({ kind: "workspace", workspaceId: "ws-secret-swap", projectId: "p1", openAgentId: "ag-1",
    projectAgent: { projectId: "p1", entityId: "run-3", name: "build" }, secretMetadataCache: cache }))).toBe(true);
  await waitForRailPaint(() => expect(railHost().querySelector('[data-bubble="agent"][data-agent="ag-workspace"]')).not.toBeNull());
  railHost().querySelector('[data-bubble="agent"][data-agent="ag-workspace"]').click();
  await waitForRailPaint(() => expect(headWho()).toBe("Workspace agent")); await flush();
  expect(document.querySelector(".modal-secret")).toBeNull();
  railHost().querySelector('[data-bubble="project"]').click();
  await waitForRailPaint(() => expect(headWho()).toBe(TOPICS["ag-1"])); await flush();
  expect(document.querySelector(".modal-secret")).toBeNull();
  expect(callsTo("secrets.create")).toHaveLength(0); expect(callsTo("thread.post")).toHaveLength(0);
});
