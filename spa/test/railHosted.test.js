// @vitest-environment jsdom
// #1667: the rail as the conversation host's agent view. Hosted, it is always
// the open panel: no pin, no card to dismiss, no strip of its own to answer to.
// Its head carries Back, the layout menu and Open in project. It reports a
// reader only while the host shows it, and it writes its place through the
// host, so a conversation open over another page never rewrites that page's URL.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { called, holds, painted } from "./waits.js";

globalThis.indexedDB = new IDBFactory();
globalThis.IDBKeyRange = IDBKeyRange;

vi.mock("../src/core/taskFeed.js", () => ({
  subscribeFeed: (listener) => {
    listener({ items: [], projects: [], workspaces: [] });
    return () => {};
  },
  refreshFeed: async () => [],
  dropFeedDevice: () => {},
  startFeed: () => {},
  stopFeed: () => {},
}));
vi.mock("../src/core/inboxView.js", () => ({ markSeen: async () => {}, inboxListRouteChanged: () => {} }));
vi.mock("../src/core/notify.js", () => ({ notifyError: () => {} }));
vi.mock("../src/core/surfaceTabs.js", () => ({ mountAgentTab: () => ({ dispose() {} }) }));
vi.mock("../src/core/agentCanvas.js", () => ({
  createPatternRenderer: () => ({ destroy() {}, isWorking: () => false, setDimmed() {}, setInk() {}, setWorking() {} }),
}));

const { App, resetApplication } = await import("../src/app.js");
const { adoptDeviceSession, contextFor, knownDeviceContext, resetDeviceContexts } = await import("../src/core/deviceContexts.js");
const { readCachedDevices } = await import("../src/devices.js");
const { mountAgentRail, resetAgentRailMemory } = await import("../src/core/agentRail.js");
const { resetChangeEvents } = await import("../src/core/changeEvents.js");
const { resetOptimistic } = await import("../src/core/optimistic.js");
const cache = await import("../src/core/localCache.js");
const { DEVICES_ADDRESS, wipeCache, writeCached } = cache;
const { visibleSyncThread } = await import("../src/core/syncVisibleScopes.js");
const { writeRailBoard } = await import("./railCacheFixture.js");

const DEVICE_ID = "device-1";
const PROJECT_ID = "proj-1";
const WORKSPACE_ID = "ws-3f2a91c4";
const OWN_HREF = `#/device/${DEVICE_ID}/project/${PROJECT_ID}/workspace/${WORKSPACE_ID}/changes?agent=wa-1`;
const PROJECT_HREF = `#/device/${DEVICE_ID}/project/${PROJECT_ID}`;
const PROJECTS_ADDRESS = { deviceId: DEVICE_ID, entityId: "", kind: "projects" };

const agent = (id, ordinal) => ({
  id, ordinal, topic: `Topic of ${id}`, conversation_id: `conversation-${id}`, provider: "claude_adk",
  state: "live", unread_count: 0, working: false,
});

