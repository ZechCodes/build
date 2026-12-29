// @vitest-environment jsdom
// The view-area toolbar: real route ancestry, independent global and sibling
// controls, and cached destination rows from the machine the route names.

import { describe, it, expect, beforeEach, afterAll, afterEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";

globalThis.indexedDB = new IDBFactory();
globalThis.IDBKeyRange = IDBKeyRange;

const bodyHtml = readFileSync(resolve("index.html"), "utf8").match(/<body>([\s\S]*)<\/body>/)[1];

const NOW = Date.now();
const ago = (seconds) => new Date(NOW - seconds * 1000).toISOString();

let savedFeed = null;
let feed = {
  items: [
    {
      kind: "branch",
      deviceId: "dev-1",
      projectKey: "dev-1/p1",
      project_id: "p1",
      project: "relaydb",
      branch: "build/login",
      title: "Fix the login flow",
      state: "building",
      working: true,
      working_time: { since: ago(750), seconds: 750 },
      stat: { files_changed: 3, insertions: 42, deletions: 7 },
      resume_at: ago(60),
    },
    {
      kind: "task",
      deviceId: "dev-1",
      projectKey: "dev-1/p1",
      project_id: "p1",
      project: "relaydb",
      branch: null,
      task_id: "plan-1",
      title: "Add a health endpoint",
      state: "created",
      working: false,
      working_time: null,
      stat: null,
      resume_at: ago(30),
    },
  ],
  projects: [
    { id: "p1", deviceId: "dev-1", projectKey: "dev-1/p1", name: "relaydb", path: "/repos/relaydb" },
    { id: "p2", deviceId: "dev-1", projectKey: "dev-1/p2", name: "mascot" },
  ],
  workspaces: [],
  devices: {},
};
// A Set, matching the real module (core/taskFeed.js): this file's own
// navigation can land the router on a route it has already rendered (the
// hash unchanged), which calls render() straight through rather than via a
// hashchange listener this test never wires up — and that can mount the
// agent rail, which subscribes to the feed too. A single-slot stub would let
// that second subscriber silently steal the toolbar's own.
const subscribers = new Set();
const refreshFeed = vi.fn(async () => {
  subscribers.forEach((fn) => fn(feed));
  return [];
});
vi.mock("../src/core/taskFeed.js", () => ({
  subscribeFeed: (fn) => {
    subscribers.add(fn);
    fn(feed);
    return () => subscribers.delete(fn);
  },
  startFeed: () => {},
  stopFeed: () => {},
  refreshFeed: (...args) => refreshFeed(...args),
  deliverFeed: () => subscribers.forEach((fn) => fn(feed)),
  dropFeedDevice: () => {},
}));
const notifyError = vi.fn();
vi.mock("../src/core/notify.js", () => ({ notifyError: (...args) => notifyError(...args), notifySuccess: () => {} }));
const openCreateWorkspaceWizard = vi.fn();
vi.mock("../src/core/createWorkspaceWizard.js", () => ({ openCreateWorkspaceWizard: (...args) => openCreateWorkspaceWizard(...args) }));
const openInboxCreate = vi.fn();
vi.mock("../src/core/inboxCreate.js", () => ({ openInboxCreate: (...args) => openInboxCreate(...args) }));

const openConversation = vi.fn(() => true);
vi.mock("../src/core/conversationHost.js", async (original) => ({ ...await original(), openConversation: (...args) => openConversation(...args) }));

const { App } = await import("../src/app.js");
const { clearToolbarVerb, initToolbar, mountInboxSearch, setToolbarVerb, stopToolbar, toolbarRouteChanged } = await import("../src/core/toolbar.js");
const { routeFromHash } = await import("../src/core/router.js");
const { adoptDeviceSession } = await import("../src/core/deviceContexts.js");
const { rememberDeviceFilter } = await import("../src/core/deviceFilter.js");
const { stampWorkspace } = await import("../src/core/feedMerge.js");
const { DEVICES_ADDRESS, writeCached, wipeCache } = await import("../src/core/localCache.js");
const { cacheRenamedDevice, onDevicesChanged, readCachedDevices } = await import("../src/devices.js");
const { writeUiRecord, wipeUiRecords } = await import("../src/core/localUiStore.js");
const { uiAddress } = await import("../src/core/localUiState.js");
const { rememberProjectRailRoute } = await import("../src/core/projectRailState.js");
const { tasksAddress, tasksRecord } = await import("../src/core/trackerCache.js");
const { writeAlerts, writeOpenAlerts } = await import("../src/core/alertCache.js");
const { alertsAt } = await import("../src/core/attentionBubble.js");
const { alertOf, cacheAlertSupport } = await import("./alertsFixture.js");
const { taskHeadingMarksHtml } = await import("../src/core/trackerTaskRender.js");

/** What each machine answers. A workspace read the bar makes is made on the
 *  machine the project it is about lives on, so the two are told apart. */
const workshopCall = vi.fn(async () => ({}));
const laptopCall = vi.fn(async () => ({}));
const openSession = (deviceId, call) => adoptDeviceSession({ deviceId, call, close: () => {}, peer: () => {}, onCarrier: () => {} });

const flush = () => new Promise((done) => setTimeout(done, 0));
const bar = () => document.querySelector("#toolbar .toolbar");
const menu = () => document.querySelector(".tbmenu");
const names = () => [...bar().querySelectorAll(".tb-name")]
  .map((name) => name.textContent);
const agentsControl = () => bar().querySelector('[data-select="agents"]');
const openPicker = () => {
  agentsControl().click();
  // Before any await: a touch gesture must focus search in its activating
  // turn, before UI-store work can consume the gesture.
  expect(document.activeElement).toBe(menu()?.querySelector(".tb-filter"));
  return menu();
};
const waitMenuClosed = () => vi.waitFor(() => expect(menu()).toBeNull());
const groupedRows = (selector) => [...menu().querySelectorAll(selector)];
const labels = (selector) => groupedRows(selector).map((row) => row.querySelector(".mt").textContent);
/** The workspaces listed, by the name in the header each Open button is in. */
const listedWorkspaces = () => labels(".tb-workspace-group");
const newWorkspace = () => menu().querySelector('.tb-workspaces-heading [data-create="workspace"]');
const newWorkspaceLabel = () => newWorkspace().getAttribute("aria-label");
function searchPicker(value) {
  const filter = menu().querySelector(".tb-filter");
  filter.value = value;
  filter.dispatchEvent(new Event("input"));
}

const searchButton = () => document.querySelector("[data-inbox-search]");
const searchBox = () => document.querySelector(".global-search-input");
const searchDialog = () => document.querySelector(".global-search-dialog");
/** The Inbox's Search button, pressed: its panel over the list. */
const openSearch = () => {
  searchButton().click();
  expect(searchButton().getAttribute("aria-expanded")).toBe("true");
  expect(document.activeElement).toBe(searchBox());
};
const searchFor = (query) => {
  searchBox().value = query;
  searchBox().dispatchEvent(new Event("input"));
};
const pressInSearch = (key) => searchBox().dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
const foundRows = (kind) => [...document.querySelectorAll(`.global-search [data-search-row][data-key^="${kind}s/"]`)];
/** Which projects or workspaces are listed, by device-qualified key. */
const foundKeys = (kind) => foundRows(kind).map((row) => row.dataset.key.slice(`${kind}s/${kind}:`.length));
const foundRow = (kind, key) => foundRows(kind).find((row) => row.dataset.key === `${kind}s/${kind}:${key}`);
const waitSearchClosed = () => vi.waitFor(() => {
  expect(searchDialog()).toBeNull();
  expect(searchButton().getAttribute("aria-expanded")).toBe("false");
});

/** The workspace the workshop is holding, with two directories in it. */
const payments = {
  id: "ws-1",
  workspace_id: "ws-1",
  project_id: "p1",
  name: "payment-work",
  status: "ready",
  directories: [
    { source_id: "frontend", name: "Frontend", is_git: true },
    { source_id: "assets", name: "Design assets", is_git: false },
  ],
};

/** The workshop's checkouts, as one pass left them in the cache: the bar is a
 *  view over the same records the rail is, and asks no machine for them. */
const workshopHolds = (byProject) => {
  const workspaces = Object.values(byProject)
    .flat()
    .map((workspace) => stampWorkspace(workspace, "dev-1"));
  feed = { ...feed, workspaces, devices: { ...feed.devices, "dev-1": { ...feed.devices?.["dev-1"], workspaces } } };
  subscribers.forEach((fn) => fn(feed));
};

/** Stand on the workshop's payment-work, with its record hydrated. */
const standOnWorkspace = async () => {
  App.route = { name: "workspace", deviceId: "dev-1", projectId: "p1", workspaceId: "ws-1", sourceId: "frontend", tab: "changes" };
  toolbarRouteChanged();
  await flush();
  await flush();
};

beforeEach(async () => {
  if (!savedFeed) savedFeed = feed;
  App.viewDispose?.();
  App.viewDispose = null;
  App.routeLeaveGuard = null;
  await stopToolbar();
  await wipeCache();
  await wipeUiRecords();
  if (!document.getElementById("shell")) document.body.innerHTML = bodyHtml;
  const header = document.querySelector("#inbox-header");
  header.innerHTML = '<button type="button" data-inbox-search aria-label="Search"></button>';
  header.append(mountInboxSearch(searchButton()).element);
  localStorage.clear();
  App.gated = false;
  App.route = { name: "branch", deviceId: "dev-1", projectId: "p1", branch: "build/login", tab: "changes" };
  App.focusComposerOnMount = false;
  App.devices = [
    { id: "dev-1", name: "workshop", status: "online" },
    { id: "dev-2", name: "laptop", status: "online" },
  ];
  openCreateWorkspaceWizard.mockClear();
  notifyError.mockClear();
  openConversation.mockClear();
  await rememberDeviceFilter([]);
  workshopCall.mockReset();
  laptopCall.mockReset();
  workshopHolds({ p1: [payments] });
  laptopCall.mockImplementation(async () => ({}));
  openSession("dev-1", workshopCall);
  openSession("dev-2", laptopCall);
  await writeCached({deviceId:"",entityId:"",kind:"devices"}, [
    {id:"dev-1",name:"workshop",status:"online"},{id:"dev-2",name:"laptop",status:"online"},
  ]);
  await flush();
  for (const deviceId of ["dev-1", "dev-2"]) await writeCached({deviceId,entityId:"",kind:"environment-support"}, {list:false,createProject:true});
  await initToolbar();
  // The cache wipe announces to the app's device watcher asynchronously; give
  // this fixture its known devices after that readback has completed.
  App.devices = [
    { id: "dev-1", name: "workshop", status: "online" },
    { id: "dev-2", name: "laptop", status: "online" },
  ];
  toolbarRouteChanged();
});

afterAll(async () => { await stopToolbar(); });

describe("the sentence the toolbar prints", () => {
  it("names the project, then the branch — the working time and diffstat pin above the agent rail's composer instead", async () => {
    expect(names()).toEqual(["relaydb", "build/login"]);
    expect(document.getElementById("tb-status")).toBeNull();
  });

  it("names a task by its title", async () => {
    App.route = { name: "task", deviceId: "dev-1", projectId: "p1", id: "plan-1" };
    toolbarRouteChanged();
    expect(names()).toEqual(["relaydb", "Add a health endpoint"]);
  });

  it("invents no project ancestor on an account route", async () => {
    App.route = { name: "inbox" };
    toolbarRouteChanged();
    expect(names()).toEqual([]);
    expect(bar().querySelector(".tb-project")).toBeNull();
    expect(bar().querySelector('[data-select="item"]')).toBeNull();
  });
});

// Project faces stay in the rail; the toolbar exposes the project ancestor
// and a sibling-workspace shortcut.
describe("the project's pages", () => {
  const standOn = (route) => {
    App.route = route;
    toolbarRouteChanged();
  };

  it("keeps the project name on every face while naming the original-source destination", () => {
    for (const tab of ["tasks", "changes", "files", "settings"]) {
      standOn({ name: "project", deviceId: "dev-1", projectId: "p1", tab });
      const project = bar().querySelector("[data-project-return]");
      expect(project.textContent.trim()).toBe("relaydb");
      expect(project.getAttribute("aria-label")).toBe("Open project relaydb · workshop");
      const chip = project.nextElementSibling;
      expect(chip?.textContent).toBe("workshop");
      expect(chip?.title).toBe("Device: workshop");
      expect(bar().querySelectorAll("button")).toHaveLength(1);
      expect(bar().querySelector('[data-select="agents"]').getAttribute("aria-label")).toBe("Agents in relaydb");
    }
  });

  it("uses the cached name on first paint, updates it in place, and takes the name from the next route", async () => {
    await stopToolbar();
    await writeCached(DEVICES_ADDRESS, [
      { id: "dev-1", name: "  Goblin  ", status: "offline" },
      { id: "dev-2", name: "The Beast", status: "online" },
    ]);
    await readCachedDevices();
    App.route = { name: "project", deviceId: "dev-1", projectId: "p1" };
    await initToolbar();

    const chip = () => bar().querySelector(".chat-head-device");
    expect(chip()?.textContent).toBe("Goblin");
    const firstChip = chip();
    const agents = bar().querySelector('[data-select="agents"]');
    agents.focus();
    await cacheRenamedDevice("dev-1", "Goblin Studio");
    await vi.waitFor(() => expect(chip().textContent).toBe("Goblin Studio"));
    expect(chip()).toBe(firstChip);
    expect(chip().title).toBe("Device: Goblin Studio");
    expect(chip().previousElementSibling.title).toBe("relaydb · Goblin Studio");
    expect(document.activeElement).toBe(agents);

    standOn({ ...App.route, deviceId: "dev-2" });
    expect(chip()?.textContent).toBe("The Beast");
    standOn({ ...App.route, deviceId: "unknown-device" });
    expect(chip()?.hidden).toBe(true);
  });

  it("keeps face tabs in the rail while offering the project's agents", async () => {
    standOn({ name: "project", deviceId: "dev-1", projectId: "p1" });
    expect(names()).toEqual(["relaydb"]);
    expect(bar().querySelector("[data-project-tab], [role='tablist']")).toBeNull();
    expect(bar().querySelector('[data-select="agents"]').title).toBe("Agents in relaydb");
    standOn({ name: "trackerTask", deviceId: "dev-1", projectId: "p1", taskId: "task-1" });
    expect(bar().querySelector("[data-project-tab], [role='tablist']")).toBeNull();
  });
});

describe("task ancestry from the URL", () => {
  it.each([
    [{ name: "trackerTask", deviceId: "dev-1", projectId: "p1", taskId: "hosted-task" },
      { name: "project", deviceId: "dev-1", projectId: "p1", tab: "tasks" }],
    [{ name: "workspace", deviceId: "dev-1", projectId: "p1", workspaceId: "ws-1", tab: "tasks", taskId: "hosted-task" },
      { name: "workspace", deviceId: "dev-1", projectId: "p1", workspaceId: "ws-1", tab: "tasks" }],
  ])("keeps task ancestry with the heading and preserves its URL host (%j)", (route, parent) => {
    App.route = route;
    toolbarRouteChanged();
    const heading = document.createElement("div");
    for (const workspace_id of ["ws-1", "ws-other"]) {
      heading.innerHTML = taskHeadingMarksHtml({ id: "hosted-task", number: 542, workspace_id, state: "open" }, { route });
      const link = heading.querySelector("[data-tasks-parent]");
      expect(routeFromHash(link.getAttribute("href"))).toMatchObject(parent);
      expect(routeFromHash(link.getAttribute("href")).taskId).toBeUndefined();
      expect(heading.textContent).toContain("#542");
    }
    expect(bar().querySelector("[data-tasks-parent]")).toBeNull();
    expect(bar().textContent).not.toContain("#542");
  });
});

// The project is an ancestor link, while the workspace remains a separate
// link, and Agents follows them. Face navigation stays in the workspace's own rail.
describe("the workspace breadcrumbs", () => {
  const picker = () => bar().querySelector('[data-select="agents"]');

  it("reads project, workspace, then Agents, each its own control", async () => {
    await standOnWorkspace();
    const project = bar().querySelector(".tb-project");
    expect(project.tagName).toBe("A");
    expect(project.textContent.trim()).toBe("relaydb");
    expect(project.closest("nav").getAttribute("aria-label")).toBeTruthy();
    expect(project.closest("ol")).not.toBeNull();
    const workspace = bar().querySelector(".tb-workspace-link");
    expect(workspace.tagName).toBe("A");
    expect(workspace.textContent.trim()).toBe("payment-work");
    expect(workspace.getAttribute("aria-current")).toBe("page");
    expect(picker().querySelector("svg.lucide-bot")).not.toBeNull();
    expect(picker().querySelector(".tb-caret svg")).not.toBeNull();
    expect([...bar().querySelectorAll("button:not([hidden]), a")])
      .toEqual([project, workspace, picker(), bar().querySelector('[data-select="workspace-actions"]')]);
    expect(project.getAttribute("aria-label")).toBe("Open project relaydb · workshop");
    expect(picker().getAttribute("aria-label")).toBe("Agents in relaydb");
  });

  it("does nothing on the current workspace's name, and returns to the workspace from its task", async () => {
    await standOnWorkspace();
    const standing = App.route;
    bar().querySelector(".tb-workspace-link").click();
    expect(App.route).toBe(standing);
    expect(menu()).toBeNull();
    App.route = { name: "workspace", deviceId: "dev-1", projectId: "p1", workspaceId: "ws-1", tab: "tasks", taskId: "t1" };
    toolbarRouteChanged();
    const link = bar().querySelector(".tb-workspace-link");
    expect(link.hasAttribute("aria-current")).toBe(false);
    const target = routeFromHash(link.getAttribute("href"));
    expect(target).toMatchObject({ name: "workspace", deviceId: "dev-1", projectId: "p1", workspaceId: "ws-1" });
    expect(target.taskId).toBeUndefined();
  });

  it("leaves face navigation and contextual verbs on the workspace surface", async () => {
    await standOnWorkspace();
    expect([...bar().querySelectorAll("button:not([hidden])")]).toEqual([picker(), bar().querySelector('[data-select="workspace-actions"]')]);
    for (const gone of [".tb-directories", "[data-directory]", "[data-workspace-tasks]", "[data-workspace-settings]", ".tb-back", "[data-project-back]"]) {
      expect([gone, bar().querySelector(gone)]).toEqual([gone, null]);
    }
    // No verb slot either: a failed workspace's Retry is on its surface.
    expect(bar().querySelector("#tb-verb")).toBeNull();
    expect(bar().querySelector(".tb-right")).toBeNull();
  });

  it("returns through the project crumb in one activation without opening a picker", async () => {
    await rememberProjectRailRoute({ name: "project", deviceId: "dev-1", projectId: "p1", tab: "files", sourceId: "docs", file: "README.md" });
    await standOnWorkspace();
    const project = bar().querySelector(".tb-project");
    expect(project).not.toBeNull();
    await vi.waitFor(() => expect(routeFromHash(project.getAttribute("href"))).toMatchObject({
      name: "project", deviceId: "dev-1", projectId: "p1", tab: "files", sourceId: "docs", file: "README.md",
    }));
    project.click();
    expect(menu()).toBeNull();
    await vi.waitFor(() => expect(routeFromHash(location.hash)).toMatchObject({
      name: "project", deviceId: "dev-1", projectId: "p1", tab: "files", sourceId: "docs", file: "README.md",
    }));
  });

  it("focuses search synchronously and returns Escape to the exact trigger", async () => {
    await standOnWorkspace();
    const trigger = agentsControl();
    trigger.focus();
    trigger.click();
    expect(document.activeElement).toBe(menu()?.querySelector(".tb-filter"));
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await waitMenuClosed();
    expect(document.activeElement).toBe(trigger);
    expect(trigger.isConnected).toBe(true);
  });

  it("offers no workspace crumb on a branch route, even when its name contains slashes", () => {
    expect(bar().querySelector(".tb-crumb")).toBeNull();
  });
});

// Main's workspace toolbar, on the per-device model: the workspaces of the
// project the route is standing in are read from that project's own machine.
describe("the workspace toolbar", () => {
  it("keeps legacy deep-link identities readable without an active work menu", async () => {
    expect(names()).toEqual(["relaydb", "build/login"]);
    expect(bar().querySelector('[data-select="item"]')).toBeNull();
  });

  it("lists the workspaces of the machine the route names, and asks no machine for them", async () => {
    await standOnWorkspace();
    openPicker();
    expect(listedWorkspaces()).toEqual(["payment-work"]);
    expect(workshopCall).not.toHaveBeenCalledWith("workspace.list", expect.anything());
    expect(laptopCall).not.toHaveBeenCalledWith("workspace.list", expect.anything());
  });

  it("keeps the current child first, then live siblings alphabetical irrespective of status", async () => {
    const child = (id, name, status) => ({ ...payments, id, workspace_id: id, name, status });
    workshopHolds({ p1: [
      child("ws-z", "Zebra", "ready"), payments,
      child("ws-a", "Alpha", "failed"), child("ws-b", "Beta", "provisioning"),
      child("ws-f", "Archived", "finished"),
    ] });
    await standOnWorkspace();
    openPicker();
    expect(listedWorkspaces()).toEqual(["payment-work", "Alpha", "Beta", "Zebra"]);
    const filter = menu().querySelector(".tb-filter");
    filter.value = "Alpha";
    filter.dispatchEvent(new Event("input"));
    await vi.waitFor(() => expect(listedWorkspaces()).toEqual(["Alpha"]));
    expect(workshopCall).not.toHaveBeenCalled();
    expect(laptopCall).not.toHaveBeenCalled();
  });

  it("starts with search and keeps the workspace list and footer", async () => {
    await standOnWorkspace();
    const workspaces = openPicker();
    expect(workspaces.firstElementChild.firstElementChild).toBe(workspaces.querySelector(".tb-search"));
    expect(workspaces.querySelector("[data-projects], [data-menu-close], .tb-scope, [data-project-page]")).toBeNull();
    expect(listedWorkspaces()).toEqual(["payment-work"]);
    const manage = workspaces.querySelector("[data-manage-workspaces]");
    expect(manage.hidden).toBe(false);
    expect([manage.getAttribute("aria-label"), manage.title, manage.textContent.trim()]).toEqual(["Manage workspaces", "Manage workspaces", ""]);
    expect(manage.querySelector("svg").classList).toContain("lucide-monitor-cog");
    expect(manage.parentElement).toBe(workspaces.querySelector("[data-background-agents]").closest(".tbmenu-foot"));
  });

  it("creates a workspace from the + beside the Workspaces label, above the first one", async () => {
    await standOnWorkspace();
    openPicker();
    const heading = menu().querySelector(".tb-workspaces-heading");
    expect(heading.textContent.trim()).toBe("Workspaces");
    expect(heading.nextElementSibling).toBe(menu().querySelector(".tb-workspace-group"));
    expect([newWorkspaceLabel(), newWorkspace().title]).toEqual(["New workspace in relaydb · workshop", "New workspace in relaydb · workshop"]);
    expect(menu().querySelectorAll("[data-create]")).toHaveLength(1);
  });

  it("keeps the Workspaces label and its + with no workspace to list, and through a search", async () => {
    workshopHolds({ p1: [] });
    await standOnWorkspace();
    openPicker();
    expect(newWorkspace()).not.toBeNull();
    expect(menu().querySelector(".tb-none").textContent).toBe("No cached workspaces yet");
    searchPicker("nothing like it");
    expect(newWorkspace()).not.toBeNull();
    expect(menu().querySelector(".tb-none").textContent).toBe("No agent or workspace by that name.");
  });

  it("manages the workspaces in the project's settings, on its machine", async () => {
    await standOnWorkspace();
    openPicker().querySelector("[data-manage-workspaces]").click();
    await vi.waitFor(() => expect(location.hash).toBe("#/device/dev-1/project/p1/settings/workspaces"));
    expect(menu()).toBeNull();
    expect(history.state.projectSettings).toBeDefined();
  });

  it.each([
    { select: "agents", projectKey: "dev-1/p1", query: "payment" },
    { select: "agents", projectKey: "dev-1/p2", query: "prototype" },
    { list: "projects", query: "mascot" },
    { list: "workspaces", projectKey: "dev-1/p2", query: "prototype" },
    { list: "workspaces", projectKey: "dev-2/p1", query: "prototype" },
    { list: "workspaces", projectKey: "dev-1/p1", query: "payment" },
  ])("restores a saved menu, older records included, in the current project (%j)", async (saved) => {
    workshopHolds({ p1: [payments], p2: [{ ...payments, id: "ws-2", workspace_id: "ws-2", project_id: "p2", name: "prototype" }] });
    const projects = feed.projects;
    feed = { ...feed, projects: [...projects, { id: "p1", deviceId: "dev-2", projectKey: "dev-2/p1", name: "Laptop project" }] };
    await standOnWorkspace();
    await stopToolbar();
    await writeUiRecord(uiAddress({ view: "toolbar", kind: "menu", sub: "jump" }), {
      open: true, select: "workspace", ...saved,
    });
    await initToolbar();
    expect(menu().firstElementChild.firstElementChild).toBe(menu().querySelector(".tb-search"));
    expect(menu().querySelector(".tb-filter").value).toBe(saved.projectKey === "dev-1/p1" ? "payment" : "");
    expect(listedWorkspaces()).toEqual(["payment-work"]);
    feed = { ...feed, projects: feed.projects.map((row) => row.projectKey === "dev-1/p1" ? { ...row, name: "Renamed relaydb" } : row) };
    await refreshFeed();
    feed = { ...feed, projects };
    expect(bar().querySelector("[data-project-return]").textContent).toContain("Renamed relaydb");
    expect(newWorkspaceLabel()).toBe("New workspace in Renamed relaydb · workshop");
    menu().querySelector('[data-create="workspace"]').click();
    expect(openCreateWorkspaceWizard).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      deviceId: "dev-1", projectId: "p1", projectName: "Renamed relaydb", fixedProject: true,
    }));
  });

  it("updates the navbar search label and new workspace button without replacing the search field", async () => {
    await standOnWorkspace();
    const popup = openPicker();
    const filter = popup.querySelector(".tb-filter");
    searchPicker("payment");
    filter.setSelectionRange(1, 4);
    const projects = feed.projects;
    feed = { ...feed, projects: projects.map((row) => row.id === "p1" ? { ...row, name: "Renamed relaydb" } : row) };
    await refreshFeed();
    feed = { ...feed, projects };
    expect(popup.querySelector(".tb-filter")).toBe(filter);
    expect(document.activeElement).toBe(filter);
    expect(filter.value).toBe("payment");
    expect([filter.selectionStart, filter.selectionEnd]).toEqual([1, 4]);
    expect(filter.getAttribute("aria-label")).toBe("Search agents and workspaces in Renamed relaydb · workshop");
    expect(newWorkspaceLabel()).toBe("New workspace in Renamed relaydb · workshop");
  });

  // The switcher and the rail row are two lists of the same workspaces, so a
  // checkout the bridge could not build says one thing in both places
  // (core/text.js `workspaceFailedText`).
  it("says a failed workspace failed, and why, in the words the rail row uses", async () => {
    await standOnWorkspace();
    const broken = {
      ...payments,
      id: "ws-2",
      workspace_id: "ws-2",
      name: "prototype",
      status: "failed",
      directories: [{ source_id: "web", status: "failed", error: "directory exists\nhint: reuse it" }],
    };
    workshopHolds({ p1: [payments, broken] });
    toolbarRouteChanged();
    await flush();
    const row = openPicker().querySelector('[data-workspace="dev-1/ws-2"]').closest(".tb-workspace-group");
    expect(row.querySelector(".md").textContent).toBe("Failed: directory exists");
  });

  it("says a recovery-blocked workspace needs recovery, in the rail row's words", async () => {
    await standOnWorkspace();
    workshopHolds({ p1: [payments, { ...payments, id: "ws-2", workspace_id: "ws-2", name: "prototype", status: "recovery_blocked" }] });
    toolbarRouteChanged();
    await flush();
    const row = openPicker().querySelector('[data-workspace="dev-1/ws-2"]').closest(".tb-workspace-group");
    expect(row.querySelector(".md").textContent).toBe("Needs manual recovery");
  });

  it("goes to the workspace you pick", async () => {
    await standOnWorkspace();
    const sandbox = { ...payments, id: "ws-2", workspace_id: "ws-2", name: "prototype", directories: [] };
    workshopHolds({ p1: [payments, sandbox] });
    toolbarRouteChanged();
    await flush();
    openPicker().querySelector('[data-workspace="dev-1/ws-2"]').click();
    await waitMenuClosed();
    expect(location.hash).toBe("#/device/dev-1/project/p1/workspace/ws-2/changes");
  });

  it("keeps a dismissed global query out of the local picker", async () => {
    await standOnWorkspace();
    openSearch();
    searchFor("mascot");
    pressInSearch("Escape");
    await waitSearchClosed();
    const local = openPicker();
    await new Promise((done) => setTimeout(done, 50));
    expect(menu()).toBe(local);
    expect(local.querySelector(".tb-filter").getAttribute("aria-label")).toBe("Search agents and workspaces in relaydb · workshop");
    expect(listedWorkspaces()).toEqual(["payment-work"]);
    expect(document.activeElement).toBe(local.querySelector(".tb-filter"));
  });

  it("closes once when a rebuilt selector receives pointerdown then click", async () => {
    await standOnWorkspace();
    openPicker();
    const original = bar().querySelector('[data-select="agents"]');
    const projects = feed.projects;
    try {
      feed = { ...feed, projects: projects.map((project) => project.projectKey === "dev-1/p1" ? { ...project, name: "Renamed relaydb" } : project) };
      await refreshFeed();
      const rebuilt = bar().querySelector('[data-select="agents"]');
      expect(rebuilt).not.toBe(original);
      expect(original.isConnected).toBe(false);
      rebuilt.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
      rebuilt.click();
      await waitMenuClosed();
    } finally {
      feed = { ...feed, projects };
      await refreshFeed();
    }
  });

  it("leaves finish and contextual actions out of the navigation toolbar", async () => {
    expect(bar().querySelector("#tb-verb").children).toHaveLength(0);
    expect(bar().querySelector('[data-select="more"]')).toBeNull();
  });

  // Only a workspace's bar lost its verb slot (#174): a branch still stands its
  // Done there (views/branchView.js).
  it("keeps the verb slot on a branch, where its view writes Done", async () => {
    const done = (host) => { host.innerHTML = '<button class="btn mini" type="button">Done</button>'; };
    setToolbarVerb(done);
    expect(bar().querySelector("#tb-verb .btn").textContent).toBe("Done");
    clearToolbarVerb(done);
    expect(bar().querySelector("#tb-verb").children).toHaveLength(0);
  });
});

