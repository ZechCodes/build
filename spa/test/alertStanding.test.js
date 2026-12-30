// @vitest-environment jsdom
// What following a device's alerts reads from the cache (#2026). A busy account
// announces hundreds of changes after a load; reading every alert project's
// whole task list for each one kept the page busy for twenty seconds.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange, IDBObjectStore } from "fake-indexeddb";
import { alertOf } from "./alertsFixture.js";
import { columns, task as wireTask } from "./trackerWireFixture.js";

const PROJECTS = ["proj-1", "proj-2", "proj-3"];
const HOUR = 60 * 60 * 1000;

// Each test follows a device of its own: the follower of an earlier test still
// hears the shared channel, and its reads must not be counted here.
let devices = 0;
let deviceId, cache, tracker, standings, changed, listReads, pageReads;

const taskIn = (projectId) => `task-${projectId}`;
const taskAlert = (projectId) => alertOf({
  source: { kind: "task", task_id: taskIn(projectId), number: 2, comment_id: "c-1" },
  place: { project_id: projectId, task_ids: [taskIn(projectId)] },
});
const agentAlert = () => alertOf({
  source: { kind: "agent", entity_id: "run-1", agent_id: "a-1", message_id: "m-1" },
  place: { project_id: "proj-1", workspace_id: "ws-1", agent_id: "a-1" },
});
const tasksAt = (projectId, fields = {}) => cache.writeCached(tracker.tasksAddress(deviceId, projectId),
  tracker.tasksRecord([wireTask({ id: taskIn(projectId), project_id: projectId, level: "messages", ...fields })], columns()));
const agentAt = (fields = {}) => cache.writeCached({ deviceId, entityId: "run-1", kind: "row" },
  { id: "run-1", run_id: "run-1", agents: [{ id: "a-1", name: "Writer", level: "messages", ...fields }] });

/** One announcement of a write, without the write. */
const announce = (address) => cache.announceWriteOperationCache([address]);

const held = () => standings.of(deviceId);
const settled = async () => {
  await standings.settled([deviceId]);
};
/** Follow these alerts, then start counting from nothing. */
async function follow(...alerts) {
  standings.follow(deviceId, alerts);
  await settled();
  listReads.length = 0;
  pageReads.length = 0;
}

beforeEach(async () => {
  deviceId = `standing-device-${++devices}`;
  vi.resetModules();
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  listReads = [];
  pageReads = [];
  const get = IDBObjectStore.prototype.get;
  vi.spyOn(IDBObjectStore.prototype, "get").mockImplementation(function read(key) {
    const [device, project, kind, sub] = String(key).split("|").map(decodeURIComponent);
    if (device === deviceId && kind === "tracker-tasks") listReads.push(project);
    if (device === deviceId && kind === "tracker-task") pageReads.push(sub);
    return get.call(this, key);
  });
  cache = await import("../src/core/localCache.js");
  tracker = await import("../src/core/trackerCache.js");
  changed = vi.fn();
  standings = (await import("../src/core/alertStanding.js")).followAlertStanding(changed);
  for (const projectId of PROJECTS) await tasksAt(projectId);
  await agentAt();
});

afterEach(() => { vi.restoreAllMocks(); });

