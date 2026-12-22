// @vitest-environment jsdom
import { mockTaskViewport, useTaskViewport } from "./taskViewportFixture.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IDBObjectStore } from "fake-indexeddb";
import { columns, comment, task } from "./trackerWireFixture.js";
import { readCached, wipeCache } from "../src/core/localCache.js";
import { readTaskRecord, readTasksRecord, writeTaskRecord, writeTasksRecord } from "../src/core/trackerCache.js";
import { beginSummaryQuery, landSummaryPage, readSummaryQuery, summaryAddress } from "../src/core/taskSummaryCache.js";
import { nextTaskRead } from "../src/core/taskReadOrder.js";
import * as watchAuthority from "../src/core/taskWatchAuthority.js";
import { taskMutationsPending } from "../src/core/taskMutationFence.js";
import { adoptBridgeSelection, adoptDeviceSession, resetDeviceContexts, retireDeviceContext } from "../src/core/deviceContexts.js";
import { createTaskWaitingOnActions } from "../src/core/taskWaitingOnActions.js";
import { mountTaskPage } from "../src/core/trackerTaskPage.js";
import { notifyError } from "../src/core/notify.js";
import { fakeSession } from "./deviceSessionFixture.js";
import unwatchFixture from "../../fixtures/api/v1/tasks.unwatch.json";
import { ANSWER_TIMEOUT_MS, DEFAULT_RPC_TIMEOUT_MS } from "../src/core/sessionRpc.js";

const observation = vi.hoisted(() => ({ carries: false, session: null }));
vi.mock("../src/core/changeEvents.js", () => ({
  onBridgeGreeted: () => () => {}, disarmChangeEvents() {},
  bridgeCapabilities: () => ({ tasks: { waitingOn: true }, changes: { subscriptions: true, kinds: ["tasks"] } }),
  watchChanges: () => ({ dispose() {} }),
}));
vi.mock("../src/core/deviceReconnect.js", () => ({
  deviceSession: () => observation.session,
  deviceWatch: () => ({ away: () => false, reconnecting: () => false, moved: () => () => {} }),
}));
vi.mock("../src/core/trackerWatch.js", async (original) => ({ ...await original(), carriesWatching: () => observation.carries }));
vi.mock("../src/core/notify.js", () => ({ notifyError: vi.fn() }));

const scope = { deviceId: "task-page-action-900", projectId: "proj-1" }, taskId = "task-900";
const timeline = [comment({ id: "tc-04", task_id: taskId, body: "Keep this full timeline", created_at: "2026-10-29T12:00:00Z" })];
const full = (extra = {}) => task({ id: taskId, project_id: scope.projectId, number: 12, title: "Before", watched: false,
  trackers: [], updated_at: "2026-10-29T12:00:00Z", read_through: "tc-01", body: "Keep full body", ...extra });
// The bridge's own serialized reply: a full task row omits a watch that is off.
const serializedReply = (extra = {}) => ({ task: { ...structuredClone(unwatchFixture.result.task),
  id: taskId, project_id: scope.projectId, number: 12, updated_at: "2026-10-29T12:05:00Z", ...extra } });
const normalized = (extra = {}) => ({ id: taskId, project_id: scope.projectId, number: 12, title: "Before", state: "open",
  status: "ready", watched: false, read_through: "tc-01", updated_at: "2026-10-29T12:00:00Z", ...extra });
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
let session, context, pages, ticket;
const cachedSummary = async () => (await readCached(summaryAddress(scope, taskId)))?.value;
const mount = async ({ onTaskRead, root = document.body } = {}) => {
  const host = document.createElement("div"); root.append(host); useTaskViewport(host);
  const page = mountTaskPage(host, { ...scope, taskId, projectKey: `${scope.deviceId}|${scope.projectId}`, callRpc: context.rpc,
    catalog: () => ({ providers: [] }), feed: () => ({ items: [], projects: [], workspaces: [] }), onTaskRead });
  pages.push(page);
  await vi.waitFor(() => expect(host.querySelector(".rail-watch")).not.toBeNull());
  return { host, page, button: () => host.querySelector(".rail-watch") };
};
const count = (method) => session.call.mock.calls.filter(([name]) => name === method).length;
const settle = async () => vi.waitFor(() => expect(taskMutationsPending(scope.deviceId)).toBe(0));
const replacementSession = () => {
  const replacement = fakeSession(scope.deviceId);
  replacement.call.mockImplementation((method) => method === "tasks.get" ? new Promise(() => {}) : Promise.resolve({}));
  return replacement;
};

