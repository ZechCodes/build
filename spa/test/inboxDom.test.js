// @vitest-environment jsdom
// Inbox project groups and their workspace and capture controls.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { deviceOfflineWord } from "../src/core/text.js";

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

/** A capture the router has not placed yet: work the account is holding, in no
 *  project and so under no block. */
const capture = (over = {}) => ({
  kind: "capture",
  capture_id: "cap-1",
  deviceId: "dev-1",
  project_id: "",
  projectKey: "",
  title: "fix the redirect",
  text: "fix the redirect",
  state: "routing",
  created_at: new Date(Date.now() - 60_000).toISOString(),
  ...over,
});

// `devices` is each machine's own slice of the same snapshot, which is what a
// surface about one machine reads (core/deviceContexts.js `deviceFeedView`):
// the reroute picker offers the projects of the machine holding the capture.
const feed = (
  workspaces,
  projects = [project("project-1", "Payments"), project("project-2", "Website")],
  items = [],
  devices = { "dev-1": { items, projects, workspaces } },
) => {
  snapshot = { items, pending: [], projects, workspaces, devices };
  deliver();
};

const rows = () => [...document.querySelectorAll("#inbox-list .inbox-entry")];
const blocks = () => [...document.querySelectorAll('#inbox-list [data-inbox-group^="project:"]:not([data-inbox-group="project:unassigned"])')];
const projectOf = (block) => block?.dataset.inboxGroup.slice("project:".length);
const groupOf = (row) => row.closest("[data-inbox-group]");
const rowOf = (rowKey) => document.querySelector(`#inbox-list .inbox-entry[data-key="${rowKey}"]`);

let App;
let mountInboxList;
let unmountInboxList;
let inboxListRouteChanged;
let openNewProject;
let setInboxView;
let adoptBridgeSelection;
let adoptDeviceSession;
let contextFor;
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
  ({ mountInboxList, unmountInboxList, inboxListRouteChanged, openNewProject, setInboxView } = await import("../src/core/inboxView.js"));
  ({ adoptBridgeSelection, adoptDeviceSession, contextFor, resetDeviceContexts, setContextOffline } = await import(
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
  App.deviceFilter = null;
  workshopCall = vi.fn(async () => ({}));
  laptopCall = vi.fn(async () => ({}));
  deviceAnswering("dev-1", workshopCall);
  deviceAnswering("dev-2", laptopCall);
  snapshot = { items: [], pending: [], projects: [], workspaces: [], devices: {} };
  mountInboxList();
  // The Inbox face lists watched conversations only (#1610); workspace,
  // project and capture rows live on Projects, which these tests are about.
  setInboxView("projects");
});

afterEach(() => unmountInboxList?.());

