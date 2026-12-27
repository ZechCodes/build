/** @vitest-environment jsdom */
// The project's own surface: what the project holds in the main pane, and who
// you talk to about the project in the rail.
//
// A project is a template — its checkout is what workspaces are cut FROM, and
// nothing opens it — so this page is about the project itself. The one thing it
// asks its machine for is the project's conversation owner, which the bridge
// mints in a scratch directory of its own.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mountAgentRail = vi.fn(() => ({ collapse: vi.fn(), dispose: vi.fn() }));
vi.mock("../src/core/agentRail.js", () => ({ mountAgentRail: (...args) => mountAgentRail(...args) }));

const openCreateWorkspaceWizard = vi.fn();
vi.mock("../src/core/createWorkspaceWizard.js", () => ({ openCreateWorkspaceWizard: (...args) => openCreateWorkspaceWizard(...args) }));

// The Tasks tab is its own surface with its own reads and its own push; this
// file is about the page that holds it, so it is mocked to the handle the page
// keeps.
const readProjectFilesSupport = vi.fn(async () => false);
vi.mock("../src/core/projectFilesSupport.js", async (importOriginal) => ({
  ...await importOriginal(), readProjectFilesSupport: (...args) => readProjectFilesSupport(...args),
}));

const renderFilesTab = vi.fn(() => ({ dispose: vi.fn(), updateRoots: vi.fn(), canLeave: vi.fn(async () => true), hasUnsavedChanges: () => false }));
vi.mock("../src/views/files.js", () => ({ renderFilesTab: (...args) => renderFilesTab(...args) }));

const mountTasksPane = vi.fn(() => ({ feedMoved: vi.fn(), dispose: vi.fn() }));
vi.mock("../src/core/trackerTasksPane.js", () => ({ mountTasksPane: (...args) => mountTasksPane(...args) }));

const mountProjectChanges = vi.fn(() => ({ update: vi.fn(), setVisible: vi.fn(), dispose: vi.fn() }));
vi.mock("../src/views/projectChanges.js", () => ({ mountProjectChanges: (...args) => mountProjectChanges(...args) }));

const mountProjectPage = vi.fn(() => ({ feedMoved: vi.fn(), dispose: vi.fn() }));
vi.mock("../src/core/projectPages/face.js", () => ({ mountProjectPage: (...args) => mountProjectPage(...args) }));

let subscribers = [];
let snapshot = { items: [], projects: [], workspaces: [], pending: [], devices: {} };
const refreshFeed = vi.fn(async () => []);
const deliver = () => subscribers.forEach((fn) => fn(snapshot));
vi.mock("../src/core/taskFeed.js", () => ({
  subscribeFeed: (fn) => {
    subscribers.push(fn);
    fn(snapshot);
    return () => {
      subscribers = subscribers.filter((each) => each !== fn);
    };
  },
  startFeed: () => {},
  stopFeed: () => {},
  refreshFeed: (...args) => refreshFeed(...args),
  deliverFeed: () => deliver(),
  dropFeedDevice: () => {},
  joinFeed: () => {},
}));

import { App, render, unmountView } from "../src/app.js";
import { renderProject } from "../src/views/projectView.js";
import { adoptBridgeSelection, adoptDeviceSession, resetDeviceContexts } from "../src/core/deviceContexts.js";
import { disposeLayout, initLayout, paneShown, setPanelOpen } from "../src/core/layoutController.js";
import { standShell, stopShell } from "../src/core/shell.js";
import { libraryAddress } from "../src/core/projectPages/records.js";
import { writeCached } from "../src/core/localCache.js";
import { fakeSession } from "./deviceSessionFixture.js";
import { libraryOf } from "./projectPages/libraryFixture.js";

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Open the page the way the app opens it. The rail beside it is the SHELL's
 *  now (core/shell.js) — `render()` stands it on the route before the page
 *  paints — so a case that goes straight to the view would be testing a page
 *  in a shell that was never stood. */
const openProject = async () => {
  standShell(App.route);
  await renderProject();
};

/** The project's workspaces, which its settings hold (#403). */
const openWorkspaces = async () => {
  App.route = { ...App.route, tab: "settings", section: "workspaces" };
  await openProject();
};

const workspace = (id, extra = {}) => ({
  id,
  workspace_id: id,
  project_id: "proj-1",
  deviceId: "dev-1",
  projectKey: "dev-1/proj-1",
  workspaceKey: `dev-1/${id}`,
  status: "ready",
  name: id,
  updated_at: "2026-01-01T00:00:00Z",
  directories: [{ source_id: "repo", branch: "build/login", is_git: true }],
  ...extra,
});

const project = { id: "proj-1", project_id: "proj-1", name: "Build", deviceId: "dev-1", projectKey: "dev-1/proj-1" };

const device = (deviceId, answer = async () => ({})) => {
  const call = vi.fn(answer);
  // Greeted, too: a project with no owner is minted one only once its
  // bridge has said which API it speaks (core/shell.js).
  adoptBridgeSelection(adoptDeviceSession({ ...fakeSession(deviceId), call }), { version: "2.0.0" }, null);
  return call;
};

let here;
let elsewhere;
const widthIs = (px) => Object.defineProperty(window, "innerWidth", { configurable: true, value: px });

