// @vitest-environment jsdom
// #2033: how often the Inbox reads and draws while a load's updates arrive.
// The real cache, feed, follower and rail, on a clock only the case moves: what
// shows "at once" shows with no time passing at all, and what is grouped shows
// within the longest wait.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { IDBDatabase, IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { taskInboxSelector } from "./inboxTaskFixture.js";
import { turnOffWatch } from "./inboxRowMenu.mjs";
import { comment, task as wireTask, taskDetail } from "./trackerWireFixture.js";
import { watchDatabaseWork } from "./waits.js";

const bodyHtml = readFileSync(resolve("index.html"), "utf8").match(/<body>([\s\S]*)<\/body>/)[1];
const DEVICE = "busy-device";
const PROJECT = "proj-1";
const project = { id: PROJECT, project_id: PROJECT, name: "Build", deviceId: DEVICE, projectKey: `${DEVICE}/${PROJECT}` };
const at = (kind, entityId = "") => ({ deviceId: DEVICE, entityId, kind });
const task = (number, over = {}) => wireTask({ id: `task-${number}`, number, title: `Task ${number}`, project_id: PROJECT, watched: true,
  status: "in_review", created_at: "2026-12-24T00:00:00Z", updated_at: "2026-12-24T01:00:00Z", ...over });
const run = (title) => ({ kind: "branch", project_id: PROJECT, branch: "build/x", title, entity_id: "run-1", run_id: "run-1", deviceId: DEVICE,
  projectKey: project.projectKey, agents: [] });

const database = watchDatabaseWork({ IDBDatabase, IDBFactory });
const idle = () => database.quiet(() => new Promise((resolve) => setImmediate(resolve)), 8);

let cache, tracker, feed, inboxView, longest, draws, reads, answers, tasks;
const rowFor = (id) => document.querySelector(`#inbox-list ${taskInboxSelector(project.projectKey, id)}`);
const titleOf = (id) => rowFor(id)?.querySelector(".conversation-name")?.textContent;
const countOf = (id) => rowFor(id)?.querySelector(".conversation-count")?.textContent;

const call = (method, params) => answers[method]?.(params) || new Promise(() => {});

/** Time passes, and what it started is read and drawn. */
async function pass(ms) {
  await vi.advanceTimersByTimeAsync(ms);
  await idle();
}

async function writeTasks(next) {
  tasks = next;
  const { captureTaskContentRead } = await import("../src/core/taskContentAuthority.js");
  const contentRead = await captureTaskContentRead(tracker.tasksAddress(DEVICE, PROJECT), { revalidate: "full" });
  await tracker.writeTasksRecord(DEVICE, PROJECT, tracker.tasksRecord(tasks, []), { contentRead });
}

async function writeDetail(one, timeline = []) {
  const { captureTaskContentRead } = await import("../src/core/taskContentAuthority.js");
  const contentRead = await captureTaskContentRead(tracker.taskAddress(DEVICE, PROJECT, one.id), { revalidate: "full" });
  await tracker.writeTaskRecord(DEVICE, PROJECT, one.id, taskDetail(one, timeline), { contentRead });
}

const writeRun = (title) => cache.writeCached(at("row", "run-1"), run(title));
const retitled = (id, title) => tasks.map((one) => (one.id === id ? { ...one, title } : one));

/** What a pass writes when nothing has moved: every record again. */
async function writeEverythingAgain() {
  await cache.writeCached(at("feed"), { items: [], runs: [run("Run")], projects: [project], workspaces: [] });
  await cache.writeCached(at("projects"), [project]);
  await cache.writeCached(at("workspaces"), []);
  await writeRun("Run");
  await writeTasks(tasks);
  for (const one of tasks) await writeDetail(one);
}

/** Updates that never stop: one every 10 ms, for `ms`. */
async function stream(ms, write) {
  for (let passed = 0; passed < ms; passed += 10) {
    await write(passed);
    await pass(10);
  }
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(Date.parse("2026-12-24T12:00:00Z"));
  vi.resetModules();
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  document.body.innerHTML = bodyHtml;
  localStorage.clear();
  answers = {};
  draws = 0;
  reads = 0;
  vi.doMock("../src/core/conversationInbox.js", async (original) => {
    const real = await original();
    return { ...real, createConversationInbox: (options) => {
      const inbox = real.createConversationInbox(options);
      return { ...inbox, update: (next) => { draws += 1; return inbox.update(next); } };
    } };
  });
  vi.doMock("../src/core/feedCacheReader.js", async (original) => {
    const real = await original();
    return { ...real, createFeedCacheReader: (deviceId) => {
      const reader = real.createFeedCacheReader(deviceId);
      return { ...reader, refresh: (...args) => { reads += 1; return reader.refresh(...args); } };
    } };
  });
  const { App } = await import("../src/app.js");
  Object.assign(App, { route: { name: "inbox" }, devices: [{ id: DEVICE, name: "Laptop", status: "online" }], selectedDeviceId: DEVICE, deviceFilter: null });
  cache = await import("../src/core/localCache.js");
  tracker = await import("../src/core/trackerCache.js");
  feed = await import("../src/core/taskFeed.js");
  inboxView = await import("../src/core/inboxView.js");
  ({ LONGEST_WAIT_MS: longest } = await import("../src/core/updatePace.js"));
  const contexts = await import("../src/core/deviceContexts.js");
  contexts.adoptDeviceSession({ deviceId: DEVICE, call, close() {}, peer() {}, onCarrier() {}, installAdapter: (selection) => selection.create(call) });
  tasks = [task(1), task(2), task(3)];
  await writeEverythingAgain();
  inboxView.setInboxView("projects");
  inboxView.mountInboxList(() => {});
  await feed.startFeed();
  // The first write after the boot paint makes what was cached current.
  await writeRun("Run");
  for (let step = 0; step < 6; step += 1) await pass(longest);
  expect(rowFor("task-1")).not.toBe(null);
  draws = 0;
  reads = 0;
});