describe("workspace rows grouped by project", () => {
  it("closes a restored menu state when the reader presses outside it", async () => {
    const { writeUiRecord, readUiRecord } = await import("../src/core/localUiStore.js");
    const { uiAddress } = await import("../src/core/localUiState.js");
    const address = uiAddress({ view: "inbox", kind: "menu", sub: "entry" });
    feed([workspace()]);
    unmountInboxList();
    await writeUiRecord(address, { key: "workspace:dev-1/workspace-1" });
    mountInboxList();
    await vi.waitFor(() => expect(rows()[0]?.dataset.key).toBe("workspace:dev-1/workspace-1"));
    expect((await readUiRecord(address)).value.key).toBe("workspace:dev-1/workspace-1");
    await vi.waitFor(async () => {
      document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
      expect((await readUiRecord(address))?.value.key).toBeNull();
    });
  });
  // The block's head names the project, so the row under it carries its work.
  it("paints workspace rows under their project's name with their work summary", () => {
    feed([workspace(), workspace({ id: "workspace-2", project_id: "project-2", name: "Marketing", directories: [] })]);
    expect(rows().map((row) => row.dataset.key)).toEqual(["workspace:dev-1/workspace-1", "workspace:dev-1/workspace-2"]);
    const row = rowOf("workspace:dev-1/workspace-1");
    expect(groupOf(row).querySelector(".conversation-heading b").textContent).toBe("Payments");
    expect(row.textContent).toContain("↑2 ↓1 +8 −3");
  });

  it("lists an unrouted capture in the unassigned group", () => {
    feed([workspace()], undefined, [capture()]);

    expect([...document.querySelectorAll('[data-inbox-group="project:unassigned"] .inbox-entry')].map((row) => row.dataset.key)).toEqual([
      "capture:cap-1",
    ]);
    expect(rowOf("capture:cap-1").textContent).toContain("fix the redirect");
    expect(projectOf(groupOf(rowOf("capture:cap-1")))).toBe("unassigned");
    expect(projectOf(groupOf(rowOf("workspace:dev-1/workspace-1")))).toBe("dev-1/project-1");
  });

  it("keeps an archived workspace out when a refreshed feed still carries it", () => {
    feed([workspace(), workspace({ id: "workspace-2", status: "finished" })]);
    expect(rows().map((row) => row.dataset.key)).toEqual(["workspace:dev-1/workspace-1"]);
    feed([workspace({ status: "finished" }), workspace({ id: "workspace-2", status: "finished" })]);
    expect(rows()).toHaveLength(0);
  });

  it("opens the canonical workspace route, on the machine the row is from", () => {
    feed([workspace()]);
    rows()[0].click();
    expect(navigate).toHaveBeenCalledWith({
      name: "workspace",
      deviceId: "dev-1",
      projectId: "project-1",
      workspaceId: "workspace-1",
      sourceId: "source-api",
      tab: "changes",
    });
  });

  // Done removes the workspace, so the bridge decides when it is offered and
  // says why it is not. The row shows the button either way and hands the
  // reader the bridge's reason.
  it("offers Done when the bridge says so and says why when it does not", () => {
    feed([
      workspace({ can_finish: true, finish_blockers: [] }),
      workspace({ id: "workspace-2", can_finish: false, finish_blockers: ["unpushed"] }),
      workspace({ id: "workspace-3", can_finish: false, finish_blockers: ["dirty"] }),
      workspace({ id: "workspace-4", can_finish: false, finish_blockers: ["agent_working"] }),
      workspace({ id: "workspace-5", can_finish: false, finish_blockers: ["dirty", "unpushed"] }),
      workspace({ id: "workspace-6", can_finish: false, finish_blockers: ["plain_directory"] }),
      workspace({ id: "workspace-7", status: "provisioning", can_finish: false, finish_blockers: [] }),
    ]);
    const done = () => rows().map((row) => row.querySelector("[data-workspace-done]"));
    expect(done().map(Boolean)).toEqual([true, true, true, true, true, true, false]);
    expect(done().map((button) => button && button.disabled)).toEqual([false, true, true, true, true, true, null]);
    expect(done().slice(0, 6).map((button) => button.title)).toEqual([
      "",
      "Push to remote first",
      "Commit or discard changes first",
      "Agent is working",
      "Commit or discard changes first · Push to remote first",
      "Remove the folder that is not a repository first",
    ]);
    expect(done()[0].getAttribute("aria-label")).toBe("Finish workspace Checkout");
  });

  it("shuts Done on a workspace whose bridge sends no verdict at all", () => {
    feed([workspace({ work_summary: { pushes: 0, additions: 0, deletions: 0, clean: true } })]);
    expect(rows()[0].querySelector("[data-workspace-done]").disabled).toBe(true);
  });

  it("marks the workspace named by the route", () => {
    feed([workspace(), workspace({ id: "workspace-2", name: "Second" })]);
    App.route = { name: "workspace", deviceId: "dev-1", projectId: "project-1", workspaceId: "workspace-2", tab: "changes" };
    inboxListRouteChanged();
    expect(rows().map((row) => row.classList.contains("active"))).toEqual([false, true]);
  });

  it("preserves row elements while applying feed updates", () => {
    feed([workspace(), workspace({ id: "workspace-2", name: "Second" })]);
    const first = rows()[0];
    feed([workspace({ name: "Checkout updated" }), workspace({ id: "workspace-2", name: "Second" })]);
    expect(rows()[0]).toBe(first);
    expect(rows()[0].textContent).toContain("Checkout updated");
  });
});

describe("a workspace's Done", () => {
  const finishable = { can_finish: true, finish_blockers: [] };

  it("finishes on the machine the row is from, and shuts while it is pending", async () => {
    let resolveFinish;
    workshopCall.mockImplementation((method) =>
      method === "workspace.finish" ? new Promise((done) => { resolveFinish = done; }) : Promise.resolve({}),
    );
    feed([workspace(finishable)]);
    rows()[0].querySelector("[data-workspace-done]").click();
    expect(navigate).not.toHaveBeenCalled();
    expect(workshopCall).toHaveBeenCalledWith("workspace.finish", { workspace_id: "workspace-1" });
    expect(laptopCall).not.toHaveBeenCalled();
    expect(rows()[0].querySelector("[data-workspace-done]").disabled).toBe(true);
    rows()[0].querySelector("[data-workspace-done]").click();
    expect(workshopCall).toHaveBeenCalledTimes(1);
    resolveFinish({});
    await vi.waitFor(() => expect(rows()).toHaveLength(0));
  });

  // Done removes the workspace, so standing in one when it goes leaves the page
  // on nothing. The project it belonged to is where the reader lands.
  it("leaves the workspace it just removed for the project page", async () => {
    App.route = {
      name: "workspace",
      deviceId: "dev-1",
      projectId: "project-1",
      workspaceId: "workspace-1",
      sourceId: "source-api",
      tab: "changes",
    };
    feed([workspace(finishable)]);
    rows()[0].querySelector("[data-workspace-done]").click();
    await vi.waitFor(() =>
      expect(navigate).toHaveBeenCalledWith({ name: "project", deviceId: "dev-1", projectId: "project-1" }),
    );
    expect(workshopCall).toHaveBeenCalledWith("workspace.finish", { workspace_id: "workspace-1" });
  });

  it("stays where it is when the workspace it finished is not the open one", async () => {
    App.route = { name: "inbox" };
    feed([workspace(finishable)]);
    rows()[0].querySelector("[data-workspace-done]").click();
    await vi.waitFor(() => expect(rows()).toHaveLength(0));
    expect(navigate).not.toHaveBeenCalled();
  });

  it("restores the row and shows the bridge's words when finishing fails", async () => {
    workshopCall.mockImplementation(async (method) => {
      if (method === "workspace.finish") throw new Error("Workspace has local changes");
      return {};
    });
    feed([workspace(finishable)]);
    rows()[0].querySelector("[data-workspace-done]").click();
    await vi.waitFor(() => expect(rows()[0].querySelector("[data-done-error]").hidden).toBe(false));
    expect(rows()[0].querySelector("[data-done-error]").textContent).toBe("Workspace has local changes");
    expect(rows()[0].querySelector("[data-workspace-done]").disabled).toBe(false);
  });
});