beforeEach(() => {
  localStorage.clear();
  widthIs(1024); // jsdom's own, which a case that sets a phone or a desktop must not leave behind
  document.body.innerHTML =
    '<div id="toolbar"><span id="tb-verb"></span></div><nav id="dir-rail"></nav><div id="root"></div><aside id="agent-rail"></aside><div id="console-region"></div>';
  mountAgentRail.mockClear();
  mountTasksPane.mockClear();
  renderFilesTab.mockClear();
  mountProjectChanges.mockClear();
  mountProjectPage.mockClear();
  readProjectFilesSupport.mockReset().mockResolvedValue(false);
  openCreateWorkspaceWizard.mockClear();
  subscribers = [];
  snapshot = { items: [], projects: [project], workspaces: [workspace("ws-1"), workspace("ws-2", { name: "docs" })], pending: [], devices: {} };
  App.viewDispose = null;
  App.viewingContext = { clear() {} };
  App.devices = [
    { id: "dev-1", name: "this machine", status: "online" },
    { id: "dev-2", name: "laptop", status: "online" },
  ];
  App.route = { name: "project", deviceId: "dev-1", projectId: "proj-1" };
  location.hash = "#/device/dev-1/project/proj-1";
  here = device("dev-1", async (method) =>
    method === "project.ensure_conversation" ? { project_id: "proj-1", entity_id: "run-7", run_id: "run-7" } : {},
  );
  elsewhere = device("dev-2");
});

afterEach(() => {
  disposeLayout();
  expect(elsewhere).not.toHaveBeenCalled();
  App.viewDispose?.();
  App.viewDispose = null;
  stopShell();
  resetDeviceContexts();
});

const rows = () => [...document.querySelectorAll("[data-workspace]")];
const rail = () => document.querySelector("#dir-rail");
const pressProjectTab = (tab) => rail().querySelector(`[data-tab="${tab}"]`).click();

describe("the project surface", () => {
  it("leaves viewing context alone when switching project tabs in place", async () => {
    const clear = vi.spyOn(App.viewingContext, "clear");
    try {
      await render();
      pressProjectTab("changes");
      expect(location.hash).toBe("#/device/dev-1/project/proj-1/changes");
      pressProjectTab("tasks");
      expect(location.hash).toBe("#/device/dev-1/project/proj-1");
      expect(clear).not.toHaveBeenCalled();
    } finally {
      unmountView();
    }
  });

  it("uses one name-line status dot for workspace unread and running activity", async () => {
    snapshot = {
      ...snapshot,
      workspaces: [workspace("running", { entity_id: "run-1" }), workspace("unread", { entity_id: "run-2" }), workspace("idle")],
      items: [
        { kind: "branch", run_id: "run-1", project_id: "proj-1", deviceId: "dev-1", projectKey: "dev-1/proj-1", working: true },
        { kind: "branch", run_id: "run-2", project_id: "proj-1", deviceId: "dev-1", projectKey: "dev-1/proj-1", unread: true, unread_count: 7 },
      ],
    };
    await openWorkspaces();
    await flush();

    const [running, unread, idle] = rows();
    const runningDot = running.querySelector(".inbox-name > .inbox-status-dot");
    const unreadDot = unread.querySelector(".inbox-name > .inbox-status-dot");
    expect(runningDot?.classList.contains("inbox-status-running")).toBe(true);
    expect(unreadDot?.classList.contains("inbox-status-unread")).toBe(true);
    expect(unreadDot.nextElementSibling).toBe(unread.querySelector(".stitle"));
    expect(unread.querySelector(".project-workspace-actions .inbox-status-dot")).toBeNull();
    expect(idle.querySelector(".project-workspace-actions")).not.toBeNull();
    expect(idle.querySelector(".inbox-status-dot")).toBeNull();
    expect(document.querySelector(".project-row .sdot, .project-row .inbox-unread")).toBeNull();
  });

  it("says a workspace in trouble once, with no Done and no Reclaim", async () => {
    const lifecycle = { reclaimable: true, idle: true, holds: [] };
    snapshot = { ...snapshot, workspaces: [workspace("ws-1", { status: "recovery_blocked", can_finish: true, lifecycle }), workspace("ws-2", { status: "failed" })] };
    await openWorkspaces();
    await flush();
    expect(rows().map((row) => row.querySelector(".inbox-facts").textContent)).toEqual(["build/login · Needs manual recovery", "build/login · Failed"]);
    expect(rows()[0].querySelector("[data-workspace-done], [data-workspace-reclaim]")).toBeNull();
  });

  it("repaints a workspace's status dot when unread activity is read", async () => {
    const conversation = { kind: "branch", run_id: "run-1", project_id: "proj-1", deviceId: "dev-1", projectKey: "dev-1/proj-1", working: true };
    snapshot = { ...snapshot, workspaces: [workspace("ws-1", { entity_id: "run-1" })],
      items: [{ ...conversation, unread: true, unread_count: 2 }] };
    await openWorkspaces();
    await flush();
    expect(rows()[0].querySelector(".inbox-status-dot")?.classList.contains("inbox-status-unread")).toBe(true);
    expect(rows()[0].querySelector(".inbox-status-dot")?.classList.contains("inbox-status-running")).toBe(true);

    snapshot = { ...snapshot, items: [{ ...conversation, unread: false, unread_count: 0 }] };
    deliver();
    expect(rows()[0].querySelector(".inbox-status-dot")?.classList.contains("inbox-status-running")).toBe(true);
    expect(rows()[0].querySelector(".inbox-status-dot")?.classList.contains("inbox-status-unread")).toBe(false);
  });

  it("lists the project's workspaces, each opening its own surface", async () => {
    await openWorkspaces();
    await flush();

    expect(rows().map((row) => row.querySelector(".stitle").textContent)).toEqual(["ws-1", "docs"]);
    expect(rows()[0].textContent).toContain("build/login");
    rows()[0].click();
    expect(location.hash).toBe("#/device/dev-1/project/proj-1/workspace/ws-1/directory/repo/changes");
  });

  it("repaints when the feed moves", async () => {
    await openWorkspaces();
    await flush();
    expect(rows()).toHaveLength(2);

    snapshot = { ...snapshot, workspaces: [workspace("ws-1")] };
    deliver();

    expect(rows()).toHaveLength(1);
  });

  it("says there are no workspaces yet and points at the Workspaces picker, not a toolbar +", async () => {
    snapshot = { ...snapshot, workspaces: [] };
    await openWorkspaces();
    await flush();

    expect(rows()).toHaveLength(0);
    expect(document.querySelector("#root").textContent).toMatch(/no workspaces/i);
    expect(document.querySelector("#root").textContent).toContain("Agents menu");
    expect(document.querySelector("#root").textContent).not.toContain("+");
  });

  // The rail is the project's own agent. Its owner is minted by the bridge in a
  // scratch directory — never in the project's checkout — and the page asks for
  // it exactly the way a workspace asks for its own.
  it("mounts the rail on the owner project.ensure_conversation answers with", async () => {
    await openProject();
    await vi.waitFor(() => expect(mountAgentRail).toHaveBeenCalledTimes(1));

    expect(here).toHaveBeenCalledWith("project.ensure_conversation", { project_id: "proj-1" });
    expect(mountAgentRail).toHaveBeenCalledTimes(1);
    const [host, options] = mountAgentRail.mock.calls[0];
    expect(host.id).toBe("agent-rail");
    expect(options.kind).toBe("project");
    expect(options.entityId).toBe("run-7");
    expect(options.projectId).toBe("proj-1");
    expect(options.deviceId).toBe("dev-1");
  });

  // A link from a message to the conversation it came from names the agent on
  // the route: the page opens with the rail standing on that conversation.
  it("opens the rail on the agent the route names", async () => {
    App.route = { name: "project", deviceId: "dev-1", projectId: "proj-1", agent: "ag-2" };
    await openProject();
    await vi.waitFor(() => expect(mountAgentRail).toHaveBeenCalledTimes(1));

    expect(mountAgentRail.mock.calls[0][1].openAgentId).toBe("ag-2");
  });

  it("names no agent where the route names none", async () => {
    await openProject();
    await vi.waitFor(() => expect(mountAgentRail).toHaveBeenCalledTimes(1));

    expect(mountAgentRail.mock.calls[0][1].openAgentId).toBe(null);
  });

  // What a project agent starts on is the DEVICE's setting, so the page names
  // none of it: the bridge mints the owner on its own answer. A browser slot
  // laid over it would ask every new browser for something the machine that
  // runs the agent already holds.
  it("names no harness, model or effort — the device's setting decides", async () => {
    localStorage.setItem("build.agentDefaults", JSON.stringify({
      provider: "codex", harnesses: { codex: { model: "gpt-5.6-sol", effort: "medium" } },
    }));
    await openProject();
    await vi.waitFor(() => expect(here).toHaveBeenCalledWith("project.ensure_conversation", { project_id: "proj-1" }));

    const ensured = here.mock.calls.filter(([method]) => method === "project.ensure_conversation");
    expect(ensured).toHaveLength(1);
    expect(ensured[0][1]).toEqual({ project_id: "proj-1" });
  });

  // The page puts nothing in the toolbar's verb slot (#1725): workspaces are
  // created from the Workspaces picker, the Inbox and the project list, so the
  // slot stays empty — no button, no focus stop, no spacer — at every width,
  // and leaving and coming back does not bring a + with it.
  for (const width of [390, 1280]) {
    it(`leaves the toolbar verb slot empty at ${width}px, across leaving and returning`, async () => {
      widthIs(width);
      await openWorkspaces();
      await flush();
      const slot = () => document.querySelector("#tb-verb");
      const empty = () => {
        expect(document.querySelector("[data-project-create]")).toBeNull();
        expect(slot().children).toHaveLength(0);
        expect(slot().innerHTML).toBe("");
      };
      empty();

      App.viewDispose();
      App.viewDispose = null;
      empty();

      await openWorkspaces();
      await flush();
      empty();
      expect(openCreateWorkspaceWizard).not.toHaveBeenCalled();
    });
  }

  // A machine that cannot answer has nothing under this link: the surface names
  // it rather than standing a frame up over calls that can only be refused.
  it("names the machine instead when it cannot answer", async () => {
    App.route = { name: "project", deviceId: "dev-9", projectId: "proj-1" };
    await openProject();
    await flush();

    expect(mountAgentRail).not.toHaveBeenCalled();
    expect(rows()).toHaveLength(0);
    expect(document.querySelector("#root").textContent).toBeTruthy();
  });
});