beforeEach(async () => {
  mockTaskViewport();
  resetDeviceContexts(); await wipeCache(); document.body.innerHTML = ""; pages = [];
  observation.carries = false; notifyError.mockClear();
  session = fakeSession(scope.deviceId); observation.session = session; context = adoptDeviceSession(session);
  adoptBridgeSelection(context, { version: "3.27.0" }, { capabilities: { tasks: { waitingOn: true } } });
  session.call.mockImplementation((method) => method === "tasks.get" ? Promise.resolve({ task: full(), timeline }) : Promise.resolve({}));
  await writeTaskRecord(scope.deviceId, scope.projectId, taskId, { task: full(), timeline });
  await writeTasksRecord(scope.deviceId, scope.projectId, { tasks: [full()], columns: columns() });
  const read = await nextTaskRead(); ticket = await beginSummaryQuery(scope, {}, read);
  await landSummaryPage(ticket, { summary: true, basis: "opaque-before", tasks: [normalized()], next_cursor: "keep-cursor" }, { read });
});
afterEach(() => { pages.forEach((page) => page.dispose()); resetDeviceContexts(); vi.restoreAllMocks(); });

it("projects a full watch acknowledgment into normalized summaries while retaining body and timeline only in detail", async () => {
  let serverCanonicalTask = full();
  const pending = deferred(); session.call.mockImplementation((method) => method === "tasks.get"
    ? Promise.resolve({ task: structuredClone(serverCanonicalTask), timeline }) : pending.promise);
  const mounted = await mount(); mounted.button().click();
  await vi.waitFor(() => expect(count("tasks.watch")).toBe(1));
  serverCanonicalTask = full({ watched: true, watch_started_after: "", unread_count: 0,
    read_through: "tc-04\0", updated_at: "2026-10-29T12:01:00Z", attachments: [{ path: "large-file" }] });
  pending.resolve({ task: structuredClone(serverCanonicalTask) });
  await settle();
  const summary = await cachedSummary();
  expect(summary.task).toMatchObject({ watched: true, watch_started_after: "", read_through: "tc-04\0", unread_count: 0, attachment_count: 1 });
  expect(summary.task).not.toHaveProperty("body"); expect(summary.task).not.toHaveProperty("attachments");
  expect(summary.needs_unread_refresh).toBe(true);
  const detail = await readTaskRecord(scope.deviceId, scope.projectId, taskId);
  expect(detail.task.body).toBe("Keep full body"); expect(detail.timeline).toEqual(timeline);
  expect((await readSummaryQuery(scope, {})).stale).toBe(true);
  expect(await landSummaryPage({ ...ticket, cursor: "keep-cursor" }, { summary: true, basis: "opaque-before", tasks: [] }, { read: await nextTaskRead() })).toBe(false);
});

it("projects full read acknowledgments without deriving missing attention counters or replacing the timeline", async () => {
  observation.carries = true;
  const pending = deferred(); session.call.mockImplementation((method) => method === "tasks.get"
    ? new Promise(() => {}) : pending.promise);
  await mount(); await vi.waitFor(() => expect(count("tasks.read_through")).toBe(1));
  expect(count("tasks.get")).toBeGreaterThan(0);
  const observed = { watched: true, read_through: "tc-05\0", watch_started_after: "", unread_count: 0 };
  pending.resolve({ task: full(observed) });
  await settle();
  const summary = await cachedSummary();
  expect(summary.task).toMatchObject(observed);
  expect(summary.task).not.toHaveProperty("unread_mentions"); expect(summary.task).not.toHaveProperty("unread_agent_comments");
  expect(summary.needs_unread_refresh).toBe(true);
  const detail = await readTaskRecord(scope.deviceId, scope.projectId, taskId);
  expect(detail.task).toMatchObject(observed);
  expect(detail.timeline).toEqual(timeline);
  expect((await readTasksRecord(scope.deviceId, scope.projectId)).tasks[0]).toMatchObject(observed);
});

