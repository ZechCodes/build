// @vitest-environment jsdom
// Inbox project groups, their conversation membership and header actions.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";

const bodyHtml = readFileSync(resolve("index.html"), "utf8").match(/<body>([\s\S]*)<\/body>/)[1];

const navigate = vi.fn();
vi.mock("../src/core/conversationHost.js", () => ({
  openConversation: vi.fn(),
  selectedConversationKey: () => null,
  selectedProjectsOrigin: () => null,
  subscribeConversation: () => () => {},
}));
const createWorkspace = vi.fn();
// Every reader of the feed, not just the rail: the compose box reads it too.
let subscribers = [];
let snapshot = { items: [], pending: [], projects: [], workspaces: [], devices: {} };
const deliver = () => subscribers.forEach((fn) => fn(snapshot));
// The feed catching up is its own event: a verb that asks for a refresh does
// not deliver a snapshot here, so a row leaving is the wiring's own doing.
const refreshFeed = vi.fn(async () => []);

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
vi.mock("../src/core/inboxShell.js", () => ({ goFromInbox: (...args) => navigate(...args), paintBridgeUpdateMark: () => {} }));
vi.mock("../src/core/createWorkspaceWizard.js", () => ({ openCreateWorkspaceWizard: (...args) => createWorkspace(...args) }));
const newRepoSheet = vi.fn();
vi.mock("../src/sheets/newRepo.js", () => ({ openNewRepo: (...args) => newRepoSheet(...args) }));

// What hiding a project does to the cache is core/projectHide.js's own business
// (test/projectHide.test.js). What matters here is the half the rail can see:
// the project's rows leave the snapshot the feed is serving, and the rail
// repaints without them. So the mock prunes this file's snapshot exactly as the
// real drop prunes the feed's, and delivers.
let hidden = [];
vi.mock("../src/core/projectHide.js", () => ({
  hideProject: async (target) => {
    hidden.push(target);
    for (const field of ["items", "projects", "workspaces"]) {
      snapshot[field] = (snapshot[field] || []).filter((row) => row.projectKey !== target.projectKey);
    }
    deliver();
  },
}));

const key = (deviceId, id) => `${deviceId}/${id}`;

/** A project as the feed stamps it. */
const project = (id, name, deviceId = "dev-1", over = {}) => ({
  id,
  project_id: id,
  name,
  deviceId,
  projectKey: key(deviceId, id),
  ...over,
});

/** A workspace as the feed stamps it: the machine it is on, and the two
 *  account-wide names minted from it. */
const workspace = (overrides = {}) => {
  const base = {
    id: "workspace-1",
    project_id: "project-1",
    name: "Checkout",
    root: "/work/checkout",
    status: "ready",
    deviceId: "dev-1",
    work_summary: { pushes: 2, behind: 1, additions: 8, deletions: 3 },
    directories: [{ id: "api", source_id: "source-api", is_git: true }],
    ...overrides,
  };
  return {
    ...base,
    projectKey: key(base.deviceId, base.project_id),
    workspaceKey: key(base.deviceId, base.id),
  };
};

// `devices` is each machine's own slice of the same snapshot, which is what a
// surface about one machine reads (core/deviceContexts.js `deviceFeedView`):
// the reroute picker offers the projects of the machine holding the capture.
const feed = (
  workspaces,
  projects = [project("project-1", "Payments"), project("project-2", "Website")],
  items = workspaces.map(workspace => ({ ...workspace, kind: "branch", run_id: workspace.id,
    agents: [{ id: workspace.id, name: workspace.name + " agent", watched: true }],
  })),
  devices = { "dev-1": { items, projects, workspaces } },
) => {
  snapshot = { items, pending: [], projects, workspaces, devices };
  deliver();
};