// A project holds two kinds of thing: the workspaces the work happens in, and
// the tasks that say what the work IS.
// The two tabs are the faces of the project's rail (#274); a press on one
// switches the page in place.
describe("the project's two tabs", () => {
  // #46: a bare project link opens the tracker now, and Workspaces is the tab
  // that names itself.
  it("opens on the tasks, which is what a project URL opens on now", async () => {
    await openProject();
    await flush();
    expect(mountTasksPane).toHaveBeenCalled();
    expect(document.querySelector(".project-rows")).toBeNull();
    expect(document.querySelector(".project-workspace-empty").hidden).toBe(true);
  });

  it("waits for this device's workspace list before announcing an empty project", async () => {
    const listed = { listKnowledge: { workspaces: { present: true } } };
    snapshot = { ...snapshot, workspaces: [], devices: {
      "dev-1": { listKnowledge: { projects: { present: true }, workspaces: { present: false } } },
      "dev-2": listed,
    } };
    await openProject();
    const empty = document.querySelector(".project-workspace-empty");
    expect(empty.hidden).toBe(true);
    snapshot = { ...snapshot, workspaces: [workspace("ws-existing")], devices: { "dev-1": listed } };
    deliver();
    expect(empty.hidden).toBe(true);
  });

  it("offers creation on the Tasks page until its first workspace appears in the feed", async () => {
    snapshot = { ...snapshot, workspaces: [], devices: {} };
    await openProject();
    await flush();
    const empty = document.querySelector(".project-workspace-empty");
    expect(empty.hidden).toBe(true);
    snapshot = { ...snapshot, devices: { "dev-1": { listKnowledge: { workspaces: { present: true } } } } };
    deliver();
    expect(empty.hidden).toBe(false);
    expect(empty.querySelector("h2").textContent).toBe("No workspaces yet");
    const action = empty.querySelector("button");
    expect(action.textContent).toBe("New workspace");
    action.click();
    expect(openCreateWorkspaceWizard).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      deviceId: "dev-1", projectId: "proj-1", projectName: "Build", fixedProject: true, opener: action,
    }));

    snapshot = { ...snapshot, workspaces: [workspace("ws-new")] };
    deliver();
    expect(empty.hidden).toBe(true);
    expect(mountTasksPane).toHaveBeenCalledTimes(1);
  });

  it("holds the workspaces in Project settings, under that section's heading", async () => {
    await openWorkspaces();
    await flush();
    expect(document.querySelector(".project-settings-detail .project-rows")).not.toBeNull();
    expect(document.querySelector("#project-settings-heading").textContent).toBe("Workspaces");
    expect(document.querySelector('[data-settings-section="workspaces"]').getAttribute("aria-current")).toBe("page");
    expect(mountTasksPane).not.toHaveBeenCalled();
  });

  it("mounts the Tasks tab on the machine the project is on", async () => {
    App.route = { name: "project", deviceId: "dev-1", projectId: "proj-1", tab: "tasks" };
    await openProject();
    await flush();
    const [host, given] = mountTasksPane.mock.calls[0];
    expect(host.id).toBe("project-pane");
    expect([given.projectId, given.deviceId, given.projectKey]).toEqual(["proj-1", "dev-1", "dev-1/proj-1"]);
  });

  // Each tab owns the body outright, so the one leaving is torn down before
  // the one arriving is built.
  it("tears the Tasks tab down on the way to the changes", async () => {
    App.route = { name: "project", deviceId: "dev-1", projectId: "proj-1", tab: "tasks" };
    await openProject();
    await flush();
    const pane = mountTasksPane.mock.results[0].value;
    pressProjectTab("changes");
    await flush();
    expect(pane.dispose).toHaveBeenCalled();
    expect(document.querySelector(".project-changes-page")).not.toBeNull();
  });

  // The page is the same page: a navigation would remount the rail beside it.
  it("rewrites the hash rather than navigating", async () => {
    await openProject();
    await vi.waitFor(() => expect(mountAgentRail).toHaveBeenCalledTimes(1));
    mountAgentRail.mockClear();
    pressProjectTab("changes");
    await flush();
    expect(location.hash).toBe("#/device/dev-1/project/proj-1/changes");
    expect(mountAgentRail).not.toHaveBeenCalled();
  });

  it("keeps a board link a board link", async () => {
    App.route = { name: "project", deviceId: "dev-1", projectId: "proj-1", tab: "tasks", view: "board" };
    await openProject();
    await flush();
    expect(mountTasksPane.mock.calls[0][1].view).toBe("board");
  });

  it("writes the view the tab moved to into the hash", async () => {
    App.route = { name: "project", deviceId: "dev-1", projectId: "proj-1", tab: "tasks" };
    await openProject();
    await flush();
    mountTasksPane.mock.calls[0][1].onViewChange("board");
    expect(location.hash).toBe("#/device/dev-1/project/proj-1?view=board");
  });

  it("takes the Tasks tab down with the page", async () => {
    App.route = { name: "project", deviceId: "dev-1", projectId: "proj-1", tab: "tasks" };
    await openProject();
    await flush();
    const pane = mountTasksPane.mock.results[0].value;
    App.viewDispose();
    App.viewDispose = null;
    expect(pane.dispose).toHaveBeenCalled();
  });
});