// The project's own checkout is the template every workspace is cut from, not
// a place to work. A machine running a bridge that still lists it (older ones
// did, as `legacy-<project>`) gets it kept out of the switcher here.
describe("the project's own checkout", () => {
  it("is never a row in the switcher, whatever the machine lists", async () => {
    const own = { id: "legacy-p1", workspace_id: "legacy-p1", project_id: "p1", name: "relaydb", root: "/repos/relaydb", directories: [] };
    workshopHolds({ p1: [own, payments] });
    await standOnWorkspace();
    openPicker();
    expect(listedWorkspaces()).toEqual(["payment-work"]);
  });
});

// Search looks through every kind of thing at once and opens each where it
// lives (core/globalSearch.js). Its ranking has its own file.
describe("the global search", () => {
  const inPrototype = () => {
    const prototype = { ...payments, id: "ws-2", workspace_id: "ws-2", project_id: "p2", name: "prototype" };
    workshopHolds({ p1: [payments], p2: [prototype] });
  };

  it("lists projects and workspaces as links and shuts on Escape", async () => {
    openSearch();
    expect(foundKeys("project").sort()).toEqual(["dev-1/p1", "dev-1/p2"]);
    expect(foundKeys("workspace")).toEqual(["dev-1/ws-1"]);
    for (const row of [...foundRows("project"), ...foundRows("workspace")]) {
      expect(row.tagName).toBe("A");
      expect(row.getAttribute("href")).toMatch(/^#\/device\//);
    }
    pressInSearch("Escape");
    await waitSearchClosed();
    expect(document.activeElement).toBe(searchButton());
  });

  it("narrows to what is typed", () => {
    openSearch();
    searchFor("masc");
    expect(foundKeys("project")).toEqual(["dev-1/p2"]);
    expect(foundRows("workspace")).toEqual([]);
  });

  it("opens a chosen project on its Tasks", async () => {
    await rememberProjectRailRoute({ name: "project", deviceId: "dev-1", projectId: "p2", tab: "files", sourceId: "docs" });
    openSearch();
    const row = foundRow("project", "dev-1/p2");
    const tasks = { name: "project", deviceId: "dev-1", projectId: "p2", tab: "tasks" };
    expect(routeFromHash(row.getAttribute("href"))).toMatchObject(tasks);
    row.click();
    await waitSearchClosed();
    await vi.waitFor(() => expect(routeFromHash(location.hash)).toMatchObject(tasks));
  });

  it.each([
    ["the search", () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true })), () => searchBox()],
    ["the workspace picker", () => openPicker(), () => menu().querySelector(".tb-filter")],
  ])("leaves the focus in %s opened before the chosen page takes it", async (_name, openNext, box) => {
    await standOnWorkspace();
    openSearch();
    const held = [];
    vi.stubGlobal("requestAnimationFrame", (run) => held.push(run));
    try {
      foundRow("project", "dev-1/p2").click();
      await vi.waitFor(() => expect(routeFromHash(location.hash)).toMatchObject({ projectId: "p2" }));
      await flush();
      openNext();
      held.splice(0).forEach((run) => run(performance.now()));
      expect(document.activeElement).toBe(box());
    } finally { vi.unstubAllGlobals(); }
  });

  it("opens another project's workspace from wherever the reader stands", async () => {
    inPrototype();
    await standOnWorkspace();
    openSearch();
    searchFor("prototype");
    pressInSearch("Enter");
    await waitSearchClosed();
    await vi.waitFor(() => expect(routeFromHash(location.hash)).toMatchObject({
      name: "workspace", deviceId: "dev-1", projectId: "p2", workspaceId: "ws-2",
    }));
  });

  it("closes on the workspace the reader already stands in, and leaves its page alone", async () => {
    await standOnWorkspace();
    const standing = App.route;
    openSearch();
    searchFor("payment-work");
    expect(routeFromHash(foundRow("workspace", "dev-1/ws-1").getAttribute("href"))).toMatchObject(standing);
    pressInSearch("Enter");
    await waitSearchClosed();
    expect(App.route).toBe(standing);
    expect(workshopCall).not.toHaveBeenCalledWith("workspace.get", expect.anything());
  });

  it("opens a stored task and an unwatched agent as conversations, on their own device", async () => {
    const away = { id: "p1", deviceId: "dev-2", projectKey: "dev-2/p1", entity_id: "away-run", name: "their relaydb", projectRoster: { agents: [
      { id: "a1", name: "Quiet worker", provider: "claude", state: "idle", watched: false },
    ] } };
    feed = { ...feed, projects: [...savedFeed.projects, away] };
    await refreshFeed();
    await writeCached(tasksAddress("dev-2", "p1"), tasksRecord([{ id: "t9", number: 42, title: "Ship the search", status: "ready" }], null));
    openSearch();
    await vi.waitFor(() => {
      searchFor("#42");
      expect(foundRows("task")).toHaveLength(1);
    });
    pressInSearch("Enter");
    expect(openConversation).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "task", taskId: "t9", deviceId: "dev-2", projectId: "p1" }));
    await waitSearchClosed();
    openSearch();
    searchFor("quiet");
    pressInSearch("Enter");
    expect(openConversation).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "chat", agentId: "a1", deviceId: "dev-2", projectId: "p1" }));
    feed = savedFeed;
    await refreshFeed();
  });

  it("closes when the page moves on underneath it", async () => {
    openSearch();
    App.route = { name: "project", deviceId: "dev-1", projectId: "p2" };
    toolbarRouteChanged();
    await waitSearchClosed();
  });

  it("is not brought back by a saved picker from before the search", async () => {
    await stopToolbar();
    await writeUiRecord(uiAddress({ view: "toolbar", kind: "menu", sub: "jump" }), {
      open: true, select: "project", list: "projects", query: "mas",
    });
    await initToolbar();
    expect(menu()).toBeNull();
    expect(searchDialog()).toBeNull();
    expect(searchButton().getAttribute("aria-expanded")).toBe("false");
  });
});