describe("project grouping controls", () => {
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
    expect(rowOf("workspace:dev-1/workspace-1")).toBeNull();

    await writeUiRecord(address, { entries: [[projectKey, false]] });
    await vi.waitFor(() => expect(heading()?.getAttribute("aria-expanded")).toBe("true"));
    expect(rowOf("workspace:dev-1/workspace-1")).not.toBeNull();
  });

  it("groups workspaces under their projects, by the account-wide project name", () => {
    feed([
      workspace(),
      workspace({ id: "workspace-2", name: "Refunds" }),
      workspace({ id: "workspace-3", project_id: "project-2", name: "Marketing", directories: [] }),
    ]);
    setInboxView("projects");
    expect(blocks().map(projectOf)).toEqual(["dev-1/project-1", "dev-1/project-2"]);
    expect(blocks().map((block) => [...block.querySelectorAll(".inbox-entry")].map((row) => row.dataset.key))).toEqual([
      ["workspace:dev-1/workspace-1", "workspace:dev-1/workspace-2"],
      ["workspace:dev-1/workspace-3"],
    ]);
    expect(blocks().map((block) => block.querySelector(".conversation-heading b").textContent)).toEqual(["Payments", "Website"]);
    expect(document.querySelector("#inbox-list .inbox-new-project")).toBeNull();
    expect(document.querySelectorAll("[data-project-create]")).toHaveLength(2);
  });

  it("creates a workspace in the project named by its group, on that project's machine", () => {
    feed([workspace()]);
    setInboxView("projects");
    document.querySelector('[data-project-create="dev-1/project-2"]').click();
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

  const paintLaptopStatus = (status) => {
    App.devices = App.devices.map((device) => device.id === "dev-2" ? { ...device, status } : device);
    inboxListRouteChanged();
  };

  it("clears Offline on the same project and workspace when the device cache says online", async () => {
    const { DEVICES_ADDRESS, writeCached } = await import("../src/core/localCache.js");
    const devices = App.devices;
    const [workshop, laptop] = devices;
    setContextOffline(laptop.id, { offline: true });
    await writeCached(DEVICES_ADDRESS, [workshop, { ...laptop, status: "offline" }]);
    await vi.waitFor(() => expect(App.devices[1]?.status).toBe("offline"));
    feed([workspace(), workspace({ id: "workspace-2", deviceId: laptop.id })], projectsOnBoth(),
      [capture({ deviceId: null, state: "queued" })]);
    setInboxView("projects");

    const block = document.querySelector('[data-inbox-group="project:dev-2/project-1"]');
    const row = block.querySelector('[data-key="workspace:dev-2/workspace-2"]');
    const local = document.querySelector('[data-key="capture:cap-1"]');
    expect(row.querySelector(".inbox-away").textContent).toBe(deviceOfflineWord);
    expect(local.matches(".inbox-offline")).toBe(false);
    expect(local.querySelector(".inbox-away")).toBeNull();

    await writeCached(DEVICES_ADDRESS, devices);
    await vi.waitFor(() => {
      expect(row.querySelector(".inbox-away")).toBeNull();
      expect(row.matches(".inbox-offline")).toBe(false);
    });
    expect(contextFor(laptop.id).offline).toBe(true);
    expect(document.querySelector('[data-key="workspace:dev-2/workspace-2"]')).toBe(row);
  });

  /** The same two machines, with a workspace on each the bridge calls clean —
   *  so each row carries the one verb that would ask its own machine. */
  const twoDevicesWithDone = () => {
    const finishable = { can_finish: true, finish_blockers: [] };
    feed(
      [
        workspace(finishable),
        workspace({ id: "workspace-2", deviceId: "dev-2", name: "Refunds", ...finishable }),
      ],
      projectsOnBoth(),
    );
  };

  it("says the machine after a project name two machines share", () => {
    twoDevices();
    const headOf = (projectKey) => document.querySelector(`[data-inbox-group="project:${projectKey}"]`);
    for (const [projectKey, machine] of [["dev-1/project-1", "workshop"], ["dev-2/project-1", "laptop"]]) {
      expect(headOf(projectKey).querySelector(".conversation-heading").textContent).toContain("Payments");
      expect(headOf(projectKey).querySelector(".conversation-heading").textContent).toContain(machine);
    }
    expect(projectOf(groupOf(rowOf("workspace:dev-1/workspace-1")))).toBe("dev-1/project-1");
    expect(projectOf(groupOf(rowOf("workspace:dev-2/workspace-2")))).toBe("dev-2/project-1");
  });

  // Greyed is a mark, not a guard: the row keeps the verb it had, and pressing
  // it is what says the machine is away (test/inboxAwayRefusalDom.test.js).
  it("greys a row whose machine is away and leaves its verbs as they were", async () => {
    twoDevicesWithDone();

    setContextOffline("dev-2", { offline: true });
    paintLaptopStatus("offline");

    expect(rowOf("workspace:dev-2/workspace-2").classList.contains("inbox-offline")).toBe(true);
    expect(rowOf("workspace:dev-1/workspace-1").classList.contains("inbox-offline")).toBe(false);
    const away = rowOf("workspace:dev-2/workspace-2").querySelector("[data-workspace-done]");
    const here = rowOf("workspace:dev-1/workspace-1").querySelector("[data-workspace-done]");
    expect([away.disabled, away.getAttribute("aria-disabled"), away.title]).toEqual([
      here.disabled,
      here.getAttribute("aria-disabled"),
      here.title,
    ]);
    away.click();
    await vi.waitFor(() => expect(rowOf("workspace:dev-2/workspace-2").querySelector("[data-done-error]").hidden).toBe(false));
    expect(rowOf("workspace:dev-2/workspace-2").querySelector("[data-done-error]").textContent).toBe(
      "Build cannot archive this workspace because this machine is away.",
    );
    expect(laptopCall).not.toHaveBeenCalledWith("workspace.finish", expect.anything());
  });

  it("paints the cached offline word even if the session can answer", () => {
    twoDevices();

    paintLaptopStatus("offline");

    expect(rowOf("workspace:dev-2/workspace-2").querySelector(".inbox-away").textContent).toBe(deviceOfflineWord);
    expect(rowOf("workspace:dev-1/workspace-1").querySelector(".inbox-away")).toBeNull();

    paintLaptopStatus("online");

    expect(rowOf("workspace:dev-2/workspace-2").querySelector(".inbox-away")).toBeNull();
  });

  it("keeps an online device's rows active when its session requires an update", () => {
    twoDevicesWithDone();

    adoptBridgeSelection(contextFor("dev-2"), { version: "0.9.0", unsupported: "bridge" }, null);
    inboxListRouteChanged();

    expect(rowOf("workspace:dev-2/workspace-2").classList.contains("inbox-offline")).toBe(false);
    expect(rowOf("workspace:dev-2/workspace-2").querySelector(".inbox-away")).toBeNull();
    expect(rowOf("workspace:dev-2/workspace-2").querySelector("[data-workspace-done]").disabled).toBe(false);
    expect(rowOf("workspace:dev-1/workspace-1").querySelector(".inbox-away")).toBeNull();
  });

  // Which controls a block has is what the cache holds: Hide is in every
  // block's head, whether its machine is answering, connecting or gone.
  it("offers Hide directly in every block's head, whatever its machine is doing", () => {
    let tick = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => tick++);
    try {
      twoDevices();
      setInboxView("projects");
      const hides = () => [...document.querySelectorAll("[data-project-hide]")];
      expect(hides().map((item) => item.dataset.projectHide)).toEqual(["dev-1/project-1", "dev-2/project-1"]);

      setContextOffline("dev-2", { offline: true });
      expect(hides().map((item) => item.dataset.projectHide)).toEqual(["dev-1/project-1", "dev-2/project-1"]);
      expect(hides().every((item) => !item.disabled)).toBe(true);

      setContextOffline("dev-2", { offline: false });
      expect(hides().map((item) => item.dataset.projectHide)).toEqual(["dev-1/project-1", "dev-2/project-1"]);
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

    document.querySelector('[data-project-hide="dev-2/project-1"]').click();

    expect(hidden).toEqual([{ deviceId: "dev-2", projectKey: "dev-2/project-1" }]);
    expect(blocks().map(projectOf)).toEqual(["dev-1/project-1"]);
    expect(rows().map((row) => row.dataset.key)).toEqual(["workspace:dev-1/workspace-1"]);
    expect(navigate).not.toHaveBeenCalled();
  });

  // Hide is a native button in the tab order. jsdom does not perform trusted
  // keyboard activation, so dispatch the key to check it is left to the
  // browser, then click as the browser does for Enter or Space.
  it.each(["Enter", " "])("keeps direct Hide focusable and lets %j activate it", (key) => {
    twoDevices();
    setInboxView("projects");
    setContextOffline("dev-2", { offline: true });
    document.querySelector('[data-inbox-group="project:dev-2/project-1"] [data-project-tools]').click();
    const hide = document.querySelector('[data-project-hide="dev-2/project-1"]');
    expect(hide.tagName).toBe("BUTTON");
    expect(hide.tabIndex).toBe(0);
    expect(hide.getAttribute("role")).toBeNull();
    hide.focus();
    expect(document.activeElement).toBe(hide);
    expect(hide.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }))).toBe(true);
    hide.click();
    expect(hidden).toEqual([{ deviceId: "dev-2", projectKey: "dev-2/project-1" }]);
    expect(blocks().map(projectOf)).toEqual(["dev-1/project-1"]);
    expect(navigate).not.toHaveBeenCalled();
  });

  it("narrows the list to one machine without touching the route", async () => {
    twoDevices();
    const standing = App.route;
    await rememberDeviceFilter("dev-2");
    expect(rows().map((row) => row.dataset.key)).toEqual(["workspace:dev-2/workspace-2"]);
    expect(App.route).toBe(standing);
    await rememberDeviceFilter(null);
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
    App.deviceFilter = "dev-1";
    twoDevices();

    openNewProject();
    const [done, options] = newRepoSheet.mock.calls[0];
    expect(options.defaultDeviceId).toBe("dev-1");
    done({ project_id: "project-1", base_branch: "main" }, { id: "dev-2", name: "laptop" });

    expect(navigate).toHaveBeenCalledWith({ name: "project", deviceId: "dev-2", projectId: "project-1" });
  });

  it("defaults project creation to the sidebar device instead of the remembered home device", () => {
    App.selectedDeviceId = "dev-1";
    App.deviceFilter = "dev-2";
    twoDevices();

    openNewProject();

    expect(newRepoSheet.mock.calls[0][1].defaultDeviceId).toBe("dev-2");
  });

  it("leaves the project device unselected when the sidebar shows all devices", () => {
    App.selectedDeviceId = "dev-1";
    App.deviceFilter = null;
    twoDevices();

    openNewProject();

    expect(newRepoSheet.mock.calls[0][1].defaultDeviceId).toBeNull();
  });
});