// The project's faces and its settings stand in the header (#402). Its
// workspaces are switched from the Agents menu.
describe("the project's navigation", () => {
  const faces = () => [...rail().querySelectorAll("[data-tab]")].map((cell) => [cell.dataset.tab, cell.getAttribute("aria-selected")]);

  it.each(["terminal", "term-2"])("renders Tasks for a retired %s route object", async (tab) => {
    App.route = { name: "project", deviceId: "dev-1", projectId: "proj-1", tab };
    await openProject();
    await flush();
    expect(mountTasksPane).toHaveBeenCalledOnce();
    expect(rail().querySelector('[data-tab="tasks"]').getAttribute("aria-selected")).toBe("true");
  });

  it("stands Tasks, Changes, Files and Settings in the shell's header", async () => {
    await openProject();
    await flush();
    expect(faces()).toEqual([["tasks", "true"], ["changes", "false"], ["files", "false"]]);
    expect(rail().querySelectorAll(".dirmenu button")).toHaveLength(4);
    expect(rail().querySelector("[data-rail-terminal]")).toBeNull();
    expect(rail().querySelector("[data-rail-settings]").getAttribute("aria-label")).toBe("Project settings");
    expect(rail().querySelector("[data-sidebar-toggle]")).toBeNull();
  });

  it("marks the face the route stands on, and follows a press", async () => {
    App.route = { name: "project", deviceId: "dev-1", projectId: "proj-1", tab: "changes" };
    await openProject();
    await flush();
    expect(faces()).toEqual([["tasks", "false"], ["changes", "true"], ["files", "false"]]);
    pressProjectTab("tasks");
    await flush();
    expect(faces()).toEqual([["tasks", "true"], ["changes", "false"], ["files", "false"]]);
    expect(location.hash).toBe("#/device/dev-1/project/proj-1");
  });

  it("switches the tab without remounting the page", async () => {
    await openProject();
    await flush();
    const root = document.querySelector("#root");
    const pane = document.querySelector("#project-pane");
    pressProjectTab("changes");
    await flush();
    expect(document.querySelector("#project-pane")).toBe(pane);
    expect(document.querySelector("#root")).toBe(root);
    expect(document.querySelector(".project-changes-page")).not.toBeNull();
  });

  // A press switches the tab in place, so the shell's route rule never sees a
  // navigation (#62): where the inbox panel floats over the page, the press
  // puts it away itself, and docked beside the page it leaves it be.
  const openProjectWithPanel = async (width) => {
    widthIs(width);
    document.body.insertAdjacentHTML("afterbegin",
      '<button id="inbox-open"></button><div id="side-panel"><aside id="inbox-rail"></aside><section id="conversation-host"></section></div>');
    await initLayout();
    setPanelOpen(true);
    await openProject();
    await vi.waitFor(() => expect(mountAgentRail).toHaveBeenCalledTimes(1));
  };

  it("puts the panel away on a press where it floats over the page", async () => {
    await openProjectWithPanel(390);
    expect(paneShown("panel")).toBe(true);
    pressProjectTab("changes");
    expect(paneShown("panel")).toBe(false);
    expect(document.querySelector(".project-changes-page")).not.toBeNull();
  });

  it("leaves the panel open on a press where it stands beside the page", async () => {
    await openProjectWithPanel(1400);
    pressProjectTab("changes");
    expect(paneShown("panel")).toBe(true);
  });

  it("offers the Project settings cog on the project surface", async () => {
    await openProject();
    await flush();
    expect(rail().querySelector("[data-rail-settings]")?.getAttribute("aria-label")).toBe("Project settings");
  });

  it("draws no project tabs in the bar", async () => {
    await openProject();
    await flush();
    expect(document.querySelector("#toolbar [data-project-tab]")).toBeNull();
  });

  it("hands the shell's column back empty when the page goes", async () => {
    await openProject();
    await flush();
    App.viewDispose();
    App.viewDispose = null;
    expect(rail().children).toHaveLength(0);
  });
});