it("keeps cached watch fields when a non-watch task mutation overlaps a full read acknowledgment", async () => {
  observation.carries = true;
  const read = deferred(), update = deferred();
  const replies = { "tasks.get": deferred().promise, "tasks.read_through": read.promise, "tasks.update": update.promise };
  session.call.mockImplementation((method) => replies[method] ?? Promise.resolve({}));
  await mount();
  await vi.waitFor(() => expect(count("tasks.read_through")).toBe(1));

  const updating = context.rpc("tasks.update", { task_id: "other-task", title: "Pending title" });
  try {
    await vi.waitFor(() => expect(count("tasks.update")).toBe(1));
    read.resolve({ task: full({ watched: true, read_through: "tc-20", watch_started_after: "", unread_count: 0 }) });
    await vi.waitFor(() => expect(taskMutationsPending(scope.deviceId)).toBe(1));

    const { task: summary } = await cachedSummary();
    expect(summary.read_through).toBe("tc-20");
    expect(summary.watched).toBe(false);
    expect(summary).not.toHaveProperty("watch_started_after");
    expect(summary).not.toHaveProperty("unread_count");
  } finally {
    update.resolve({});
    await updating;
  }
  await settle();
});

it("commits a watch press to the shared cache before RPC and restores it on refusal", async () => {
  const watch = deferred(), earlierRead = deferred(), onTaskRead = vi.fn();
  let atDispatch;
  session.call.mockImplementation((method) => {
    if (method === "tasks.get") return earlierRead.promise;
    atDispatch = cachedSummary();
    return watch.promise;
  });
  const otherRoot = document.createElement("div");
  document.body.append(otherRoot);
  const otherView = await mount({ root: otherRoot.attachShadow({ mode: "open" }) }), mounted = await mount({ onTaskRead });
  await vi.waitFor(() => expect(count("tasks.get")).toBeGreaterThanOrEqual(2));
  const button = mounted.button();
  button.click();
  await vi.waitFor(() => expect(count("tasks.watch")).toBe(1));
  expect((await atDispatch).task.watched).toBe(true);
  expect((await readTaskRecord(scope.deviceId, scope.projectId, taskId)).task.watched).toBe(true);
  expect((await readTasksRecord(scope.deviceId, scope.projectId)).tasks[0].watched).toBe(true);
  await vi.waitFor(() => expect(otherView.button().getAttribute("aria-pressed")).toBe("true"));
  expect(otherView.button().disabled).toBe(false);
  expect(mounted.button()).toBe(button);

  earlierRead.resolve({ task: full({ read_through: "tc-03" }), timeline });
  await vi.waitFor(() => expect(onTaskRead).toHaveBeenLastCalledWith(expect.objectContaining({
    watched: true, read_through: "tc-03",
  })));

  watch.reject(new Error("Watch refused"));
  await settle();
  expect((await cachedSummary()).task.watched).toBe(false);
  expect((await readTaskRecord(scope.deviceId, scope.projectId, taskId)).task).toMatchObject({ watched: false, read_through: "tc-03" });
  expect((await readTasksRecord(scope.deviceId, scope.projectId)).tasks[0].watched).toBe(false);
  await vi.waitFor(() => expect(otherView.button().getAttribute("aria-pressed")).toBe("false"));
  expect(otherView.button().disabled).toBe(false);
});

it("commits and paints a press while earlier press registration never returns", async () => {
  const blocked = deferred(), watch = deferred();
  const begin = vi.spyOn(watchAuthority, "beginTaskWatchMutation").mockReturnValueOnce(blocked.promise);
  session.call.mockImplementation((method) => method === "tasks.watch" ? watch.promise : new Promise(() => {}));
  const mounted = await mount();
  try {
    mounted.button().click();
    await vi.waitFor(() => expect(begin).toHaveBeenCalledTimes(1));
    mounted.button().click();

    await vi.waitFor(async () => {
      expect((await cachedSummary()).task.watched).toBe(true);
      expect((await readTaskRecord(scope.deviceId, scope.projectId, taskId)).task.watched).toBe(true);
      expect((await readTasksRecord(scope.deviceId, scope.projectId)).tasks[0].watched).toBe(true);
      expect(mounted.button().getAttribute("aria-pressed")).toBe("true");
    });
  } finally {
    blocked.resolve(null);
    watch.resolve({ task: full({ watched: true }) });
    await settle();
  }
});