// ---- captures ----------------------------------------------------------------
//
// A capture on the rail is a route in progress: unfinished business the router
// has not placed yet. The row is where that routing is made visible and
// reversible — it opens the page that decides, retries a route that gave up,
// and sends the capture somewhere else — and everything it asks, it asks the
// machine holding the capture.

const captureRowFor = (id) => document.querySelector(`.capture-entry[data-capture="${id}"]`);
const waitForRerouteMenu = async () => {
  await vi.waitFor(() => expect(captureRowFor("cap-1")?.querySelector(".reroute-menu")).not.toBeNull());
  return captureRowFor("cap-1").querySelector(".reroute-menu");
};
const flush = () => new Promise((done) => setTimeout(done, 0));

/** A branch the feed still carries. The rail no longer lists branches, but the
 *  reroute picker still offers the ones a project already has. */
const branchRow = (over = {}) => {
  const base = { kind: "branch", deviceId: "dev-1", project_id: "project-1", branch: "build/login", run_id: "run-1", ...over };
  return { ...base, projectKey: key(base.deviceId, base.project_id) };
};

/** A capture the router has placed, which opens where it put it. */
const routedCapture = (over = {}) =>
  capture({
    state: "routed",
    project_id: "project-1",
    project: "Payments",
    branch: "build/login",
    routing: { project_id: "project-1", kind: "branch", target_id: "build/login" },
    ...over,
  });