// The reclaim service's verdict on each workspace (#135), read off the cached
// rows: a line saying what holds a quiet workspace, and a Reclaim when nothing
// does.
describe("a workspace's lifecycle in the Workspaces section", () => {
  const verdict = (extra = {}) => ({
    idle: true, reclaimable: false, holds: [], tasks: [], dirty_files: 0, unpushed_commits: 0,
    behind_commits: 0, size_bytes: 17_200_000_000, pruned_bytes: 0, pruned_at_ms: null, noticed_at_ms: null,
    measured_at_ms: 1, last_activity_ms: 0, ...extra,
  });
  const reclaimButton = (row) => row.querySelector("[data-workspace-reclaim]");

  beforeEach(() => {
    snapshot = {
      ...snapshot,
      workspaces: [
        workspace("ws-1", { lifecycle: verdict({ reclaimable: true }) }),
        workspace("ws-2", { name: "docs", lifecycle: verdict({ holds: ["dirty"], dirty_files: 3 }) }),
      ],
    };
  });

  it.each([true, false])("keeps locked Reclaim visible and disabled with reclaimable=%s", async (reclaimable) => {
    snapshot.workspaces = [workspace("ws-1", { locked: true, lifecycle: verdict({ reclaimable, holds: ["locked"] }) })];
    await openWorkspaces();
    await flush();
    const button = reclaimButton(rows()[0]);
    expect(button).not.toBeNull();
    expect(button.disabled).toBe(true);
    expect(button.title).toBe("Unlock the workspace to delete it");
    button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(here).not.toHaveBeenCalledWith("workspace.reclaim", expect.anything());
    expect(document.querySelector('[data-workspace-filter="reclaimable"]').textContent).toBe("Reclaimable (0)");

    snapshot.workspaces = [workspace("ws-1", { locked: false, lifecycle: verdict({ reclaimable: true }) })];
    deliver();
    expect(reclaimButton(rows()[0]).disabled).toBe(false);
    expect(document.querySelector('[data-workspace-filter="reclaimable"]').textContent).toBe("Reclaimable (1)");
  });

  it("says what holds a quiet workspace and offers Reclaim only where nothing does", async () => {
    await openWorkspaces();
    await flush();

    expect(rows()[0].textContent).toContain("Reclaimable · 17.2 GB");
    expect(reclaimButton(rows()[0])).not.toBeNull();
    expect(rows()[1].textContent).toContain("Idle · 3 uncommitted files · 17.2 GB");
    expect(reclaimButton(rows()[1])).toBeNull();
  });

  it("finishes only a workspace whose cached verdict allows it", async () => {
    snapshot.workspaces = [
      workspace("ws-1", { can_finish: true, lifecycle: verdict({ reclaimable: true }) }),
      workspace("ws-2", { can_finish: false, finish_blockers: ["dirty"] }),
    ];
    let finish;
    here.mockImplementation((method) => method === "workspace.finish"
      ? new Promise((resolve) => { finish = resolve; }) : Promise.resolve({}));
    await openWorkspaces();
    await flush();

    const done = () => rows()[0]?.querySelector("[data-workspace-done]");
    expect(done()).not.toBeNull();
    expect(done().disabled).toBe(false);
    expect(rows()[1].querySelector("[data-workspace-done]").disabled).toBe(true);
    expect(rows()[1].querySelector("[data-workspace-done]").title).toBe("Commit or discard changes first");
    done().click();
    await vi.waitFor(() => expect(here).toHaveBeenCalledWith("workspace.finish", { workspace_id: "ws-1" }));
    expect(done().disabled).toBe(true);
    expect(reclaimButton(rows()[0]).disabled).toBe(true);
    expect(App.route.section).toBe("workspaces");
    finish({});
    await vi.waitFor(() => expect(rows().map(row => row.dataset.workspace)).toEqual(["dev-1/ws-2"]));
    expect(refreshFeed).toHaveBeenCalledWith("dev-1");
  });

  it("leaves a refused workspace available for another Finish", async () => {
    snapshot.workspaces = [workspace("ws-1", { can_finish: true })];
    here.mockImplementation(async (method) => {
      if (method === "workspace.finish") throw new Error("Workspace has local changes");
      return {};
    });
    await openWorkspaces();
    await flush();

    rows()[0].querySelector("[data-workspace-done]").click();
    await vi.waitFor(() => expect(rows()[0].querySelector("[data-done-error]")?.textContent)
      .toBe("Workspace has local changes"));
    expect(rows()[0].querySelector("[data-workspace-done]").disabled).toBe(false);
    expect(App.route.section).toBe("workspaces");
  });

  it("reclaims through the bridge without opening the workspace", async () => {
    await openWorkspaces();
    await flush();
    const before = location.hash;

    reclaimButton(rows()[0]).click();
    await vi.waitFor(() => expect(refreshFeed).toHaveBeenCalledWith("dev-1"));

    expect(here).toHaveBeenCalledWith("workspace.reclaim", { workspace_id: "ws-1" });
    expect(location.hash).toBe(before);
  });

  it("shows the bridge's refusal on the row and offers Reclaim again", async () => {
    here.mockImplementation(async (method) => {
      if (method === "workspace.reclaim") throw new Error("Build cannot reclaim ws-1 yet: it has uncommitted changes.");
      return {};
    });
    await openWorkspaces();
    await flush();

    reclaimButton(rows()[0]).click();
    await vi.waitFor(() =>
      expect(rows()[0].querySelector("[data-reclaim-error]").textContent)
        .toBe("Build cannot reclaim ws-1 yet: it has uncommitted changes."));
    expect(reclaimButton(rows()[0]).disabled).toBe(false);
  });
});