const rows = () => [...document.querySelectorAll("#inbox-list .conversation-row")];
const blocks = () => [...document.querySelectorAll('#inbox-list [data-inbox-group^="project:"]:not([data-inbox-group="project:unassigned"])')];
const projectOf = (block) => block?.dataset.inboxGroup.slice("project:".length);
const groupOf = (row) => row.closest("[data-inbox-group]");
const toolsOf = (projectKey) => document.querySelector(`[data-inbox-group="project:${projectKey}"] [data-project-tools]`);
const projectMenuItems = () => [...document.querySelectorAll(".inbox-project-menu [data-action]")];
/** A project's ⋯ opens its actions as a menu over the list (#204). */
const chooseProjectAction = (projectKey, action) => {
  toolsOf(projectKey).click();
  projectMenuItems().find((item) => item.dataset.action === action).click();
};
const rowOf = (rowKey) => rows().find(row => row.dataset.key === rowKey) || null;

let App;
let mountInboxList;
let unmountInboxList;
let openNewProject;
let setInboxView;
let adoptDeviceSession;
let resetDeviceContexts;
let setContextOffline;
let rememberDeviceFilter;

/** A paired device, answering with `call`. */
const deviceAnswering = (deviceId, call) =>
  adoptDeviceSession({ deviceId, call, close: () => {}, peer: () => {}, onCarrier: () => {} });

let workshopCall;
let laptopCall;

beforeEach(async () => {
  vi.resetModules();
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  subscribers = [];
  hidden = [];
  navigate.mockReset();
  createWorkspace.mockReset();
  newRepoSheet.mockReset();
  refreshFeed.mockClear();
  document.body.innerHTML = bodyHtml;
  localStorage.clear();
  ({ App } = await import("../src/app.js"));
  ({ mountInboxList, unmountInboxList, openNewProject, setInboxView } = await import("../src/core/inboxView.js"));
  ({ adoptDeviceSession, resetDeviceContexts, setContextOffline } = await import(
    "../src/core/deviceContexts.js"
  ));
  ({ rememberDeviceFilter } = await import("../src/core/deviceFilter.js"));
  resetDeviceContexts();
  App.route = { name: "inbox" };
  App.devices = [
    { id: "dev-1", name: "workshop", status: "online" },
    { id: "dev-2", name: "laptop", status: "online" },
  ];
  App.selectedDeviceId = "dev-1";
  App.deviceFilter = [];
  workshopCall = vi.fn(async () => ({}));
  laptopCall = vi.fn(async () => ({}));
  deviceAnswering("dev-1", workshopCall);
  deviceAnswering("dev-2", laptopCall);
  snapshot = { items: [], pending: [], projects: [], workspaces: [], devices: {} };
  mountInboxList();
  // These tests exercise Project grouping.
  setInboxView("projects");
});

afterEach(() => unmountInboxList?.());