// Open results are reconciled row by row, not rewritten: a feed tick that says
// what the last one said touches nothing, and one that changes a single row
// touches only that row. The box being typed into, and the caret in it, outlive
// every poll.
describe("the search's paint", () => {
  /** Everything the DOM under `target` did while `act` ran. */
  const churn = async (target, act) => {
    const seen = [];
    const observer = new MutationObserver((records) => seen.push(...records));
    observer.observe(target, { childList: true, subtree: true, attributes: true, characterData: true });
    await act();
    seen.push(...observer.takeRecords());
    observer.disconnect();
    return seen;
  };
  const element = () => document.querySelector(".global-search");

  const quiet = feed;
  afterAll(() => {
    feed = quiet;
  });

  it("touches nothing when the feed repeats what it already said", async () => {
    openSearch();
    expect(await churn(element(), () => refreshFeed())).toEqual([]);
    expect(searchButton().getAttribute("aria-expanded")).toBe("true");
  });

  it("updates one row's badge without replacing the box or any row", async () => {
    const original = feed;
    feed = {
      ...original,
      projects: original.projects.map((project) => project.projectKey === "dev-1/p1" ? { ...project, entity_id: "project-agent-p1" } : project),
      items: [{ ...original.items[0], entity_id: "project-agent-p1" }, original.items[1]],
    };
    await refreshFeed();
    openSearch();
    const box = searchBox();
    const rows = foundRows("project");
    const records = await churn(element(), () => {
      feed = { ...feed, items: [{ ...feed.items[0], unread: true, unread_count: 3 }, feed.items[1]] };
      return refreshFeed();
    });
    expect(searchBox()).toBe(box);
    expect(foundRows("project")).toEqual(rows);
    expect(records.length).toBeGreaterThan(0);
    expect(records.every((record) => foundRow("project", "dev-1/p1").contains(record.target))).toBe(true);
    feed = original;
    await refreshFeed();
  });
});