// #167: a filter down to what can be reclaimed, biggest first, and a size on
// every row, all from the cached workspace.list rows.
describe("the Reclaimable filter and the size column", () => {
  const verdict = (reclaimable, size) => ({
    idle: true, reclaimable, holds: reclaimable ? [] : ["dirty"], tasks: [], dirty_files: 1,
    unpushed_commits: 0, behind_commits: 0, size_bytes: size, pruned_bytes: 0, pruned_at_ms: null,
    noticed_at_ms: null, measured_at_ms: 1, last_activity_ms: 0,
  });
  const filter = (name) => document.querySelector(`[data-workspace-filter="${name}"]`);
  const shownIds = () => rows().map((row) => row.dataset.workspace);
  const sizes = () => rows().map((row) => row.querySelector(".project-size").textContent);

  beforeEach(() => {
    snapshot = {
      ...snapshot,
      workspaces: [
        workspace("small", { lifecycle: verdict(true, 2_000_000_000) }),
        workspace("held", { lifecycle: verdict(false, 40_000_000_000) }),
        workspace("large", { lifecycle: verdict(true, 17_200_000_000) }),
        workspace("fresh"),
      ],
    };
  });

  it("lists every workspace in its order, each with its size, until narrowed", async () => {
    await openWorkspaces();
    await flush();

    expect(shownIds()).toEqual(["dev-1/small", "dev-1/held", "dev-1/large", "dev-1/fresh"]);
    expect(sizes()).toEqual(["2.0 GB", "40.0 GB", "17.2 GB", ""]);
    expect(filter("all").getAttribute("aria-pressed")).toBe("true");
    expect(filter("reclaimable").textContent).toBe("Reclaimable (2)");
  });

  it("narrows to the reclaimable workspaces, largest first, and back", async () => {
    await openWorkspaces();
    await flush();
    const before = location.hash;

    filter("reclaimable").click();

    expect(shownIds()).toEqual(["dev-1/large", "dev-1/small"]);
    expect(sizes()).toEqual(["17.2 GB", "2.0 GB"]);
    expect(filter("reclaimable").getAttribute("aria-pressed")).toBe("true");
    expect(location.hash).toBe(before);

    filter("all").click();
    expect(shownIds()).toHaveLength(4);
  });

  it("keeps the filter when the feed moves", async () => {
    await openWorkspaces();
    await flush();
    filter("reclaimable").click();

    snapshot = { ...snapshot, workspaces: [...snapshot.workspaces, workspace("huge", { lifecycle: verdict(true, 90_000_000_000) })] };
    deliver();

    expect(shownIds()).toEqual(["dev-1/huge", "dev-1/large", "dev-1/small"]);
  });

  // Review 1 (P2): the press repainted the pane and took the focused button
  // with it, so focus fell to the body.
  it("keeps keyboard focus on the filter pressed", async () => {
    await openWorkspaces();
    await flush();
    filter("reclaimable").focus();

    filter("reclaimable").click();

    expect(document.activeElement).toBe(filter("reclaimable"));
    expect(document.activeElement.getAttribute("aria-pressed")).toBe("true");
    expect(shownIds()).toEqual(["dev-1/large", "dev-1/small"]);

    filter("all").focus();
    filter("all").click();
    expect(document.activeElement).toBe(filter("all"));
  });

  it("keeps keyboard focus on a filter when the feed moves", async () => {
    await openWorkspaces();
    await flush();
    filter("reclaimable").focus();

    snapshot = { ...snapshot, workspaces: [...snapshot.workspaces, workspace("huge", { lifecycle: verdict(true, 90_000_000_000) })] };
    deliver();

    expect(document.activeElement).toBe(filter("reclaimable"));
    expect(filter("reclaimable").textContent).toBe("Reclaimable (3)");
  });

  it("keeps the workspace link focusable after the feed moves", async () => {
    await openWorkspaces();
    await flush();
    const link = () => document.querySelector('[data-workspace="dev-1/large"] a[href]');
    expect(link()?.hash).toContain("/workspace/large");
    link().focus();

    snapshot = { ...snapshot, workspaces: [...snapshot.workspaces, workspace("huge", { lifecycle: verdict(true, 90_000_000_000) })] };
    deliver();

    expect(document.activeElement).toBe(link());
    expect(link().querySelector("[data-workspace-reclaim]")).toBeNull();
  });

  it("keeps keyboard focus on a row's Reclaim when the feed moves", async () => {
    await openWorkspaces();
    await flush();
    const reclaim = () => document.querySelector('[data-workspace-reclaim="dev-1/large"]');
    reclaim().focus();

    snapshot = { ...snapshot, workspaces: [...snapshot.workspaces, workspace("huge", { lifecycle: verdict(true, 90_000_000_000) })] };
    deliver();

    expect(document.activeElement).toBe(reclaim());
  });

  it("says so when nothing can be reclaimed", async () => {
    snapshot = { ...snapshot, workspaces: [workspace("held", { lifecycle: verdict(false, 1_000) })] };
    await openWorkspaces();
    await flush();

    filter("reclaimable").click();

    expect(rows()).toEqual([]);
    expect(document.querySelector(".project-filter-empty").textContent)
      .toBe("No workspace can be reclaimed right now.");
  });
});