afterEach(async () => {
  inboxView.unmountInboxList();
  feed.stopFeed();
  (await import("../src/core/deviceContexts.js")).resetDeviceContexts();
  vi.doUnmock("../src/core/conversationInbox.js");
  vi.doUnmock("../src/core/feedCacheReader.js");
  vi.useRealTimers();
});

describe("updates that arrive on their own", () => {
  it("draws nothing for a pass that writes everything as it was", async () => {
    for (let round = 0; round < 5; round += 1) {
      await writeEverythingAgain();
      await pass(longest * 2);
    }
    expect(draws).toBe(0);
  });

  it("draws once for many changes behind the first, and shows the last of each", async () => {
    await writeTasks(retitled("task-1", "First"));
    await idle();
    draws = 0;
    for (let change = 0; change < 20; change += 1) await writeTasks(retitled(`task-${1 + change % 3}`, `Change ${change}`));
    await idle();
    expect(draws).toBe(0);
    await pass(longest);
    expect(draws).toBe(1);
    expect(["task-1", "task-2", "task-3"].map(titleOf)).toEqual(["Change 18", "Change 19", "Change 17"]);
  });

  it("keeps showing a stream that never stops, a few times a second", async () => {
    const shown = new Set();
    const lasting = 3000;
    await stream(lasting, async (passed) => {
      await writeTasks(retitled("task-1", `At ${passed}`));
      await writeRun(`Run ${passed}`);
      shown.add(titleOf("task-1"));
    });
    // The list's changes and the feed's are each taken up once per wait.
    const waits = lasting / longest;
    expect(shown.size).toBeGreaterThanOrEqual(waits);
    expect(draws).toBeLessThanOrEqual(2 * waits + 10);
    expect(reads).toBeLessThanOrEqual(2 * waits + 10);
  });

  it("shows a new message and a question within the longest wait of a stream", async () => {
    await stream(1000, (passed) => writeRun(`Run ${passed}`));
    await writeTasks(tasks.map((one) => (one.id === "task-2" ? { ...one, unread_count: 3, updated_at: "2026-12-24T02:00:00Z" } : one)));
    const asked = { ...tasks[2], unread_count: undefined, status: "in_progress" };
    await writeDetail(asked, [comment({ id: "tc-1", task_id: asked.id, author: { kind: "agent", agent_id: "worker" }, body: "Which one?", notifies_user: true })]);
    await stream(longest, (passed) => writeRun(`Run after ${passed}`));
    expect(countOf("task-2")).toContain("3");
    expect(countOf("task-3")).toContain("1");
  });

  it("keeps the focus, the scroll position and every row while they arrive", async () => {
    const row = rowFor("task-2");
    const target = row.matches("button, a, [tabindex]") ? row : row.querySelector("button, a, [tabindex]");
    target.focus();
    expect(document.activeElement).toBe(target);
    const scroller = document.querySelector("#inbox-list > .inbox-scroll") || document.querySelector("#inbox-list");
    scroller.scrollTop = 40;
    const missing = [];
    await stream(1000, async (passed) => {
      await writeTasks(retitled("task-1", `At ${passed}`));
      for (const one of tasks) if (!rowFor(one.id)) missing.push([passed, one.id]);
    });
    await pass(longest);
    expect(draws).toBeGreaterThan(2);
    expect(missing).toEqual([]);
    expect(document.activeElement).toBe(target);
    expect(scroller.scrollTop).toBe(40);
  });
});

describe("what the user changes during a burst", () => {
  it("shows with no time passing, together with what was waiting", async () => {
    answers["tasks.unwatch"] = () => new Promise(() => {});
    await stream(1000, (passed) => writeTasks(retitled("task-1", `At ${passed}`)));
    await writeTasks(retitled("task-1", "Waiting"));
    await idle();
    expect(titleOf("task-1")).not.toBe("Waiting");
    expect(rowFor("task-2")).not.toBe(null);

    turnOffWatch(rowFor("task-2"));
    await idle();
    expect(rowFor("task-2")).toBe(null);
    expect(titleOf("task-1")).toBe("Waiting");
  });
});