describe("creating from the menu", () => {
  // A workspace is the only thing the bar creates, and it creates it on the
  // machine the scoped project is on — the bare id it is given means nothing
  // anywhere else.
  it("creates in the project the menu is scoped to, even with no workspace in it", async () => {
    workshopHolds({ p1: [] });
    await standOnWorkspace();
    openPicker().querySelector('[data-create="workspace"]').click();
    expect(openCreateWorkspaceWizard).toHaveBeenCalledWith({
      projectId: "p1",
      deviceId: "dev-1",
      projectName: "relaydb",
      fixedProject: true,
      navigate: expect.any(Function),
    });
    await waitMenuClosed();
  });

  it("creates in the local route's project on its own device", async () => {
    feed = {
      items: [],
      projects: [
        { id: "p1", deviceId: "dev-1", projectKey: "dev-1/p1", name: "relaydb", path: "/repos/relaydb" },
        { id: "p1", deviceId: "dev-2", projectKey: "dev-2/p1", name: "their relaydb" },
      ],
    };
    await refreshFeed();
    App.route = { name: "project", deviceId: "dev-2", projectId: "p1" };
    toolbarRouteChanged();
    const local = openPicker();
    local.querySelector('[data-create="workspace"]').click();
    expect(openCreateWorkspaceWizard).toHaveBeenCalledWith({
      projectId: "p1", deviceId: "dev-2", projectName: "their relaydb", fixedProject: true, navigate: expect.any(Function),
    });
    feed = savedFeed;
    await refreshFeed();
  });

  it("opens the target picker when the account has no current project", async () => {
    feed = { items: [], projects: [] };
    await refreshFeed();
    await standOnWorkspace();
    openPicker();
    expect(newWorkspaceLabel()).toBe("New workspace…");
    newWorkspace().click();
    await vi.waitFor(()=>expect(openCreateWorkspaceWizard).toHaveBeenCalledWith(expect.objectContaining({ fixedProject: false })));
    expect(notifyError).not.toHaveBeenCalled();
    feed = savedFeed;
    await refreshFeed();
  });
  it("keeps the old no-project refusal when no device supports environments", async () => {
    await stopToolbar();
    for (const deviceId of ["dev-1", "dev-2"]) await writeCached({deviceId,entityId:"",kind:"environment-support"}, {list:false,createProject:false});
    const original=feed;feed={items:[],projects:[],workspaces:[]};
    try {
      await initToolbar();await standOnWorkspace();
      openPicker().querySelector('[data-create="workspace"]').click();
      await vi.waitFor(()=>expect(notifyError).toHaveBeenCalledWith("No project to create in.","Add a project in Settings first."));
      expect(openCreateWorkspaceWizard).not.toHaveBeenCalled();
    } finally {feed=original;await refreshFeed();}
  });

});