// The section keeps its rows' nodes and its machine's notices while the frame
// around it repaints for settings records of its own (#403).
describe("the Workspaces section inside the settings page", () => {
  it("lets go of the feed when the page goes", async () => {
    await openWorkspaces();
    await flush();
    expect(subscribers.length).toBeGreaterThan(0);
    App.viewDispose();
    App.viewDispose = null;
    expect(subscribers).toHaveLength(0);
  });
});

describe("project Files", () => {
  it.each(["removed primary", "cold mount"])("dispatches the reconciled Files root after a %s", async (caseName) => {
    snapshot = { ...snapshot, projects: caseName === "cold mount" ? [] : [{ ...project, sources: [
      { id: "code", name: "Code", path: "/code" }, { id: "docs", name: "Docs", path: "/docs" },
    ] }] };
    App.route = { ...App.route, tab: "files" };
    await openProject();
    const explorer = renderFilesTab.mock.results[0].value;
    const options = renderFilesTab.mock.calls[0][1];
    snapshot = { ...snapshot, projects: [{ ...project, sources: [{ id: "docs", name: "Documents", path: "/docs" }] }] };
    deliver();
    const roots = explorer.updateRoots.mock.calls.at(-1)[0];
    expect(roots.map((root) => [root.id, root.label])).toEqual([["docs", "Documents"]]);
    here.mockClear();
    await options.callRpc("fs.tree", { ...roots[0].scope, path: "" });
    expect(here).toHaveBeenCalledExactlyOnceWith("fs.tree", { project_id: "proj-1", path: "" });
    expect(renderFilesTab).toHaveBeenCalledTimes(1);
    expect(explorer.dispose).not.toHaveBeenCalled();
  });
  it("does not overwrite a newer surface when the cold support read finishes", async () => {
    let finishRead;
    readProjectFilesSupport.mockImplementationOnce(() => new Promise((resolve) => { finishRead = resolve; }));
    const pending = renderProject();
    const nextDispose = vi.fn();
    App.route = { name: "inbox" };
    App.viewDispose = nextDispose;
    document.querySelector("#root").innerHTML = '<div class="newer-surface">Inbox</div>';
    finishRead(false);
    await pending;
    expect(document.querySelector(".newer-surface").textContent).toBe("Inbox");
    expect(App.viewDispose).toBe(nextDispose);
    expect(renderFilesTab).not.toHaveBeenCalled();
  });
  it("keeps dirty drafts and warns when a source folder moves, and reconciles clean folders", async () => {
    snapshot = { ...snapshot, projects: [{ ...project, sources: [{ id: "docs", name: "Docs", path: "/old" }] }] };
    App.route = { ...App.route, tab: "files" };
    await openProject();
    const explorer = renderFilesTab.mock.results[0].value;
    explorer.hasUnsavedChanges = () => true;
    snapshot = { ...snapshot, projects: [{ ...project, sources: [{ id: "docs", name: "Docs", path: "/new" }] }] };
    deliver();
    expect(renderFilesTab).toHaveBeenCalledTimes(1);
    expect(explorer.dispose).not.toHaveBeenCalled();
    expect(document.querySelector("[data-project-files-support]").textContent).toContain("folder moved");
    expect(document.querySelector("[data-project-files-support]").hidden).toBe(false);
    explorer.hasUnsavedChanges = () => false;
    deliver();
    expect(explorer.dispose).not.toHaveBeenCalled();
    expect(renderFilesTab).toHaveBeenCalledTimes(1);
    expect(explorer.updateRoots.mock.calls.at(-1)[0][0].cacheEntityId).toBe('project:["proj-1","docs","/new"]');
  });
  beforeEach(() => {
    snapshot = { ...snapshot, projects: [{ ...project, sources: [{ id: "code", name: "Code" }, { id: "docs", name: "Docs" }] }] };
  });

  it("mounts the shared explorer on project source roots and restores its deep link", async () => {
    App.route = { ...App.route, tab: "files", sourceId: "docs", file: "README.md", line: 7, agent: "a1" };
    await openProject();
    expect(renderFilesTab).toHaveBeenCalledTimes(1);
    const options = renderFilesTab.mock.calls[0][1];
    expect(options.roots.map((root) => root.scope)).toEqual([{ project_id: "proj-1", source_id: "code" }, { project_id: "proj-1", source_id: "docs" }]);
    expect(options.openAt).toEqual({ rootId: "docs", path: "README.md", line: 7 });
    options.onFileOpen("a.js", "code");
    expect(location.hash).toBe("#/device/dev-1/project/proj-1/files?agent=a1&source=code&path=a.js");
    pressProjectTab("tasks");
    await flush();
    pressProjectTab("files");
    await flush();
    expect(renderFilesTab.mock.calls[1][1].openAt).toEqual({ rootId: "code", path: "a.js", line: null });
  });

  it("keeps the explorer and its unsaved editor when unrelated feed records repaint", async () => {
    App.route = { ...App.route, tab: "files" };
    await openProject();
    const explorer = renderFilesTab.mock.results[0].value;
    snapshot = { ...snapshot, workspaces: [workspace("another")] };
    deliver();
    expect(renderFilesTab).toHaveBeenCalledTimes(1);
    expect(explorer.dispose).not.toHaveBeenCalled();
  });

  it("honors Files' leave guard on tab presses and clears its route guard on teardown", async () => {
    App.route = { ...App.route, tab: "files" };
    await openProject();
    const explorer = renderFilesTab.mock.results[0].value;
    explorer.canLeave.mockResolvedValue(false);
    expect(App.routeLeaveGuard).toBe(explorer.canLeave);
    pressProjectTab("tasks");
    await flush();
    expect(explorer.dispose).not.toHaveBeenCalled();
    expect(App.route.tab).toBe("files");
    explorer.canLeave.mockResolvedValue(true);
    pressProjectTab("tasks");
    await flush();
    expect(explorer.dispose).toHaveBeenCalledTimes(1);
    expect(App.routeLeaveGuard).toBeNull();
  });
});