/** A capture whose route gave up: the one state that carries a retry. */
const failedCapture = (over = {}) =>
  capture({ state: "failed", unread: true, unread_count: 1, unread_reason: "routing_failed", ...over });

describe("captures on the rail", () => {
  it("shows the archived-project recovery instruction from cache and clears it on restore", () => {
    const projects = [
      { ...project("project-1", "Archived"), archived_at: 1 },
      { ...project("project-2", "Active elsewhere", "dev-2"), archived_at: null },
    ];
    const item = failedCapture();
    feed([], projects, [item]);
    expect(captureRowFor("cap-1").querySelector(".capture-status").textContent).toBe("Every project is archived; restore a project first.");
    feed([], [{ ...projects[0], archived_at: null }, projects[1]], [item]);
    expect(captureRowFor("cap-1").querySelector(".capture-status").textContent).toBe("Routing failed");
  });

  it("restores and redraws the destination picker from real cache records", async () => {
    const { writeUiRecord } = await import("../src/core/localUiStore.js");
    const { uiAddress } = await import("../src/core/localUiState.js");
    const address = uiAddress({ view: "inbox-captures", kind: "menu" });
    unmountInboxList();
    await writeUiRecord(address, { key: "capture:cap-1", branchProject: null });
    mountInboxList();
    feed([], undefined, [routedCapture()]);
    await waitForRerouteMenu();

    await writeUiRecord(address, { key: null, branchProject: null });
    await vi.waitFor(() => expect(captureRowFor("cap-1")?.querySelector(".reroute-menu")).toBeNull());
  });

  // A capture leaves the inbox by being routed, so there is nothing to clear —
  // and no entity to clear it on.
  it("offers no way to clear a capture", () => {
    feed([workspace()], undefined, [capture()]);
    const row = captureRowFor("cap-1");
    expect(row.querySelector("[data-dismiss]")).toBeNull();
    expect(row.querySelector("[data-menu]")).toBeNull();
  });

  it("opens the decision page for a capture the router is still deciding", async () => {
    feed([], undefined, [capture()]);
    expect(captureRowFor("cap-1").textContent).toContain("Deciding where this goes");
    captureRowFor("cap-1").click();
    await flush();
    expect(navigate).toHaveBeenCalledWith({ name: "capture", id: "cap-1" });
    // A capture holds no conversation, so there is nothing to read through.
    expect(workshopCall).not.toHaveBeenCalledWith("entity.seen", expect.anything());
  });

  // Answering the router is a decision, not a text field wedged into a row:
  // the row is the conversation entry, and it opens the page that decides.
  it("opens the decision page for a capture the router is asking about", async () => {
    feed([], undefined, [
      capture({
        state: "unrouted",
        unread: true,
        unread_count: 1,
        unread_reason: "router_question",
        question: { text: "Which project?", asked_at: "t", answer: null },
      }),
    ]);
    const row = captureRowFor("cap-1");
    expect(row.textContent).toContain("Which project?");
    expect(row.querySelector("[data-capture-answer]")).toBeNull();
    row.click();
    await flush();
    expect(navigate).toHaveBeenCalledWith({ name: "capture", id: "cap-1" });
    expect(workshopCall).not.toHaveBeenCalledWith("capture.answer", expect.anything());
  });

  it("opens a routed capture where it was routed, on its own machine", async () => {
    feed([], undefined, [routedCapture()]);
    captureRowFor("cap-1").click();
    await flush();
    expect(navigate).toHaveBeenCalledWith({
      name: "branch",
      deviceId: "dev-1",
      projectId: "project-1",
      branch: "build/login",
      tab: "changes",
    });
  });

  it("re-fires the router on a route that gave up", async () => {
    feed([], undefined, [failedCapture()]);
    captureRowFor("cap-1").querySelector("[data-capture-retry]").click();
    await flush();
    expect(workshopCall).toHaveBeenCalledWith("capture.reroute", { capture_id: "cap-1" });
    expect(laptopCall).not.toHaveBeenCalled();
  });

  it("retries one failed route while another retry is still in flight", async () => {
    workshopCall.mockImplementation((method) => (method === "capture.reroute" ? new Promise(() => {}) : Promise.resolve({})));
    feed([], undefined, [failedCapture(), failedCapture({ capture_id: "cap-2" })]);

    captureRowFor("cap-1").querySelector("[data-capture-retry]").click();
    await flush();
    captureRowFor("cap-2").querySelector("[data-capture-retry]").click();
    await flush();

    const rerouted = workshopCall.mock.calls.filter(([method]) => method === "capture.reroute");
    expect(rerouted.map(([, params]) => params.capture_id)).toEqual(["cap-1", "cap-2"]);
  });

  it("says on the row when a reroute is refused", async () => {
    workshopCall.mockImplementation(async (method) => {
      if (method === "capture.reroute") throw new Error("unknown project_id: project-9");
      return {};
    });
    feed([], undefined, [failedCapture()]);
    captureRowFor("cap-1").querySelector("[data-capture-retry]").click();
    await vi.waitFor(() => expect(captureRowFor("cap-1").querySelector("[data-capture-error]").hidden).toBe(false));
    expect(captureRowFor("cap-1").querySelector("[data-capture-error]").textContent).toContain("unknown project_id");
  });

  it("sends a capture somewhere else through the picker on its row", async () => {
    feed([], undefined, [routedCapture()]);
    captureRowFor("cap-1").querySelector("[data-capture-reroute]").click();
    const picker = await waitForRerouteMenu();
    expect([...picker.querySelectorAll(".reroute-project .mt")].map((name) => name.textContent)).toEqual([
      "Payments",
      "Website",
    ]);

    picker.querySelector('[data-reroute-branch-open="project-2"]').click();
    await vi.waitFor(() => expect(captureRowFor("cap-1")?.querySelector("[data-reroute-branch]")).not.toBeNull());
    captureRowFor("cap-1").querySelector('[data-reroute-project="project-2"][data-reroute-kind="branch"]').click();
    await flush();

    // A branch left unnamed is the daemon naming it after what was said.
    expect(workshopCall).toHaveBeenCalledWith("capture.reroute", {
      capture_id: "cap-1",
      project_id: "project-2",
      kind: "branch",
    });
  });

  it("names the branch it is rerouted to, offering the ones the project has", async () => {
    feed([], undefined, [branchRow(), routedCapture()]);
    captureRowFor("cap-1").querySelector("[data-capture-reroute]").click();
    await waitForRerouteMenu();
    captureRowFor("cap-1").querySelector('[data-reroute-branch-open="project-1"]').click();
    await vi.waitFor(() => expect(captureRowFor("cap-1")?.querySelector("[data-reroute-branch]")).not.toBeNull());

    const field = captureRowFor("cap-1").querySelector("[data-reroute-branch]");
    expect([...captureRowFor("cap-1").querySelectorAll("#reroute-branches option")].map((option) => option.value)).toEqual([
      "build/login",
    ]);

    field.value = "build/csv-export";
    captureRowFor("cap-1").querySelector('[data-reroute-project="project-1"][data-reroute-kind="branch"]').click();
    await flush();
    expect(workshopCall).toHaveBeenCalledWith("capture.reroute", {
      capture_id: "cap-1",
      project_id: "project-1",
      kind: "branch",
      branch: "build/csv-export",
    });
  });

  it.each([false, true])("clears a submitted branch after unmount while preserving newer drafts (%s)", async (newer) => {
    let finish;
    const accepted = new Promise((resolve) => { finish = resolve; });
    workshopCall.mockImplementation((method) => method === "capture.reroute" ? accepted : Promise.resolve({}));
    feed([], undefined, [routedCapture()]);
    captureRowFor("cap-1").querySelector("[data-capture-reroute]").click();
    await waitForRerouteMenu();
    captureRowFor("cap-1").querySelector('[data-reroute-branch-open="project-1"]').click();
    await vi.waitFor(() => expect(captureRowFor("cap-1")?.querySelector("[data-reroute-branch]")).not.toBeNull());
    const field = captureRowFor("cap-1").querySelector("[data-reroute-branch]");
    field.value = "build/sent-draft";
    field.dispatchEvent(new Event("input", { bubbles: true }));
    captureRowFor("cap-1").querySelector('[data-reroute-project="project-1"][data-reroute-kind="branch"]').click();
    await vi.waitFor(() => expect(workshopCall).toHaveBeenCalledWith("capture.reroute", {
      capture_id: "cap-1", project_id: "project-1", kind: "branch", branch: "build/sent-draft",
    }));
    const { readUiRecord, writeUiRecord } = await import("../src/core/localUiStore.js");
    const { uiAddress } = await import("../src/core/localUiState.js");
    const draftAddress = uiAddress({ deviceId: "dev-1", entityId: "cap-1", view: "inbox-capture-branch",
      kind: "draft", sub: "project-1" });
    await vi.waitFor(async () => expect((await readUiRecord(draftAddress))?.value.branch).toBe("build/sent-draft"));
    unmountInboxList();
    if (newer) await writeUiRecord(draftAddress, { branch: "build/newer-draft" });
    finish({ id: "cap-1", text: "captured work", state: "routed", routing: {
      project_id: "project-1", kind: "branch", target_id: "build/sent-draft",
    } });
    await vi.waitFor(async () => expect((await readUiRecord(draftAddress))?.value.branch)
      .toBe(newer ? "build/newer-draft" : ""));
  });

  it("repaints live while preserving the focused branch box and selection", async () => {
    feed([], undefined, [routedCapture()]);
    captureRowFor("cap-1").querySelector("[data-capture-reroute]").click();
    await waitForRerouteMenu();
    captureRowFor("cap-1").querySelector('[data-reroute-branch-open="project-1"]').click();
    await vi.waitFor(() => expect(captureRowFor("cap-1")?.querySelector("[data-reroute-branch]")).not.toBeNull());

    const field = captureRowFor("cap-1").querySelector("[data-reroute-branch]");
    field.focus();
    field.value = "build/csv";
    field.setSelectionRange(6, 9, "backward");

    feed([workspace()], undefined, [routedCapture()]); // a tick with something new to say
    expect(captureRowFor("cap-1").querySelector("[data-reroute-branch]")).toBe(field);
    expect(rows().map((row) => row.dataset.key).sort()).toEqual(["capture:cap-1", "workspace:dev-1/workspace-1"]);
    expect(document.activeElement).toBe(field);
    expect(field.value).toBe("build/csv");
    expect([field.selectionStart, field.selectionEnd, field.selectionDirection]).toEqual([6, 9, "backward"]);

    // An unrouted capture arrives while the workspace goes quiet.
    const older = Date.now() - 25 * 60 * 60 * 1000;
    feed([workspace({ session_started_ms: older, last_activity_ms: older })], undefined,
      [routedCapture(), capture({ capture_id: "cap-2", title: "later", text: "later" })]);
    expect(projectOf(groupOf(captureRowFor("cap-2")))).toBe("unassigned");
    expect(rowOf("workspace:dev-1/workspace-1")).not.toBeNull();
    expect(captureRowFor("cap-1").querySelector("[data-reroute-branch]")).toBe(field);
    expect(document.activeElement).toBe(field);
    expect(field.value).toBe("build/csv");
    expect([field.selectionStart, field.selectionEnd, field.selectionDirection]).toEqual([6, 9, "backward"]);
  });

  it("keeps project order while a capture branch field has focus", async () => {
    const now = Date.now();
    const first = workspace({ session_started_ms: now - 4 * 3600_000, last_activity_ms: now });
    const second = workspace({ id: "workspace-2", project_id: "project-2",
      session_started_ms: now - 2 * 3600_000, last_activity_ms: now });
    feed([first, second], undefined, [routedCapture()]);
    setInboxView("projects");
    captureRowFor("cap-1").querySelector("[data-capture-reroute]").click();
    await waitForRerouteMenu();
    captureRowFor("cap-1").querySelector('[data-reroute-branch-open="project-1"]').click();
    await vi.waitFor(() => expect(captureRowFor("cap-1")?.querySelector("[data-reroute-branch]")).not.toBeNull());
    const field = captureRowFor("cap-1").querySelector("[data-reroute-branch]");
    field.focus();
    field.value = "build/csv";
    field.setSelectionRange(6, 9);
    const kept = blocks();

    feed([{ ...first, session_started_ms: now }, second], undefined, [routedCapture()]);
    expect(blocks()).toEqual(kept);
    expect(document.activeElement).toBe(field);
    expect(field.value).toBe("build/csv");
    expect([field.selectionStart, field.selectionEnd]).toEqual([6, 9]);
  });
});