describe("global workspace creation shortcut", () => {
  const press = (target, options = {}) => {
    const event = new KeyboardEvent("keydown", { key: "n", ctrlKey: true, bubbles: true, cancelable: true, ...options });
    target.dispatchEvent(event);
    return event;
  };

  it.each(["ctrlKey", "metaKey"])("opens the target picker with %s-N and retains the current project as fallback", async (modifier) => {
    await standOnWorkspace();
    const event = press(document, { ctrlKey: false, [modifier]: true });
    expect(event.defaultPrevented).toBe(true);
    expect(openCreateWorkspaceWizard).toHaveBeenCalledExactlyOnceWith({
      projectId: "p1", deviceId: "dev-1", projectName: "relaydb", fixedProject: false,
      fromShortcut: true, navigate: expect.any(Function),
    });
    expect(menu()).toBeNull();
  });

  it.each(["ctrlKey","metaKey"])("does not claim %s-N on an old bridge", async modifier => {
    await stopToolbar();
    await writeCached({deviceId:"dev-1",entityId:"",kind:"environment-support"},{list:false,createProject:false});
    await initToolbar();
    const event=press(document,{ctrlKey:false,[modifier]:true});
    expect(event.defaultPrevented).toBe(false);
    expect(openCreateWorkspaceWizard).not.toHaveBeenCalled();
  });

  it("learns shortcut support from a cached capability update", async () => {
    await stopToolbar();
    await writeCached({deviceId:"dev-1",entityId:"",kind:"environment-support"},{list:false,createProject:false});
    await initToolbar();
    expect(press(document).defaultPrevented).toBe(false);
    await writeCached({deviceId:"dev-1",entityId:"",kind:"environment-support"},{list:true,createProject:true});
    await vi.waitFor(()=>{
      expect(press(document).defaultPrevented).toBe(true);
      expect(openCreateWorkspaceWizard).toHaveBeenCalledTimes(1);
    });
  });

  it.each(["input", "textarea", "select", '[contenteditable="true"]', ".terminal", "[data-terminal]"])("leaves typing in %s alone", (selector) => {
    const host = document.createElement("div");
    if (selector.startsWith("[")) host.setAttribute(selector.includes("contenteditable") ? "contenteditable" : "data-terminal", "true");
    else if (selector.startsWith(".")) host.className = selector.slice(1);
    else host.appendChild(document.createElement(selector));
    document.body.appendChild(host);
    try {
      const event = press(host.querySelector(selector) || host);
      expect(event.defaultPrevented).toBe(false);
      expect(openCreateWorkspaceWizard).not.toHaveBeenCalled();
    } finally { host.remove(); }
  });

  it.each([{ altKey: true }, { isComposing: true }])("ignores another shortcut or an unfinished composition: %j", (options) => {
    expect(press(document, options).defaultPrevented).toBe(false);
    expect(openCreateWorkspaceWizard).not.toHaveBeenCalled();
  });

  it("leaves a previously handled event alone", () => {
    const event = new KeyboardEvent("keydown", { key: "n", ctrlKey: true, bubbles: true, cancelable: true });
    event.preventDefault();
    document.dispatchEvent(event);
    expect(openCreateWorkspaceWizard).not.toHaveBeenCalled();
  });

  it("leaves an open dialog in control of the keyboard", () => {
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    document.body.appendChild(dialog);
    try {
      expect(press(document).defaultPrevented).toBe(false);
      expect(openCreateWorkspaceWizard).not.toHaveBeenCalled();
    } finally { dialog.remove(); }
  });

  it.each(["ctrlKey", "metaKey"])("opens the search in the middle of the window with %s-K", async (modifier) => {
    const event = press(document, { key: "k", ctrlKey: false, [modifier]: true });
    expect(event.defaultPrevented).toBe(true);
    expect(searchDialog().contains(searchBox())).toBe(true);
    expect(document.activeElement).toBe(searchBox());
    expect(searchButton().getAttribute("aria-expanded")).toBe("false");
    expect(openCreateWorkspaceWizard).not.toHaveBeenCalled();
    pressInSearch("Escape");
    await waitSearchClosed();
  });

  it.each(["hidden", "inert", "absent"])("opens the search with the Inbox header %s, and gives the focus back", async (state) => {
    const header = searchButton().parentElement;
    const previous = agentsControl();
    if (state === "absent") header.replaceChildren();
    else header.setAttribute(state, "");
    previous.focus();
    try {
      expect(press(previous, { key: "k" }).defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(searchBox());
      pressInSearch("Escape");
      await vi.waitFor(() => expect(searchDialog()).toBeNull());
      expect(document.activeElement).toBe(previous);
    } finally { header.removeAttribute(state); }
  });

  it("opens the search over a drafted message and hands the draft back", async () => {
    const draft = document.createElement("textarea");
    draft.value = "half a thought";
    document.body.append(draft);
    draft.focus();
    draft.setSelectionRange(4, 6);
    try {
      expect(press(draft, { key: "k" }).defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(searchBox());
      pressInSearch("Escape");
      await vi.waitFor(() => expect(document.activeElement).toBe(draft));
      expect([draft.value, draft.selectionStart, draft.selectionEnd]).toEqual(["half a thought", 4, 6]);
    } finally { draft.remove(); }
  });

  it("puts the workspace picker away for the search", async () => {
    await standOnWorkspace();
    openPicker();
    expect(press(document.activeElement, { key: "k" }).defaultPrevented).toBe(true);
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(searchBox());
  });

  it("leaves Ctrl+K to another dialog that has the window", () => {
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-modal", "true");
    document.body.append(dialog);
    try {
      expect(press(document, { key: "k" }).defaultPrevented).toBe(false);
      expect(searchDialog()).toBeNull();
    } finally { dialog.remove(); }
  });
});

describe("the unread counters on search results", () => {
  const quiet = feed;
  const badge = (kind, key) => foundRow(kind, key).querySelector(".badge")?.textContent ?? "";

  beforeEach(async () => {
    const conversation = (projectId, entityId, unread) => ({
      kind: "branch", deviceId: "dev-1", projectKey: `dev-1/${projectId}`,
      project_id: projectId, entity_id: entityId, unread_count: unread,
    });
    feed = {
      ...quiet,
      projects: quiet.projects.map((project) => ({ ...project, entity_id: `project-agent-${project.id}` })),
      workspaces: [stampWorkspace({ ...payments, entity_id: "workspace-agent" }, "dev-1")],
      items: [
        ...quiet.items,
        conversation("p1", "project-agent-p1", 2),
        conversation("p2", "project-agent-p2", 4),
        conversation("p1", "workspace-agent", 3),
      ],
    };
    await refreshFeed();
  });

  afterAll(() => {
    feed = quiet;
  });

  it("counts each project by the unread of the work inside it", () => {
    openSearch();
    expect([badge("project", "dev-1/p2"), badge("project", "dev-1/p1"), badge("workspace", "dev-1/ws-1")]).toEqual(["4", "5", "3"]);
  });

  it("wears no counter anywhere once everything has been read", async () => {
    feed = quiet;
    await refreshFeed();
    openSearch();
    expect([badge("project", "dev-1/p2"), badge("project", "dev-1/p1")]).toEqual(["", ""]);
  });
});

describe("an account with more than one device", () => {
  // Every machine mints a `p1`: the device is part of which project a row is.
  const alsoOnLaptop = async () => {
    feed = {
      items: [...savedFeed.items],
      projects: [...savedFeed.projects, { id: "p1", name: "relaydb", deviceId: "dev-2", projectKey: "dev-2/p1" }],
    };
    await refreshFeed();
  };
  afterEach(async () => {
    await rememberDeviceFilter([]);
    feed = savedFeed;
    await refreshFeed();
  });

  it("finds every device's projects, naming the device on each", async () => {
    await alsoOnLaptop();
    openSearch();
    searchFor("relaydb");
    expect(foundKeys("project").sort()).toEqual(["dev-1/p1", "dev-2/p1"]);
    expect(foundRow("project", "dev-1/p1").textContent).toContain("workshop");
    expect(foundRow("project", "dev-2/p1").textContent).toContain("laptop");
  });

  it("searches every device whatever the Inbox is filtered to", async () => {
    await alsoOnLaptop();
    const standing = App.route;
    await rememberDeviceFilter(["dev-2"]);
    openSearch();
    expect(foundKeys("project").sort()).toEqual(["dev-1/p1", "dev-1/p2", "dev-2/p1"]);
    expect(App.route).toBe(standing);
    expect(names()).toEqual(["relaydb", "build/login"]);
    expect(bar().querySelector(".chat-head-device").textContent).toBe("workshop");
  });

  it("opens a project on its own device when wire IDs collide", async () => {
    await alsoOnLaptop();
    openSearch();
    searchFor("relaydb");
    foundRow("project", "dev-2/p1").click();
    await waitSearchClosed();
    await vi.waitFor(() => expect(routeFromHash(location.hash)).toMatchObject({ name: "project", deviceId: "dev-2", projectId: "p1", tab: "tasks" }));
  });
});


describe("cached environment navigation", () => {
  const enable = async () => {
    feed = { ...savedFeed, projects: savedFeed.projects.map(project => ({ ...project, environment_id: "env", last_activity_ms: NOW, added_sources: project.id === "p1" ? [{ id: "extra" }] : [] })) };
    workshopHolds({ p1: [payments, { ...payments, id: "finished", workspace_id: "finished", name: "Finished work", status: "finished" }] });
    await writeCached({ deviceId: "dev-1", entityId: "", kind: "environments" }, [{ environment_id: "env", name: "Shared environment", project_ids: ["p1", "p2"] }]);
    await writeCached({ deviceId: "dev-1", entityId: "", kind: "environment-support" }, { list: true, createProject: true });
    await refreshFeed();
    await vi.waitFor(() => expect(bar().querySelector(".tb-environment")?.textContent).toBe("Shared environment"));
  };
  afterAll(() => { feed = savedFeed; });

  it("paints E › P from cache and drops E when exactly one project remains", async () => {
    await enable();
    const crumb = bar().querySelector("[data-project-return]");
    expect(crumb.firstElementChild.matches('.identity-badge[data-kind="project"]')).toBe(true);
    expect(crumb.firstElementChild.textContent).toBe("");
    expect(crumb.firstElementChild.querySelector('[data-glyph]').dataset.glyph).toBe("RE");
    expect(crumb.firstElementChild.getAttribute("aria-hidden")).toBe("true");
    expect(crumb.textContent).toContain("Shared environment › relaydb");
    feed = { ...feed, projects: feed.projects.filter(project => project.id === "p1") };
    await writeCached({ deviceId: "dev-1", entityId: "", kind: "environments" }, [{ environment_id: "env", name: "Shared environment", project_ids: ["p1"] }]);
    await refreshFeed();
    await vi.waitFor(() => expect(bar().querySelector(".tb-environment")).toBeNull());
    expect(bar().querySelector("[data-project-return]").textContent).toContain("relaydb");
  });

  it("shows environment and folder context on project results", async () => {
    await enable();
    openSearch();
    expect(foundRow("project", "dev-1/p1").textContent).toContain("Shared environment");
    expect(foundRow("project", "dev-1/p1").textContent).toContain("+1 folder");
  });

  it("folds finished workspaces, exposes them to search and creates in the fixed project", async () => {
    await enable();
    await standOnWorkspace();
    const popup = openPicker();
    expect(listedWorkspaces()).toEqual(["payment-work"]);
    expect(popup.querySelector(".tb-workspace-group .tb-workspace-icon svg")).not.toBeNull();
    expect(popup.querySelector("[data-finished-fold]").getAttribute("aria-expanded")).toBe("false");
    popup.querySelector("[data-finished-fold]").click();
    expect(listedWorkspaces()).toEqual(["payment-work", "Finished work"]);
    popup.querySelector(".tb-filter").value = "Finished";
    popup.querySelector(".tb-filter").dispatchEvent(new Event("input"));
    expect(listedWorkspaces()).toEqual(["Finished work"]);
    expect(newWorkspaceLabel()).toBe("New workspace in relaydb · workshop");
    popup.querySelector('[data-create="workspace"]').click();
    expect(openCreateWorkspaceWizard).toHaveBeenCalledWith(expect.objectContaining({ projectId: "p1", deviceId: "dev-1", fixedProject: true }));
  });
});

it("keeps the open search node, focus and caret across a cached environment change", async () => {
  feed = { ...savedFeed, projects: savedFeed.projects.map((project) => ({ ...project, environment_id: "env" })) };
  await refreshFeed();
  openSearch();
  const input = searchBox();
  searchFor("rel");
  input.setSelectionRange(1, 2);
  await writeCached({ deviceId: "dev-1", entityId: "", kind: "environments" }, [{ environment_id: "env", name: "Shared environment", project_ids: ["p1", "p2"] }]);
  await writeCached({ deviceId: "dev-1", entityId: "", kind: "environment-support" }, { list: true, createProject: true });
  await vi.waitFor(() => expect(foundRow("project", "dev-1/p1").textContent).toContain("Shared environment"));
  expect(searchBox()).toBe(input);
  expect(document.activeElement).toBe(input);
  expect([input.selectionStart, input.selectionEnd]).toEqual([1, 2]);
  feed = savedFeed;
  await refreshFeed();
});

describe("a device read still out when the toolbar stops", () => {
  const address = Object.getOwnPropertyDescriptor(globalThis, "document");
  const unhandled = [];
  const noteUnhandled = (reason) => unhandled.push(reason);

  it("draws nothing, even with the document gone", async () => {
    // The toolbar hears the change first, so its read has begun by the time
    // this listener stops it and takes the document away.
    const stopListening = onDevicesChanged(() => {
      void stopToolbar();
      delete globalThis.document;
    });
    process.on("unhandledRejection", noteUnhandled);
    try {
      await cacheRenamedDevice("dev-1", "renamed");
      await vi.waitFor(() => expect(globalThis.document).toBeUndefined());
      await new Promise((done) => setTimeout(done, 50));
    } finally {
      Object.defineProperty(globalThis, "document", address);
      stopListening();
      process.off("unhandledRejection", noteUnhandled);
    }
    expect(unhandled).toEqual([]);
  });
});

describe("review regressions", () => {
  const seed = async () => {
    feed = { ...savedFeed, projects: savedFeed.projects.map(project => ({ ...project, environment_id: "env", last_activity_ms: 10 })) };
    workshopHolds({ p1: [payments, { ...payments, id: "other", workspace_id: "other", name: "Other work", last_activity_ms: 10 }] });
    await writeCached({ deviceId: "dev-1", entityId: "", kind: "environments" }, [{ environment_id: "env", name: "Shared", project_ids: ["p1", "p2"] }]);
    await refreshFeed();
  };
  const support = async value => {
    await writeCached({ deviceId: "dev-1", entityId: "", kind: "environment-support" }, { list: value, createProject: value });
    await vi.waitFor(() => expect(!!bar().querySelector(".tb-environment")).toBe(value));
  };
  afterAll(() => { feed = savedFeed; });

  it("retains mounted crumb prefixes and focused trigger when a capable environment is renamed", async () => {
    await seed();
    await support(true);
    const crumb = bar().querySelector("[data-project-return]");
    const selectors = [".identity-kind", ".tb-environment", ".tb-environment-sep", ".tb-name"];
    const nodes = selectors.map(selector => crumb.querySelector(selector));
    const trigger = agentsControl();
    trigger.focus();
    const assertRetainedAndVisible = () => {
      selectors.forEach((selector, index) => {
        const node = crumb.querySelector(selector);
        expect(node).toBe(nodes[index]);
        expect(node.isConnected).toBe(true);
        expect(node.closest("[hidden]")).toBeNull();
        expect(getComputedStyle(node).display).not.toBe("none");
        expect(getComputedStyle(node).visibility).toBe("visible");
      });
      expect(document.activeElement).toBe(trigger);
    };
    assertRetainedAndVisible();
    await writeCached({ deviceId: "dev-1", entityId: "", kind: "environments" }, [
      { environment_id: "env", name: "Renamed environment", project_ids: ["p1", "p2"] },
    ]);
    await vi.waitFor(() => expect(nodes[1].textContent).toBe("Renamed environment"));
    expect(crumb.textContent).toContain("Renamed environment › relaydb");
    assertRetainedAndVisible();
  });

  it.each(["project", "workspace"])("preserves every mounted toolbar node and focused local control on the %s across both capability directions", async select => {
    await seed();
    if (select === "workspace") await standOnWorkspace();
    else {
      App.route = { name: "project", deviceId: "dev-1", projectId: "p1" };
      toolbarRouteChanged();
      await flush();
    }
    const original = [...bar().querySelectorAll("*")];
    const toolbar = bar();
    const trigger = agentsControl();
    trigger.focus();
    await support(true);
    expect(bar()).toBe(toolbar);
    expect(original.every(node => node.isConnected && toolbar.contains(node))).toBe(true);
    expect(agentsControl()).toBe(trigger);
    expect(document.activeElement).toBe(trigger);
    await support(false);
    expect(bar()).toBe(toolbar);
    expect([...bar().querySelectorAll("*")]).toEqual(original);
    expect(document.activeElement).toBe(trigger);
  });

  it("holds open project results still while new activity lands, and leads with it next time", async () => {
    await seed(); await support(true);
    openSearch();
    const rows = foundRows("project");
    expect(foundKeys("project")).toEqual(["dev-1/p2", "dev-1/p1"]);
    feed = { ...feed, projects: feed.projects.map((project) => project.id === "p1" ? { ...project, last_activity_ms: NOW } : project) };
    await refreshFeed();
    expect(foundRows("project")).toEqual(rows);
    expect(document.activeElement).toBe(searchBox());
    pressInSearch("Escape");
    openSearch();
    expect(foundKeys("project")).toEqual(["dev-1/p1", "dev-1/p2"]);
  });

  it("ignores workspace activity and reorders by a new message only on the next opening", async () => {
    await seed(); await support(true);
    App.route = { name: "project", deviceId: "dev-1", projectId: "p1" }; toolbarRouteChanged();
    const update = async (activity, message) => {
      feed = { ...feed, runs: [{
        entity_id: "payment-run", project_id: "p1", deviceId: "dev-1", projectKey: "dev-1/p1",
        agents: [{ id: "builder", name: "Builder", watched: true, last_message_at: message }],
      }] };
      workshopHolds({ p1: [
        { ...payments, entity_id: "payment-run", last_activity_ms: activity },
        { ...payments, id: "other", workspace_id: "other", name: "Other work", last_activity_ms: 10 },
      ] });
      await refreshFeed();
    };
    await update(5, null);
    openPicker();
    expect(listedWorkspaces()).toEqual(["Other work", "payment-work"]);
    await update(30, null);
    expect(listedWorkspaces()).toEqual(["Other work", "payment-work"]);
    agentsControl().click();
    const popup = openPicker();
    expect(listedWorkspaces()).toEqual(["Other work", "payment-work"]);
    const input = popup.querySelector(".tb-filter");
    const rows = new Map(groupedRows("[data-workspace]").map(row => [row.dataset.workspace, row]));
    await update(30, ago(1));
    expect(listedWorkspaces()).toEqual(["Other work", "payment-work"]);
    for (const row of groupedRows("[data-workspace]")) expect(row).toBe(rows.get(row.dataset.workspace));
    expect(popup.querySelector(".tb-filter")).toBe(input);
    expect(document.activeElement).toBe(input);
    agentsControl().click();
    openPicker();
    expect(listedWorkspaces()).toEqual(["payment-work", "Other work"]);
  });
});


it("breaks ties by the latest visit, on the next opening and never under the reader", async () => {
  feed = { ...savedFeed, projects: savedFeed.projects.map(project => ({ ...project, environment_id: "env" })) };
  workshopHolds({ p1: [{ ...payments, last_activity_ms: 10 }, { ...payments, id: "other", workspace_id: "other", name: "Other work", last_activity_ms: 10 }] });
  await writeCached({ deviceId: "dev-1", entityId: "", kind: "environment-support" }, { list: true, createProject: true });
  App.route = { name: "project", deviceId: "dev-1", projectId: "p1" }; toolbarRouteChanged();
  await refreshFeed();
  const visit = (key, at) => writeUiRecord(uiAddress({ view: "navigation", kind: "history", sub: "visits" }), [{ kind: "workspace", key, at }]);
  const reopened = () => {
    if (menu()) agentsControl().click();
    openPicker();
    return listedWorkspaces();
  };
  await visit("dev-1/ws-1", NOW - 1);
  await vi.waitFor(() => expect(reopened()).toEqual(["payment-work", "Other work"]));
  const rows = groupedRows("[data-workspace]");
  await visit("dev-1/other", NOW);
  await new Promise((done) => setTimeout(done, 50));
  expect(groupedRows("[data-workspace]")).toEqual(rows);
  expect(document.activeElement).toBe(menu().querySelector(".tb-filter"));
  expect(reopened()).toEqual(["Other work", "payment-work"]);
});

describe("the agents in the menu", () => {
  const person = (id, name, fields = {}) => ({ id, name, provider: "claude", state: "idle", watched: true, last_message_at: ago(100), ...fields });
  const holds = (projectAgents, workspaceAgents) => {
    const inWorkspaces = Object.entries(workspaceAgents);
    feed = {
      ...savedFeed,
      projects: savedFeed.projects.map((project) => project.id === "p1"
        ? { ...project, entity_id: "own-run", projectRoster: { agents: projectAgents, pinned_agent_id: "lead" } } : project),
      runs: inWorkspaces.map(([id, agents]) => ({ entity_id: `run-${id}`, project_id: "p1", deviceId: "dev-1", projectKey: "dev-1/p1", agents })),
    };
    workshopHolds({ p1: inWorkspaces.map(([id]) => ({ ...payments, id, workspace_id: id, entity_id: `run-${id}`, name: id === "ws-1" ? "payment-work" : id })) });
  };
  const seed = () => holds(
    [person("late", "Late arrival", { last_message_at: ago(1) }), person("lead", "Coordinator"), person("quiet", "Quiet helper", { watched: false })],
    {
      "ws-1": [person("builder", "Builder", { working: true, unread_count: 2 })],
      busy: [person("tester", "Tester", { last_message_at: ago(5) }), person("shade", "Shade", { watched: false, last_message_at: ago(1) })],
      hidden: [person("ghost", "Ghost", { watched: false, last_message_at: ago(50) })],
    },
  );
  const listed = () => groupedRows(".tb-workspaces-heading, .tb-workspace-group, .tb-agent-row").map((row) => row.querySelector(".mt").textContent);
  const checkbox = () => menu().querySelector("[data-background-agents]");
  const agentRow = (name) => groupedRows(".tb-agent-row").find((row) => row.querySelector(".mt").textContent === name);
  const adder = (owner) => menu().querySelector(`[data-new-agent="dev-1/${owner}"]`);
  const newAgent = () => menu().querySelector("[data-start-agent]");
  const counts = () => Object.fromEntries(groupedRows(".tb-workspace-group").map((row) => {
    const bubble = row.querySelector(".tb-agent-counts");
    return [row.querySelector(".mt").textContent, bubble && [...bubble.children].map((half) => half.textContent)];
  }));
  const press = (key) => document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  beforeEach(async () => { openInboxCreate.mockClear(); seed(); await standOnWorkspace(); });
  afterAll(() => { feed = savedFeed; });

  const FOREGROUND = ["Coordinator", "Late arrival", "Workspaces", "payment-work", "Builder", "busy", "Tester", "hidden"];

  it("lists project agents, then the current workspace, then the others by latest message", () => {
    openPicker();
    expect(listed()).toEqual(FOREGROUND);
    expect(groupedRows("[data-workspace]").map((link) => [link.textContent.trim(), link.getAttribute("aria-label")]))
      .toEqual([["", "Open workspace payment-work"], ["", "Open workspace busy"], ["", "Open workspace hidden"]]);
    expect(groupedRows(".tb-workspace-group").map((row) => row.textContent.replace(/\s+/g, " ").trim()))
      .toEqual(["payment-work 2 Current 1", "busy 11", "hidden 01"]);
    expect(agentRow("Builder").textContent.replace(/\s+/g, " ").trim()).toBe("Builder 2");
    expect(agentRow("Builder").querySelector(".badge").textContent).toBe("2");
  });

  it("marks an agent and its workspace with the alerts raised there beside the unread number", async () => {
    const raised = (fields, place) => alertOf({ ...fields, place: { project_id: "p1", ...place } });
    await cacheAlertSupport("dev-1");
    await writeAlerts("dev-1", [
      raised({ kind: "ask" }, { workspace_id: "ws-1", agent_id: "builder" }),
      raised({ kind: "update" }, { workspace_id: "hidden", agent_id: "ghost" }),
    ]);
    try {
      await vi.waitFor(() => expect(alertsAt("dev-1", "device")).toEqual({ asks: 1, updates: 1 }));
      openPicker();
      expect(agentRow("Builder").querySelector(".badge").textContent).toBe("?2");
      expect(agentRow("Builder").getAttribute("aria-label")).toBe("Builder, working, 1 question, 2 unread");
      expect(agentRow("Tester").querySelector(".badge")).toBeNull();
      expect(groupedRows(".tb-workspace-group").map((row) => [row.querySelector(".mt").textContent, row.querySelector(".badge")?.textContent]))
        .toEqual([["payment-work", "?2"], ["busy", undefined], ["hidden", "!"]]);
    } finally {
      await writeOpenAlerts("dev-1", { alerts: [], revision: 1_000_000 });
      await vi.waitFor(() => expect(alertsAt("dev-1", "device")).toEqual({ asks: 0, updates: 0 }));
    }
  });

  it("shows background agents only when asked, keeps every group in place, and forgets on closing", () => {
    openPicker();
    expect(checkbox().checked).toBe(false);
    expect(checkbox().closest("label").textContent.trim()).toBe("Show background agents");
    const box = checkbox();
    box.focus();
    box.click();
    expect(listed()).toEqual(["Coordinator", "Late arrival", "Quiet helper",
      "Workspaces", "payment-work", "Builder", "busy", "Shade", "Tester", "hidden", "Ghost"]);
    expect(checkbox()).toBe(box);
    expect(document.activeElement).toBe(box);
    box.click();
    expect(listed()).toEqual(FOREGROUND);
    box.click();
    agentsControl().click();
    openPicker();
    expect(checkbox().checked).toBe(false);
  });

  it("opens another workspace's agent and its owning page", async () => {
    const target = { name: "workspace", workspaceId: "busy", agent: "tester" };
    openPicker();
    expect(routeFromHash(agentRow("Tester").getAttribute("href"))).toMatchObject(target);
    agentRow("Tester").click();
    expect(menu()).toBeNull();
    await vi.waitFor(() => expect(App.route).toMatchObject(target));
  });

  it("opens the project agent over the workspace on screen, which stays", async () => {
    const target = { name: "project", projectId: "p1", agent: "lead" };
    const { hash } = location;
    openConversation.mockClear();
    openPicker();
    expect(routeFromHash(agentRow("Coordinator").getAttribute("href"))).toMatchObject(target);
    agentRow("Coordinator").click();
    expect(menu()).toBeNull();
    expect(openConversation).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ route: expect.objectContaining(target) }));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(location.hash).toBe(hash);
  });

  it("keeps the current chat when leaving the page is cancelled", async () => {
    const { hash } = location;
    App.routeLeaveGuard = async () => false;
    try {
      openPicker();
      agentRow("Tester").click();
      await new Promise(resolve => setTimeout(resolve, 0));
      openPicker();
      adder("busy").click();
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(location.hash).toBe(hash);
    } finally {
      App.routeLeaveGuard = null;
    }
  });

  it.each([["an agent", () => agentRow("Tester")], ["a +", () => adder("busy")]])("leaves a modified click on %s to the browser", (_, control) => {
    openPicker();
    const { hash } = location;
    const click = new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true });
    window.addEventListener("click", (event) => { expect(event.defaultPrevented).toBe(false); event.preventDefault(); }, { once: true });
    control().dispatchEvent(click);
    expect(location.hash).toBe(hash);
    expect(menu()).not.toBeNull();
  });

  it("opens a workspace none of whose agents are shown", async () => {
    openPicker().querySelector('[data-workspace="dev-1/hidden"]').click();
    await waitMenuClosed();
    await vi.waitFor(() => expect(routeFromHash(location.hash)).toMatchObject({ name: "workspace", workspaceId: "hidden" }));
  });

  it("searches agents and workspaces, and Enter opens what the words name", async () => {
    openPicker();
    searchPicker("tester");
    expect(listed()).toEqual(["Workspaces", "busy", "Tester"]);
    press("Enter");
    await vi.waitFor(() => expect(App.route).toMatchObject({ workspaceId: "busy", agent: "tester" }));
    openPicker();
    searchPicker("busy");
    expect(listed()).toEqual(["Workspaces", "busy", "Tester"]);
    press("Enter");
    await vi.waitFor(() => expect(routeFromHash(location.hash)).toMatchObject({ workspaceId: "busy" }));
  });

  it("points a hidden match at the checkbox and keeps its workspace open to choose", () => {
    openPicker();
    searchPicker("ghost");
    expect(listed()).toEqual(["Workspaces", "hidden"]);
    expect(groupedRows("[data-workspace]")).toHaveLength(1);
    expect(menu().querySelector(".tb-none").textContent).toBe("1 background agent matches. Select “Show background agents” to see it.");
    checkbox().click();
    expect(listed()).toEqual(["Workspaces", "hidden", "Ghost"]);
    expect(menu().querySelector(".tb-none")).toBeNull();
    searchPicker("nothing like it");
    expect(menu().querySelector(".tb-none").textContent).toBe("No agent or workspace by that name.");
  });

  it("updates an agent in place under a focused row, and appends one that arrives", async () => {
    openPicker();
    const row = agentRow("Builder");
    row.focus();
    holds(
      [person("late", "Late arrival"), person("lead", "Coordinator")],
      {
        "ws-1": [person("newer", "Newcomer", { last_message_at: ago(0) }), person("builder", "Builder", { state: "ended", ended_at: ago(0) })],
        busy: [person("tester", "Tester")],
        hidden: [person("ghost", "Ghost", { last_message_at: ago(0) })],
      },
    );
    await refreshFeed();
    expect(listed()).toEqual(["Coordinator", "Late arrival", "Workspaces", "payment-work", "Builder", "Newcomer", "busy", "Tester", "hidden", "Ghost"]);
    expect(agentRow("Builder")).toBe(row);
    expect(row.dataset.status).toBe("ended");
    expect(document.activeElement).toBe(row);
  });

  it.each([
    ["ws-1", "payment-work", { name: "workspace", workspaceId: "ws-1", newAgent: true }],
    ["busy", "busy", { name: "workspace", workspaceId: "busy", newAgent: true }],
  ])("starts an agent in %s from its +", async (owner, name, target) => {
    openPicker();
    const control = adder(owner);
    expect(control.getAttribute("aria-label")).toBe(`Add an agent to ${name}`);
    expect(routeFromHash(control.getAttribute("href"))).toMatchObject(target);
    control.click();
    expect(menu()).toBeNull();
    await vi.waitFor(() => expect(App.route).toMatchObject(target));
    expect(App.route.agent).toBeFalsy();
  });

  it.each([
    ["working", { working: true, unread_count: 2 }, "Builder, working, 2 unread"],
    ["working", { turn_open: false, agents_running: 1 }, "Builder, working"],
    ["failed", { start_error: "no binary", working: true }, "Builder, failed to start"],
    ["failed", { unread_count: 1, unread_reason: "run_failed", working: true }, "Builder, failed, 1 unread"],
    ["failed", { unread_count: 1, unread_reason: "run_failed", state: "ended" }, "Builder, failed, 1 unread"],
    ["starting", { state: "starting" }, "Builder, starting"],
    ["ended", { state: "ended", unread_count: 1 }, "Builder, ended, 1 unread"],
    ["idle", { unread_count: 4 }, "Builder, idle, 4 unread"],
    ["idle", {}, "Builder, idle"],
  ])("says an agent is %s with its robot and in words only by name (%j)", (status, fields, label) => {
    holds([], { "ws-1": [person("builder", "Builder", fields)] });
    openPicker();
    const row = agentRow("Builder");
    expect(row.dataset.status).toBe(status);
    expect([row.getAttribute("aria-label"), row.title]).toEqual([label, label]);
    expect(row.textContent.replace(/\s+/g, " ").trim()).toBe(`Builder${fields.unread_count ? ` ${fields.unread_count}` : ""}`);
    expect([...row.children].map((part) => part.className)).toEqual(["tb-agent-icon", "mt", "tb-agent-unread"]);
  });

  it("draws the agent icon on every agent, the project's own too, and with a + on every new-agent button", () => {
    openPicker();
    checkbox().click();
    const agents = groupedRows(".tb-agent-row");
    expect(agents).toHaveLength(7);
    for (const row of agents) expect(row.querySelector('[aria-hidden="true"] > svg.lucide-bot')).not.toBeNull();
    const adders = [newAgent(), ...groupedRows("[data-new-agent]")];
    expect(adders).toHaveLength(4);
    for (const control of adders) {
      expect(control.querySelector('.new-icon[aria-hidden="true"] > svg.lucide-bot')).not.toBeNull();
      expect(control.title).toBe(control.getAttribute("aria-label"));
    }
  });

  it("ends a workspace's row with its new-agent button, then a chevron that opens it", () => {
    openPicker();
    for (const row of groupedRows(".tb-workspace-group")) {
      const [adds, opens] = [...row.children].slice(-2);
      expect(adds.dataset.newAgent).toBe(opens.dataset.workspace);
      expect(opens.querySelector("svg.lucide-chevron-right")).not.toBeNull();
    }
    expect(groupedRows(".tb-workspace-group")[0].querySelector(".tb-current").textContent).toContain("Current");
  });

  it("branches the agents of a workspace, and no others, off its row", () => {
    openPicker();
    expect(labels(".tb-branch")).toEqual(["Builder", "Tester"]);
  });

  it("says how many agents a workspace has, and how many in the background", () => {
    holds([], {
      "ws-1": [person("a", "Ana"), person("b", "Bo"), person("c", "Cy", { watched: false })],
      quiet: [person("d", "Di", { watched: false }), person("e", "Ed", { watched: false })],
      plain: [person("f", "Fay")], empty: [],
    });
    openPicker();
    const all = { "payment-work": ["2", "1"], quiet: ["0", "2"], plain: ["1"], empty: null };
    expect(counts()).toEqual(all);
    const said = groupedRows(".tb-agent-counts").map((bubble) => [bubble.getAttribute("role"), bubble.title, bubble.getAttribute("aria-label")]);
    expect(said).toEqual(expect.arrayContaining(["2 agents, 1 background agent", "0 agents, 2 background agents", "1 agent"]
      .map((text) => ["img", text, text])));
    expect(menu().querySelector(".tb-agent-counts").closest("a, button")).toBeNull();
    checkbox().click();
    expect(counts()).toEqual(all);
    searchPicker("ana");
    expect(counts()).toEqual({ "payment-work": ["2", "1"] });
    checkbox().click();
    expect(counts()).toEqual({ "payment-work": ["2", "1"] });
  });

  it("keeps a New agent button beside the search, whatever is listed", async () => {
    openPicker();
    const button = newAgent();
    expect(button.getAttribute("aria-label")).toBe("New agent");
    expect(button.previousElementSibling.contains(menu().querySelector(".tb-filter"))).toBe(true);
    searchPicker("nothing like it");
    expect(newAgent()).toBe(button);
    searchPicker("");
    holds([], { "ws-1": [] });
    await refreshFeed();
    expect(newAgent()).toBe(button);
    expect(listed()).toEqual(["Workspaces", "payment-work"]);
  });

  it("opens the new-agent form on the menu's project, and goes to the agent it makes", async () => {
    const trigger = agentsControl();
    openPicker();
    newAgent().click();
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(trigger);
    await vi.waitFor(() => expect(openInboxCreate).toHaveBeenCalledOnce());
    const [kind, options] = openInboxCreate.mock.calls[0];
    expect(kind).toBe("agent");
    expect(options).toMatchObject({ projectKey: "dev-1/p1", anchor: trigger, projects: feed.projects, workspaces: feed.workspaces });
    expect(options.getProjects()).toBe(feed.projects);
    options.navigate({ name: "workspace", deviceId: "dev-1", projectId: "p1", workspaceId: "busy", tab: "changes", agent: "made" });
    await vi.waitFor(() => expect(App.route).toMatchObject({ workspaceId: "busy", agent: "made" }));
  });

  it("does not open the form over a menu opened since", async () => {
    openPicker();
    newAgent().click();
    openPicker();
    await flush(); await flush();
    expect(openInboxCreate).not.toHaveBeenCalled();
  });

  it("tabs from the search to New agent, then the list, whose rows the arrows still walk", () => {
    openPicker();
    press("Tab");
    expect(document.activeElement).toBe(newAgent());
    press("Tab");
    expect(document.activeElement).toBe(agentRow("Coordinator"));
    newAgent().focus();
    press("ArrowDown");
    expect(document.activeElement).toBe(agentRow("Coordinator"));
  });

  it("opens the first place listed on Enter with nothing searched, never a new agent", async () => {
    holds([], { busy: [] });
    await refreshFeed();
    openPicker();
    press("Enter");
    await waitMenuClosed();
    await vi.waitFor(() => expect(routeFromHash(location.hash)).toMatchObject({ workspaceId: "busy" }));
    expect(App.route.newAgent).toBeFalsy();
  });

  it("offers no + in a workspace that takes no agents, and refuses one that stops taking them", async () => {
    const withStatus = (status) => workshopHolds({ p1: [payments, { ...payments, id: "other", workspace_id: "other", name: "other", status }] });
    withStatus("ready");
    await refreshFeed();
    openPicker();
    const stale = adder("other").cloneNode(true);
    withStatus("recovery_blocked");
    await refreshFeed();
    expect(adder("other")).toBeNull();
    expect(groupedRows("[data-workspace]")).toHaveLength(2);
    const { hash } = location;
    menu().querySelector(".tbmenu-list").append(stale);
    stale.click();
    expect(notifyError).toHaveBeenCalledWith("An agent can't be added there now.", expect.any(String));
    expect(location.hash).toBe(hash);
  });

  it("reaches a + with Tab, walks on from its row, and keeps focus on it through an update", async () => {
    openPicker();
    agentRow("Builder").focus();
    press("Tab");
    expect(document.activeElement).toBe(adder("busy"));
    press("Tab");
    expect(document.activeElement.dataset.workspace).toBe("dev-1/busy");
    adder("busy").focus();
    holds([person("lead", "Coordinator")], { "ws-1": [], busy: [person("tester", "Tester")] });
    feed.workspaces = feed.workspaces.map((row) => (row.id === "busy" ? { ...row, name: "renamed" } : row));
    await refreshFeed();
    expect(adder("busy").getAttribute("aria-label")).toBe("Add an agent to renamed");
    expect(adder("busy")).toBe(document.activeElement);
    press("ArrowDown");
    expect(document.activeElement).toBe(agentRow("Tester"));
  });

  it("walks agents and workspace links with the arrow keys", () => {
    openPicker();
    const walked = [];
    for (let step = 0; step < 4; step += 1) {
      press("ArrowDown");
      walked.push(document.activeElement.querySelector(".mt")?.textContent || document.activeElement.getAttribute("aria-label"));
    }
    expect(walked).toEqual(["Coordinator", "Late arrival", "Open workspace payment-work", "Builder"]);
  });
});