async function expectWatchPaint(button, watched) {
  await vi.waitFor(async () => {
    expect((await cachedSummary()).task.watched).toBe(watched);
    expect((await readTaskRecord(scope.deviceId, scope.projectId, taskId)).task.watched).toBe(watched);
    expect((await readTasksRecord(scope.deviceId, scope.projectId)).tasks[0].watched).toBe(watched);
    expect(button.getAttribute("aria-pressed")).toBe(String(watched));
  });
}

it.each([
  { firstRefused: false, lastRefused: false, result: false },
  { firstRefused: false, lastRefused: true, result: true },
  { firstRefused: true, lastRefused: true, result: false },
])("paints both presses while ordering replies and rollback %#", async ({ firstRefused, lastRefused, result }) => {
  const watch = deferred(), unwatch = deferred();
  let bridgeWatched = false;
  session.call.mockImplementation(async (method) => {
    if (method === "tasks.get") return new Promise(() => {});
    const watching = method === "tasks.watch";
    await (watching ? watch : unwatch).promise;
    bridgeWatched = watching;
    return { task: full({ watched: bridgeWatched }) };
  });
  const mounted = await mount(), button = mounted.button();
  try {
    button.click();
    await vi.waitFor(() => expect(count("tasks.watch")).toBe(1));
    button.click();
    await expectWatchPaint(button, false);
    expect((await cachedSummary()).task.__task_watch_intent).toEqual(expect.any(String));
    expect(count("tasks.unwatch")).toBe(0);

    if (firstRefused) watch.reject(new Error("Watch refused"));
    else watch.resolve();
    await vi.waitFor(() => expect(count("tasks.unwatch")).toBe(1));
    expect(bridgeWatched).toBe(!firstRefused);
    await expectWatchPaint(button, false);

    if (lastRefused) unwatch.reject(new Error("Unwatch refused"));
    else unwatch.resolve();
    await settle();
    expect(bridgeWatched).toBe(result);
    await expectWatchPaint(button, result);
    expect((await cachedSummary()).task).not.toHaveProperty("__task_watch_intent");
  } finally {
    watch.resolve();
    unwatch.resolve();
    await settle();
  }
});

it("accepts the bridge's serialized unwatch reply and watches again", async () => {
  expect(serializedReply().task).not.toHaveProperty("watched");
  session.call.mockImplementation((method) => method === "tasks.get" ? new Promise(() => {})
    : Promise.resolve(serializedReply(method === "tasks.watch" ? { watched: true, watch_started_after: "" } : {})));
  const mounted = await mount(), button = mounted.button();
  for (const watched of [true, false, true]) {
    button.click();
    await settle();
    await expectWatchPaint(button, watched);
    expect((await cachedSummary()).task).not.toHaveProperty("__task_watch_intent");
  }
  expect(count("tasks.watch")).toBe(2);
  expect(count("tasks.unwatch")).toBe(1);
  expect(notifyError).not.toHaveBeenCalled();
});

it.each([
  { method: "tasks.watch", kind: "omitted" },
  { method: "tasks.unwatch", kind: "null", watched: null },
  { method: "tasks.unwatch", kind: "text", watched: "false" },
  { method: "tasks.unwatch", kind: "opposite", watched: true },
])("puts the press back when a $method reply carries a watch that is $kind", async ({ method, ...reply }) => {
  const before = method === "tasks.unwatch";
  if (before) {
    session.call.mockImplementation((name) => name === "tasks.get" ? new Promise(() => {})
      : Promise.resolve(serializedReply({ watched: true, watch_started_after: "" })));
  }
  const mounted = await mount(), button = mounted.button();
  if (before) { button.click(); await settle(); await expectWatchPaint(button, true); }
  session.call.mockImplementation((name) => name === "tasks.get" ? new Promise(() => {})
    : Promise.resolve(serializedReply(Object.hasOwn(reply, "watched") ? { watched: reply.watched } : {})));
  button.click();
  await vi.waitFor(() => expect(count(method)).toBe(1));
  await settle();
  await expectWatchPaint(button, before);
  expect(notifyError).toHaveBeenCalled();
});

