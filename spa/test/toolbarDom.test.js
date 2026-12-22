// @vitest-environment jsdom
// The view-area toolbar: real route ancestry, independent global and sibling
// controls, and cached destination rows from the machine the route names.

import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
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

const { App } = await import("../src/app.js");
const { clearToolbarVerb, initToolbar, openJumpFrom, setToolbarVerb, stopToolbar, toolbarRouteChanged } = await import("../src/core/toolbar.js");
const { routeFromHash } = await import("../src/core/router.js");
const { adoptDeviceSession } = await import("../src/core/deviceContexts.js");
const { rememberDeviceFilter } = await import("../src/core/deviceFilter.js");
const { stampWorkspace } = await import("../src/core/feedMerge.js");
const { writeCached, wipeCache } = await import("../src/core/localCache.js");
const { readUiRecord, writeUiRecord, wipeUiRecords } = await import("../src/core/localUiStore.js");
const { uiAddress } = await import("../src/core/localUiState.js");
const { rememberProjectRailRoute } = await import("../src/core/projectRailState.js");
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
  .filter((name) => App.route.name === "workspace" || !name.closest('[data-select="workspace"]'))
  .map((name) => name.textContent);
const panelJump = () => document.querySelector("[data-inbox-jump]");
const workspaceSwitcher = () => bar().querySelector('[data-select="workspace"]');
const pickerTrigger = (which) => which === "workspace" ? workspaceSwitcher() : panelJump();
const openJump = async (which = "project") => {
  pickerTrigger(which).click();
  // Keep this before the first await: a touch gesture must focus search in
  // its activating turn, before UI-store work can consume the gesture.
  expect(document.activeElement).toBe(menu()?.querySelector(".tb-filter"));
  const list = { project: "projects", workspace: "workspaces" }[which];
  await vi.waitFor(() => expect(menu()?.dataset.list).toBe(list));
  return menu();
};
const waitMenuList = (list) => vi.waitFor(() => expect(menu()?.dataset.list).toBe(list));
const waitMenuClosed = () => vi.waitFor(() => expect(menu()).toBeNull());
const groupedRows = (selector) => [...menu().querySelectorAll(selector)].filter((row) => !row.hasAttribute("data-visit"));
const labels = (selector) => groupedRows(selector).map((row) => row.querySelector(".mt").textContent);
const projectKeys = () => groupedRows("[data-project]").map((row) => row.dataset.project);
function searchPicker(value) {
  const filter = menu().querySelector(".tb-filter");
  filter.value = value;
  filter.dispatchEvent(new Event("input"));
}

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
  header.innerHTML = '<button type="button" data-inbox-jump aria-label="Jump to a project, workspace or task"></button>';
  panelJump().onclick = () => openJumpFrom(panelJump());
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
  await rememberDeviceFilter(null);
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

  it("keeps panel search without inventing a project ancestor on an account route", async () => {
    App.route = { name: "inbox" };
    toolbarRouteChanged();
    expect(names()).toEqual([]);
    expect(bar().querySelector(".tb-project")).toBeNull();
    expect(panelJump()).not.toBeNull();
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
    for (const tab of ["tasks", "changes", "files", "workspaces"]) {
      standOn({ name: "project", deviceId: "dev-1", projectId: "p1", tab });
      const project = bar().querySelector("[data-project-return]");
      expect(project.textContent.trim()).toBe("relaydb");
      expect(project.getAttribute("aria-label")).toBe("Open project workspace relaydb");
      expect(bar().querySelectorAll("button")).toHaveLength(1);
      expect(bar().querySelector('[data-select="workspace"]').getAttribute("aria-label")).toBe("Switch workspace in relaydb");
    }
  });

  it("keeps face tabs in the rail while offering a local workspace shortcut", async () => {
    standOn({ name: "project", deviceId: "dev-1", projectId: "p1" });
    expect(names()).toEqual(["relaydb"]);
    expect(bar().querySelector("[data-project-tab], [role='tablist']")).toBeNull();
    expect(bar().querySelector('[data-select="workspace"]').textContent).toContain("Workspaces");
    standOn({ name: "trackerTask", deviceId: "dev-1", projectId: "p1", taskId: "task-1" });
    expect(bar().querySelector("[data-project-tab], [role='tablist']")).toBeNull();
  });
});