const flush = async () => {
  for (let count = 0; count < 16; count += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

const host = () => document.querySelector("#agent-rail");
const panel = () => host().querySelector("#rail-panel");
const head = () => panel().querySelector(".rail-head");
const bubbleOf = (id) => host().querySelector(`[data-bubble="agent"][data-agent="${id}"]`);

let rail;
let hostShown;
let onPage;
let place;
let hooks;

const mountRail = async (more = {}, { projects = [{ project_id: PROJECT_ID, name: "build" }], ready = flush } = {}) => {
  await writeRailBoard({
    items: [{
      kind: "branch", workspace_id: WORKSPACE_ID, project_id: PROJECT_ID, name: "wire-facade",
      entity_id: "run-workspace", agents: [agent("wa-1", 1), agent("wa-2", 2)], directories: [],
    }],
    projects,
    workspaces: [{ id: WORKSPACE_ID, project_id: PROJECT_ID, name: "wire-facade", status: "ready", entity_id: "run-workspace" }],
  }, { deviceId: DEVICE_ID });
  rail = mountAgentRail(host(), {
    kind: "workspace",
    workspaceId: WORKSPACE_ID,
    deviceId: DEVICE_ID,
    projectId: PROJECT_ID,
    projectAgent: { projectId: PROJECT_ID },
    openAgentId: "wa-1",
    cacheScope: contextFor(DEVICE_ID).cacheScope,
    chatRepository: contextFor(DEVICE_ID).chatRepository,
    hosted: true,
    headerLayout: () => "single",
    hostShown: () => hostShown,
    routeBound: () => onPage,
    projectHref: () => OWN_HREF,
    ...hooks,
    ...more,
  });
  await ready();
};

beforeEach(async () => {
  document.body.innerHTML = '<div id="agent-rail"></div><button id="elsewhere">Elsewhere</button>';
  localStorage.clear();
  // A phone's width: an unhosted rail would start as a card, put away.
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 390 });
  resetAgentRailMemory();
  resetOptimistic();
  resetChangeEvents();
  hostShown = true;
  onPage = false;
  place = { name: "workspace", deviceId: DEVICE_ID, projectId: PROJECT_ID, workspaceId: WORKSPACE_ID, tab: "changes", agent: "wa-1" };
  hooks = {
    place: () => place,
    replacePlace: vi.fn((next) => { place = { ...place, ...next }; }),
    setAgentView: vi.fn(),
    navigateChat: vi.fn(() => true),
  };
  App.route = { name: "inbox" };
  history.replaceState(null, "", "#/inbox");
  adoptDeviceSession({ deviceId: DEVICE_ID, call: async () => ({}) });
  await wipeCache();
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
});

afterEach(() => {
  rail?.dispose();
  rail = null;
  resetApplication();
  resetChangeEvents();
  vi.useRealTimers();
});

describe("a hosted rail", () => {
  it("is the open panel at any width, with no card to it", async () => {
    await mountRail();
    expect(panel()).not.toBeNull();
    expect(panel().hasAttribute("inert")).toBe(false);
    expect(host().classList.contains("rail-unpinned")).toBe(false);
    expect(host().classList.contains("rail-popover")).toBe(false);
  });

  it("stays out through Escape and a press elsewhere", async () => {
    await mountRail();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    document.querySelector("#elsewhere").dispatchEvent(new Event("pointerdown", { bubbles: true }));
    await flush();
    expect(panel().hasAttribute("inert")).toBe(false);
    expect(panel().getAttribute("aria-hidden")).toBe("false");
  });

  it("stays out when its handle is asked to collapse or to stand on a closed view", async () => {
    await mountRail();
    rail.collapse();
    rail.setAgentView({ agent: "wa-1", openAgentId: "wa-1", agentView: "closed" });
    await flush();
    expect(panel().getAttribute("aria-hidden")).toBe("false");
  });
});

