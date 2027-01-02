// @vitest-environment jsdom
// Test-first consumer boundaries through CURRENT public cache/render APIs.
// No projection lease/export scaffold, private display seed or mocked reducer.
import { taskInboxSelector } from "./inboxTaskFixture.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { columns, task as wireTask } from "./trackerWireFixture.js";

vi.mock("../src/core/changeEvents.js", () => ({
  bridgeCapabilities: () => ({ changes: { subscriptions: true, kinds: ["tasks"] }, tasks: {} }),
  watchChanges: () => ({ dispose() {} }),
}));
vi.mock("../src/core/deviceReconnect.js", () => ({
  deviceSession: () => null,
  deviceWatch: () => ({ away: () => false, reconnecting: () => false, moved: () => () => {} }),
}));

const scope = { deviceId: "d5-consumer-device", projectId: "proj-1" };
const taskId = "d5-consumer-task";
const project = { id: scope.projectId, project_id: scope.projectId, deviceId: scope.deviceId,
  projectKey: `${scope.deviceId}/${scope.projectId}`, name: "Build" };
const WAIT = { timeout: 3000, interval: 10 };
const full = (extra = {}) => wireTask({ id: taskId, project_id: scope.projectId, number: 18,
  title: "Actually selected consumer3", status: "ready", assignee: { kind: "user" }, watched: true,
  read_through: "tc-10", watch_started_after: "te-15", dismissed_through: "te-05",
  unread_count: 3, unread_mentions: 1, unread_agent_comments: 2,
  updated_at: "2026-10-30T12:00:00Z", last_comment_at: "2026-10-30T12:00:00Z", attachments: [], ...extra });
const inboxRow = () => document.querySelector(taskInboxSelector(project.projectKey, taskId));

let cache, tracker, content, pane, shell, taskFeed, follower, delayed, sourceReads;
const isDisplayAddresses = (addresses) => addresses.length === 6
  && addresses[0].kind === "tracker-tasks" && addresses[1].kind === "tracker-task"
  && addresses[2].kind === "tracker-task-reads";

beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-10-30T12:00:30Z"));
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  sessionStorage.clear();
  document.body.innerHTML = '<div id="consumer-pane"></div><div id="consumer-row"></div>';
  cache = await import("../src/core/localCache.js");
  tracker = await import("../src/core/trackerCache.js");
  content = await import("../src/core/taskContentAuthority.js");
  sourceReads = new Set();
  const read = cache.readCachedMany;
  vi.spyOn(cache, "readCachedMany").mockImplementation((...args) => {
    const actual = read(...args);
    if (isDisplayAddresses(args[0])) {
      sourceReads.add(actual);
      void actual.then(() => sourceReads.delete(actual), () => sourceReads.delete(actual));
    }
    return actual;
  });
  pane = null; shell = null; taskFeed = null; follower = null; delayed = null;
});

