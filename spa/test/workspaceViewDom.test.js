/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";

globalThis.indexedDB = new IDBFactory();
globalThis.IDBKeyRange = IDBKeyRange;

const { mountGitPane, mountConsole, mountAgentRail, mountWorkspaceTasksTab, renderFilesTab } = vi.hoisted(() => ({
  mountGitPane: vi.fn((host) => {
    host.innerHTML = '<aside class="crail-host"></aside>';
    return { dispose: vi.fn() };
  }),
  mountConsole: vi.fn(() => ({ dispose: vi.fn() })),
  mountAgentRail: vi.fn(() => ({ dispose: vi.fn() })),
  mountWorkspaceTasksTab: vi.fn(() => ({ feedMoved: vi.fn(), dispose: vi.fn() })),
  renderFilesTab: vi.fn((host) => {
    host.innerHTML = '<aside class="ftree"></aside><main class="file-editor"></main>';
    return { dispose: vi.fn(), canLeave: vi.fn(async () => false) };
  }),
}));

vi.mock("../src/core/gitPane.js", () => ({ mountGitPane }));
vi.mock("../src/core/console.js", () => ({ mountConsole }));
vi.mock("../src/core/agentRail.js", () => ({ mountAgentRail }));
// Only the tab's mount is stood in for; the routes it mints are the real ones.
vi.mock("../src/core/workspaceTasksTab.js", async (importOriginal) => ({ ...(await importOriginal()), mountWorkspaceTasksTab }));
vi.mock("../src/views/files.js", () => ({ renderFilesTab }));

// The surface stands on this machine's cached workspace list. The feed is a
// view over those records (core/taskFeed.js); what it is holding here is
// whatever this file's scripted machine says the workspace is.
let feedWorkspaces = [];
let feedSubscribers = null;
// Whether a pass this tab asked for actually ran. A tab that holds no sync
// lock, or one whose pass was already running, is told nothing.
let passRan = true;
const feedSnapshot = () => ({ devices: { "dev-1": { items: [], projects: [], workspaces: feedWorkspaces } } });
vi.mock("../src/core/taskFeed.js", () => ({
  subscribeFeed: (fn) => {
    feedSubscribers.add(fn);
    fn(feedSnapshot());
    return () => feedSubscribers.delete(fn);
  },
  startFeed: () => {},
  stopFeed: () => {},
  refreshFeed: async () => [passRan],
  deliverFeed: () => {},
  dropFeedDevice: () => {},
  joinFeed: () => {},
}));

/** The machine's checkout list moving, the way a pass or a board push moves
 *  it: the records are rewritten and everyone holding them hears it. */
const deliverWorkspaces = (workspaces) => {
  feedWorkspaces = workspaces;
  [...feedSubscribers].forEach((fn) => fn(feedSnapshot()));
};

import { App } from "../src/app.js";
import { hashFromRoute } from "../src/core/router.js";
import { renderWorkspace } from "../src/views/workspaceView.js";
import { adoptDeviceSession, resetDeviceContexts } from "../src/core/deviceContexts.js";
import { standShell, stopShell } from "../src/core/shell.js";
import { fakeSession } from "./deviceSessionFixture.js";
import { DEVICES_ADDRESS, readCached, wipeCache, writeCached } from "../src/core/localCache.js";
import { readCachedDevices } from "../src/devices.js";
import { called, painted } from "./waits.js";

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Open the page the way the app opens it. The rail and the console beside it
 *  are the SHELL's now (core/shell.js) — `render()` stands them on the route
 *  before the page paints — so a case that went straight to the view would be
 *  testing a page in a shell that was never stood. */
const openWorkspace = async () => {
  standShell(App.route);
  await renderWorkspace();
};
const workspace = {
  id: "ws-1",
  project_id: "p-1",
  directories: [
    { source_id: "repo", name: "Repository", is_git: true },
    { source_id: "assets", name: "Assets", is_git: false },
  ],
};

const plainWorkspace = {
  id: "ws-1",
  project_id: "p-1",
  directories: [{
    source_id: "assets", name: "Assets", path: "/tmp/workspaces/ws-1/assets", is_git: false,
    source_path: "/srv/projects/assets", source_is_git: false,
  }],
};
const initOptions = {
  workspace_id: "ws-1", source_id: "assets",
  workspace: { path: "/tmp/workspaces/ws-1/assets", is_git: false, available: true },
  source: { path: "/srv/projects/assets", is_git: false, available: true },
};

// A workspace is a checkout on one machine, so every answer this surface reads
// comes from the machine the route names. The account has two other devices
// throughout: one paired and answering, one listed but never opened here.
let scripted = null; // what dev-1 would answer, for the records below
const device = (deviceId, answer = async () => ({})) => {
  const call = vi.fn(answer);
  if (deviceId === "dev-1") scripted = answer;
  adoptDeviceSession({ ...fakeSession(deviceId), call });
  return call;
};

/** Put what the machine would have answered `workspace.get` with into the
 *  records, then mount. The surface reads the list, never the row. */
const standUp = async () => {
  const answer = (await scripted("workspace.get", { workspace_id: App.route.workspaceId })) || {};
  const held = answer.workspace || answer;
  feedWorkspaces = held.id ? [held] : [];
  await openWorkspace();
};

let elsewhere;

beforeEach(async () => {
  await wipeCache();
  document.body.innerHTML = '<div id="toolbar"><span id="tb-verb"></span></div><nav id="dir-rail"></nav><div id="root"></div><aside id="agent-rail"></aside><div id="console-region"></div>';
  mountGitPane.mockClear();
  mountConsole.mockClear();
  mountAgentRail.mockClear();
  mountWorkspaceTasksTab.mockClear();
  renderFilesTab.mockClear();
  App.viewDispose = null;
  App.viewingContext = { clear() {} };
  App.devices = [
    { id: "dev-1", name: "this machine", status: "online" },
    { id: "dev-2", name: "laptop", status: "online" },
    { id: "dev-3", name: "workshop", status: "offline" },
  ];
  await writeCached(DEVICES_ADDRESS, App.devices);
  await readCachedDevices();
  elsewhere = device("dev-2");
  scripted = null;
  feedWorkspaces = [];
  feedSubscribers = new Set();
  passRan = true;
});

afterEach(() => {
  // Nothing this surface does is ever asked of a machine the route does not
  // name, whichever pane, dialog or late answer does the asking.
  expect(elsewhere).not.toHaveBeenCalled();
  App.viewDispose?.();
  App.viewDispose = null;
  stopShell();
  resetDeviceContexts();
});