describe("a hosted rail's head", () => {
  it("carries Back, the layout menu and the project's name as a link to its page", async () => {
    await mountRail();
    expect(head().querySelector("[data-chat-back]").getAttribute("aria-label")).toBe("Back to Inbox");
    expect(head().querySelector("[data-layout-menu], [data-chat-layout-menu]")).not.toBeNull();
    const project = head().querySelector(".chat-head-bar a.chat-head-project");
    expect(project.textContent).toBe("build");
    expect(project.getAttribute("href")).toBe(PROJECT_HREF);
    const scope = head().querySelector(".rail-who a.chat-head-scope");
    expect(scope.dataset.scope).toBe("workspace");
    expect(scope.getAttribute("href")).toBe(OWN_HREF);
  });

  it("adds the project link and device chip when the workspace's project is cached after opening", async () => {
    resetDeviceContexts();
    knownDeviceContext(DEVICE_ID);
    await writeCached(DEVICES_ADDRESS, [
      { id: DEVICE_ID, name: "Workshop", status: "offline" }, { id: "dev-2", name: "Studio", status: "online" },
    ]);
    await readCachedDevices();
    const reads = vi.spyOn(cache, "readCached");
    try {
      await mountRail({}, { projects: [], ready: () => painted(holds(() => {
        expect(host().querySelector(".chat-head-scope")?.getAttribute("href")).toBe(OWN_HREF);
      }), host()) });
      const projectRead = () => reads.mock.calls.findIndex(([address]) =>
        address.kind === "projects" && address.deviceId === DEVICE_ID && address.entityId === "");
      await called(reads, () => projectRead() >= 0);
      expect((await reads.mock.results[projectRead()].value).value).toEqual([]);
    } finally {
      reads.mockRestore();
    }
    expect(head().querySelector(".chat-head-project")).toBeNull();
    expect(head().querySelector(".chat-head-device")).toBeNull();

    await writeCached(PROJECTS_ADDRESS, [{ project_id: PROJECT_ID, name: "build" }]);
    await painted(holds(() => expect(head().querySelector(".chat-head-project")?.textContent).toBe("build")), host());

    expect(head().querySelector(".chat-head-project").getAttribute("href")).toBe(PROJECT_HREF);
    const chip = head().querySelector(".chat-head-device");
    expect(chip.textContent).toBe("Workshop");
    expect(chip.hidden).toBe(false);
    expect(head().querySelector(".chat-head-scope").getAttribute("href")).toBe(OWN_HREF);
  });

  it("renames the project link in the open workspace without replacing its composer", async () => {
    const project = { project_id: PROJECT_ID, entity_id: "run-project", name: "build" };
    await mountRail({ projectAgent: { projectId: PROJECT_ID, entityId: project.entity_id, name: project.name } }, {
      projects: [project],
      ready: () => painted(holds(() => {
        expect(host().querySelector(".chat-head-project")?.textContent).toBe("build");
        expect(host().querySelector("#railinput")).toBeTruthy();
      }), host()),
    });
    const composer = panel().querySelector("#railinput");

    await writeCached(PROJECTS_ADDRESS, [{ ...project, name: "Renamed Build" }]);
    await painted(holds(() => expect(head().querySelector(".chat-head-project")?.textContent).toBe("Renamed Build")), host());

    expect(head().querySelector(".chat-head-project").getAttribute("href")).toBe(PROJECT_HREF);
    expect(panel().querySelector("#railinput")).toBe(composer);
  });

  it("carries no pin: where the conversation sits is the layout's to say", async () => {
    await mountRail();
    expect(head().querySelector(".pinbtn")).toBeNull();
    // The overview's head is painted by another path, and has none either.
    host().querySelector('[data-bubble="overview"]').click();
    await flush();
    expect(head().querySelector(".pinbtn")).toBeNull();
  });

  it("takes the pin out of a head that forms its own controls", async () => {
    await mountRail();
    head().innerHTML = '<div class="chat-head-bar"></div><button class="iconbtn pinbtn"></button>';
    head().dataset.chatHeader = "compact";

    rail.hostChanged();

    expect(head().querySelector(".pinbtn")).toBeNull();
  });

  it("is first in the head with Back, so it reads before the conversation's name", async () => {
    await mountRail();
    expect(head().querySelector(":scope > .chat-head-bar:first-child > [data-chat-back]:first-child")).not.toBeNull();
  });

  it("offers no Open in project: the project and scope names are the way there (#203)", async () => {
    for (const standing of [true, false]) {
      onPage = standing;
      await mountRail();
      expect(head().querySelector("[data-chat-open-project]")).toBeNull();
    }
  });

  it("keeps one set of controls however often the head is painted", async () => {
    await mountRail();
    bubbleOf("wa-2").click();
    await flush();
    rail.hostChanged();
    expect(head().querySelectorAll("[data-chat-back]")).toHaveLength(1);
    expect(head().querySelectorAll(".chat-head-project")).toHaveLength(1);
  });

  it("leaves a head that forms its own controls as it stands", async () => {
    await mountRail();
    head().innerHTML = '<div class="chat-head-bar"></div><a data-chat-open-project href="#/own"></a>';
    head().dataset.chatHeader = "compact";

    rail.hostChanged();

    expect(head().querySelector("[data-chat-back]")).toBeNull();
    expect(head().querySelectorAll("[data-chat-open-project]")).toHaveLength(1);
    expect(head().querySelector("[data-chat-open-project]").getAttribute("href")).toBe("#/own");
  });

  it("is painted again when the layout gives the header another form", async () => {
    let layout = "single";
    await mountRail({ headerLayout: () => layout });
    // Nothing but a paint puts the panel back.
    panel().remove();
    rail.hostChanged();
    expect(panel()).toBeNull();

    layout = "two-column";
    rail.hostChanged();

    expect(panel()).not.toBeNull();
  });

  it("is left as it was on a rail that is not hosted", async () => {
    await mountRail({ hosted: false, headerLayout: undefined, panelOpen: true });
    expect(head().querySelector("[data-chat-back]")).toBeNull();
    expect(head().querySelector(".pinbtn")).not.toBeNull();
  });
});