it("rolls a later press back to a serialized unwatch that landed before it", async () => {
  const unwatch = deferred(), watch = deferred();
  let watches = 0;
  session.call.mockImplementation((method) => {
    if (method === "tasks.get") return new Promise(() => {});
    if (method === "tasks.unwatch") return unwatch.promise;
    // The page also asks for the models that can listen (#261).
    if (method !== "tasks.watch") return Promise.resolve({});
    return ++watches === 1 ? Promise.resolve(serializedReply({ watched: true, watch_started_after: "" })) : watch.promise;
  });
  const mounted = await mount(), button = mounted.button();
  try {
    button.click();
    await settle();
    button.click();
    await vi.waitFor(() => expect(count("tasks.unwatch")).toBe(1));
    button.click();
    await expectWatchPaint(button, true);
    unwatch.resolve(serializedReply());
    await vi.waitFor(() => expect(count("tasks.watch")).toBe(2));
    await expectWatchPaint(button, true);
    watch.reject(new Error("Watch refused"));
    await settle();
    await expectWatchPaint(button, false);
  } finally {
    unwatch.resolve(serializedReply());
    watch.resolve({});
    await settle();
  }
});

it("paints three presses and sends only the first and last", async () => {
  const first = deferred();
  let watches = 0;
  session.call.mockImplementation(async (method) => {
    if (method === "tasks.get") return new Promise(() => {});
    if (method === "tasks.watch" && ++watches === 1) await first.promise;
    return { task: full({ watched: method === "tasks.watch" }) };
  });
  const mounted = await mount(), button = mounted.button();
  try {
    button.click();
    await vi.waitFor(() => expect(count("tasks.watch")).toBe(1));
    button.click();
    await expectWatchPaint(button, false);
    button.click();
    await expectWatchPaint(button, true);
    expect(count("tasks.unwatch")).toBe(0);
    expect(count("tasks.watch")).toBe(1);

    first.resolve();
    await settle();
    expect(count("tasks.unwatch")).toBe(0);
    expect(count("tasks.watch")).toBe(2);
    await expectWatchPaint(button, true);
  } finally {
    first.resolve();
    await settle();
  }
});

it("sends the next press after a call that never answers reaches its deadline", async () => {
  const watch = deferred(), expiry = vi.fn();
  const original = globalThis.setTimeout;
  vi.spyOn(globalThis, "setTimeout").mockImplementation((run, delay, ...args) => {
    if (delay === DEFAULT_RPC_TIMEOUT_MS + ANSWER_TIMEOUT_MS) expiry.mockImplementationOnce(() => run(...args));
    return original(run, delay, ...args);
  });
  session.call.mockImplementation((method) => {
    if (method === "tasks.get") return new Promise(() => {});
    return method === "tasks.watch" ? watch.promise : Promise.resolve({ task: full() });
  });
  const mounted = await mount(), button = mounted.button();
  try {
    button.click();
    await vi.waitFor(() => expect(count("tasks.watch")).toBe(1));
    button.click();
    await expectWatchPaint(button, false);
    expect(count("tasks.unwatch")).toBe(0);

    expiry();
    await vi.waitFor(() => expect(count("tasks.unwatch")).toBe(1));
    const [, , { signal }] = session.call.mock.calls.find(([method]) => method === "tasks.watch");
    expect(signal.aborted).toBe(true);
    await vi.waitFor(async () => expect((await cachedSummary()).task).not.toHaveProperty("__task_watch_intent"));
    await expectWatchPaint(button, false);
  } finally {
    watch.resolve({ task: full({ watched: true }) });
    await settle();
  }
});