describe("workspace surface", () => {
  it("hands a routed commit to Changes and records hand selection in the URL", async () => {
    App.route = { name: "workspace", deviceId: "dev-1", projectId: "p-1", workspaceId: "ws-1",
      sourceId: "repo", tab: "changes", commit: "aaaaaaaa" };
    device("dev-1", async () => workspace);
    await standUp();
    const options = mountGitPane.mock.calls[0][1];
    expect(options.requestedCommit).toBe("aaaaaaaa");

    options.onCommitSelection("a".repeat(40));
    expect(location.hash).toBe(hashFromRoute({ ...App.route, commit: "a".repeat(40) }));
    expect(mountGitPane).toHaveBeenCalledTimes(1);
    options.onCommitSelection(null);
    expect(location.hash).toBe(hashFromRoute(App.route));
    expect(App.route.commit).toBeUndefined();
  });

  it("keeps cache-feed announcements wired to an open Tasks tab", async () => {
    App.route = { name: "workspace", deviceId: "dev-1", projectId: "p-1", workspaceId: "ws-1", tab: "tasks" };
    device("dev-1", async () => workspace);
    await standUp();
    const pane = mountWorkspaceTasksTab.mock.results[0].value;

    deliverWorkspaces([workspace]);

    expect(pane.feedMoved).toHaveBeenCalledOnce();
  });

  it("stands on the cached workspace list, and asks the machine for no detail at all", async () => {
    App.route = { name: "workspace", deviceId: "dev-1", projectId: "p-1", workspaceId: "ws-1", sourceId: "assets", tab: "files" };
    const call = device("dev-1", async () => workspace);

    await standUp();

    expect(renderFilesTab).toHaveBeenCalled();
    expect(call).not.toHaveBeenCalledWith("workspace.get", expect.anything());
  });

  // Create workspace answers and navigates on the spot: the record naming
  // what it just made is written by the pass or the board push that follows,
  // which is a round trip behind the frame. A list that does not name it yet
  // is a list that is about to.
  it("waits for a checkout the list does not name yet, and stands up when it lands", async () => {
    App.route = { name: "workspace", deviceId: "dev-1", projectId: "p-1", workspaceId: "ws-1", sourceId: "assets", tab: "files" };
    device("dev-1", async () => workspace);
    passRan = false; // another tab holds the sync lock; nothing to establish here

    await openWorkspace();
    await flush();

    expect(document.querySelector("#root").textContent).not.toContain("unknown workspace_id");
    expect(renderFilesTab).not.toHaveBeenCalled();

    deliverWorkspaces([workspace]);
    await flush();

    expect(renderFilesTab).toHaveBeenCalled();
  });

  it("says the name is unknown once a pass has answered without it", async () => {
    App.route = { name: "workspace", deviceId: "dev-1", projectId: "p-1", workspaceId: "ws-9", sourceId: "assets", tab: "files" };
    device("dev-1", async () => workspace);

    await openWorkspace();
    await flush();

    expect(document.querySelector("#root").textContent).toContain("unknown workspace_id: ws-9");
  });

  // The message is what this frame knows, not a verdict on the link: the
  // machine listing the workspace afterwards stands the surface up over it.
  it("stands up over that message when the checkout arrives after all", async () => {
    App.route = { name: "workspace", deviceId: "dev-1", projectId: "p-1", workspaceId: "ws-1", sourceId: "assets", tab: "files" };
    device("dev-1", async () => workspace);

    await openWorkspace();
    await flush();
    expect(document.querySelector("#root").textContent).toContain("unknown workspace_id: ws-1");

    deliverWorkspaces([workspace]);
    await flush();

    expect(renderFilesTab).toHaveBeenCalled();
  });

  // #174: Files is one tree over every directory, a root each in the
  // workspace's order; the route says which root the open file is in.
  it("roots Files in every directory while terminals stay workspace scoped", async () => {
    App.route = { name: "workspace", deviceId: "dev-1", projectId: "p-1", workspaceId: "ws-1", sourceId: "assets", tab: "files", file: "logo.svg" };
    device("dev-1", async () => workspace);
    await standUp();
    const options = renderFilesTab.mock.calls[0][1];
    expect(options.roots).toEqual([
      { id: "repo", label: "Repository", scope: { workspace_id: "ws-1", source_id: "repo" } },
      { id: "assets", label: "Assets", scope: { workspace_id: "ws-1", source_id: "assets" } },
    ]);
    expect(options.layoutEntityId).toBe('workspace:["ws-1"]');
    expect(options.openAt).toEqual({ rootId: "assets", path: "logo.svg", line: null });
    expect(App.routeLeaveGuard).toBe(renderFilesTab.mock.results[0].value.canLeave);
    options.onFileOpen("src/app.js", "repo");
    expect(App.route).toMatchObject({ sourceId: "repo", file: "src/app.js" });
    // With nothing open the route stands on the first root.
    options.onFileOpen(null);
    expect(App.route.sourceId).toBe("repo");
    expect(App.route.file).toBe(null);
    options.onFileOpen("logo.svg", "assets");
    expect(App.route.file).toBe("logo.svg");
    expect(mountConsole).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      kind: "workspace", workspaceId: "ws-1", deviceId: "dev-1",
    }));
    // …and it is told nothing about the directory open beside it. That is the
    // whole point: moving between directories must not replace the sessions the
    // console is holding, and it cannot if it never hears which one is open.
    expect(mountConsole.mock.calls[0][1].sourceId).toBeUndefined();
    expect(mountAgentRail).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      kind: "workspace", workspaceId: "ws-1", projectId: "p-1",
    }));
  });

  it("stands Files with no file open on the first root", async () => {
    App.route = { name: "workspace", deviceId: "dev-1", projectId: "p-1", workspaceId: "ws-1", sourceId: "assets", tab: "files" };
    device("dev-1", async () => workspace);
    await standUp();
    expect(App.route.sourceId).toBe("repo");
    expect(renderFilesTab.mock.calls[0][1].openAt).toBe(null);
  });

  it("keeps the current ref and explains a checkout that would overwrite changes", async () => {
    App.route = { name: "workspace", deviceId: "dev-1", projectId: "p-1", workspaceId: "ws-1", sourceId: "repo", tab: "changes" };
    const call = device("dev-1", async (method, params) => {
      if (method === "workspace.get") return workspace;
      if (method === "git.refs") return {
        current: { kind: "branch", name: "main", full_ref: "refs/heads/main" },
        refs: [
          { kind: "branch", name: "main", full_ref: "refs/heads/main", current: true },
          { kind: "tag", name: "v1", full_ref: "refs/tags/v1", current: false },
        ],
      };
      if (method === "git.checkout_ref") throw new Error(`Cannot switch: local changes would be overwritten (${params.full_ref})`);
      return {};
    });
    await standUp();
    await flush();
    document.querySelector("[data-refpicker-toggle]").click();
    document.querySelector("[data-ref-kind=tag]").click();
    await vi.waitFor(() => expect(document.querySelector('[data-ref="refs/tags/v1"]')).not.toBeNull());
    document.querySelector('[data-ref="refs/tags/v1"]').click();
    await flush();
    expect(call).toHaveBeenCalledWith("git.checkout_ref", {
      workspace_id: "ws-1", source_id: "repo", full_ref: "refs/tags/v1",
    });
    expect(document.querySelector(".workspace-reftrigger-name").textContent).toBe("main");
    expect(document.querySelector(".workspace-referror").textContent).toContain("local changes would be overwritten");
  });

  it("restores Files and Changes tabs after a successful ref checkout remounts the Git pane", async () => {
    App.route = { name: "workspace", deviceId: "dev-1", projectId: "p-1", workspaceId: "ws-1", sourceId: "repo", tab: "changes" };
    device("dev-1", async (method) => {
      if (method === "workspace.get") return workspace;
      if (method === "git.refs") return {
        current: { kind: "branch", name: "main", full_ref: "refs/heads/main" },
        refs: [
          { kind: "branch", name: "main", full_ref: "refs/heads/main", current: true },
          { kind: "tag", name: "v1", full_ref: "refs/tags/v1" },
        ],
      };
      return {};
    });
    await standUp();
    await flush();
    document.querySelector("[data-refpicker-toggle]").click();
    document.querySelector("[data-ref-kind=tag]").click();
    await vi.waitFor(() => expect(document.querySelector('[data-ref="refs/tags/v1"]')).not.toBeNull());
    document.querySelector('[data-ref="refs/tags/v1"]').click();
    await vi.waitFor(() => expect(mountGitPane).toHaveBeenCalledTimes(2), { timeout: 3_000 });
    const selection = mountAgentRail.mock.calls[0][1].selection;
    selection.set("second-agent");
    for (const [, options] of mountGitPane.mock.calls) {
      expect(options.agentSelection).toBe(selection);
      expect(options.agentSelection.scope()).toEqual({ agent_id: "second-agent" });
    }
    expect([...document.querySelectorAll("#dir-rail [data-tab]")].map((tab) => tab.dataset.tab)).toEqual(["changes", "files", "tasks"]);
  });

  // A link from a message to the conversation it came from names the agent on
  // the route: the page mounts its rail standing on that conversation rather
  // than on whichever one the reader was last left on.
  it("opens the rail on the agent the route names", async () => {
    App.route = {
      name: "workspace", deviceId: "dev-1", projectId: "p-1", workspaceId: "ws-1", sourceId: "repo",
      tab: "changes", agent: "ag-2",
    };
    device("dev-1", async () => workspace);

    await standUp();
    await flush();

    expect(mountAgentRail).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ openAgentId: "ag-2" }));
  });

  it("names no agent where the route names none", async () => {
    App.route = { name: "workspace", deviceId: "dev-1", projectId: "p-1", workspaceId: "ws-1", sourceId: "repo", tab: "changes" };
    device("dev-1", async () => workspace);

    await standUp();
    await flush();

    expect(mountAgentRail.mock.calls[0][1].openAgentId).toBe(null);
  });

  it("keeps the workspace's navigation on the shell's rail, never inside the pane it switches", async () => {
    // The reviewer's phone: the tabs used to be painted into the commit/file
    // list, which on a narrow viewport is a drawer — so they sat at the bottom
    // of something you had to open to reach them.
    App.route = { name: "workspace", deviceId: "dev-1", projectId: "p-1", workspaceId: "ws-1", sourceId: "repo", tab: "changes" };
    device("dev-1", async () => workspace);
    await standUp();
    await flush();
    expect(document.querySelector("#tabbody [data-tab]")).toBeNull();
    expect(document.querySelector("#dir-rail .dirtab.active").dataset.tab).toBe("changes");
    // #174: Changes, Files and Tasks, then Settings, then the
    // sidebar toggle.
    expect([...document.querySelectorAll("#dir-rail [data-tab]")].map((tab) => tab.dataset.tab)).toEqual(["changes", "files", "tasks"]);
    expect([...document.querySelectorAll("#dir-rail :is([data-rail-settings], [data-sidebar-toggle])")].map((cell) => cell.getAttribute("aria-label")))
      .toEqual(["Workspace settings", "Collapse sidebar"]);
    // The rail belongs to the surface standing on it: leaving hands the shell's
    // column back empty.
    App.viewDispose();
    App.viewDispose = null;
    expect(document.querySelector("#dir-rail").children).toHaveLength(0);
  });

  // The rail is the workspace's, not a directory's: it stands on the route
  // alone, before the record naming the workspace has landed.
  it("stands the rail up before the workspace's record lands", async () => {
    App.route = { name: "workspace", deviceId: "dev-1", projectId: "p-1", workspaceId: "ws-1", tab: "files" };
    device("dev-1", async () => workspace);
    passRan = false;
    await openWorkspace();
    await flush();
    expect(renderFilesTab).not.toHaveBeenCalled();
    expect([...document.querySelectorAll("#dir-rail [data-tab]")].map((tab) => tab.dataset.tab)).toEqual(["changes", "files", "tasks"]);
    expect(document.querySelector("#dir-rail .dirtab.active").dataset.tab).toBe("files");
  });

  it("marks Tasks on the rail on the workspace's Tasks tab, and goes there from the rail", async () => {
    App.route = { name: "workspace", deviceId: "dev-1", projectId: "p-1", workspaceId: "ws-1", sourceId: "repo", tab: "changes" };
    device("dev-1", async () => workspace);
    await standUp();
    document.querySelector("#dir-rail [data-tab=tasks]").click();
    await flush();
    expect(location.hash).toBe("#/device/dev-1/project/p-1/workspace/ws-1/tasks");
    App.viewDispose();
    App.viewDispose = null;

    App.route = { name: "workspace", deviceId: "dev-1", projectId: "p-1", workspaceId: "ws-1", tab: "tasks" };
    await standUp();
    expect(mountWorkspaceTasksTab).toHaveBeenCalled();
    expect(document.querySelector("#dir-rail .dirtab.active").dataset.tab).toBe("tasks");
    // The Tasks tab names no directory, so neither does the way back to Files:
    // the surface stands it on the first one.
    document.querySelector("#dir-rail [data-tab=files]").click();
    await flush();
    expect(location.hash).toBe("#/device/dev-1/project/p-1/workspace/ws-1/files");
  });

  // #174: "For git I want to add a tab row above the git surface for each
  // directory in the workspace (git or not)."
  describe("the Changes tab row", () => {
    const tabs = () => [...document.querySelectorAll("#tabbody .workspace-dirtab")];

    it("names every directory in the workspace's order, git or not, over the surface", async () => {
      App.route = { name: "workspace", deviceId: "dev-1", projectId: "p-1", workspaceId: "ws-1", sourceId: "repo", tab: "changes" };
      device("dev-1", async () => workspace);
      await standUp();
      const row = document.querySelector("#tabbody .workspace-dirtabs");
      expect(row.getAttribute("role")).toBe("tablist");
      expect(tabs().map((tab) => [tab.textContent, tab.getAttribute("aria-selected"), tab.tabIndex])).toEqual([
        ["Repository", "true", 0],
        ["Assets", "false", -1],
      ]);
      // In the pane, above the git surface: not the toolbar's, not the rail's.
      expect(row.nextElementSibling.querySelector(".workspace-gitpane")).not.toBeNull();
      expect(document.querySelector("#toolbar .workspace-dirtabs, #dir-rail .workspace-dirtabs")).toBeNull();
    });

    it("sets the route's directory, and leaves a commit of the other directory behind", async () => {
      App.route = { name: "workspace", deviceId: "dev-1", projectId: "p-1", workspaceId: "ws-1", sourceId: "repo", tab: "changes", commit: "abc" };
      device("dev-1", async () => workspace);
      await standUp();
      tabs()[1].click();
      await flush();
      expect(location.hash).toBe("#/device/dev-1/project/p-1/workspace/ws-1/directory/assets/changes");
    });

    it("walks with the arrows like the rail, and keeps the keyboard on the row across the move", async () => {
      App.route = { name: "workspace", deviceId: "dev-1", projectId: "p-1", workspaceId: "ws-1", sourceId: "repo", tab: "changes" };
      device("dev-1", async () => workspace);
      await standUp();
      tabs()[0].focus();
      tabs()[0].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
      await flush();
      expect(location.hash).toBe("#/device/dev-1/project/p-1/workspace/ws-1/directory/assets/changes");
      // The move builds the surface again (the app answers the new hash); the
      // keyboard is handed the new row.
      await vi.waitFor(() => expect(tabs()[1]?.getAttribute("aria-selected")).toBe("true"));
      expect(document.activeElement).toBe(tabs()[1]);
      tabs()[1].dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
      await flush();
      expect(location.hash).toBe("#/device/dev-1/project/p-1/workspace/ws-1/directory/repo/changes");
    });

    it("stands on a directory without git, offering to initialize it", async () => {
      App.route = { name: "workspace", deviceId: "dev-1", projectId: "p-1", workspaceId: "ws-1", sourceId: "assets", tab: "changes" };
      device("dev-1", async () => workspace);
      await standUp();
      expect(App.route.tab).toBe("changes");
      expect(tabs().map((tab) => tab.getAttribute("aria-selected"))).toEqual(["false", "true"]);
      expect(document.querySelector(".workspace-gitinit").textContent).toContain("Assets has no Git repository.");
      expect(document.querySelector(".workspace-gitinit [data-init-git]").textContent).toBe("Initialize Git…");
      expect(mountGitPane).not.toHaveBeenCalled();
    });

    it("is Changes' alone: Files, a tree over every directory, has no row and no offer", async () => {
      App.route = { name: "workspace", deviceId: "dev-1", projectId: "p-1", workspaceId: "ws-1", sourceId: "assets", tab: "files" };
      device("dev-1", async () => workspace);
      await standUp();
      await flush();
      expect(document.querySelector(".workspace-dirtabs")).toBeNull();
      expect(document.querySelector("[data-init-git]")).toBeNull();
    });
  });

  it("does not remount a Git pane after its source has been left", async () => {
    let finishCheckout;
    const checkout = new Promise((resolve) => { finishCheckout = resolve; });
    App.route = { name: "workspace", deviceId: "dev-1", projectId: "p-1", workspaceId: "ws-1", sourceId: "repo", tab: "changes" };
    device("dev-1", async (method) => {
      if (method === "workspace.get") return workspace;
      if (method === "git.refs") return {
        current: { kind: "branch", name: "main", full_ref: "refs/heads/main" },
        refs: [{ kind: "branch", name: "main", full_ref: "refs/heads/main", current: true }, { kind: "tag", name: "v1", full_ref: "refs/tags/v1" }],
      };
      if (method === "git.checkout_ref") return checkout;
      return {};
    });
    await standUp();
    await flush();
    document.querySelector("[data-refpicker-toggle]").click();
    document.querySelector("[data-ref-kind=tag]").click();
    await vi.waitFor(() => expect(document.querySelector('[data-ref="refs/tags/v1"]')).not.toBeNull());
    document.querySelector('[data-ref="refs/tags/v1"]').click();
    App.viewDispose();
    finishCheckout({});
    await flush();
    expect(mountGitPane).toHaveBeenCalledTimes(1);
  });

  // #174: the bar over a workspace is its picker and nothing else, so a failed
  // workspace's Retry is on its Changes surface, where the Git offer hangs.
  const retry = () => document.querySelector("#tabbody [data-workspace-action]");
  const inBar = () => document.querySelector("#toolbar [data-workspace-action], #toolbar .workspace-action-status");

  it("does not offer Retry for a ready workspace", async () => {
    App.route = { name: "workspace", deviceId: "dev-1", projectId: "p-1", workspaceId: "ws-1", sourceId: "assets", tab: "changes" };
    device("dev-1", async () => ({ ...workspace, status: "ready" }));
    await standUp();
    expect(document.querySelector("[data-workspace-action]")).toBeNull();
  });

  it("offers Retry for a failed workspace on its Changes surface, and nothing in the bar", async () => {
    App.route = { name: "workspace", deviceId: "dev-1", projectId: "p-1", workspaceId: "ws-1", sourceId: "assets", tab: "changes" };
    device("dev-1", async () => ({ ...workspace, status: "failed" }));
    await standUp();
    // Under the sentence on a directory without Git, beside its offer…
    const offer = document.querySelector(".workspace-gitinit .workspace-gitinit-offer");
    expect(offer.querySelector(".workspace-action-host [data-workspace-action]").textContent).toBe("Retry");
    expect(offer.querySelector("[data-init-git]")).not.toBeNull();
    expect(inBar()).toBeNull();
    expect(document.querySelector("#tb-verb").innerHTML).toBe("");

    expect(offer.querySelector(".workspace-action-host").nextElementSibling.className).toBe("workspace-init-host");

    // …and at the foot of the commit rail on one with it, where its offer hangs.
    document.querySelector('.workspace-dirtab[data-directory="repo"]').click();
    await vi.waitFor(() => expect(document.querySelector('[data-surface="repo"] .crail-host > .workspace-action-host [data-workspace-action]')).not.toBeNull());
    expect(document.querySelector('[data-surface="repo"] .crail-host').lastElementChild.className).toBe("workspace-action-host");
    expect(inBar()).toBeNull();
  });

  it("redraws a failed workspace from a real cache write and announcement", async () => {
    const failed = { ...workspace, status: "failed" };
    App.route = { name: "workspace", deviceId: "dev-1", projectId: "p-1", workspaceId: "ws-1", sourceId: "assets", tab: "changes" };
    const call = device("dev-1", async () => failed);
    await standUp();
    expect(retry().textContent).toBe("Retry");

    const address = { deviceId: "dev-1", entityId: "", kind: "workspaces" };
    await writeCached(address, [{ ...failed, status: "ready" }]);
    await vi.waitFor(() => expect(document.querySelector("[data-workspace-action]")).toBeNull());
    expect((await readCached(address))?.value[0].status).toBe("ready");
    expect(call).not.toHaveBeenCalledWith("workspace.retry", expect.anything());
  });

  describe("a workspace waiting for manual recovery", () => {
    const staged = "/w/p-1/.build-workspace-removing-abc/checkout";
    const blocked = { ...workspace, status: "recovery_blocked", root: staged };
    const address = { deviceId: "dev-1", entityId: "", kind: "workspaces" };
    const notice = () => document.querySelector("#root > .workspace-recovery");
    const stand = (tab) => {
      App.route = { name: "workspace", deviceId: "dev-1", projectId: "p-1", workspaceId: "ws-1", sourceId: "assets", tab };
    };

    it.each(["changes", "files", "tasks"])("says over %s what happened, and where its files are, off the record alone", async (tab) => {
      stand(tab);
      const call = device("dev-1", async () => blocked);
      await standUp();
      expect(notice().textContent).toContain("Needs manual recovery");
      expect(notice().querySelector("code").textContent).toBe(staged);
      expect(notice().getAttribute("role")).toBe("status");
      expect(notice().nextElementSibling.id).toBe("tabbody");
      expect(retry()).toBeNull();
      expect(call).not.toHaveBeenCalledWith("workspace.retry", expect.anything());
    });

    it("offers neither Git initialization nor a review the bridge would refuse", async () => {
      stand("changes");
      device("dev-1", async () => blocked);
      await standUp();
      await flush();
      expect(document.querySelector("[data-init-git]")).toBeNull();
      expect(document.querySelector("#tabbody [data-workspace-review]")).toBeNull();
    });

    it("opens the files from the notice", async () => {
      stand("changes");
      device("dev-1", async () => blocked);
      await standUp();
      notice().querySelector("[data-recovery-files]").click();
      await vi.waitFor(() => expect(App.route.tab).toBe("files"));
      expect(location.hash).toContain("files");
    });

    it("comes and goes with the cached record", async () => {
      stand("changes");
      device("dev-1", async () => ({ ...workspace, status: "ready" }));
      await standUp();
      expect(notice()).toBeNull();
      expect(document.querySelector("[data-init-git]")).not.toBeNull();
      await writeCached(address, [blocked]);
      await vi.waitFor(() => expect(notice()).not.toBeNull());
      expect(document.querySelector("[data-init-git]")).toBeNull();
      await writeCached(address, [{ ...workspace, status: "ready" }]);
      await vi.waitFor(() => expect(notice()).toBeNull());
      await vi.waitFor(() => expect(document.querySelector("[data-init-git]")).not.toBeNull());
    });
  });

  it("refreshes a failed workspace pane after Retry without replacing its terminal console", async () => {
    const failedWorkspace = { ...workspace, status: "failed" };
    App.route = { name: "workspace", deviceId: "dev-1", projectId: "p-1", workspaceId: "ws-1", sourceId: "repo", tab: "changes" };
    const call = device("dev-1", async (method) => method === "workspace.retry" ? { ...workspace, status: "ready" } : failedWorkspace);
    await standUp();
    expect(retry().textContent).toBe("Retry");
    retry().click();
    await vi.waitFor(() => expect(mountGitPane).toHaveBeenCalledTimes(2));
    expect(mountGitPane.mock.results[0].value.dispose).toHaveBeenCalled();
    expect((await readCached({ deviceId: "dev-1", entityId: "", kind: "workspaces" }))?.value[0].status).toBe("ready");
    expect(call).toHaveBeenCalledWith("workspace.retry", { workspace_id: "ws-1" });
    expect(mountConsole).toHaveBeenCalledTimes(1);
    // What came of it stands on the surface built again, and nothing in the bar.
    await vi.waitFor(() => expect(document.querySelector("#tabbody .workspace-action-status")?.textContent).toBe("Workspace ready."));
    expect(document.querySelector("[data-workspace-action]")).toBeNull();
    expect(inBar()).toBeNull();
  });

  it("keeps a newer summary and another workspace through a late retry result", async () => {
    const failed = { ...workspace, status: "failed", session_started_ms: 100, last_activity_ms: 200 };
    App.route = { name: "workspace", deviceId: "dev-1", projectId: "p-1", workspaceId: "ws-1", sourceId: "assets", tab: "changes" };
    device("dev-1", async (method) => method === "workspace.retry"
      ? { ...workspace, status: "ready", session_started_ms: 100, last_activity_ms: 200 }
      : failed);
    await standUp();
    const address = { deviceId: "dev-1", entityId: "", kind: "workspaces" };
    await writeCached(address, [
      { ...failed, session_started_ms: 50_000_000, last_activity_ms: 50_000_000 },
      { id: "ws-2", project_id: "p-1", status: "ready" },
    ]);
    retry().click();
    await vi.waitFor(async () => {
      const rows = (await readCached(address))?.value;
      expect(rows?.[0]).toMatchObject({ status: "ready", session_started_ms: 50_000_000, last_activity_ms: 50_000_000 });
      expect(rows?.[1]).toMatchObject({ id: "ws-2", status: "ready" });
    });
  });

  it("keeps an already-ready directory's Changes standing while Retry repairs another", async () => {
    const mixedWorkspace = {
      ...workspace,
      status: "failed",
      directories: [
        { source_id: "repo", name: "Repository", is_git: true, status: "ready" },
        { source_id: "assets", name: "Assets", is_git: false, status: "failed" },
      ],
    };
    const repaired = {
      ...mixedWorkspace,
      status: "ready",
      directories: mixedWorkspace.directories.map((directory) => ({ ...directory, status: "ready" })),
    };
    App.route = { name: "workspace", deviceId: "dev-1", projectId: "p-1", workspaceId: "ws-1", sourceId: "repo", tab: "changes" };
    device("dev-1", async (method) => method === "workspace.retry" ? repaired : mixedWorkspace);
    await standUp();
    const originalPane = mountGitPane.mock.results[0].value;
    retry().click();
    await vi.waitFor(() => expect(document.querySelector("#tabbody .workspace-action-status")?.textContent).toBe("Workspace ready."));
    expect(mountGitPane).toHaveBeenCalledTimes(1);
    expect(originalPane.dispose).not.toHaveBeenCalled();
    expect(mountConsole).toHaveBeenCalledTimes(1);
  });

  // Every directory Changes has shown keeps its surface, and each carries a
  // Retry: they are one action, and the one showing says what it is doing.
  describe("Retry across kept surfaces", () => {
    const mixed = {
      ...workspace,
      status: "failed",
      directories: [
        { source_id: "repo", name: "Repository", is_git: true, status: "ready" },
        { source_id: "assets", name: "Assets", is_git: false, status: "failed" },
      ],
    };
    const repaired = { ...mixed, status: "ready", directories: mixed.directories.map((directory) => ({ ...directory, status: "ready" })) };
    const shown = (selector) => document.querySelector(`.workspace-changes-surface:not([hidden]) ${selector}`);
    const hidden = (selector) => document.querySelector(`.workspace-changes-surface[hidden] ${selector}`);

    /** Repository → Assets → Repository, with the machine holding its answer
     *  to Retry until `settle`; then Retry pressed twice on the surface showing. */
    const revisitAndPressTwice = async () => {
      let settle;
      const held = new Promise((resolve, reject) => { settle = { resolve, reject }; });
      const requested = Promise.withResolvers();
      App.route = { name: "workspace", deviceId: "dev-1", projectId: "p-1", workspaceId: "ws-1", sourceId: "repo", tab: "changes" };
      const call = device("dev-1", async (method) => {
        if (method !== "workspace.retry") return mixed;
        requested.resolve();
        return held;
      });
      await standUp();
      for (const sourceId of ["assets", "repo"]) {
        document.querySelector(`.workspace-dirtab[data-directory="${sourceId}"]`).click();
        await vi.waitFor(() => expect(shown("[data-workspace-action]")).not.toBeNull());
      }
      expect(document.querySelectorAll("[data-workspace-action]")).toHaveLength(2);
      expect(shown("[data-workspace-action]").closest("[data-surface]").dataset.surface).toBe("repo");
      const pressed = shown("[data-workspace-action]");
      pressed.click();
      pressed.click();
      shown("[data-workspace-action]").click();
      await requested.promise;
      return { call, settle };
    };
    const retries = (call) => call.mock.calls.filter(([method]) => method === "workspace.retry");

    it("asks once however often it is pressed, and says it is asking on the surface showing", async () => {
      const { call, settle } = await revisitAndPressTwice();
      expect(shown("[data-workspace-action]").disabled).toBe(true);
      expect(hidden("[data-workspace-action]").disabled).toBe(true);
      settle.resolve(repaired);
      await vi.waitFor(() => expect(shown(".workspace-action-status")?.textContent).toBe("Workspace ready."));
      expect(retries(call)).toEqual([["workspace.retry", { workspace_id: "ws-1" }]]);
      expect(shown("[data-workspace-action]")).toBeNull();
      expect(hidden(".workspace-action-status").textContent).toBe("Workspace ready.");
    });

    it("says a failure on the surface showing, and can be pressed again", async () => {
      const { call, settle } = await revisitAndPressTwice();
      settle.reject(new Error("The workspace could not be prepared."));
      await vi.waitFor(() => expect(shown(".workspace-action-status.error")?.textContent).toBe("The workspace could not be prepared."));
      expect(retries(call)).toHaveLength(1);
      expect(shown("[data-workspace-action]").disabled).toBe(false);
      expect(hidden(".workspace-action-status.error").textContent).toBe("The workspace could not be prepared.");
    });
  });

  // #174: "Just make sure that non-git directories are shown with the option
  // to init git." The offer is Changes' surface for such a directory, and once
  // it has git the surface is its commit rail — the view is not built again.
  it("offers Git as the surface of a directory without it, and becomes its commit rail once initialized", async () => {
    App.route = { name: "workspace", deviceId: "dev-1", projectId: "p-1", workspaceId: "ws-1", sourceId: "assets", tab: "changes" };
    const call = device("dev-1", async (method) => method === "workspace.git_init_options" ? initOptions : method === "workspace.init_git" ? {
      workspace: { ...plainWorkspace, directories: [{ ...plainWorkspace.directories[0], is_git: true }] },
      outcomes: [{ target: "workspace", status: "initialized", is_git: true }],
      source: { source_id: "assets", path: "/srv/projects/assets", is_git: false },
    } : plainWorkspace);
    await standUp();
    expect(mountGitPane).not.toHaveBeenCalled();
    expect(document.querySelector(".workspace-gitinit [data-init-git]").textContent).toBe("Initialize Git…");
    expect(document.querySelector(".workspace-dirtab.current").textContent).toBe("Assets");
    document.querySelector("[data-init-git]").click();
    await vi.waitFor(() => expect(document.querySelector(".modal-workspace-init")).not.toBeNull());
    document.querySelector('[data-init-target="workspace"]').click();
    document.querySelector("[data-confirm-init-git]").click();
    await vi.waitFor(() => expect(document.querySelector("[data-init-git]")?.textContent).toContain("original source"));
    expect(call).toHaveBeenCalledWith("workspace.init_git", { workspace_id: "ws-1", source_id: "assets", target: "workspace" });
    // The surface is the commit rail now, with the source's offer hung off it.
    expect(document.querySelector(".workspace-gitinit")).toBeNull();
    expect(mountGitPane).toHaveBeenCalledTimes(1);
    expect(mountGitPane.mock.calls[0][1].scope).toEqual({ workspace_id: "ws-1", source_id: "assets" });
    expect(document.querySelector(".crail-host [data-init-git]")).not.toBeNull();
    // …under the same tab row, on the same route, in the same view.
    expect(document.querySelector(".workspace-dirtab.current").textContent).toBe("Assets");
    expect(App.route).toMatchObject({ tab: "changes", sourceId: "assets" });
    expect(renderFilesTab).not.toHaveBeenCalled();
    expect(mountConsole).toHaveBeenCalledTimes(1);
    expect(mountAgentRail).toHaveBeenCalledTimes(1);
    expect(document.querySelector("[data-init-git]").textContent).toContain("original source");
  });

  it("opens Git options from cache while their pull has no answer", async () => {
    const pending = new Promise(() => {});
    App.route = { name: "workspace", deviceId: "dev-1", projectId: "p-1", workspaceId: "ws-1", sourceId: "assets", tab: "changes" };
    device("dev-1", async (method) => method === "workspace.git_init_options" ? pending : plainWorkspace);
    const address = { deviceId: "dev-1", entityId: "ws-1", kind: "git-init-options", sub: "assets" };
    await writeCached(address, initOptions);
    await standUp();

    document.querySelector("[data-init-git]").click();
    await vi.waitFor(() => expect(document.querySelector(".workspace-init-source")?.textContent).toContain("/srv/projects/assets"));
    expect(document.querySelector('[data-init-target="both"]')).not.toBeNull();
  });

  it("updates an open Git dialog through a real cache announcement and readback", async () => {
    const pending = new Promise(() => {});
    App.route = { name: "workspace", deviceId: "dev-1", projectId: "p-1", workspaceId: "ws-1", sourceId: "assets", tab: "changes" };
    device("dev-1", async (method) => method === "workspace.git_init_options" ? pending : plainWorkspace);
    const address = { deviceId: "dev-1", entityId: "ws-1", kind: "git-init-options", sub: "assets" };
    await writeCached(address, initOptions);
    await standUp();
    document.querySelector("[data-init-git]").click();
    await vi.waitFor(() => expect(document.querySelector(".workspace-init-source")?.textContent).toContain("/srv/projects/assets"));

    await writeCached(address, { ...initOptions, source: { ...initOptions.source, path: "/srv/projects/renamed-assets" } });
    await vi.waitFor(() => expect(document.querySelector(".workspace-init-source")?.textContent).toContain("/srv/projects/renamed-assets"));
    expect((await readCached(address))?.value.source.path).toBe("/srv/projects/renamed-assets");
  });

  it("describes independent repositories and lets a failed target be retried", async () => {
    let calls = 0;
    App.route = { name: "workspace", deviceId: "dev-1", projectId: "p-1", workspaceId: "ws-1", sourceId: "assets", tab: "changes" };
    const call = device("dev-1", async (method) => {
      if (method === "workspace.git_init_options") return initOptions;
      if (method !== "workspace.init_git") return plainWorkspace;
      calls += 1;
      return calls === 1 ? {
        workspace: { ...plainWorkspace, directories: [{ ...plainWorkspace.directories[0], is_git: true }] },
        outcomes: [
          { target: "workspace", status: "initialized", is_git: true },
          { target: "source", status: "failed", is_git: false, error: "permission denied" },
        ],
        source: { source_id: "assets", path: "/srv/projects/assets", is_git: false },
      } : {
        workspace: { ...plainWorkspace, directories: [{ ...plainWorkspace.directories[0], is_git: true }] },
        outcomes: [{ target: "source", status: "initialized", is_git: true }],
        source: { source_id: "assets", path: "/srv/projects/assets", is_git: true },
      };
    });
    await standUp();
    document.querySelector("[data-init-git]").click();
    await vi.waitFor(() => expect(document.querySelector('[data-init-target="both"]')).not.toBeNull());
    document.querySelector('[data-init-target="both"]').click();
    expect(document.querySelector(".workspace-init-copy").textContent).toContain("/tmp/workspaces/ws-1/assets");
    expect(document.querySelector(".workspace-init-source").textContent).toContain("/srv/projects/assets");
    expect(document.querySelector(".workspace-init-note").textContent).toContain("independent repositories");
    document.querySelector("[data-confirm-init-git]").click();
    await vi.waitFor(() => expect(document.querySelector("[data-init-error]").textContent).toContain("Original source: permission denied"));
    expect(document.querySelector("[data-init-error]").textContent).toContain("Original source: permission denied");
    expect(document.querySelector("[data-confirm-init-git]").textContent).toBe("Retry original source");
    document.querySelector("[data-confirm-init-git]").click();
    await vi.waitFor(() => expect(call).toHaveBeenLastCalledWith("workspace.init_git", { workspace_id: "ws-1", source_id: "assets", target: "source" }));
  });

  it("ignores an initialization response after the workspace view is disposed", async () => {
    let finish;
    const pending = new Promise((resolve) => { finish = resolve; });
    App.route = { name: "workspace", deviceId: "dev-1", projectId: "p-1", workspaceId: "ws-1", sourceId: "assets", tab: "changes" };
    device("dev-1", async (method) => method === "workspace.git_init_options" ? initOptions : method === "workspace.init_git" ? pending : plainWorkspace);
    await standUp();
    document.querySelector("[data-init-git]").click();
    await vi.waitFor(() => expect(document.querySelector('[data-init-target="workspace"]')).not.toBeNull());
    document.querySelector('[data-init-target="workspace"]').click();
    document.querySelector("[data-confirm-init-git]").click();
    App.viewDispose();
    finish({ workspace: { ...plainWorkspace, directories: [{ ...plainWorkspace.directories[0], is_git: true }] }, outcomes: [] });
    await flush();
    expect(mountGitPane).not.toHaveBeenCalled();
    expect(document.querySelector(".modal-scrim")).toBeNull();
  });

  it("keeps both failures visible and retries both targets together", async () => {
    let attempts = 0;
    App.route = { name: "workspace", deviceId: "dev-1", projectId: "p-1", workspaceId: "ws-1", sourceId: "assets", tab: "changes" };
    const call = device("dev-1", async (method) => {
      if (method === "workspace.git_init_options") return initOptions;
      if (method !== "workspace.init_git") return plainWorkspace;
      attempts += 1;
      if (attempts === 1) return {
        workspace: plainWorkspace,
        source: { id: "assets", is_git: false },
        results: [
          { target: "workspace", status: "failed", is_git: false, error: "copy failed" },
          { target: "source", status: "failed", is_git: false, error: "source failed" },
        ],
      };
      return { workspace: plainWorkspace, source: { id: "assets", is_git: false }, results: [] };
    });
    await standUp();
    document.querySelector("[data-init-git]").click();
    await vi.waitFor(() => expect(document.querySelector(".modal-workspace-init")).not.toBeNull());
    document.querySelector('[data-init-target="both"]').click();
    document.querySelector("[data-confirm-init-git]").click();
    // The failures and the button that retries them are painted by separate
    // steps of the same answer: wait for both.
    await painted(() => document.querySelector("[data-init-error]")?.textContent.includes("Workspace copy: copy failed")
      && document.querySelector("[data-confirm-init-git]")?.textContent === "Retry both");
    expect(document.querySelector("[data-init-error]").textContent).toContain("Original source: source failed");
    expect(document.querySelector("[data-confirm-init-git]").textContent).toBe("Retry both");
    document.querySelector("[data-confirm-init-git]").click();
    await called(call, () => call.mock.calls.filter(([method]) => method === "workspace.init_git").length >= 2);
    expect(call).toHaveBeenLastCalledWith("workspace.init_git", { workspace_id: "ws-1", source_id: "assets", target: "both" });
  });

  it("can reopen initialization after Escape dismisses the dialog", async () => {
    App.route = { name: "workspace", deviceId: "dev-1", projectId: "p-1", workspaceId: "ws-1", sourceId: "assets", tab: "changes" };
    const call = device("dev-1", async (method) => method === "workspace.git_init_options" ? initOptions : plainWorkspace);
    await standUp();
    document.querySelector("[data-init-git]").click();
    await vi.waitFor(() => expect(document.querySelector(".modal-workspace-init")).not.toBeNull());
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await vi.waitFor(() => expect(document.querySelector(".modal-scrim")).toBeNull());
    document.querySelector("[data-init-git]").click();
    await vi.waitFor(() => expect(document.querySelector(".modal-workspace-init")).not.toBeNull());
    // Two reads of the options, one per press, and no read of the workspace.
    expect(call).toHaveBeenCalledTimes(2);
  });

  it("discovers a plain original source after reloading a Git workspace copy", async () => {
    const initializedCopy = { ...plainWorkspace, directories: [{ ...plainWorkspace.directories[0], is_git: true }] };
    App.route = { name: "workspace", deviceId: "dev-1", projectId: "p-1", workspaceId: "ws-1", sourceId: "assets", tab: "changes" };
    device("dev-1", async (method) => method === "workspace.git_init_options" ? {
      ...initOptions, workspace: { ...initOptions.workspace, is_git: true },
    } : initializedCopy);
    await standUp();
    await vi.waitFor(() => expect(document.querySelector("[data-init-git]")?.textContent).toContain("original source"));
    // A copy with git is the commit rail; the source's offer hangs off it.
    expect(mountGitPane).toHaveBeenCalledTimes(1);
    expect(document.querySelector(".crail-host [data-init-git]")).not.toBeNull();
  });

  it("keeps a newer cached source option over a late Git probe", async () => {
    let finishProbe;
    const pending = new Promise((resolve) => { finishProbe = resolve; });
    const initializedCopy = { ...plainWorkspace, directories: [{ ...plainWorkspace.directories[0], is_git: true }] };
    App.route = { name: "workspace", deviceId: "dev-1", projectId: "p-1", workspaceId: "ws-1", sourceId: "assets", tab: "changes" };
    const call = device("dev-1", async (method) => method === "workspace.git_init_options" ? pending : initializedCopy);
    const address = { deviceId: "dev-1", entityId: "ws-1", kind: "git-init-options", sub: "assets" };
    await writeCached(address, initOptions);
    await standUp();
    await vi.waitFor(() => expect(call).toHaveBeenCalledWith("workspace.git_init_options", { workspace_id: "ws-1", source_id: "assets" }));

    const newer = { ...initOptions, source: { ...initOptions.source, path: "/srv/projects/newer-assets" } };
    await writeCached(address, newer);
    finishProbe({ ...initOptions, source: { ...initOptions.source, is_git: true } });
    await vi.waitFor(() => expect((document.querySelector("[data-init-git]")?.textContent || "")).toContain("original source"));
    expect((await readCached(address))?.value.source.path).toBe("/srv/projects/newer-assets");
  });

  it("offers and clears workspace reconciliation after an interrupted initialization", async () => {
    const initializedCopy = { ...plainWorkspace, directories: [{ ...plainWorkspace.directories[0], is_git: true }] };
    const reconciliationOptions = {
      ...initOptions,
      workspace: { ...initOptions.workspace, is_git: true, needs_reconciliation: true },
      source: { ...initOptions.source, is_git: true },
    };
    App.route = { name: "workspace", deviceId: "dev-1", projectId: "p-1", workspaceId: "ws-1", sourceId: "assets", tab: "changes" };
    device("dev-1", async (method) => method === "workspace.git_init_options" ? reconciliationOptions : method === "workspace.init_git" ? {
      workspace: initializedCopy, source: { id: "assets", is_git: true },
      results: [{ target: "workspace", status: "already_initialized", is_git: true }],
    } : initializedCopy);
    await standUp();
    await vi.waitFor(() => expect(document.querySelector("[data-init-git]")?.textContent).toContain("Finish Git initialization"));
    document.querySelector("[data-init-git]").click();
    await vi.waitFor(() => expect(document.querySelector('[data-init-target="workspace"]')).not.toBeNull());
    document.querySelector('[data-init-target="workspace"]').click();
    document.querySelector("[data-confirm-init-git]").click();
    await vi.waitFor(() => expect(document.querySelector("[data-init-git]")).toBeNull());
    expect(mountGitPane).toHaveBeenCalledTimes(1);
  });

  // A late answer is published only where it was asked for. The machine the
  // route names is what says which surface that is: once the reader has moved
  // to another device's workspace, the answer this one asked for belongs to a
  // surface that is no longer on screen, whether or not the view was disposed.
  it("does not publish a Git initialization response once the route has moved to another machine", async () => {
    let finish;
    const pending = new Promise((resolve) => { finish = resolve; });
    device("dev-1", async (method) => method === "workspace.git_init_options" ? initOptions : method === "workspace.init_git" ? pending : plainWorkspace);
    App.route = { name: "workspace", deviceId: "dev-1", projectId: "p-1", workspaceId: "ws-1", sourceId: "assets", tab: "changes" };
    await standUp();
    document.querySelector("[data-init-git]").click();
    await vi.waitFor(() => expect(document.querySelector(".modal-workspace-init")).not.toBeNull());
    document.querySelector('[data-init-target="workspace"]').click();
    document.querySelector("[data-confirm-init-git]").click();
    App.route = { ...App.route, deviceId: "dev-2" };
    finish({
      workspace: { ...plainWorkspace, directories: [{ ...plainWorkspace.directories[0], is_git: true }] },
      source: { id: "assets", is_git: false }, results: [{ target: "workspace", status: "initialized", is_git: true }],
    });
    await flush();
    // The answer landed nowhere: the offer still says the directory has no Git.
    expect(document.querySelector("[data-init-git]").textContent).toBe("Initialize Git…");
    expect(mountGitPane).not.toHaveBeenCalled();
  });

  // A machine that goes while its workspace is open is a different case from a
  // link that arrives at one: the reader is already standing on what it read,
  // and that stays. All that is missing is whose state it is.
  it("keeps what was read when that machine goes, and names the machine over it", async () => {
    const { setContextOffline } = await import("../src/core/deviceContexts.js");
    App.route = { name: "workspace", deviceId: "dev-1", projectId: "p-1", workspaceId: "ws-1", sourceId: "assets", tab: "files" };
    device("dev-1", async () => workspace);
    await standUp();
    await flush();

    setContextOffline("dev-1");

    expect(document.querySelector("#root > .device-strip").textContent).toContain("this machine");
    expect(document.getElementById("root").classList.contains("device-away")).toBe(true);
    expect(document.getElementById("tabbody")).toBeTruthy();
  });

  // The frozen sentence is a promise about what is on screen: this is what that
  // machine last said. One whose machine went before its first read landed has
  // nothing to be whose, and says the plain thing instead.
  it("says the machine cannot be opened while nothing has been painted yet", async () => {
    const { setContextOffline } = await import("../src/core/deviceContexts.js");
    App.route = { name: "workspace", deviceId: "dev-1", projectId: "p-1", workspaceId: "ws-1", sourceId: "assets", tab: "files" };
    device("dev-1", () => new Promise(() => {}));
    openWorkspace();
    await flush();

    setContextOffline("dev-1");

    expect(document.querySelector("#root > .device-strip").textContent).toBe(
      "this machine isn't connected, so this can't be opened right now.",
    );
  });

  // A reload lands on a workspace before its machine has answered — or while
  // it cannot. The records already hold the workspace, so the surface paints
  // from them and the strip names the machine, rather than a "connecting"
  // notice standing where the cached surface should be.
  it("paints a cached workspace while its machine cannot answer, and names the machine over it", async () => {
    const { setContextOffline } = await import("../src/core/deviceContexts.js");
    App.route = { name: "workspace", deviceId: "dev-1", projectId: "p-1", workspaceId: "ws-1", sourceId: "assets", tab: "files" };
    device("dev-1", async () => workspace);
    feedWorkspaces = [workspace];
    setContextOffline("dev-1");

    await openWorkspace();
    await flush();

    expect(document.getElementById("root").textContent).not.toContain("Connecting to");
    expect(document.getElementById("tabbody")).toBeTruthy();
    expect(renderFilesTab).toHaveBeenCalledTimes(1);
    expect(document.querySelector("#root > .device-strip").textContent).toContain("this machine");
  });

  // A cold reload lands here before any session has even been attempted: no
  // context exists for the machine yet. The records still hold the workspace,
  // so the surface paints from them, standing on a session-less context that
  // the machine's session retargets when it lands.
  it("paints a cached workspace before its machine has been opened at all", async () => {
    App.route = { name: "workspace", deviceId: "dev-1", projectId: "p-1", workspaceId: "ws-1", sourceId: "assets", tab: "files" };
    feedWorkspaces = [workspace];

    await openWorkspace();
    await flush();

    expect(document.getElementById("root").textContent).not.toContain("Connecting to");
    expect(document.getElementById("tabbody")).toBeTruthy();
    expect(renderFilesTab).toHaveBeenCalledTimes(1);
  });

  // A link can name a machine this client has never opened — another device's
  // workspace, pasted in. There is nothing to read under it, so the surface
  // says which machine is missing instead of asking it anything.
  it("names the machine when the route's device has no context, and asks nothing", async () => {
    App.route = { name: "workspace", deviceId: "dev-3", projectId: "p-1", workspaceId: "ws-1", sourceId: "assets", tab: "files" };

    await openWorkspace();

    expect(document.querySelector("#root .empty").textContent).toContain("workshop");
    expect(renderFilesTab).not.toHaveBeenCalled();
    expect(mountConsole).not.toHaveBeenCalled();
  });
});
