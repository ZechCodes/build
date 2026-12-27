// #2033: a connection that opens, or opens again, never takes the watched
// tasks' rows or their unread counts off the Inbox while its records are read.
// What the new session then reports still replaces them.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IDBDatabase, IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { comment } from "./trackerWireFixture.js";
import { watchDatabaseWork } from "./waits.js";

/** Holds back one of the records rows are made from, as a busy browser does. */
let ruleHeld = null;
vi.mock("../src/core/needsYouRule.js", async (original) => {
  const rule = await original();
  return { ...rule, readNeedsYouRule: async (deviceId) => { await ruleHeld; return rule.readNeedsYouRule(deviceId); } };
});

const DEVICE = "reconnect-device";
const PROJECTS = ["p0", "p1", "p2"].map((id) => ({ id, projectKey: `${DEVICE}|${id}`, deviceId: DEVICE, entity_id: `owner-${id}` }));
const UNREAD = 4;
const at = (entityId, kind) => ({ deviceId: DEVICE, entityId, kind });

const database = watchDatabaseWork({ IDBDatabase, IDBFactory });
const idle = () => database.quiet(() => new Promise((resolve) => setTimeout(resolve, 0)), 5);

let cache, tracker, contexts, follower, seen;

const taskOf = (projectId, over = {}) => ({ id: `task-${projectId}`, project_id: projectId, title: `Task of ${projectId}`, watched: true,
  status: "in_progress", state: "open", unread_count: UNREAD, updated_at: "2026-12-27T00:00:00Z", assignee: null, ...over });

async function writeTasks(projectId, tasks) {
  const { captureTaskContentRead } = await import("../src/core/taskContentAuthority.js");
  const address = tracker.tasksAddress(DEVICE, projectId);
  const contentRead = await captureTaskContentRead(address, { revalidate: "full" });
  await tracker.writeTasksRecord(DEVICE, projectId, tracker.tasksRecord(tasks, []), { contentRead });
}

/** A task whose list row says no count: its cached timeline does. */
async function writeTimelineTask(projectId) {
  const listed = taskOf(projectId, { unread_count: undefined, body: "What it asks" });
  await writeTasks(projectId, [listed]);
  const { captureTaskContentRead } = await import("../src/core/taskContentAuthority.js");
  const contentRead = await captureTaskContentRead(tracker.taskAddress(DEVICE, projectId, listed.id), { revalidate: "full" });
  const timeline = Array.from({ length: UNREAD }, (_, index) => comment({ id: `tc-${index}`, task_id: listed.id, author: { kind: "agent", agent_id: "worker" } }));
  await tracker.writeTaskRecord(DEVICE, projectId, listed.id, tracker.taskRecord(listed, timeline), { contentRead });
}

const connect = () => contexts.adoptDeviceSession({ deviceId: DEVICE, call: () => new Promise(() => {}), close() {}, peer() {}, onCarrier() {} });
const counts = () => Object.fromEntries(follower.entries().map(({ projectId, unreadCount }) => [projectId, unreadCount]));
const tally = () => follower.entries().reduce((total, { unreadCount }) => total + unreadCount, 0);

/** Follow the projects again, as the Inbox's next draw does, noting the counts. */
function followAgain(projects = PROJECTS) {
  follower.follow(projects);
  seen.push(tally());
}

beforeEach(async () => {
  vi.resetModules();
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  cache = await import("../src/core/localCache.js");
  tracker = await import("../src/core/trackerCache.js");
  contexts = await import("../src/core/deviceContexts.js");
  await cache.writeCached(at("", "projects"), PROJECTS);
  await cache.writeCached(at("", "needs-you-rule"), { askedOnly: true });
  for (const id of ["p0", "p1"]) await writeTasks(id, [taskOf(id)]);
  await writeTimelineTask("p2");
  await cache.writeCached(at("", "task-review-support"), { reject: true });
  await cache.writeCached({ ...at("p0", "task-review"), sub: "task-p0" }, { review: { status: "in_review" } });
  const { followWatchedTasks } = await import("../src/core/watchedTaskFollower.js");
  seen = [];
  follower = followWatchedTasks({ onChange: () => seen.push(tally()) });
  follower.follow(PROJECTS);
  await vi.waitFor(() => expect(counts()).toEqual({ p0: UNREAD, p1: UNREAD, p2: UNREAD }));
  await idle();
  seen = [];
});

afterEach(() => {
  ruleHeld = null;
  follower.dispose();
  contexts.resetDeviceContexts();
});