describe("project Changes face lifetime", () => {
  it("opens direct source/commit links and reconciles cache feed without remounting", async () => {
    App.route = { ...App.route, tab: "changes", sourceId: "docs", commit: "abc" };
    await openProject();
    expect(mountProjectChanges).toHaveBeenCalledTimes(1);
    expect(mountProjectChanges.mock.calls[0][1]).toMatchObject({ route: App.route });
    const changes = mountProjectChanges.mock.results[0].value;
    const chatMounts = mountAgentRail.mock.calls.length;
    snapshot = { ...snapshot, projects: [{ ...project, sources: [{ id: "docs", path: "/docs", name: "Documents" }] }] };
    deliver();
    expect(changes.update).toHaveBeenCalled();
    expect(mountProjectChanges).toHaveBeenCalledTimes(1);
    expect(mountAgentRail).toHaveBeenCalledTimes(chatMounts);
    pressProjectTab("tasks");
    await flush();
    expect(changes.dispose).not.toHaveBeenCalled();
    expect(changes.setVisible).toHaveBeenCalledWith(false);
    pressProjectTab("changes");
    await flush();
    expect(mountProjectChanges).toHaveBeenCalledTimes(1);
    expect(changes.setVisible).toHaveBeenCalledWith(true);
    expect(App.route).toMatchObject({ tab: "changes", sourceId: "docs", commit: "abc" });
  });
  it("reconciles source additions and labels in the shared Files explorer", async () => {
    snapshot = { ...snapshot, projects: [{ ...project, sources: [{ id: "code", name: "Code", path: "/code" }] }] };
    App.route = { ...App.route, tab: "files" };
    await openProject();
    const explorer = renderFilesTab.mock.results[0].value;
    snapshot = { ...snapshot, projects: [{ ...snapshot.projects[0], sources: [
      { id: "code", name: "Renamed code", path: "/code" }, { id: "docs", name: "Docs", path: "/docs" },
    ] }] };
    deliver();
    expect(renderFilesTab).toHaveBeenCalledTimes(1);
    expect(explorer.updateRoots).toHaveBeenCalled();
    expect(explorer.updateRoots.mock.calls.at(-1)[0].map((root) => root.label)).toEqual(["Renamed code", "Docs"]);
  });
});

describe("a page the project's agents made (#410)", () => {
  const place = { deviceId: "dev-1", projectId: "proj-1" };
  const pageHandle = (call = 0) => mountProjectPage.mock.results[call].value;

  it("opens from its tab in place, and is torn down on the way to another face", async () => {
    await writeCached(libraryAddress(place), libraryOf({ project_id: "proj-1" }));
    await openProject();
    await vi.waitFor(() => expect(rail().querySelector('[data-tab="page:assets"]')).not.toBeNull());

    pressProjectTab("page:assets");
    await flush();
    expect(location.hash).toBe("#/device/dev-1/project/proj-1/page/assets");
    expect(mountProjectPage.mock.calls[0][1]).toMatchObject({ place, pageId: "assets" });
    expect(mountProjectPage.mock.calls[0][1].name()).toBe("Build");
    expect(mountProjectPage.mock.calls[0][1].project()).toMatchObject(place);

    pageHandle().feedMoved.mockClear();
    deliver();
    expect(mountProjectPage).toHaveBeenCalledTimes(1);
    expect(pageHandle().feedMoved).toHaveBeenCalledTimes(1);

    pressProjectTab("tasks");
    await flush();
    expect(pageHandle().dispose).toHaveBeenCalledTimes(1);
    expect(location.hash).toBe("#/device/dev-1/project/proj-1");
  });

  it("opens straight from its link and goes with the project's surface", async () => {
    App.route = { ...App.route, tab: "page", pageId: "launch-plan" };
    await openProject();
    expect(mountProjectPage.mock.calls[0][1].pageId).toBe("launch-plan");
    expect(mountTasksPane).not.toHaveBeenCalled();
    App.viewDispose();
    App.viewDispose = null;
    expect(pageHandle().dispose).toHaveBeenCalledTimes(1);
  });
});