it("keeps a pending watch toggle when a full read acknowledgment carries older watch state", async () => {
  observation.carries = true;
  const watch = deferred(), read = deferred(), onTaskRead = vi.fn();
  session.call.mockImplementation((method) => method === "tasks.get" ? new Promise(() => {})
    : method === "tasks.watch" ? watch.promise : read.promise);
  const mounted = await mount({ onTaskRead });
  await vi.waitFor(() => expect(count("tasks.read_through")).toBe(1));
  mounted.button().click();
  await vi.waitFor(() => expect(count("tasks.watch")).toBe(1));
  expect(mounted.button().getAttribute("aria-pressed")).toBe("true");

  read.resolve({ task: full({ watched: false, read_through: "tc-20" }) });
  await vi.waitFor(() => expect(onTaskRead).toHaveBeenLastCalledWith(expect.objectContaining({ read_through: "tc-20" })));
  expect((await cachedSummary()).task).toMatchObject({ watched: true, read_through: "tc-20" });
  expect((await readTaskRecord(scope.deviceId, scope.projectId, taskId)).task).toMatchObject({ watched: true, read_through: "tc-20" });
  expect(mounted.button().getAttribute("aria-pressed")).toBe("true");
  expect(mounted.button().disabled).toBe(false);

  watch.resolve({ task: full({ watched: true, read_through: "tc-20", watch_started_after: "", unread_count: 0 }) });
  await settle();
  expect((await cachedSummary()).task).toMatchObject({ watched: true, read_through: "tc-20" });
  expect(mounted.button().getAttribute("aria-pressed")).toBe("true");
  expect(mounted.button().disabled).toBe(false);
});

it("keeps a successful press and the newer read fields when its watch reply is older", async () => {
  const watch = deferred(), read = deferred();
  session.call.mockImplementation((method) => method === "tasks.get" ? new Promise(() => {})
    : method === "tasks.watch" ? watch.promise : read.promise);
  const first = await mount(); first.button().click(); await vi.waitFor(() => expect(count("tasks.watch")).toBe(1));
  first.page.dispose(); first.host.remove(); pages = [];
  observation.carries = true; await mount(); await vi.waitFor(() => expect(count("tasks.read_through")).toBe(1));
  read.resolve({ task: full({ watched: true, read_through: "tc-20", watch_started_after: "", unread_count: 0 }) });
  await vi.waitFor(async () => expect((await cachedSummary()).task).toMatchObject({ watched: true, read_through: "tc-20" }));
  watch.resolve({ task: full({ title: "Older watch reply", watched: true, read_through: "tc-10", watch_started_after: "", unread_count: 4 }) });
  await settle();
  expect((await cachedSummary()).task).toMatchObject({ watched: true, title: "Before", read_through: "tc-20" });
  expect((await cachedSummary()).task).not.toHaveProperty("__task_watch_intent");
  expect((await readTaskRecord(scope.deviceId, scope.projectId, taskId)).task).toMatchObject({ watched: true, title: "Before", read_through: "tc-20" });
});

it.each(["session", "context", "account"])("rejects a full acknowledgment after %s authority replacement", async (kind) => {
  const pending = deferred(); session.call.mockImplementation((method) => method === "tasks.get"
    ? new Promise(() => {}) : pending.promise);
  const mounted = await mount(), before = (await cachedSummary()).task;
  mounted.button().click(); await vi.waitFor(() => expect(count("tasks.watch")).toBe(1));
  if (kind === "context") retireDeviceContext(scope.deviceId);
  if (kind === "account") resetDeviceContexts();
  const replacement = replacementSession(); observation.session = replacement; adoptDeviceSession(replacement);
  pending.resolve({ task: full({ watched: true, title: "Obsolete" }) });
  await vi.waitFor(async () => expect((await cachedSummary()).task).toEqual(watchAuthority.retireTaskWatchFacts(before)));
});

it("keeps acknowledged cache effects after the originating page is disposed", async () => {
  const pending = deferred(); session.call.mockImplementation((method) => method === "tasks.get"
    ? Promise.resolve({ task: full(), timeline }) : pending.promise);
  const mounted = await mount(); mounted.button().click(); await vi.waitFor(() => expect(count("tasks.watch")).toBe(1));
  mounted.page.dispose(); pages = [];
  pending.resolve({ task: full({ watched: true, title: "Accepted after leaving" }) });
  await settle(); expect((await cachedSummary()).task).toMatchObject({ watched: true, title: "Accepted after leaving" });
});