describe("what the alerts' standing reads", () => {
  it("follows cached parents when an alert on a task counts on an agent instead", async () => {
    const project = "proj-1";
    const child = taskIn(project);
    const link = (id, parent) => wireTask({ id, project_id: project, level: "muted", links: { parent_task_id: parent } });
    const move = (root) => cache.writeCached(tracker.tasksAddress(deviceId, project),
      tracker.tasksRecord([link(child, "middle"), link("middle", root)], columns()));
    await move("first");
    await follow(taskAlert(project));
    expect(held().parents.size).toBe(0);

    await follow({ ...taskAlert(project), place: agentAlert().place });
    expect(held().parents).toEqual(new Map([[child, "middle"], ["middle", "first"]]));
    changed.mockClear();
    await move("second");
    await settled();
    expect(changed).toHaveBeenCalledWith(deviceId);
    expect(held().parents.get("middle")).toBe("second");
    expect(pageReads).toEqual([]);
  });

  it("uses the source's cached page when the list lacks the task", async () => {
    const project = "proj-1";
    const id = taskIn(project);
    await cache.deleteCached([tracker.tasksAddress(deviceId, project)]);
    const child = wireTask({ id, project_id: project, links: { parent_task_id: "parent" } });
    await cache.writeCached(tracker.taskAddress(deviceId, project, id), tracker.taskRecord(child, []));
    await follow({ ...taskAlert(project), place: agentAlert().place });
    expect(held().parents.get(id)).toBe("parent");
  });

  it("reads no task list again when only agents changed", async () => {
    await follow(...PROJECTS.map(taskAlert), agentAlert());
    for (let turn = 0; turn < 20; turn += 1) await agentAt({ unread_count: turn });
    await agentAt({ level: "muted" });
    await vi.waitFor(() => expect([...held().muted]).toEqual(["agent:a-1"]));
    expect(listReads).toEqual([]);
  });

  it("reads only the list that changed", async () => {
    await follow(...PROJECTS.map(taskAlert));
    await tasksAt("proj-2", { level: "muted" });
    await vi.waitFor(() => expect([...held().muted]).toEqual(["task:task-proj-2"]));
    expect(new Set(listReads)).toEqual(new Set(["proj-2"]));
  });

  it("reads a list no alert is on for nobody", async () => {
    await follow(taskAlert("proj-1"));
    await tasksAt("proj-3", { level: "muted" });
    await settled();
    expect(listReads.filter((project) => project !== "proj-3")).toEqual([]);
    expect(held().muted.size).toBe(0);
  });

  it("answers a burst of changes to one list with two reads of it", async () => {
    await follow(...PROJECTS.map(taskAlert));
    for (let turn = 0; turn < 20; turn += 1) announce(tracker.tasksAddress(deviceId, "proj-1"));
    await settled();
    expect(listReads).toEqual(["proj-1", "proj-1"]);
  });

  it("reads a list again when it changes while it is being read", async () => {
    await follow(...PROJECTS.map(taskAlert));
    announce(tracker.tasksAddress(deviceId, "proj-1"));
    await tasksAt("proj-1", { level: "muted" });
    await settled();
    expect([...held().muted]).toEqual(["task:task-proj-1"]);
  });

  it("reads only the new project's list when an alert is added", async () => {
    await follow(taskAlert("proj-1"));
    await tasksAt("proj-3", { level: "muted" });
    standings.follow(deviceId, [taskAlert("proj-1"), taskAlert("proj-3")]);
    await settled();
    expect([...held().muted]).toEqual(["task:task-proj-3"]);
    expect(listReads).not.toContain("proj-1");
  });

  it("keeps nothing it read of a project once no alert is on it", async () => {
    await follow(taskAlert("proj-1"), taskAlert("proj-2"));
    await follow(taskAlert("proj-1"));
    standings.follow(deviceId, [taskAlert("proj-1"), taskAlert("proj-2")]);
    await settled();
    expect(listReads).toEqual(["proj-2"]);
  });

  it("ends a snooze without reading anything", async () => {
    await tasksAt("proj-1", { snooze: { until: new Date(Date.now() + HOUR).toISOString() } });
    await follow(...PROJECTS.map(taskAlert));
    expect([...held().snoozed.keys()]).toEqual(["task:task-proj-1"]);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 2 * HOUR);
    window.dispatchEvent(new Event("pageshow"));
    await vi.waitFor(() => expect(held().snoozed.size).toBe(0));
    expect(listReads).toEqual([]);
  });

  it("reads a task's own page once while no list gives its level", async () => {
    await cache.deleteCached([tracker.tasksAddress(deviceId, "proj-1")]);
    await follow(taskAlert("proj-1"), agentAlert());
    await agentAt({ unread_count: 4 });
    await settled();
    expect(pageReads).toEqual([]);
    const address = tracker.taskAddress(deviceId, "proj-1", taskIn("proj-1"));
    await cache.writeCached(address, tracker.taskRecord(wireTask({ id: taskIn("proj-1"), project_id: "proj-1", level: "muted" }), []));
    await vi.waitFor(() => expect([...held().muted]).toEqual(["task:task-proj-1"]));
  });

  it("reads everything again once the device's cache is emptied", async () => {
    await tasksAt("proj-1", { level: "muted" });
    await follow(...PROJECTS.map(taskAlert));
    expect(held().muted.size).toBe(1);
    await cache.wipeCache();
    await vi.waitFor(() => expect(held().muted.size).toBe(0));
    expect(new Set(listReads)).toEqual(new Set(PROJECTS));
  });
});