describe("project grouping controls", () => {
  it("names the machine in each duplicate project heading even when both are offline", async () => {
    const { DEVICES_ADDRESS, writeCached } = await import("../src/core/localCache.js");
    const { readCachedDevices } = await import("../src/devices.js");
    await writeCached(DEVICES_ADDRESS, App.devices.map(device => ({ ...device, status: "offline" })));
    await readCachedDevices();
    feed([], [project("project-1", "Build"), project("project-1", "Build", "dev-2")]);
    const headings = blocks().map(block => ["b", ".chat-head-device"]
      .map(part => block.querySelector(`.conversation-heading ${part}`).textContent).join(" + "));
    expect(headings.sort()).toEqual(["Build + laptop", "Build + workshop"]);
  });

  it("restores a project fold from cache and follows changes to it", async () => {
    const { writeUiRecord } = await import("../src/core/localUiStore.js");
    const { uiAddress } = await import("../src/core/localUiState.js");
    const address = uiAddress({ view: "inbox", kind: "fold", sub: "projects" });
    const projectKey = "dev-1/project-1";
    const heading = () => document.querySelector(`[data-inbox-group="project:${projectKey}"] .conversation-heading`);
    unmountInboxList();
    await writeUiRecord(address, { entries: [[projectKey, true]] });
    feed([workspace()]);
    mountInboxList();
    await vi.waitFor(() => expect(heading()?.getAttribute("aria-expanded")).toBe("false"));
    expect(rowOf("chat:[\"dev-1/project-1\",\"workspace-1\"]")).toBeNull();

    await writeUiRecord(address, { entries: [[projectKey, false]] });
    await vi.waitFor(() => expect(heading()?.getAttribute("aria-expanded")).toBe("true"));
    expect(rowOf("chat:[\"dev-1/project-1\",\"workspace-1\"]")).not.toBeNull();
  });

  it("groups watched agents under their projects, by the account-wide project name", () => {
    feed([
      workspace(),
      workspace({ id: "workspace-2", name: "Refunds" }),
      workspace({ id: "workspace-3", project_id: "project-2", name: "Marketing", directories: [] }),
    ]);
    setInboxView("projects");
    expect(blocks().map(projectOf)).toEqual(["dev-1/project-1", "dev-1/project-2"]);
    expect(blocks().map((block) => [...block.querySelectorAll(".conversation-row")].map((row) => row.dataset.key))).toEqual([
      ["chat:[\"dev-1/project-1\",\"workspace-1\"]", "chat:[\"dev-1/project-1\",\"workspace-2\"]"],
      ["chat:[\"dev-1/project-2\",\"workspace-3\"]"],
    ]);
    expect(blocks().map((block) => block.querySelector(".conversation-heading b").textContent)).toEqual(["Payments", "Website"]);
    expect(document.querySelector("#inbox-list .inbox-new-project")).toBeNull();
    expect(blocks().map((block) => block.querySelector("[data-project-tools]").dataset.projectTools))
      .toEqual(["dev-1/project-1", "dev-1/project-2"]);
  });

  it("creates a workspace in the project named by its group, on that project's machine", () => {
    feed([workspace()]);
    setInboxView("projects");
    chooseProjectAction("dev-1/project-2", "create");
    expect(createWorkspace).toHaveBeenCalledWith(expect.objectContaining({
      projectId: "project-2",
      deviceId: "dev-1",
      projectName: "Website",
      navigate: expect.any(Function),
    }));
    expect(createWorkspace.mock.calls[0][0]).not.toHaveProperty("kind");
  });
});