describe("a hosted rail's reader", () => {
  it("is here while the host shows the conversation", async () => {
    await mountRail();
    expect(visibleSyncThread(DEVICE_ID)).toMatchObject({ agentId: "wa-1" });
  });

  it("is gone the moment the host hides it, and back when it shows again", async () => {
    await mountRail();
    hostShown = false;
    rail.hostChanged();
    expect(visibleSyncThread(DEVICE_ID)).toBeNull();
    hostShown = true;
    rail.hostChanged();
    expect(visibleSyncThread(DEVICE_ID)).toMatchObject({ agentId: "wa-1" });
  });
});

describe("a hosted rail's first read", () => {
  // The hosted panel paints in the frame it is mounted in, before the rail has
  // read its row. A rail handed its owner has addressed the conversation in
  // full by then, and learning the same owner again is no reason to ask twice.
  it("asks for the conversation once when the rail is handed its owner", async () => {
    const pages = [];
    const call = vi.fn(async (method, params) => {
      if (method !== "thread.page") return {};
      pages.push(params);
      return { items: [{ type: "message", data: { sequence: 1, role: "agent", body: "Ready" } }],
        thread_last_sequence: 1, thread_total: 1, oldest_sequence: 1, has_more: false };
    });
    await mountRail({ entityId: "run-workspace", chatRepository: undefined, call });
    await flush();
    expect(pages).toEqual([{ entity_id: "run-workspace", agent_id: "wa-1", limit: 100 }]);
  });
});

describe("a hosted rail's place", () => {
  it("is written through the host, never onto the page's URL", async () => {
    await mountRail();
    bubbleOf("wa-2").click();
    await flush();
    expect(hooks.replacePlace).toHaveBeenLastCalledWith({ agent: "wa-2" });
    expect(location.hash).toBe("#/inbox");
    expect(App.route).toEqual({ name: "inbox" });
  });

  it("opens another workspace's agent in the host instead of moving the page", async () => {
    await mountRail();
    host().querySelector('[data-bubble="overview"]').click();
    await flush();
    const list = panel().querySelector(".rail-overview-list");
    list.insertAdjacentHTML("beforeend",
      '<button id="far" data-overview-agent="x-1" data-overview-source="workspace" data-overview-workspace="ws-other"></button>');
    list.querySelector("#far").click();
    expect(hooks.navigateChat).toHaveBeenCalledWith({
      name: "workspace", deviceId: DEVICE_ID, projectId: PROJECT_ID, workspaceId: "ws-other", tab: "changes", agent: "x-1",
    });
    expect(App.route).toEqual({ name: "inbox" });
  });
});