describe("a capture on another device", () => {
  // A reroute goes to the machine holding the capture, and that daemon knows
  // only the projects it minted itself — every machine has a `project-1`. So
  // the picker offers that device's projects and the branches they already have.
  it("offers its own device's projects when its capture is rerouted", async () => {
    const theirProject = project("project-1", "their notes", "dev-2");
    const theirCapture = routedCapture({ deviceId: "dev-2", projectKey: key("dev-2", "project-1"), project: "their notes" });
    const theirBranch = branchRow({ deviceId: "dev-2", branch: "build/away", run_id: "run-2" });
    const mine = { items: [branchRow()], projects: [project("project-1", "Payments")], workspaces: [] };
    const theirs = { items: [theirBranch, theirCapture], projects: [theirProject], workspaces: [] };
    feed([], [...mine.projects, ...theirs.projects], [...mine.items, ...theirs.items], { "dev-1": mine, "dev-2": theirs });

    captureRowFor("cap-1").querySelector("[data-capture-reroute]").click();
    const picker = await waitForRerouteMenu();
    expect([...picker.querySelectorAll(".reroute-project .mt")].map((name) => name.textContent)).toEqual(["their notes"]);

    picker.querySelector('[data-reroute-branch-open="project-1"]').click();
    await vi.waitFor(() => expect(captureRowFor("cap-1")?.querySelector("[data-reroute-branch]")).not.toBeNull());
    expect([...captureRowFor("cap-1").querySelectorAll("#reroute-branches option")].map((option) => option.value)).toEqual([
      "build/away",
    ]);
  });

  it("sends the reroute to the machine holding the capture, not the home one", async () => {
    const theirCapture = failedCapture({ deviceId: "dev-2", projectKey: key("dev-2", "project-1") });
    feed([], undefined, [theirCapture]);
    captureRowFor("cap-1").querySelector("[data-capture-retry]").click();
    await flush();
    expect(laptopCall).toHaveBeenCalledWith("capture.reroute", { capture_id: "cap-1" });
    expect(workshopCall).not.toHaveBeenCalledWith("capture.reroute", expect.anything());
  });

  // A capture this client has just sent is on the rail before any device's feed
  // carries it, and it is on exactly one machine: the one creation goes to. The
  // picker narrows the rail to one machine, so it reaches that row like every
  // other.
  it("the filter hides a capture this client is still holding", async () => {
    const host = document.createElement("div");
    host.id = "compose";
    document.getElementById("inbox-rail").insertBefore(host, document.getElementById("inbox-list"));
    const { initCompose } = await import("../src/core/composeView.js");
    const record = { id: "cap-9", text: "ship it", created_at: "2026-09-02T12:00:00Z", state: "routing", routing: null };
    workshopCall.mockImplementation(async (method) => (method.startsWith("capture.") ? record : {}));
    initCompose();

    document.querySelector("#compose-open").click();
    document.querySelector("#compose-text").value = "ship it";
    document.querySelector("#compose-send").click();
    await vi.waitFor(() => expect(captureRowFor("cap-9")).toBeTruthy());

    await rememberDeviceFilter("dev-2");
    expect(captureRowFor("cap-9")).toBeNull();

    await rememberDeviceFilter("dev-1");
    expect(captureRowFor("cap-9")).toBeTruthy();
    await rememberDeviceFilter(null);
  });

  it("releases a late capture repaint when the rail unmounts", async () => {
    const host = document.createElement("div");
    host.id = "compose";
    document.getElementById("inbox-rail").insertBefore(host, document.getElementById("inbox-list"));
    const { initCompose, forgetCaptureRecord } = await import("../src/core/composeView.js");
    const record = { id: "cap-late", text: "ship it", created_at: "2026-09-02T12:00:00Z", state: "routing", routing: null };
    workshopCall.mockResolvedValue(record);
    initCompose();
    document.querySelector("#compose-open").click();
    document.querySelector("#compose-text").value = "ship it";
    document.querySelector("#compose-send").click();
    await vi.waitFor(() => expect(captureRowFor("cap-late")).toBeTruthy());

    unmountInboxList();
    const savedDocument = globalThis.document;
    try {
      globalThis.document = undefined;
      expect(() => forgetCaptureRecord("cap-late")).not.toThrow();
    } finally {
      globalThis.document = savedDocument;
    }
  });
});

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
    blocks()[0].querySelector("[data-project-tools]").click();
    blocks()[0].querySelector("[data-project-create]").click();
    expect(createWorkspace).toHaveBeenCalledWith(expect.objectContaining({ projectId: "project-1", deviceId: "dev-1", fixedProject: true }));
    createWorkspace.mockClear();
    document.querySelector("[data-inbox-create=workspace]").click();
    expect(createWorkspace).toHaveBeenCalledWith(expect.objectContaining({ fixedProject: false }));
    expect(newRepoSheet).not.toHaveBeenCalled();
  });
});
it("excludes modern devices from the legacy sheet opened on an older sidebar device",async()=>{
  const {writeCached}=await import('../src/core/localCache.js');
  App.devices=[{id:'dev-1',name:'Modern'},{id:'dev-2',name:'Older'}];feed([workspace()],[project()]);App.deviceFilter=null;
  mountInboxList();setInboxView("projects");
  await writeCached({deviceId:'dev-1',entityId:'',kind:'environment-support'},{list:true,createProject:true,create:true});
  await vi.waitFor(() => expect(document.querySelector('[data-inbox-create=workspace]')).not.toBeNull());
  App.deviceFilter='dev-2';openNewProject();
  expect(newRepoSheet.mock.calls[0][1].devices.map(device=>device.id)).toEqual(['dev-2']);
});
it('opens the wizard from cached create-only support even without the environment-list flag',async()=>{
 const {writeCached}=await import('../src/core/localCache.js');
 App.devices=[{id:'dev-1',name:'Modern'}];App.deviceFilter='dev-1';feed([workspace()],[project()]);
 mountInboxList();setInboxView("projects");
 await writeCached({deviceId:'dev-1',entityId:'',kind:'environment-support'},{create:true,createProject:false,list:false});
 await vi.waitFor(() => expect(document.querySelector('[data-inbox-create=workspace]')).not.toBeNull());
 openNewProject();expect(createWorkspace).toHaveBeenCalledWith(expect.objectContaining({deviceId:'dev-1',fixedProject:false}));expect(newRepoSheet).not.toHaveBeenCalled();
});