describe("an account with more than one device", () => {
  const projectsOnBoth = () => [project("project-1", "Payments", "dev-1"), project("project-1", "Payments", "dev-2")];

  const twoDevices = () => {
    feed([workspace(), workspace({ id: "workspace-2", deviceId: "dev-2", name: "Refunds" })], projectsOnBoth());
  };

  it("says the machine after a project name two machines share", () => {
    twoDevices();
    const headOf = (projectKey) => document.querySelector(`[data-inbox-group="project:${projectKey}"]`);
    for (const [projectKey, machine] of [["dev-1/project-1", "workshop"], ["dev-2/project-1", "laptop"]]) {
      expect(headOf(projectKey).querySelector(".conversation-heading").textContent).toContain("Payments");
      expect(headOf(projectKey).querySelector(".conversation-heading").textContent).toContain(machine);
    }
    expect(projectOf(groupOf(rowOf("chat:[\"dev-1/project-1\",\"workspace-1\"]")))).toBe("dev-1/project-1");
    expect(projectOf(groupOf(rowOf("chat:[\"dev-2/project-1\",\"workspace-2\"]")))).toBe("dev-2/project-1");
  });

  // Which controls a block has is what the cache holds: Hide is in every
  // block's menu, whether its machine is answering, connecting or gone.
  it("offers Hide in every block's menu, whatever its machine is doing", () => {
    let tick = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => tick++);
    try {
      twoDevices();
      setInboxView("projects");
      /** Each block's project, with whether its menu offers Hide ready to take. */
      const hides = () => blocks().map((block) => {
        block.querySelector("[data-project-tools]").click();
        const hide = projectMenuItems().find((item) => item.dataset.action === "hide");
        document.body.click();
        return [projectOf(block), Boolean(hide) && hide.getAttribute("aria-disabled") !== "true"];
      });
      const everyBlock = [["dev-1/project-1", true], ["dev-2/project-1", true]];
      expect(hides()).toEqual(everyBlock);

      setContextOffline("dev-2", { offline: true });
      expect(hides()).toEqual(everyBlock);

      setContextOffline("dev-2", { offline: false });
      expect(hides()).toEqual(everyBlock);
    } finally {
      clock.mockRestore();
    }
  });

  // Hide drops the project from the cache — which, on a machine that has gone,
  // is everything it is. The block and its rows leave with it; the other
  // machine's project of the same number is untouched.
  it("takes the block and its rows off the rail when Hide is pressed", async () => {
    twoDevices();
    setInboxView("projects");
    setContextOffline("dev-2", { offline: true });

    chooseProjectAction("dev-2/project-1", "hide");

    expect(hidden).toEqual([{ deviceId: "dev-2", projectKey: "dev-2/project-1" }]);
    expect(blocks().map(projectOf)).toEqual(["dev-1/project-1"]);
    expect(rows().map((row) => row.dataset.key)).toEqual(["chat:[\"dev-1/project-1\",\"workspace-1\"]"]);
    expect(navigate).not.toHaveBeenCalled();
  });

  // Hide is a menu item: the arrows reach it and Enter takes it.
  it("reaches Hide from the keyboard and takes it with Enter", () => {
    twoDevices();
    setInboxView("projects");
    setContextOffline("dev-2", { offline: true });
    const press = (element, key) => element.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    press(toolsOf("dev-2/project-1"), "ArrowDown");
    press(document.activeElement, "End");
    expect(document.activeElement.getAttribute("role")).toBe("menuitem");
    expect(document.activeElement.textContent).toBe("Hide");
    press(document.activeElement, "Enter");
    expect(hidden).toEqual([{ deviceId: "dev-2", projectKey: "dev-2/project-1" }]);
    expect(blocks().map(projectOf)).toEqual(["dev-1/project-1"]);
    expect(navigate).not.toHaveBeenCalled();
  });

  it("narrows the list to one machine without touching the route", async () => {
    twoDevices();
    const standing = App.route;
    await rememberDeviceFilter(["dev-2"]);
    expect(rows().map((row) => row.dataset.key)).toEqual(["chat:[\"dev-2/project-1\",\"workspace-2\"]"]);
    expect(App.route).toBe(standing);
    await rememberDeviceFilter([]);
    expect(rows()).toHaveLength(2);
  });

  // The answer to a fresh project.create is not a feed row: it carries the id
  // one bridge minted and no machine at all. Left unstamped the link is
  // device-less, and a device-less link is resolved by asking every machine —
  // which hands the reader whichever one happens to hold the same numbered
  // project. Creation already knows the machine it asked, so the route says it.
  //
  // And it opens the new project's own PAGE, never that project's checkout: a
  // project is the template its workspaces are cut from, and the page is where
  // the first one is made.
  it("opens a new project's page on the machine it was made on, not its checkout", () => {
    App.selectedDeviceId = "dev-1";
    App.deviceFilter = ["dev-1"];
    twoDevices();

    openNewProject();
    const [done, options] = newRepoSheet.mock.calls[0];
    expect(options.defaultDeviceId).toBe("dev-1");
    done({ project_id: "project-1", base_branch: "main" }, { id: "dev-2", name: "laptop" });

    expect(navigate).toHaveBeenCalledWith({ name: "project", deviceId: "dev-2", projectId: "project-1" });
  });

  it("defaults project creation to the sidebar device instead of the remembered home device", () => {
    App.selectedDeviceId = "dev-1";
    App.deviceFilter = ["dev-2"];
    twoDevices();

    openNewProject();

    expect(newRepoSheet.mock.calls[0][1].defaultDeviceId).toBe("dev-2");
  });

  it("leaves the project device unselected when the sidebar shows all devices", () => {
    App.selectedDeviceId = "dev-1";
    App.deviceFilter = [];
    twoDevices();

    openNewProject();

    expect(newRepoSheet.mock.calls[0][1].defaultDeviceId).toBeNull();
  });

  it("leaves the project device unselected when the sidebar shows several, and the selected device alone", () => {
    App.selectedDeviceId = "dev-1";
    App.deviceFilter = ["dev-2", "dev-1"];
    twoDevices();

    openNewProject();

    expect(newRepoSheet.mock.calls[0][1].defaultDeviceId).toBeNull();
    expect(App.selectedDeviceId).toBe("dev-1");
  });
});