describe("task ancestry from the URL", () => {
  it.each([
    [{ name: "trackerTask", deviceId: "dev-1", projectId: "p1", taskId: "hosted-task" },
      { name: "project", deviceId: "dev-1", projectId: "p1", tab: "tasks" }],
    [{ name: "workspace", deviceId: "dev-1", projectId: "p1", workspaceId: "ws-1", tab: "tasks", taskId: "hosted-task", view: "board" },
      { name: "workspace", deviceId: "dev-1", projectId: "p1", workspaceId: "ws-1", tab: "tasks", view: "board" }],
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
// selector. Face navigation stays in the workspace's own rail.
describe("the workspace breadcrumbs", () => {
  const picker = () => bar().querySelector('[data-select="workspace"]');

  it("keeps Jump, project link and workspace selector independent", async () => {
    await standOnWorkspace();
    const project = bar().querySelector(".tb-project");
    expect(bar().contains(panelJump())).toBe(false);
    expect(project.tagName).toBe("A");
    expect(project.textContent.trim()).toBe("relaydb");
    expect(project.closest("nav").getAttribute("aria-label")).toBeTruthy();
    expect(project.closest("ol")).not.toBeNull();
    expect(picker().contains(project)).toBe(false);
    expect(picker().querySelector(".tb-name").textContent).toBe("payment-work");
    expect(picker().querySelector(".tb-caret svg")).not.toBeNull();
    expect([...bar().querySelectorAll("button:not([hidden]), a")]).toEqual([project, picker(), bar().querySelector('[data-select="workspace-actions"]')]);
    expect(project.getAttribute("aria-label")).toBe("Open project workspace relaydb");
    expect(picker().getAttribute("aria-label")).toBe("Switch workspace in relaydb; current: payment-work");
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

  it.each(["project", "workspace"])("focuses search synchronously and returns Escape to the exact %s trigger", async (which) => {
    await standOnWorkspace();
    const trigger = pickerTrigger(which);
    trigger.focus();
    trigger.click();
    expect(document.activeElement).toBe(menu()?.querySelector(".tb-filter"));
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await waitMenuClosed();
    expect(document.activeElement).toBe(trigger);
    expect(trigger.isConnected).toBe(true);
  });

  it("keeps panel search mounted on legacy and project routes", async () => {
    // The branch itself remains one leaf, even when its name contains slashes.
    expect(panelJump()).not.toBeNull();
    expect(bar().querySelector(".tb-crumb")).toBeNull();
    App.route = { name: "project", deviceId: "dev-1", projectId: "p1" };
    toolbarRouteChanged();
    await flush();
    expect(panelJump()).not.toBeNull();
  });
});

// Main's workspace toolbar, on the per-device model: the workspaces of the
// project the route is standing in are read from that project's own machine.
describe("the workspace toolbar", () => {
  it("keeps legacy deep-link identities readable without an active work menu", async () => {
    expect(names()).toEqual(["relaydb", "build/login"]);
    expect(bar().querySelector('[data-select="item"]')).toBeNull();
  });

  it("opens the global dialog with one row per project and searches workspace destinations", async () => {
    const projects = await openJump("project");
    expect(projects.dataset.list).toBe("projects");
    expect(projectKeys()).toEqual(["dev-1/p2", "dev-1/p1"]);
    expect(labels("[data-project]")).toEqual(["mascot", "relaydb"]);
    expect(labels("[data-workspace]")).toEqual([]);
    expect(projects.querySelector("[data-create], [data-manage-workspaces], [data-project-page]")).toBeNull();
  });

  it("lists the workspaces of the machine the route names, and asks no machine for them", async () => {
    await standOnWorkspace();
    await openJump("workspace");
    expect(labels("[data-workspace]")).toEqual(["payment-work"]);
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
    await openJump("workspace");
    expect(labels("[data-workspace]")).toEqual(["payment-work", "Alpha", "Beta", "Zebra"]);
    const filter = menu().querySelector(".tb-filter");
    filter.value = "Alpha";
    filter.dispatchEvent(new Event("input"));
    await vi.waitFor(() => expect(labels("[data-workspace]")).toEqual(["Alpha"]));
    expect(workshopCall).not.toHaveBeenCalled();
    expect(laptopCall).not.toHaveBeenCalled();
  });

  it("starts with search and keeps the workspace list and footer", async () => {
    await standOnWorkspace();
    const workspaces = await openJump("workspace");
    expect(workspaces.firstElementChild).toBe(workspaces.querySelector(".tb-search"));
    expect(workspaces.querySelector("[data-projects], [data-menu-close], .tb-scope, [data-project-page]")).toBeNull();
    expect(labels("[data-workspace]")).toEqual(["payment-work"]);
    expect(workspaces.querySelector('[data-create="workspace"]').textContent).toContain("New workspace in relaydb");
    expect(workspaces.querySelector("[data-manage-workspaces]").hidden).toBe(false);
  });

  it.each([
    { list: "projects", query: "mascot" },
    { list: "workspaces", projectKey: "dev-1/p2", query: "prototype" },
    { list: "workspaces", projectKey: "dev-2/p1", query: "prototype" },
    { list: "workspaces", projectKey: "dev-1/p1", query: "payment" },
  ])("restores an older navbar record in the current project (%j)", async (saved) => {
    workshopHolds({ p1: [payments], p2: [{ ...payments, id: "ws-2", workspace_id: "ws-2", project_id: "p2", name: "prototype" }] });
    const projects = feed.projects;
    feed = { ...feed, projects: [...projects, { id: "p1", deviceId: "dev-2", projectKey: "dev-2/p1", name: "Laptop project" }] };
    await standOnWorkspace();
    await stopToolbar();
    await writeUiRecord(uiAddress({ view: "toolbar", kind: "menu", sub: "jump" }), {
      open: true, select: "workspace", ...saved,
    });
    await initToolbar();
    expect(menu()?.dataset.list).toBe("workspaces");
    expect(menu().firstElementChild).toBe(menu().querySelector(".tb-search"));
    expect(menu().querySelector(".tb-filter").value).toBe(saved.projectKey === "dev-1/p1" ? "payment" : "");
    expect(labels("[data-workspace]")).toEqual(["payment-work"]);
    feed = { ...feed, projects: feed.projects.map((row) => row.projectKey === "dev-1/p1" ? { ...row, name: "Renamed relaydb" } : row) };
    await refreshFeed();
    feed = { ...feed, projects };
    expect(bar().querySelector("[data-project-return]").textContent).toContain("Renamed relaydb");
    expect(menu().querySelector('[data-create="workspace"]').textContent).toContain("New workspace in Renamed relaydb");
    menu().querySelector('[data-create="workspace"]').click();
    expect(openCreateWorkspaceWizard).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      deviceId: "dev-1", projectId: "p1", projectName: "Renamed relaydb", fixedProject: true,
    }));
  });

  it("updates the navbar search label and footer without replacing the search field", async () => {
    await standOnWorkspace();
    const popup = await openJump("workspace");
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
    expect(filter.getAttribute("aria-label")).toBe("Search workspaces in Renamed relaydb");
    expect(popup.querySelector('[data-create="workspace"]').textContent).toContain("New workspace in Renamed relaydb");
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
    const row = (await openJump("workspace")).querySelector('[data-workspace="dev-1/ws-2"]');
    expect(row.querySelector(".md").textContent).toBe("Failed: directory exists");
  });

  it("says a recovery-blocked workspace needs recovery, in the rail row's words", async () => {
    await standOnWorkspace();
    workshopHolds({ p1: [payments, { ...payments, id: "ws-2", workspace_id: "ws-2", name: "prototype", status: "recovery_blocked" }] });
    toolbarRouteChanged();
    await flush();
    const row = (await openJump("workspace")).querySelector('[data-workspace="dev-1/ws-2"]');
    expect(row.querySelector(".md").textContent).toBe("Needs manual recovery");
  });

  it("goes to the workspace you pick", async () => {
    await standOnWorkspace();
    const sandbox = { ...payments, id: "ws-2", workspace_id: "ws-2", name: "prototype", directories: [] };
    workshopHolds({ p1: [payments, sandbox] });
    toolbarRouteChanged();
    await flush();
    (await openJump("workspace")).querySelector('[data-workspace="dev-1/ws-2"]').click();
    await waitMenuClosed();
    expect(location.hash).toBe("#/device/dev-1/project/p1/workspace/ws-2/changes");
  });

  it("keeps the breadcrumb current while browsing globally and reopens the local scope", async () => {
    const sandbox = { id: "ws-2", project_id: "p2", name: "prototype", status: "ready", directories: [] };
    workshopHolds({ p1: [payments], p2: [sandbox] });
    await standOnWorkspace();
    await openJump("project");
    expect(labels("[data-workspace]")).toEqual([]);
    expect(bar().querySelector('[data-select="workspace"] .tb-name').textContent).toBe("payment-work");
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await waitMenuClosed();
    const reopened = await openJump("workspace");
    expect(reopened.querySelector(".tb-filter").placeholder).toBe("Search workspaces in relaydb");
    expect(labels("[data-workspace]")).toEqual(["payment-work"]);
  });

  it("does not let a dismissed global query reopen over the local picker", async () => {
    await standOnWorkspace();
    const global = await openJump("project");
    const filter = global.querySelector(".tb-filter");
    filter.value = "mascot";
    filter.dispatchEvent(new Event("input"));
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await waitMenuClosed();
    const local = await openJump("workspace");
    await new Promise((done) => setTimeout(done, 50));
    expect(menu()).toBe(local);
    expect(local.querySelector(".tb-filter").placeholder).toBe("Search workspaces in relaydb");
    expect(labels("[data-workspace]")).toEqual(["payment-work"]);
    expect(document.activeElement).toBe(local.querySelector(".tb-filter"));
  });

  it("closes once when a rebuilt selector receives pointerdown then click", async () => {
    await standOnWorkspace();
    await openJump("workspace");
    const original = bar().querySelector('[data-select="workspace"]');
    const projects = feed.projects;
    try {
      feed = { ...feed, projects: projects.map((project) => project.projectKey === "dev-1/p1" ? { ...project, name: "Renamed relaydb" } : project) };
      await refreshFeed();
      const rebuilt = bar().querySelector('[data-select="workspace"]');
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

  // The workspace rides the workspace list itself, so reopening the menu on the
  // project you are in draws it off the record rather than reading the one row
  // again.
  it("keeps the current workspace's exact link when selected from the global dialog", async () => {
    await standOnWorkspace();
    const standing = App.route;
    await openJump("project");
    searchPicker("payment-work");
    const row = groupedRows('[data-workspace="dev-1/ws-1"]')[0];
    expect(row.getAttribute("aria-current")).toBe("page");
    expect(routeFromHash(row.getAttribute("href"))).toMatchObject(standing);
    row.click();
    await waitMenuClosed();
    expect(App.route).toBe(standing);
    expect(workshopCall).not.toHaveBeenCalledWith("workspace.get", expect.anything());
    expect(bar().querySelector('[data-select="workspace"] .tb-name').textContent).toBe("payment-work");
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
    await openJump("workspace");
    expect(labels("[data-workspace]")).toEqual(["payment-work"]);
  });
});

// The project menu, on main's chrome. Three things this bar used to carry are
// retired with main's workspace toolbar, so their cases are gone rather than
// restated: the item half's work menu on a legacy branch or task route, the
// branch and task creates (a workspace is the only thing the bar creates now),
// and the ⋯ menu.
describe("the project menu", () => {
  it("restores an open global query without limiting it to the saved local scope", async () => {
    await stopToolbar();
    App.route = { name: "inbox" };
    await writeUiRecord(uiAddress({ view: "toolbar", kind: "filter", sub: "project" }), { projectKey: "dev-1/p1" });
    await writeUiRecord(uiAddress({ view: "toolbar", kind: "menu", sub: "jump" }), {
      open: true, select: "project", list: "projects", query: "mas",
    });
    await initToolbar();
    expect(menu()?.dataset.list).toBe("projects");
    expect(menu().querySelector(".tb-filter").value).toBe("mas");
    expect(projectKeys()).toEqual(["dev-1/p2"]);
    expect(labels("[data-project]")).toEqual(["mascot"]);
    expect(menu().querySelector(".mi.current")).toBeNull();
  });

  it("restores Inbox Jump browsing in another project's workspace list", async () => {
    const sandbox = { ...payments, id: "ws-2", workspace_id: "ws-2", project_id: "p2", name: "prototype" };
    workshopHolds({ p1: [payments], p2: [sandbox] });
    await standOnWorkspace();
    await stopToolbar();
    await writeUiRecord(uiAddress({ view: "toolbar", kind: "menu", sub: "jump" }), {
      open: true, select: "project", list: "workspaces", projectKey: "dev-1/p2", query: "proto",
    });
    await initToolbar();
    expect(menu()?.dataset.list).toBe("workspaces");
    expect(menu().querySelector(".tb-scope strong").textContent).toBe("mascot");
    expect(menu().querySelector(".tb-filter").value).toBe("proto");
    expect(labels("[data-workspace]")).toEqual(["prototype"]);
  });

  it("waits for an explicit shortcut when a saved global picker has no visible anchor", async () => {
    await stopToolbar();
    const header = panelJump().parentElement;
    header.hidden = true;
    try {
      await writeUiRecord(uiAddress({ view: "toolbar", kind: "menu", sub: "jump" }), {
        open: true, select: "project", list: "projects", query: "mas",
      });
      await initToolbar();
      expect(menu()).toBeNull();
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true }));
      expect(menu().querySelector(".tb-filter").value).toBe("");
    } finally { header.hidden = false; }
  });

  it("keeps an open global dialog independent of external local scope writes", async () => {
    const menuAddress = uiAddress({ view: "toolbar", kind: "menu", sub: "jump" });
    const scopeAddress = uiAddress({ view: "toolbar", kind: "filter", sub: "project" });
    await writeUiRecord(menuAddress, { open: true, select: "project", list: "projects", query: "" });
    await waitMenuList("projects");
    const popup = menu();
    await writeUiRecord(scopeAddress, { projectKey: "dev-1/p2" });
    expect((await readUiRecord(scopeAddress)).value.projectKey).toBe("dev-1/p2");
    expect(menu()).toBe(popup);
    expect(projectKeys()).toEqual(["dev-1/p2", "dev-1/p1"]);
    expect(labels("[data-workspace]")).toEqual([]);
    await writeUiRecord(menuAddress, { open: false });
    expect(menu()).toBe(popup);
    popup.querySelector(".tb-filter").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await waitMenuClosed();
  });

  it("lists direct destination anchors and shuts on Escape", async () => {
    const popup = await openJump("project");
    expect(labels("[data-project]")).toEqual(["mascot", "relaydb"]);
    expect(labels("[data-workspace]")).toEqual([]);
    expect(groupedRows("[data-destination]")).toHaveLength(2);
    for (const row of groupedRows("[data-destination]")) {
      expect(row.tagName).toBe("A");
      expect(row.getAttribute("href")).toMatch(/^#\/device\//);
      expect(["project", "workspace"]).toContain(row.dataset.destinationKind);
    }
    expect(popup.querySelectorAll("[data-work], [data-create]")).toHaveLength(0);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await waitMenuClosed();
  });

  it("filters the list against what you type", async () => {
    const filter = (await openJump("project")).querySelector(".tb-filter");
    filter.value = "masc";
    filter.dispatchEvent(new Event("input"));
    await vi.waitFor(() => expect(projectKeys()).toEqual(["dev-1/p2"]));
  });

  it("navigates a picked project directly to Tasks and closes the dialog", async () => {
    await rememberProjectRailRoute({ name: "project", deviceId: "dev-1", projectId: "p2", tab: "files", sourceId: "docs" });
    const popup = await openJump("project");
    const row = popup.querySelector('[data-project="dev-1/p2"]:not([data-visit])');
    expect(routeFromHash(row.getAttribute("href"))).toMatchObject({ name: "project", deviceId: "dev-1", projectId: "p2", tab: "tasks" });
    row.click();
    await waitMenuClosed();
    await vi.waitFor(() => expect(routeFromHash(location.hash)).toMatchObject({ name: "project", deviceId: "dev-1", projectId: "p2", tab: "tasks" }));
  });

  it("still toggles shut after a feed repaint", async () => {
    await openJump("project");
    await refreshFeed(); // a poll lands under the open menu
    expect(menu()).toBeTruthy();
    panelJump().click();
    await waitMenuClosed();
  });
});

// An open menu is reconciled row by row, not rewritten: a feed tick that says
// what the last one said touches nothing, and one that changes a single row
// touches only that row — so the box being typed into, and the caret in it,
// outlive every poll under the menu.
describe("the jump menu's paint", () => {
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

  const quiet = feed;
  afterAll(() => {
    feed = quiet;
  });

  it("touches nothing when the feed repeats what it already said", async () => {
    const popup = await openJump("project");
    expect(await churn(popup, () => refreshFeed())).toEqual([]);
  });

  it("updates changed destination and group badges without replacing search or rows", async () => {
    const original = feed;
    feed = {
      ...original,
      projects: original.projects.map((project) => project.projectKey === "dev-1/p1" ? { ...project, entity_id: "project-agent-p1" } : project),
      items: [{ ...original.items[0], entity_id: "project-agent-p1" }, original.items[1]],
    };
    await refreshFeed();
    const popup = await openJump("project");
    const filter = popup.querySelector(".tb-filter");
    const rows = groupedRows("[data-project]");
    const records = await churn(popup, () => {
      feed = { ...feed, items: [{ ...feed.items[0], unread: true, unread_count: 3 }, feed.items[1]] };
      return refreshFeed();
    });
    const relaydbRow = popup.querySelector('[data-project="dev-1/p1"]:not([data-visit])');
        expect(popup.querySelector(".tb-filter")).toBe(filter); // never replaced
    expect(groupedRows("[data-project]")).toEqual(rows);
    expect(records.length).toBeGreaterThan(0);
    expect(records.every((record) => relaydbRow.contains(record.target))).toBe(true);
    feed = original;
    await refreshFeed();
  });

  it("updates alphabetical order while preserving keyed focus as names change", async () => {
    const original = feed;
    const popup = await openJump("project");
    const browse = popup.querySelector('[data-navigation-browse-project="dev-1/p1"]');
    browse.focus();
    const filter = popup.querySelector(".tb-filter");
    try {
      feed = { ...original, projects: original.projects.map((project) => project.projectKey === "dev-1/p1" ? { ...project, name: "Alpha relaydb" } : project) };
      await refreshFeed();
      expect(menu()).toBe(popup);
      expect(popup.querySelector(".tb-filter")).toBe(filter);
      expect(projectKeys()).toEqual(["dev-1/p1", "dev-1/p2"]);
      expect(document.activeElement).toBe(browse);
      expect(popup.querySelector('[data-project="dev-1/p1"]').textContent).toContain("Alpha relaydb");
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      await waitMenuClosed();
      await openJump("project");
      expect(projectKeys()).toEqual(["dev-1/p1", "dev-1/p2"]);
    } finally {
      feed = original;
      await refreshFeed();
    }
  });
});

it("browses another project in the same picker without visiting it", async () => {
  const away = { ...payments, id: "ws-2", workspace_id: "ws-2", project_id: "p2", name: "their payment-work" };
  workshopHolds({ p1: [payments], p2: [away] });
  await standOnWorkspace();
  const route = App.route;
  const hash = location.hash;
  const length = history.length;
  const dialog = await openJump("project");
  dialog.querySelector('[data-navigation-browse-project="dev-1/p2"]').click();
  expect(menu()).toBe(dialog);
  expect(dialog.dataset.list).toBe("workspaces");
  expect(dialog.querySelector(".tb-filter")).toBe(document.activeElement);
  expect(labels("[data-workspace]")).toEqual(["their payment-work"]);
  expect(dialog.querySelector("[data-project-page]").textContent).toContain("Open project");
  expect(dialog.querySelector('[data-create="workspace"]').textContent).toContain("mascot");
  expect(dialog.querySelector("[aria-current=page]")).toBeNull();
  expect(App.route).toBe(route);
  expect(location.hash).toBe(hash);
  expect(history.length).toBe(length);
  dialog.querySelector("[data-projects]").click();
  expect(menu()).toBe(dialog);
  expect(dialog.dataset.list).toBe("projects");
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  expect(document.activeElement).toBe(panelJump());
  expect(labelsFromLocal(await openJump("workspace"))).toEqual(["payment-work"]);
});

const labelsFromLocal = (dialog) => [...dialog.querySelectorAll("[data-workspace] .mt")].map((name) => name.textContent);

describe("creating from the menu", () => {
  // A workspace is the only thing the bar creates, and it creates it on the
  // machine the scoped project is on — the bare id it is given means nothing
  // anywhere else.
  it("creates in the project the menu is scoped to, even with no workspace in it", async () => {
    workshopHolds({ p1: [] });
    await standOnWorkspace();
    (await openJump("workspace")).querySelector('[data-create="workspace"]').click();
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
    const local = await openJump("workspace");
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
    (await openJump("workspace")).querySelector('[data-create="workspace"]').click();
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
      (await openJump("workspace")).querySelector('[data-create="workspace"]').click();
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

  it.each(["ctrlKey", "metaKey"])("routes %s-K through the visible panel search", (modifier) => {
    const event = press(document, { key: "k", ctrlKey: false, [modifier]: true });
    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(menu().querySelector(".tb-filter"));
    expect(panelJump().getAttribute("aria-expanded")).toBe("true");
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(document.activeElement).toBe(panelJump());
    expect(openCreateWorkspaceWizard).not.toHaveBeenCalled();
  });

  it.each(["hidden", "inert", "absent"])("opens Jump with the panel search %s and restores the prior focus", (state) => {
    const header = panelJump().parentElement;
    const previous = workspaceSwitcher();
    if (state === "absent") panelJump().remove();
    else header.setAttribute(state, "");
    previous.focus();
    try {
      expect(press(previous, { key: "k" }).defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(menu().querySelector(".tb-filter"));
      expect(panelJump()?.getAttribute("aria-expanded")).toBeFalsy();
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      expect(document.activeElement).toBe(previous);
    } finally { header.removeAttribute(state); }
  });
});

describe("the unread counters on the project menu", () => {
  const quiet = feed;
  const badges = (selector) => [...menu().querySelectorAll(selector)].map((row) => (row.querySelector(".badge") || {}).textContent || "");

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

  it("counts each project by the unread of the work inside it", async () => {
    await openJump("project");
    expect(badges("[data-project]")).toEqual(["4", "5"]);
    searchPicker("payment-work");
    expect(badges("[data-workspace]")).toEqual(["3"]);
  });

  it("wears no counter anywhere once everything has been read", async () => {
    feed = quiet;
    await refreshFeed();
    await openJump("project");
    expect(badges("[data-project]")).toEqual(["", ""]);
  });
});

describe("an account with more than one device", () => {
  it("offers every device's projects, naming the device on a clash", async () => {
    const mine = {
      items: [],
      projects: [
        { id: "p1", name: "relaydb", deviceId: "dev-1", projectKey: "dev-1/p1" },
        { id: "p2", name: "mascot", deviceId: "dev-1", projectKey: "dev-1/p2" },
      ],
    };
    const theirs = {
      items: [],
      projects: [{ id: "p1", name: "relaydb", deviceId: "dev-2", projectKey: "dev-2/p1" }],
    };
    feed = { items: [], projects: [...mine.projects, ...theirs.projects], devices: { "dev-1": mine, "dev-2": theirs } };
    await refreshFeed();
    App.route = { name: "inbox" };
    toolbarRouteChanged();
    const popup = await openJump("project");

    expect(projectKeys()).toEqual([
      "dev-1/p2",
      "dev-2/p1",
      "dev-1/p1",
    ]);
    expect(popup.querySelector('[data-project="dev-1/p1"]').textContent).toContain("relaydb");
    expect(popup.querySelector('[data-project="dev-1/p1"]').textContent).toContain("workshop");
    expect(popup.querySelector('[data-project="dev-2/p1"]').textContent).toContain("relaydb");
    expect(popup.querySelector('[data-project="dev-2/p1"]').textContent).toContain("laptop");
    feed = savedFeed;
    await refreshFeed();
  });

  // The inbox device filter never narrows the global destination catalog or
  // changes the device-qualified ancestry of the standing route.
  it("keeps all cached devices visible despite the inbox device filter", async () => {
    feed = {
      items: [...savedFeed.items],
      projects: [...savedFeed.projects, { id: "p1", name: "relaydb", deviceId: "dev-2", projectKey: "dev-2/p1" }],
    };
    await refreshFeed();
    const standing = App.route;
    await rememberDeviceFilter("dev-2");
    await openJump("project");
    expect(projectKeys()).toEqual(["dev-1/p2", "dev-2/p1", "dev-1/p1"]);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await waitMenuClosed();
    expect(App.route).toBe(standing);
    expect(names()).toEqual(["relaydb · workshop", "build/login"]);
    await rememberDeviceFilter(null);
    feed = savedFeed;
    await refreshFeed();
  });

  // The destination link owns its device identity even when another device
  // gives a project the same wire ID.
  it("opens a project destination on its own device when wire IDs collide", async () => {
    feed = {
      items: [],
      projects: [...savedFeed.projects, { id: "p1", name: "relaydb", deviceId: "dev-2", projectKey: "dev-2/p1" }],
    };
    await refreshFeed();
    App.route = { name: "inbox" };
    toolbarRouteChanged();
    const row = (await openJump("project")).querySelector('[data-project="dev-2/p1"]:not([data-visit])');
    expect(routeFromHash(row.getAttribute("href"))).toMatchObject({ name: "project", deviceId: "dev-2", projectId: "p1" });
    row.click();
    await waitMenuClosed();
    await vi.waitFor(() => expect(routeFromHash(location.hash)).toMatchObject({ name: "project", deviceId: "dev-2", projectId: "p1", tab: "tasks" }));
    feed = savedFeed;
    await refreshFeed();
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

  it("shows environment context on project rows and a global wizard footer", async () => {
    await enable();
    const popup = await openJump("project");
    expect(popup.querySelector("[data-environment-group]")).toBeNull();
    expect(popup.querySelector('[data-project="dev-1/p1"] .tb-jump-context').textContent).toContain("Shared environment");
    expect(labels("[data-project]")).toEqual(["mascot", "relaydb"]);
    expect(popup.querySelector('[data-project="dev-1/p1"]:not([data-visit])').textContent).toContain("+1 folder");
    expect(popup.querySelector("[data-workspace]")).toBeNull();
    popup.querySelector('[data-create="global"]').click();
    expect(openCreateWorkspaceWizard).toHaveBeenCalledWith(expect.objectContaining({ fixedProject: false }));
  });

  it("folds finished workspaces, exposes them to search and creates in the fixed project", async () => {
    await enable();
    await standOnWorkspace();
    const popup = await openJump("workspace");
    expect(labels("[data-workspace]")).toEqual(["payment-work"]);
    expect(popup.querySelector("[data-workspace] .tb-workspace-icon svg")).not.toBeNull();
    expect(popup.querySelector("[data-finished-fold]").getAttribute("aria-expanded")).toBe("false");
    popup.querySelector("[data-finished-fold]").click();
    expect(labels("[data-workspace]")).toEqual(["payment-work", "Finished work"]);
    popup.querySelector(".tb-filter").value = "Finished";
    popup.querySelector(".tb-filter").dispatchEvent(new Event("input"));
    expect(labels("[data-workspace]")).toEqual(["Finished work"]);
    expect(popup.querySelector('[data-create="workspace"]').textContent).toContain("New workspace in relaydb");
    popup.querySelector('[data-create="workspace"]').click();
    expect(openCreateWorkspaceWizard).toHaveBeenCalledWith(expect.objectContaining({ projectId: "p1", deviceId: "dev-1", fixedProject: true }));
  });
});

it("keeps the open search node, focus and caret across a cached capability change", async () => {
  const popup = await openJump("project");
  const input = popup.querySelector(".tb-filter");
  input.value = "pay";
  input.dispatchEvent(new Event("input"));
  input.setSelectionRange(1, 2);
  await writeCached({ deviceId: "dev-1", entityId: "", kind: "environment-support" }, { list: true, createProject: true });
  await vi.waitFor(() => expect(popup.querySelector('[data-create="global"]')).not.toBeNull());
  expect(popup.querySelector(".tb-filter")).toBe(input);
  expect(document.activeElement).toBe(input);
  expect([input.selectionStart, input.selectionEnd]).toEqual([1, 2]);
  await writeCached({ deviceId: "dev-1", entityId: "", kind: "environment-support" }, { list: false, createProject: false });
  await vi.waitFor(() => expect(popup.querySelector('[data-create="global"]')).toBeNull());
  expect(popup.querySelector(".tb-filter")).toBe(input);
  expect(document.activeElement).toBe(input);
  expect([input.selectionStart, input.selectionEnd]).toEqual([1, 2]);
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
    const trigger = workspaceSwitcher();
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
    const trigger = workspaceSwitcher();
    trigger.focus();
    await support(true);
    expect(bar()).toBe(toolbar);
    expect(original.every(node => node.isConnected && toolbar.contains(node))).toBe(true);
    expect(workspaceSwitcher()).toBe(trigger);
    expect(document.activeElement).toBe(trigger);
    await support(false);
    expect(bar()).toBe(toolbar);
    expect([...bar().querySelectorAll("*")]).toEqual(original);
    expect(document.activeElement).toBe(trigger);
  });

  it("reorders open grouped projects from new activity without replacing keyed rows or focused search", async () => {
    await seed(); await support(true);
    const popup = await openJump("project");
    const input = popup.querySelector(".tb-filter");
    const rows = new Map(groupedRows("[data-project]").map(row => [row.dataset.project, row]));
    expect(projectKeys()).toEqual(["dev-1/p2", "dev-1/p1"]);
    feed = { ...feed, projects: feed.projects.map(project => project.id === "p1" ? { ...project, last_activity_ms: NOW } : project) };
    await refreshFeed();
    expect(projectKeys()).toEqual(["dev-1/p1", "dev-1/p2"]);
    for (const row of groupedRows("[data-project]")) expect(row).toBe(rows.get(row.dataset.project));
    expect(popup.querySelector(".tb-filter")).toBe(input);
    expect(document.activeElement).toBe(input);
  });

  it("reorders open workspace rows from new activity without replacing nodes or the focused input", async () => {
    await seed(); await support(true);
    App.route = { name: "project", deviceId: "dev-1", projectId: "p1" }; toolbarRouteChanged();
    const popup = await openJump("workspace");
    const input = popup.querySelector(".tb-filter");
    const rows = new Map(groupedRows("[data-workspace]").map(row => [row.dataset.workspace, row]));
    expect(labels("[data-workspace]")).toEqual(["Other work", "payment-work"]);
    workshopHolds({ p1: [{ ...payments, last_activity_ms: 30 }, { ...payments, id: "other", workspace_id: "other", name: "Other work", last_activity_ms: 10 }] });
    await refreshFeed();
    expect(labels("[data-workspace]")).toEqual(["payment-work", "Other work"]);
    for (const row of groupedRows("[data-workspace]")) expect(row).toBe(rows.get(row.dataset.workspace));
    expect(popup.querySelector(".tb-filter")).toBe(input);
    expect(document.activeElement).toBe(input);
  });
});


it("applies new visit order in the open workspace selector while retaining rows and input selection", async () => {
  feed = { ...savedFeed, projects: savedFeed.projects.map(project => ({ ...project, environment_id: "env" })) };
  workshopHolds({ p1: [{ ...payments, last_activity_ms: 10 }, { ...payments, id: "other", workspace_id: "other", name: "Other work", last_activity_ms: 10 }] });
  await writeCached({ deviceId: "dev-1", entityId: "", kind: "environment-support" }, { list: true, createProject: true });
  App.route = { name: "project", deviceId: "dev-1", projectId: "p1" }; toolbarRouteChanged();
  await refreshFeed();
  await writeUiRecord(uiAddress({ view: "navigation", kind: "history", sub: "visits" }), [{ kind: "workspace", key: "dev-1/ws-1", at: NOW - 1 }]);
  const popup = await openJump("workspace");
  const input = popup.querySelector(".tb-filter");
  await vi.waitFor(() => expect(labels("[data-workspace]")).toEqual(["payment-work", "Other work"]));
  const rows = groupedRows("[data-workspace]");
  await writeUiRecord(uiAddress({ view: "navigation", kind: "history", sub: "visits" }), [{ kind: "workspace", key: "dev-1/other", at: NOW }]);
  await vi.waitFor(() => expect(labels("[data-workspace]")).toEqual(["Other work", "payment-work"]));
  expect(groupedRows("[data-workspace]")).toEqual([rows[1], rows[0]]);
  expect(popup.querySelector(".tb-filter")).toBe(input);
  expect(document.activeElement).toBe(input);
});