afterEach(async () => {
  await delayed?.release();
  pane?.dispose();
  follower?.dispose();
  shell?.unmountInboxList();
  taskFeed?.stopFeed();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function note() {
  const { taskWatchIntentAddress } = await import("../src/core/taskReadOrder.js");
  return (await cache.readCached(taskWatchIntentAddress(scope, taskId)))?.value;
}

async function sourceReadbacks() {
  // Await the ORIGINAL actually invoked display-source reads, without changing
  // their result or ordering. This is not a sleep or an inferred receipt clock.
  await Promise.all([...sourceReads]);
  await Promise.resolve();
}

async function seedActualInputs() {
  const detailAddress = tracker.taskAddress(scope.deviceId, scope.projectId, taskId);
  const detailRead = await content.captureTaskContentRead(detailAddress, { revalidate: "full" });
  expect(await tracker.writeTaskRecord(scope.deviceId, scope.projectId, taskId,
    tracker.taskRecord(full({ title: "Older genuine detail", updated_at: "2026-10-30T11:59:00Z" }), []),
    { contentRead: detailRead })).toBe(true);
  await publishActualList(3);
  const listed = (await tracker.readTasksRecord(scope.deviceId, scope.projectId)).tasks[0];
  const detail = await tracker.readTaskRecord(scope.deviceId, scope.projectId, taskId);
  const { taskUnreadCount } = await import("../src/core/taskUnread.js");
  expect(listed.unread_count).toBe(3);
  expect(detail.timeline).toEqual([]);
  expect(taskUnreadCount(listed, detail)).toBe(3);
  expect((await note())?.task_unread_display).toBeUndefined();
}

async function publishActualList(total) {
  const address = tracker.tasksAddress(scope.deviceId, scope.projectId);
  const read = await content.captureTaskContentRead(address, { revalidate: "full" });
  const task = full({ unread_count: total, updated_at: total === 3 ? "2026-10-30T12:00:00Z" : "2026-10-30T12:00:10Z" });
  expect(await tracker.writeTasksRecord(scope.deviceId, scope.projectId,
    tracker.tasksRecord([task], columns(), read.readOrder), { contentRead: read })).toBe(true);
}

function delayActualDisplayMerges() {
  const merge = cache.mergeCachedRecordsTogether;
  const waiting = [];
  let blocked = true;
  vi.spyOn(cache, "mergeCachedRecordsTogether").mockImplementation((...args) => {
    if (!blocked || !isDisplayAddresses(args[0])) return merge(...args);
    // Schedule the ORIGINAL real merge/addresses/reducer/options later. No
    // record, selected count, native transaction result or guard is invented.
    return new Promise((resolve, reject) => waiting.push(() => merge(...args).then(resolve, reject)));
  });
  delayed = {
    get captured() { return waiting.length; },
    async release() {
      blocked = false;
      await Promise.all(waiting.splice(0).map((resume) => resume()));
    },
  };
  return delayed;
}

/** The successful draws each consumer reported. A redraw of a number already
 *  being saved starts no second save (#2026), so saves cannot count draws. */
async function countReportedDraws() {
  const display = await import("../src/core/taskUnreadDisplay.js");
  const create = display.createTaskUnreadDisplayOwner;
  const drawn = { count: 0 };
  vi.spyOn(display, "createTaskUnreadDisplayOwner").mockImplementation((options) => {
    const owner = create(options);
    return { ...owner, rendered(...args) { drawn.count += 1; return owner.rendered(...args); } };
  });
  return drawn;
}

async function mountActualPane(taskRoute) {
  const { mountTasksPane } = await import("../src/core/trackerTasksPane.js");
  pane = mountTasksPane(document.querySelector("#consumer-pane"), { ...scope,
    projectKey: project.projectKey, projectName: project.name,
    callRpc: () => new Promise(() => {}), catalog: () => ({ providers: [] }),
    feed: () => ({ items: [], workspaces: [] }), taskRoute });
  await vi.waitFor(() => expect(document.querySelector("#consumer-pane .task-unread")?.textContent).toBe("3"), WAIT);
}

async function mountActualInbox(view = "projects") {
  document.body.innerHTML = readFileSync(resolve("index.html"), "utf8").match(/<body>([\s\S]*)<\/body>/)[1];
  const { App } = await import("../src/app.js");
  Object.assign(App, { route: { name: "inbox" }, devices: [{ id: scope.deviceId, name: "Consumer device", status: "online" }],
    selectedDeviceId: scope.deviceId, deviceFilter: null });
  for (const [kind, value] of [["projects", [project]], ["workspaces", []],
    ["feed", { projects: [project], workspaces: [], runs: [], items: [] }]]) {
    await cache.writeCached({ deviceId: scope.deviceId, entityId: "", kind }, value);
  }
  shell = await import("../src/core/inboxView.js");
  taskFeed = await import("../src/core/taskFeed.js");
  shell.setInboxView(view); shell.mountInboxList(() => {}); await taskFeed.startFeed();
  if (view === "inbox") return;
  await vi.waitFor(() => {
    expect(inboxRow()).not.toBeNull();
    expect(inboxRow().querySelector(".conversation-count")).not.toBeNull();
  }, WAIT);
  expect(inboxRow()?.querySelector(".conversation-name")?.textContent).toContain("Actually selected consumer3");
}

function failActualTemplateAfterHtml(matches, beforeFailure = () => {}) {
  const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, "innerHTML");
  const failure = new Error("Deliberate consumer DOM failure AFTER real row HTML");
  let reached = 0;
  const setter = vi.spyOn(Element.prototype, "innerHTML", "set").mockImplementation(function (html) {
    descriptor.set.call(this, html);
    if (reached || this.tagName !== "TEMPLATE" || !matches(String(html))) return;
    reached += 1;
    beforeFailure();
    throw failure;
  });
  return { failure, get reached() { return reached; }, restore: () => setter.mockRestore() };
}

describe("D5 first actual consumer lifecycle boundaries", () => {
  it("preserves the prior visible Pane selection without creating persistence from a later failed actual DOM paint", async () => {
    await seedActualInputs(); const writes = delayActualDisplayMerges(), drawn = await countReportedDraws();
    let commentId;
    await mountActualPane((task) => ({ name: "trackerTask", ...scope, taskId: task.id, commentId }));
    await vi.waitFor(() => expect(writes.captured).toBeGreaterThan(0), WAIT);
    await sourceReadbacks(); const before = { drawn: drawn.count, saves: writes.captured };
    const link = document.querySelector("#consumer-pane .task-dashboard-link");
    const href = link.getAttribute("href");
    commentId = "tc-new";
    const failed = failActualTemplateAfterHtml((html) => html.includes(`data-task="${taskId}"`));
    try { expect(() => pane.feedMoved()).toThrow(failed.failure); } finally { failed.restore(); }
    expect(failed.reached).toBe(1);
    expect(link.getAttribute("href")).toBe(href);
    await sourceReadbacks();
    expect(drawn.count).toBe(before.drawn);
    expect(writes.captured).toBe(before.saves);
    await writes.release();
    expect((await note())?.task_unread_display?.["tasks-pane"]?.total).toBe(3);
  });

  it("publishes only the successful inner full-Inbox draw when a reentrant outer HTML paint later fails", async () => {
    await seedActualInputs(); const writes = delayActualDisplayMerges(), drawn = await countReportedDraws();
    await mountActualInbox();
    await vi.waitFor(() => expect(writes.captured).toBeGreaterThan(0), WAIT);
    await sourceReadbacks(); const before = { drawn: drawn.count, saves: writes.captured };
    // Rows say no time (#201), so switch the grouping: this draw needs a fresh template.
    const failed = failActualTemplateAfterHtml((html) => html.includes('data-kind="task"') && html.includes(taskId),
      () => shell.inboxListRouteChanged());
    try { expect(() => shell.setInboxView("inbox")).toThrow(failed.failure); } finally { failed.restore(); }
    expect(failed.reached).toBe(1);
    expect(inboxRow()).not.toBeNull();
    expect(inboxRow().querySelector(".conversation-count")).not.toBeNull();
    await sourceReadbacks();
    expect(drawn.count).toBe(before.drawn + 1);
    expect(writes.captured).toBe(before.saves);
    await writes.release();
    expect((await note())?.task_unread_display?.inbox?.total).toBe(3);
  });

  it("publishes the grouped Inbox display only once its task conversation row is drawn", async () => {
    await seedActualInputs();
    await mountActualInbox("inbox");
    const count = () => inboxRow()?.querySelector(".conversation-count");
    await vi.waitFor(() => expect(count()?.textContent).toBe("3"), WAIT);
    expect(count().closest("[data-inbox-group]").dataset.inboxGroup).toBe("unread");
    await vi.waitFor(async () => expect((await note())?.task_unread_display?.inbox?.total).toBe(3), WAIT);
    await publishActualList(5);
    await vi.waitFor(() => expect(count()?.textContent).toBe("5"), WAIT);
    await vi.waitFor(async () => expect((await note())?.task_unread_display?.inbox?.total).toBe(5), WAIT);
  });

  it("does not seed UNKNOWN Inbox history by rebinding a stale cloned actual entry to a later task source", async () => {
    await seedActualInputs();
    const { followWatchedTasks } = await import("../src/core/watchedTaskFollower.js");
    const { inboxRowHtml } = await import("../src/core/inbox.js");
    const { patchList } = await import("../src/core/patchList.js");
    follower = followWatchedTasks(); follower.follow([project]);
    await vi.waitFor(() => expect(follower.entries()[0]?.unreadCount).toBe(3), WAIT);
    const oldClone = { ...follower.entries()[0] };
    expect((await note())?.task_unread_display?.inbox).toBeUndefined();
    await publishActualList(5);
    await vi.waitFor(() => expect(follower.entries()[0]?.unreadCount).toBe(5), WAIT);
    patchList(document.querySelector("#consumer-row"), [oldClone], { keyOf: (entry) => entry.key,
      render: (entry) => follower.renderEntry(entry, () => inboxRowHtml(entry)) });
    expect(document.querySelector("#consumer-row .inbox-status-unread")).not.toBeNull();
    await sourceReadbacks();
    expect((await note())?.task_unread_display?.inbox).toBeUndefined();
    const actions = await import("../src/core/taskWaitingOnCache.js");
    const task = full({ title: "UNKNOWN after stale clone", read_through: "tc-20", updated_at: "2026-10-30T12:00:20Z" });
    for (const key of ["unread_count", "unread_mentions", "unread_agent_comments"]) delete task[key];
    const read = await content.captureTaskContentRead(scope);
    expect(await actions.cacheTaskWaitingOnResponse(scope.deviceId, scope.projectId, { task },
      { contentRead: read, issuedRead: read.readOrder })).toBe(true);
    const listed = (await tracker.readTasksRecord(scope.deviceId, scope.projectId)).tasks[0];
    expect(listed).not.toHaveProperty("unread_count");
    expect(listed.__task_family_cache?.unknown?.total).toBeDefined();
    await vi.waitFor(() => expect(follower.entries()[0]?.title).toBe("UNKNOWN after stale clone"), WAIT);
    expect(follower.entries()[0].unreadCount).toBe(0);
  });

});