it("keeps every count and every row while a connection opens and its records are read", async () => {
  const rows = follower.entries();
  expect(rows.map(({ reviewSummary }) => reviewSummary)).toEqual([{ status: "in_review" }, null, null]);
  connect();
  followAgain();
  expect(follower.entries()).toEqual(rows);
  await idle();
  expect(follower.entries()).toEqual(rows);
  expect(new Set(seen)).toEqual(new Set([UNREAD * PROJECTS.length]));
  expect(tally()).toBe(UNREAD * PROJECTS.length);
});

it("shows a cold list once, with the counts its cached timelines give", async () => {
  follower.dispose();
  const { followWatchedTasks } = await import("../src/core/watchedTaskFollower.js");
  const shown = [];
  follower = followWatchedTasks({ onChange: () => shown.push(counts()) });
  follower.follow(PROJECTS.slice(2));
  await idle();
  expect(shown[0]).toEqual({ p2: UNREAD });
});

it("keeps every count when the connection opens again before the first was read", async () => {
  connect();
  followAgain();
  connect();
  followAgain();
  await idle();
  expect(new Set(seen)).toEqual(new Set([UNREAD * PROJECTS.length]));
});

it("lets go of a task read or finished elsewhere once the new session's list arrives", async () => {
  connect();
  followAgain();
  await idle();
  await writeTasks("p0", [taskOf("p0", { status: "done", state: "closed", unread_count: 0, updated_at: "2026-12-27T01:00:00Z" })]);
  await writeTasks("p1", [taskOf("p1", { unread_count: 0, updated_at: "2026-12-27T01:00:00Z" })]);
  await idle();
  expect(counts()).toEqual({ p1: 0, p2: UNREAD });
});

it("shows what changed while the new session's records were being read", async () => {
  connect();
  followAgain();
  await writeTasks("p0", [taskOf("p0", { status: "done", state: "closed", unread_count: 0, updated_at: "2026-12-27T01:00:00Z" })]);
  await idle();
  expect(counts()).toEqual({ p1: UNREAD, p2: UNREAD });
});

it("shows what the user does to a task before the rest of the new session's records are read", async () => {
  let release;
  ruleHeld = new Promise((resolve) => { release = resolve; });
  connect();
  followAgain();
  await idle();
  expect(seen).toEqual([UNREAD * PROJECTS.length]);
  await writeTasks("p0", [taskOf("p0", { status: "done", state: "closed", unread_count: 0, updated_at: "2026-12-27T01:00:00Z" })]);
  await writeTasks("p1", [taskOf("p1", { unread_count: 0, updated_at: "2026-12-27T01:00:00Z" })]);
  await idle();
  expect(counts()).toEqual({ p1: 0, p2: UNREAD });
  expect(seen).toEqual([12, 8, 4]);
  release();
  await idle();
  expect(counts()).toEqual({ p1: 0, p2: UNREAD });
  expect(new Set(seen)).toEqual(new Set([12, 8, 4]));
});

it("drops a project the Inbox no longer lists at once, also while a connection opens", async () => {
  connect();
  followAgain();
  followAgain(PROJECTS.slice(1));
  expect(counts()).toEqual({ p1: UNREAD, p2: UNREAD });
});

it("empties with the cache, also while a connection opens", async () => {
  connect();
  followAgain();
  await cache.wipeCache();
  await idle();
  expect(follower.entries()).toEqual([]);
});

it("says nothing of a pass that writes the same facts again, and tells of a count that moved", async () => {
  await writeTasks("p0", [taskOf("p0")]);
  await writeTimelineTask("p2");
  await cache.writeCached(at("", "projects"), PROJECTS);
  await idle();
  expect(seen).toEqual([]);
  await writeTasks("p0", [taskOf("p0", { unread_count: UNREAD + 1, updated_at: "2026-12-27T01:00:00Z" })]);
  await idle();
  expect(seen).toEqual([UNREAD * PROJECTS.length + 1]);
});

it("still notes a painted count when its records are written again behind the paint", async () => {
  const { taskWatchIntentAddress } = await import("../src/core/taskReadOrder.js");
  const noted = async () => (await cache.readCached(taskWatchIntentAddress({ deviceId: DEVICE, projectId: "p0" }, "task-p0")))?.value.task_unread_display?.inbox?.total;
  const painted = follower.entries().find(({ projectId }) => projectId === "p0");
  // The count has to be new for there to be anything to note.
  expect(await noted()).toBeUndefined();
  await writeTasks("p0", [taskOf("p0")]);
  follower.renderEntry(painted, () => "");
  await idle();
  expect(seen).toEqual([]);
  expect(await noted()).toBe(UNREAD);
});