// ---- captures ----------------------------------------------------------------
//
// A capture on the rail is a route in progress: unfinished business the router
// has not placed yet. The row is where that routing is made visible and
// reversible — it opens the page that decides, retries a route that gave up,
// and sends the capture somewhere else — and everything it asks, it asks the
// machine holding the capture.

describe("cached environment inbox", () => {
  it("routes project and Inbox creation to the wizard using cached support", async () => {
    const { writeCached } = await import("../src/core/localCache.js");
    const projects = [project("project-1", "Payments", "dev-1", { environment_id: "env" }), project("project-2", "Website", "dev-1", { environment_id: "env" })];
    feed([workspace()], projects);
    mountInboxList();
    setInboxView("projects");
    await writeCached({ deviceId: "dev-1", entityId: "", kind: "environments" }, [{ environment_id: "env", name: "Shared", project_ids: ["project-1", "project-2"] }]);
    await writeCached({ deviceId: "dev-1", entityId: "", kind: "environment-support" }, { list: true, createProject: true });
    await vi.waitFor(() => expect(document.querySelector("[data-inbox-create=workspace]")).not.toBeNull());
    chooseProjectAction(projectOf(blocks()[0]), "create");
    expect(createWorkspace).toHaveBeenCalledWith(expect.objectContaining({ projectId: "project-1", deviceId: "dev-1", fixedProject: true }));
    createWorkspace.mockClear();
    document.querySelector("[data-inbox-create=workspace]").click();
    expect(createWorkspace).toHaveBeenCalledWith(expect.objectContaining({ fixedProject: false }));
    expect(newRepoSheet).not.toHaveBeenCalled();
  });
});
it("excludes modern devices from the legacy sheet opened on an older sidebar device",async()=>{
  const {writeCached}=await import('../src/core/localCache.js');
  App.devices=[{id:'dev-1',name:'Modern'},{id:'dev-2',name:'Older'}];feed([workspace()],[project()]);App.deviceFilter=[];
  mountInboxList();setInboxView("projects");
  await writeCached({deviceId:'dev-1',entityId:'',kind:'environment-support'},{list:true,createProject:true,create:true});
  await vi.waitFor(() => expect(document.querySelector('[data-inbox-create=workspace]')).not.toBeNull());
  App.deviceFilter=['dev-2'];openNewProject();
  expect(newRepoSheet.mock.calls[0][1].devices.map(device=>device.id)).toEqual(['dev-2']);
});
it('opens the wizard from cached create-only support even without the environment-list flag',async()=>{
 const {writeCached}=await import('../src/core/localCache.js');
 App.devices=[{id:'dev-1',name:'Modern'}];App.deviceFilter=['dev-1'];feed([workspace()],[project()]);
 mountInboxList();setInboxView("projects");
 await writeCached({deviceId:'dev-1',entityId:'',kind:'environment-support'},{create:true,createProject:false,list:false});
 await vi.waitFor(() => expect(document.querySelector('[data-inbox-create=workspace]')).not.toBeNull());
 openNewProject();expect(createWorkspace).toHaveBeenCalledWith(expect.objectContaining({deviceId:'dev-1',fixedProject:false}));expect(newRepoSheet).not.toHaveBeenCalled();
});