it("rejects a full acknowledgment whose transaction waits through a session retarget", async () => {
  const pending = deferred(); session.call.mockImplementation((method) => method === "tasks.get"
    ? new Promise(() => {}) : pending.promise);
  const mounted = await mount(), before = (await cachedSummary()).task;
  mounted.button().click(); await vi.waitFor(() => expect(count("tasks.watch")).toBe(1));
  const original = IDBObjectStore.prototype.get;
  let retargeted = false;
  vi.spyOn(IDBObjectStore.prototype, "get").mockImplementation(function (key) {
    if (!retargeted && String(key).includes("|tracker-summary|")) {
      retargeted = true;
      const replacement = replacementSession(); observation.session = replacement; adoptDeviceSession(replacement);
    }
    return original.call(this, key);
  });
  pending.resolve({ task: full({ watched: true, title: "Rejected in transaction" }) });
  await settle(); expect(retargeted).toBe(true); expect((await cachedSummary()).task).toEqual(watchAuthority.retireTaskWatchFacts(before));
});

it("checks fallback read-floor acceptance inside a delayed cache transaction", async () => {
  observation.carries = true;
  const pending = deferred(); session.call.mockImplementation((method) => method === "tasks.get"
    ? Promise.resolve({ task: full(), timeline }) : pending.promise);
  await mount(); await vi.waitFor(() => expect(count("tasks.read_through")).toBe(1));
  const original = IDBObjectStore.prototype.get;
  let retargeted = false;
  vi.spyOn(IDBObjectStore.prototype, "get").mockImplementation(function (key) {
    if (!retargeted && String(key).includes("|tracker-task|")) {
      retargeted = true;
      const replacement = replacementSession(); observation.session = replacement; adoptDeviceSession(replacement);
    }
    return original.call(this, key);
  });
  pending.resolve({}); await settle();
  expect(retargeted).toBe(true);
  expect((await readTaskRecord(scope.deviceId, scope.projectId, taskId)).task.read_through).toBe("tc-01");
});

it("keeps newer detail body/title/timeline while an older full read acknowledgment advances its floor", async () => {
  observation.carries = true;
  const pending = deferred(), newer = full({ title: "Newer title", body: "Newer body", watched: true,
    updated_at: "2026-10-29T13:00:00Z", watch_started_after: "" });
  await writeTaskRecord(scope.deviceId, scope.projectId, taskId, { task: newer, timeline });
  const read = await nextTaskRead(), query = await beginSummaryQuery(scope, {}, read);
  await landSummaryPage(query, { summary: true, basis: "newer-content", tasks: [normalized({ title: newer.title,
    updated_at: newer.updated_at, watched: true, watch_started_after: "" })] }, { read });
  session.call.mockImplementation((method) => method === "tasks.get" ? Promise.resolve({ task: newer, timeline }) : pending.promise);
  await mount(); await vi.waitFor(() => expect(count("tasks.read_through")).toBe(1));
  pending.resolve({ task: full({ title: "Old title", body: "Old body", watched: true, read_through: "tc-30\0", watch_started_after: "", unread_count: 0 }) });
  await settle();
  const detail = await readTaskRecord(scope.deviceId, scope.projectId, taskId);
  expect(detail.task).toMatchObject({ title: "Newer title", body: "Newer body", read_through: "tc-30\0" });
  expect(detail.timeline).toEqual(timeline);
  expect((await cachedSummary()).task).toMatchObject({ title: "Newer title", read_through: "tc-30\0" });
});

it.each([{ id: "foreign-task" }, { project_id: "foreign-project" }, { number: 13 }])(
  "rejects a full acknowledgment for a different captured task identity %#", async (patch) => {
    // Let the page dispatch its reads, but keep their independent valid
    // publications pending while checking the rejected action's exact effects.
    const pending = deferred(); session.call.mockImplementation((method) => method === "tasks.get"
      ? new Promise(() => {}) : pending.promise);
    const mounted = await mount(), before = (await cachedSummary()).task;
    mounted.button().click(); await vi.waitFor(() => expect(count("tasks.watch")).toBe(1));
    expect(count("tasks.get")).toBeGreaterThan(0);
    pending.resolve({ task: full({ watched: true, ...patch }) });
    await settle(); expect((await cachedSummary()).task).toEqual(watchAuthority.retireTaskWatchFacts(before));
  },
);

it("refuses a malformed partial task acknowledgment instead of treating it as a legacy no-task reply", async () => {
  observation.carries = true;
  const pending = deferred(); session.call.mockImplementation((method) => method === "tasks.get"
    ? new Promise(() => {}) : pending.promise);
  await mount(); await vi.waitFor(() => expect(count("tasks.read_through")).toBe(1));
  const before = await cachedSummary(), detail = await readTaskRecord(scope.deviceId, scope.projectId, taskId);
  pending.resolve({ task: { read_through: "tc-99" } }); await settle();
  expect(await cachedSummary()).toEqual(before);
  expect(await readTaskRecord(scope.deviceId, scope.projectId, taskId)).toEqual(detail);
});

it("does not let an older no-task read acknowledgment raise the floor after a newer full watch action", async () => {
  const read = deferred(), watch = deferred(), longer = [comment({ ...timeline[0], id: "tc-99" })];
  await writeTaskRecord(scope.deviceId, scope.projectId, taskId, { task: full(), timeline: longer });
  session.call.mockImplementation((method) => method === "tasks.get" ? Promise.resolve({ task: full(), timeline: longer })
    : method === "tasks.watch" ? watch.promise : read.promise);
  observation.carries = true;
  const first = await mount(); await vi.waitFor(() => expect(count("tasks.read_through")).toBe(1));
  first.page.dispose(); first.host.remove(); pages = [];
  observation.carries = false;
  const second = await mount(); second.button().click(); await vi.waitFor(() => expect(count("tasks.watch")).toBe(1));
  watch.resolve({ task: full({ watched: true, watch_started_after: "", read_through: "tc-20", unread_count: 0 }) });
  await vi.waitFor(async () => expect((await cachedSummary()).task.read_through).toBe("tc-20"));
  read.resolve({}); await settle();
  expect((await cachedSummary()).task.read_through).toBe("tc-20");
  expect((await readTaskRecord(scope.deviceId, scope.projectId, taskId)).task.read_through).toBe("tc-20");
});

it.each(["dependency", "assignment"])("rejects an older %s owner's full reply after a newer page unwatch", async (owner) => {
  const older = deferred(), unwatch = deferred(), watched = full({ watched: true, watch_started_after: "", unread_count: 0 });
  let serverCanonicalTask = watched;
  await writeTaskRecord(scope.deviceId, scope.projectId, taskId, { task: watched, timeline });
  // Each read captures server state when dispatched. In-flight reads retain
  // their pre-ack snapshot; recovery after the ack sees the committed unwatch.
  session.call.mockImplementation((method) => method === "tasks.get" ? Promise.resolve({ task: structuredClone(serverCanonicalTask), timeline })
    : method === "tasks.unwatch" ? unwatch.promise : older.promise);
  const actions = createTaskWaitingOnActions({ ...scope, taskId, call: context.rpc });
  const request = owner === "dependency" ? actions.add(["blocker"]) : actions.assign({ assignee: { kind: "user" } });
  const method = owner === "dependency" ? "tasks.waiting_on.add" : "tasks.assign";
  await vi.waitFor(() => expect(count(method)).toBe(1));
  const mounted = await mount(); expect(mounted.button().getAttribute("aria-pressed")).toBe("true");
  mounted.button().click(); await vi.waitFor(() => expect(count("tasks.unwatch")).toBe(1));
  serverCanonicalTask = full({ watched: false, read_through: "tc-20" });
  unwatch.resolve({ task: structuredClone(serverCanonicalTask) });
  await vi.waitFor(async () => expect((await cachedSummary()).task.read_through).toBe("tc-20"));
  older.resolve({ task: watched }); await request; await settle();
  expect((await cachedSummary()).task).toMatchObject({ watched: false, read_through: "tc-20" });
  expect((await readTaskRecord(scope.deviceId, scope.projectId, taskId)).task).toMatchObject({ watched: false, read_through: "tc-20" });
});
