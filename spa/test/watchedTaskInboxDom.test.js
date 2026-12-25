// @vitest-environment jsdom
// #125: a watched task's inbox row paints from the cache on a reload, before
// the bridge answers anything, and turning Watch off takes it away at once and
// puts it back if the bridge refuses. Real cache, feed, device registry and
// rail; the session's `call` is the only stand-in. And (#144) a cold reload
// with no session at all still paints the row from what the cache holds, and
// turning Watch off takes a question out of the Dashboard's Needs you as well.
import { taskInboxKey, taskInboxSelector } from "./inboxTaskFixture.js";
import { turnOffWatch } from "./inboxRowMenu.mjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { comment, event, task as wireTask, taskDetail } from "./trackerWireFixture.js";
import { announced } from "./waits.js";

const NOW = Date.parse("2026-09-24T12:00:00Z");
const task = (over = {}) => wireTask({ project_id: "proj-1", created_at: "2026-09-24T00:00:00Z", updated_at: "2026-09-24T01:00:00Z", ...over });

const bodyHtml = readFileSync(resolve("index.html"), "utf8").match(/<body>([\s\S]*)<\/body>/)[1];
const DEVICE = "watch-device";
const PROJECT = "proj-1";
const WAIT = { timeout: 5000, interval: 20 };
const GREETING = {
  api_version: "3.24.0",
  push_events: true,
  capabilities: ["tasks.watching", "tasks.attachments"],
  tasks: { watching: true, attachments: true },
};
const project = { id: PROJECT, project_id: PROJECT, name: "Build", deviceId: DEVICE, projectKey: `${DEVICE}/${PROJECT}` };
const review = task({ id: "task-7", number: 7, title: "Wire 1.22", watched: true, status: "in_review", updated_at: "2026-09-24T01:00:00Z" });

let modules, answers;
const rowFor = (id) => document.querySelector(`#inbox-list ${taskInboxSelector(project.projectKey, id)}`);
const conversationFor = rowFor;
const taskContext = (id) => rowFor(id)?.querySelector(".conversation-context")?.textContent;
const countFor = (id) => rowFor(id)?.querySelector(".conversation-count");
const groupOf = (id) => conversationFor(id)?.closest("[data-inbox-group]")?.dataset.inboxGroup;
const expandGroup = (group) => {
  const heading = document.querySelector(`[data-inbox-group="${group}"] .conversation-heading`);
  if (heading.getAttribute("aria-expanded") !== "true") heading.click();
};

/** The bridge: greets, and answers what a case scripted; anything else never
 *  answers, so what paints came from the cache. */
let greeting = GREETING;
const call = vi.fn((method, params) => {
  if (method === "session.hello") return Promise.resolve(greeting);
  const answer = answers[method];
  return answer ? answer(params) : new Promise(() => {});
});

// Set up a fresh app and cache before each case so the first case does
// not spend its interaction timeout importing every view in the app.
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  vi.resetModules();
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  document.body.innerHTML = bodyHtml;
  localStorage.clear();
  answers = {};
  call.mockClear();
  const { App } = await import("../src/app.js");
  Object.assign(App, { route: { name: "inbox" }, devices: [{ id: DEVICE, name: "Laptop", status: "online" }],
    selectedDeviceId: DEVICE, deviceFilter: null });
  modules = {
    App,
    cache: await import("../src/core/localCache.js"),
    tracker: await import("../src/core/trackerCache.js"),
    taskFeed: await import("../src/core/taskFeed.js"),
    inboxView: await import("../src/core/inboxView.js"),
    deviceContexts: await import("../src/core/deviceContexts.js"),
    connection: await import("../src/connection.js"),
    needsYouRule: await import("../src/core/needsYouRule.js"),
    tasksPane: await import("../src/core/trackerTasksPane.js"),
  };
});

/** A reload: the feed and the task records are already on disk. `greet`
 *  lands a session before the rail mounts; without it no machine answers. */
async function boot({ greet = true, tasks = [review], rule = null, hello = GREETING, timelines = {}, agentRows = [], namesMakers = false, projectEntityId = null, workspaces = [], feedItems = [], view = "projects" } = {}) {
  greeting = hello;
  const address = (kind) => ({ deviceId: DEVICE, entityId: "", kind });
  const listedProject = { ...project, entity_id: projectEntityId };
  await modules.cache.writeCached(address("feed"), { items: feedItems, runs: agentRows, projects: [listedProject], workspaces });
  await modules.cache.writeCached(address("projects"), [listedProject]);
  await modules.cache.writeCached(address("workspaces"), workspaces);
  await modules.cache.writeCached(address("agent-lineage-support"), { namesMakers });
  for (const row of agentRows) await modules.cache.writeCached({ deviceId: DEVICE, entityId: row.run_id, kind: "row" }, row);
  const { captureTaskContentRead } = await import("../src/core/taskContentAuthority.js");
  const listRead = await captureTaskContentRead(modules.tracker.tasksAddress(DEVICE, PROJECT), { revalidate: "full" });
  await modules.tracker.writeTasksRecord(DEVICE, PROJECT, modules.tracker.tasksRecord(tasks, []), { contentRead: listRead });
  for (const one of tasks) {
    const contentRead = await captureTaskContentRead(modules.tracker.taskAddress(DEVICE, PROJECT, one.id), { revalidate: "full" });
    await modules.tracker.writeTaskRecord(DEVICE, PROJECT, one.id, taskDetail(one, timelines[one.id] || []), { contentRead });
  }
  if (rule) await modules.needsYouRule.rememberNeedsYouRule(DEVICE, rule);
  if (greet) {
    const context = modules.deviceContexts.adoptDeviceSession({
      deviceId: DEVICE, call, close: () => {}, peer: () => {}, onCarrier: () => {},
      installAdapter: (selection) => selection.create(call),
    });
    await modules.connection.greetLiveBridge(context);
  }
  modules.inboxView.setInboxView(view);
  modules.inboxView.mountInboxList(() => {});
  await modules.taskFeed.startFeed();
}

afterEach(() => {
  modules.inboxView.unmountInboxList();
  modules.taskFeed.stopFeed();
  modules.deviceContexts.resetDeviceContexts();
  vi.useRealTimers();
});

describe("watched tasks grouped by project", () => {
  const now = Date.parse("2026-09-24T12:00:00Z");
  const date = (hours) => new Date(now - hours * 3600_000).toISOString();
  const unreadTimeline = (one) => [
    comment({ id: "tc-01", task_id: one.id, author: { kind: "agent", agent_id: "a1" }, created_at: date(2.5) }),
    event({ id: "te-02", task_id: one.id, kind: "watched", at: date(2) }),
    ...["tc-03", "tc-04"].map((id) => comment({ id, task_id: one.id,
      author: { kind: "agent", agent_id: "a1" }, created_at: date(1) })),
  ];

  it.each(["list then detail", "detail then list"])("keeps the same unread row after %s (#492)", async (order) => {
    const mine = task({ id: "task-order", watched: true, assignee: { kind: "user" },
      created_at: date(3), updated_at: date(1), read_through: "te-00", watch_started_after: "te-02", unread_count: 2 });
    await boot({ greet: false, tasks: [] });
    const writeList = () => modules.tracker.writeTasksRecord(DEVICE, PROJECT, modules.tracker.tasksRecord([mine], []));
    const writeDetail = () => modules.tracker.writeTaskRecord(DEVICE, PROJECT, mine.id, taskDetail(mine, unreadTimeline(mine)));
    if (order === "list then detail") {
      await writeList();
      await vi.waitFor(() => expect(rowFor(mine.id)?.querySelector(".conversation-count")).toBeTruthy(), WAIT);
      expect(taskContext(mine.id)).toContain("Assigned to you");
      await writeDetail();
    } else {
      await writeDetail();
      expect(rowFor(mine.id)).toBe(null);
      await writeList();
    }
    const { taskUnreadCount } = await import("../src/core/taskUnread.js");
    expect(taskUnreadCount(mine, await modules.tracker.readTaskRecord(DEVICE, PROJECT, mine.id))).toBe(2);
    // The comment reason proves that the detail repaint, rather than only
    // the list's first paint, is the row whose unread dot we are checking.
    await vi.waitFor(() => expect(taskContext(mine.id))
      .toContain("New comment · Assigned to you"), WAIT);
    expect(rowFor(mine.id).querySelector(".conversation-count")).not.toBe(null);
    expect(call).not.toHaveBeenCalled();
  });

  it("moves a watched task by its newest comment before the list refreshes", async () => {
    const older = task({ id: "older", watched: true, updated_at: date(5) });
    const newer = task({ id: "newer", watched: true, updated_at: date(3) });
    const message = (one, id, hours) => comment({ id, task_id: one.id, author: { kind: "agent", agent_id: "a1" }, created_at: date(hours) });
    await boot({ greet: false, tasks: [older, newer], timelines: {
      [older.id]: [message(older, "tc-01", 5)], [newer.id]: [message(newer, "tc-02", 3)],
    } });
    const keys = () => [...document.querySelectorAll('[data-inbox-group^="project:"] .conversation-row')].map((row) => row.dataset.key);
    await vi.waitFor(() => expect(keys()).toEqual([taskInboxKey(project.projectKey, "newer"), taskInboxKey(project.projectKey, "older")]), WAIT);
    const kept = rowFor(older.id);
    await modules.tracker.writeTaskRecord(DEVICE, PROJECT, older.id, taskDetail({ ...older, updated_at: date(0) },
      [message(older, "tc-01", 5), message(older, "tc-03", 0)]));
    await vi.waitFor(() => expect(keys()).toEqual([taskInboxKey(project.projectKey, "older"), taskInboxKey(project.projectKey, "newer")]), WAIT);
    expect(rowFor(older.id)).toBe(kept);
    expect(call).not.toHaveBeenCalled();
  });
});

describe("watched tasks in the grouped Inbox (#1610)", () => {
  const now = Date.parse("2026-09-24T12:00:00Z");
  const date = (hours) => new Date(now - hours * 3600_000).toISOString();
  const unread = task({ id: "task-unread", number: 21, title: "Answer me", watched: true, status: "in_progress",
    assignee: { kind: "user" }, read_through: "te-00", watch_started_after: "te-02", unread_count: 2,
    updated_at: date(1) });
  const unreadTimeline = [
    event({ id: "te-02", task_id: unread.id, kind: "watched", at: date(2) }),
    ...["tc-03", "tc-04"].map((id) => comment({ id, task_id: unread.id,
      author: { kind: "agent", agent_id: "a1" }, created_at: date(1) })),
  ];
  const running = task({ id: "task-working", number: 22, watched: true, status: "in_progress",
    assignee: { kind: "agent", agent_id: "agent-task" } });
  const recentDone = task({ id: "task-done", number: 23, watched: true, status: "done", done_at: date(3), updated_at: date(3) });
  const oldDone = task({ id: "task-done-old", number: 24, watched: true, status: "done", done_at: date(73), updated_at: date(73) });
  const agents = (working) => ({ kind: "branch", project_id: PROJECT, run_id: "run-task",
    agents: [{ id: "agent-task", working }] });

  it("groups watched tasks as Unread, Working, Idle and Done from the cache, with no greeting", async () => {
    await boot({ greet: false, view: "inbox", tasks: [unread, running, review, recentDone, oldDone],
      timelines: { [unread.id]: unreadTimeline }, agentRows: [agents(true)] });
    for (const group of ["working", "idle", "done"]) expandGroup(group);
    await vi.waitFor(() => expect(groupOf(unread.id)).toBe("unread"), WAIT);
    await vi.waitFor(() => expect(conversationFor(unread.id).querySelector(".conversation-count")?.textContent).toBe("2"), WAIT);
    await vi.waitFor(() => expect(groupOf(running.id)).toBe("working"), WAIT);
    expect(groupOf(review.id)).toBe("idle");
    expect(groupOf(recentDone.id)).toBe("done");
    // Done keeps a finished task for 72 hours, then lets it go.
    expect(conversationFor(oldDone.id)).toBe(null);
    expect(conversationFor(running.id).querySelector(".conversation-icon").getAttribute("aria-label")).toBe("Task, Working");
    expect(call).not.toHaveBeenCalled();

    // When the cached agent stops, the same row moves to Idle.
    const kept = conversationFor(running.id);
    await modules.cache.writeCached({ deviceId: DEVICE, entityId: "run-task", kind: "row" }, agents(false));
    await vi.waitFor(() => expect(groupOf(running.id)).toBe("idle"), WAIT);
    expect(conversationFor(running.id).querySelector(".conversation-icon").getAttribute("aria-label")).toBe("Task, Idle");
    expect(kept.isConnected).toBe(false);
    expect(call).not.toHaveBeenCalled();
  });

  it("filters to tasks and says how many unread messages the filter hides", async () => {
    const chat = { kind: "branch", run_id: "run-project", project_id: PROJECT, deviceId: DEVICE, projectKey: project.projectKey,
      anchor: date(2.5), last_activity: date(1), agents: [{ id: "project-agent", watched: true, working: false, unread_count: 1 }] };
    await boot({ greet: false, view: "inbox", tasks: [unread], timelines: { [unread.id]: unreadTimeline },
      projectEntityId: "run-project", agentRows: [chat], feedItems: [chat] });
    const unreadKeys = () => [...document.querySelectorAll('[data-inbox-group="unread"] .conversation-row')].map((row) => row.dataset.key);
    await vi.waitFor(() => expect(unreadKeys()).toHaveLength(2), WAIT);
    const kind = document.querySelector('[data-inbox-filter="kind"]');
    kind.value = "task";
    kind.dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(unreadKeys()).toEqual([taskInboxKey(project.projectKey, unread.id)]), WAIT);
    expect(document.querySelector(".conversation-banner").hidden).toBe(false);
    expect(document.querySelector(".conversation-banner [role=status]").textContent).toBe("1 unread message is not shown");
    expect(call).not.toHaveBeenCalled();
  });
});

describe("watched task status from cached agents", () => {
  const assigned = task({ id: "task-running", watched: true, status: "in_review",
    assignee: { kind: "agent", agent_id: "agent-task" } });
  const agentRow = (agents) => ({ kind: "branch", project_id: PROJECT, run_id: "run-task", agents });
  const working = () => rowFor(assigned.id)?.querySelector(".conversation-icon")?.getAttribute("aria-label");
  const landAgents = (agents) => modules.cache.writeCached({ deviceId: DEVICE, entityId: "run-task", kind: "row" }, agentRow(agents));

  it("paints the assigned agent's running state before a greeting, then changes when cached work stops", async () => {
    await boot({ greet: false, tasks: [assigned], agentRows: [agentRow([{ id: "agent-task", working: true }])] });
    await vi.waitFor(() => expect(working()).toBe("Task, Working"), WAIT);
    expect(call).not.toHaveBeenCalled();
    await landAgents([{ id: "agent-task", working: false }]);
    await vi.waitFor(() => expect(working()).toBe("Task, Idle"), WAIT);
    expect(rowFor(assigned.id)).not.toBe(null);
    expect(call).not.toHaveBeenCalled();
  });

  it("pulses while the assigned agent waits on a harness agent and stops when that child finishes", async () => {
    const parent = { id: "agent-task", working: false,
      surfaces: { subagents: [{ id: "harness-child", state: "running" }] } };
    await boot({ greet: false, tasks: [assigned], agentRows: [agentRow([parent])] });
    await vi.waitFor(() => expect(working()).toBe("Task, Working"), WAIT);
    await landAgents([{ ...parent, surfaces: { subagents: [{ id: "harness-child", state: "idle" }] } }]);
    await vi.waitFor(() => expect(working()).toBe("Task, Idle"), WAIT);
    expect(rowFor(assigned.id)).not.toBe(null);
    expect(call).not.toHaveBeenCalled();
  });

  it("includes the assigned agent's running Build descendants when the cache names makers", async () => {
    const agents = [
      { id: "agent-task", working: false },
      { id: "agent-child", created_by: "agent-task", working: false },
      { id: "agent-grandchild", created_by: "agent-child", working: true },
    ];
    await boot({ greet: false, tasks: [assigned], agentRows: [agentRow(agents)], namesMakers: true });
    await vi.waitFor(() => expect(working()).toBe("Task, Working"), WAIT);
    await modules.cache.writeCached({ deviceId: DEVICE, entityId: "", kind: "agent-lineage-support" }, { namesMakers: false });
    await vi.waitFor(() => expect(working()).toBe("Task, Idle"), WAIT);
    expect(call).not.toHaveBeenCalled();
  });

  it("resolves legacy project-agent tasks from the project's owner roster, including quiet task work", async () => {
    const legacy = { ...assigned, assignee: { kind: "project_agent" } };
    const row = (agents) => ({ ...agentRow(agents), run_id: "run-project" });
    const land = (agents) => modules.cache.writeCached({ deviceId: DEVICE, entityId: "run-project", kind: "row" }, row(agents));
    const activePrimary = [{ id: "agent-task", working: false, surfaces: { subagents: [{ state: "running" }] } }];
    await boot({ greet: false, tasks: [legacy], projectEntityId: "run-project", agentRows: [row(activePrimary)] });
    await vi.waitFor(() => expect(working()).toBe("Task, Working"), WAIT);

    // An idle project holder does not borrow unrelated secondary work.
    await land([{ id: "agent-primary", working: false }, ...activePrimary]);
    await vi.waitFor(() => expect(working()).toBe("Task, Idle"), WAIT);
    // The holder rule prefers the project's own working agent when one is known.
    await land([{ id: "agent-primary", working: false }, { id: "agent-task", working: true }]);
    await vi.waitFor(() => expect(working()).toBe("Task, Working"), WAIT);

    expect(call).not.toHaveBeenCalled();
  });
});

const unwatch = async () => {
  turnOffWatch(rowFor(review.id));
};

describe("a watched task's inbox row", () => {
  beforeEach(() => boot());

  it("paints from the cache on a reload, in both groupings, and opens the task's discussion beside the page", async () => {
    const chat = { setHeader: vi.fn(), visibilityChanged: vi.fn(), feedMoved: vi.fn(), focusComposer: vi.fn(), dispose: vi.fn() };
    const mountTaskChat = vi.fn(() => chat);
    const { initConversationHost } = await import("../src/core/conversationHost.js");
    const leaveHost = initConversationHost({ mountTaskChat });
    try {
      await vi.waitFor(() => expect(taskContext(review.id)).toContain("In review"), WAIT);
      expect(call.mock.calls.some(([method]) => method === "tasks.list" || method === "tasks.get")).toBe(false);
      expect(groupOf(review.id)).toBe(`project:${project.projectKey}`);
      modules.inboxView.setInboxView("inbox");
      expandGroup("idle");
      await vi.waitFor(() => expect(conversationFor(review.id)).not.toBe(null), WAIT);
      expect(groupOf(review.id)).toBe("idle");
      expect(conversationFor(review.id).querySelector(".conversation-context").textContent).toBe("Build · #7 · In review");
      conversationFor(review.id).querySelector("button").click();
      // The discussion opens in the conversation pane (#1661); the page stays.
      expect(mountTaskChat).toHaveBeenCalledWith(document.querySelector("#task-chat"),
        expect.objectContaining({ deviceId: DEVICE, projectId: PROJECT, taskId: review.id, hosted: true }));
      expect(modules.App.route).toEqual({ name: "inbox" });
      expect(document.querySelector("#conversation-host").dataset.conversation).toBe("task");
      await vi.waitFor(() => expect(conversationFor(review.id).querySelector("button").getAttribute("aria-current")).toBe("page"), WAIT);
    } finally {
      leaveHost();
    }
  });

  it("leaves the grouped Inbox while turning Watch off is in flight, and comes back if the bridge refuses", async () => {
    let refuse;
    answers["tasks.unwatch"] = () => new Promise((_, reject) => { refuse = reject; });
    await vi.waitFor(() => expect(rowFor(review.id)).not.toBe(null), WAIT);
    await unwatch();
    await vi.waitFor(() => expect(rowFor(review.id)).toBe(null), WAIT);
    modules.inboxView.setInboxView("inbox");
    expandGroup("idle");
    await vi.waitFor(() => expect(document.querySelector('[data-inbox-group="idle"] .conversation-group-count')?.textContent).toBe("0"), WAIT);
    expect(conversationFor(review.id)).toBe(null);
    await vi.waitFor(() => expect(refuse).toBeTypeOf("function"), WAIT);
    refuse(new Error("Build cannot stop watching that task."));
    await vi.waitFor(() => expect(conversationFor(review.id)).not.toBe(null), WAIT);
    expect(groupOf(review.id)).toBe("idle");
  });

  it("goes the moment Watch is turned off, and the cached list says so", async () => {
    answers["tasks.unwatch"] = async () => ({ task: { ...review, watched: false } });
    await vi.waitFor(() => expect(rowFor(review.id)).not.toBe(null), WAIT);
    await unwatch();
    await vi.waitFor(() => expect(rowFor(review.id)).toBe(null), WAIT);
    // #286: the row goes on the cache write, and the unwatch is sent only after
    // that write settles, so the call can come a few IndexedDB turns later.
    await vi.waitFor(() => expect(call).toHaveBeenCalledWith("tasks.unwatch", { task_id: review.id }), WAIT);
    const held = await modules.tracker.readTasksRecord(DEVICE, PROJECT);
    expect(held.tasks[0].watched).toBe(false);
  });

  it("stays gone when a list asked before the unwatch landed arrives after the click", async () => {
    let answer;
    answers["tasks.unwatch"] = () => new Promise((resolve) => { answer = resolve; });
    // A second watched task in review is how each list is seen to have been
    // painted: its row, and its title, come from that list and nothing else.
    const other = task({ id: "task-8", number: 8, title: "Marker", watched: true, status: "in_review",
      updated_at: "2026-09-24T01:01:00Z" });
    // What the sync layer writes when an `tasks.list` answer lands
    // (core/cacheSync.js readTasks): the whole list, over whatever was held.
    const land = (tasks) => modules.tracker.writeTasksRecord(DEVICE, PROJECT, modules.tracker.tasksRecord(tasks, []));
    const titleOf = (id) => rowFor(id)?.querySelector(".conversation-name")?.textContent;
    await vi.waitFor(() => expect(rowFor(review.id)).not.toBe(null), WAIT);
    await unwatch();
    await vi.waitFor(() => expect(rowFor(review.id)).toBe(null), WAIT);

    // While the unwatch is in flight: a list from before it, still watched.
    await land([review, other]);
    await vi.waitFor(() => expect(titleOf(other.id)).toBe("Marker"), WAIT);
    expect(rowFor(review.id)).toBe(null);

    // Answered at 01:05; a list the sync layer asked for before that lands.
    await vi.waitFor(() => expect(answer).toBeTypeOf("function"), WAIT);
    answer({ task: { ...review, watched: false, updated_at: "2026-09-24T01:05:00Z" } });
    await land([{ ...review, updated_at: "2026-09-24T01:04:00Z" }, { ...other, title: "Marker again" }]);
    await vi.waitFor(() => expect(titleOf(other.id)).toBe("Marker again"), WAIT);
    expect(rowFor(review.id)).toBe(null);

    // Watched again after the unwatch, on the task page: the row is back.
    await land([{ ...review, updated_at: "2026-09-24T01:10:00Z" }, other]);
    await vi.waitFor(() => expect(rowFor(review.id)).not.toBe(null), WAIT);
  });

  it("comes back if the bridge refuses the unwatch", async () => {
    let refuse;
    answers["tasks.unwatch"] = () => new Promise((_, reject) => { refuse = reject; });
    await vi.waitFor(() => expect(rowFor(review.id)).not.toBe(null), WAIT);
    await unwatch();
    await vi.waitFor(() => expect(rowFor(review.id)).toBe(null), WAIT);
    await vi.waitFor(() => expect(refuse).toBeTypeOf("function"), WAIT);
    refuse(new Error("Build cannot stop watching that task."));
    await vi.waitFor(() => expect(rowFor(review.id)).not.toBe(null), WAIT);
    const held = await modules.tracker.readTasksRecord(DEVICE, PROJECT);
    expect(held.tasks[0].watched).toBe(true);
  });
});

describe("a watched task's inbox row before any machine answers (#144)", () => {
  const mine = task({ id: "task-9", number: 9, title: "Pick the fix", watched: true, status: "in_progress",
    assignee: { kind: "user" }, updated_at: "2026-09-24T01:00:00Z" });

  beforeEach(() => boot({ greet: false, tasks: [review, mine], rule: { tasks: { commentUserNotifies: true } } }));

  it("paints what the cache says needs the user, by the cached rule, with no greeting", async () => {
    await vi.waitFor(() => expect(taskContext(mine.id)).toContain("Assigned to you"), WAIT);
    // In review between agents remains watched, with no reason by the cached rule.
    expect(countFor(review.id)).toBeNull();
    expect(call).not.toHaveBeenCalled();
    expect(modules.deviceContexts.contextFor(DEVICE)).toBe(null);
  });
});

describe("a mentioned creation on a cold reload", () => {
  const asked = task({ id: "task-created-ask", number: 11, title: "Choose the route", watched: true,
    status: "backlog", updated_at: "2026-09-24T01:00:00Z" });
  const created = { type: "event", id: "te-01K5Z3", task_id: asked.id, kind: "created",
    actor: { kind: "agent", agent_id: "agent-astra" }, mentions_user: true,
    payload: { title: asked.title }, at: "2026-09-24T01:00:00Z" };
  let pane;

  beforeEach(() => boot({ greet: false, tasks: [asked], timelines: { [asked.id]: [created] },
    rule: { tasks: { commentUserNotifies: true } } }));
  afterEach(() => pane?.dispose());

  it("paints Needs you and Inbox from cache, then keeps a quiet row after reading creation", async () => {
    const host = document.body.appendChild(document.createElement("div"));
    pane = modules.tasksPane.mountTasksPane(host, {
      projectId: PROJECT, projectName: "Build", deviceId: DEVICE, projectKey: project.projectKey,
      callRpc: call, catalog: () => ({ providers: [] }), refreshCatalog: async () => ({ providers: [] }),
      feed: () => ({ workspaces: [], items: [], projects: [] }), defaultView: "dashboard", navigate: () => {},
    });
    const needsYou = () => [...host.querySelectorAll('[data-dashboard-section="needsYou"] .task-dashboard-row')]
      .map((row) => row.dataset.task);
    await vi.waitFor(() => expect(taskContext(asked.id)).toContain("Mentioned you"), WAIT);
    await vi.waitFor(() => expect(needsYou()).toEqual([asked.id]), WAIT);
    expect(modules.deviceContexts.contextFor(DEVICE)).toBe(null);

    const read = { ...asked, read_through: created.id, updated_at: "2026-09-24T01:01:00Z" };
    await modules.tracker.writeTasksRecord(DEVICE, PROJECT, modules.tracker.tasksRecord([read], []));
    await modules.tracker.writeTaskRecord(DEVICE, PROJECT, read.id, taskDetail(read, [created]));
    await vi.waitFor(() => expect(countFor(asked.id)).toBeNull(), WAIT);
    await vi.waitFor(() => expect(needsYou()).toEqual([]), WAIT);
    expect(modules.deviceContexts.contextFor(DEVICE)).toBe(null);
  });
});

describe("Turning Watch off on a task an agent asked the user about (#144)", () => {
  // Agent work, so only the unread question put it in Needs you, and the
  // board's feed row for it is from before the question: it counts nothing.
  const asked = task({ id: "task-10", number: 10, title: "Which fix", watched: true, status: "in_progress",
    assignee: { kind: "agent", agent_id: "agent-astra" }, read_through: "te-01K5Z1",
    updated_at: "2026-09-24T01:00:00Z" });
  const question = comment({ id: "tc-01K5Z3", task_id: asked.id, author: { kind: "agent", agent_id: "agent-astra" },
    body: "Which of the two fixes do you want?", notifies_user: true });
  const staleRow = { kind: "tracker_task", projectKey: project.projectKey, task_id: asked.id, unread: 0 };
  let pane;

  beforeEach(() => boot({
    tasks: [asked],
    timelines: { [asked.id]: [question] },
    hello: { api_version: "3.24.0", push_events: true, capabilities: ["tasks.watching", "tasks.commentUserNotifies"] },
  }));
  afterEach(() => pane?.dispose());

  /** The Dashboard for this project, mounted beside the inbox, and the
   *  tasks in its Needs you. */
  const mountDashboard = () => {
    const host = document.body.appendChild(document.createElement("div"));
    pane = modules.tasksPane.mountTasksPane(host, {
      projectId: PROJECT, projectName: "Build", deviceId: DEVICE, projectKey: project.projectKey,
      callRpc: call, catalog: () => ({ providers: [] }), refreshCatalog: async () => ({ providers: [] }),
      feed: () => ({ workspaces: [], items: [staleRow], projects: [] }), defaultView: "dashboard", navigate: () => {},
    });
    return () => [...host.querySelectorAll('[data-dashboard-section="needsYou"] .task-dashboard-row')]
      .map((row) => row.dataset.task);
  };
  const pressStopWatching = async () => {
    await vi.waitFor(() => expect(rowFor(asked.id)?.querySelector("[data-row-action=\"unwatch\"]")).toBeTruthy(), WAIT);
    turnOffWatch(rowFor(asked.id));
  };
  const heldList = async () => (await modules.cache.readCached(modules.tracker.tasksAddress(DEVICE, PROJECT))).value;
  const watchList = (heard) => modules.cache.subscribeCache(modules.tracker.tasksAddress(DEVICE, PROJECT), heard);

  it("leaves the Dashboard when it leaves the inbox, whatever the board's row still says", async () => {
    await vi.waitFor(async () => expect(await modules.needsYouRule.readNeedsYouRule(DEVICE)).toBe(true), WAIT);
    const needsYou = mountDashboard();
    await vi.waitFor(() => expect(rowFor(asked.id)).not.toBe(null), WAIT);
    await vi.waitFor(() => expect(needsYou()).toEqual([asked.id]), WAIT);

    answers["tasks.unwatch"] = async () => ({ task: { ...asked, watched: false } });
    await pressStopWatching();
    await vi.waitFor(() => expect(rowFor(asked.id)).toBe(null), WAIT);
    await announced(watchList, async () => (await heldList()).tasks[0].watched === false);
    expect((await modules.tracker.readTasksRecord(DEVICE, PROJECT)).tasks[0].watched).toBe(false);
    await vi.waitFor(() => expect(needsYou()).toEqual([]), WAIT);
  });

  // #129: Turning Watch off is a list written here, so it is newer than every read
  // asked before it — including the Dashboard's own answer, asked after the
  // whole list was, which the tab would otherwise keep over it.
  describe("with the Dashboard's own answer newer than the whole list", () => {
    beforeEach(async () => {
      const { nextTaskRead } = await import("../src/core/taskReadOrder.js");
      const { DEFAULT_FILTERS, taskListParams } = await import("../src/core/trackerFilters.js");
      const dashboardParams = taskListParams(PROJECT, { ...DEFAULT_FILTERS, state: "" });
      await modules.tracker.writeTasksRecord(DEVICE, PROJECT, modules.tracker.tasksRecord([asked], [], await nextTaskRead()));
      await modules.tracker.writeTasksQueryRecord(DEVICE, PROJECT, dashboardParams,
        modules.tracker.tasksRecord([asked], [], await nextTaskRead()));
      await vi.waitFor(async () => expect(await modules.needsYouRule.readNeedsYouRule(DEVICE)).toBe(true), WAIT);
    });

    it("leaves the Dashboard's Needs you when Watch is turned off", async () => {
      const needsYou = mountDashboard();
      await vi.waitFor(() => expect(needsYou()).toEqual([asked.id]), WAIT);

      answers["tasks.unwatch"] = async () => ({ task: { ...asked, watched: false } });
      await pressStopWatching();
      await vi.waitFor(() => expect(rowFor(asked.id)).toBe(null), WAIT);
      await announced(watchList, async () => (await heldList()).tasks[0].watched === false);
      expect((await heldList()).tasks[0].watched).toBe(false);
      await vi.waitFor(() => expect(needsYou()).toEqual([]), WAIT);
    });

    it("comes back to the Dashboard's Needs you when the bridge refuses, numbered after the unwatch", async () => {
      const needsYou = mountDashboard();
      await vi.waitFor(() => expect(needsYou()).toEqual([asked.id]), WAIT);

      let refuse;
      answers["tasks.unwatch"] = () => new Promise((_, reject) => { refuse = reject; });
      await pressStopWatching();
      await vi.waitFor(() => expect(needsYou()).toEqual([]), WAIT);
      // A pane can paint its optimistic query before the whole-list write lands.
      await announced(watchList, async () => (await heldList()).tasks[0].watched === false);
      const unwatchedAs = (await heldList()).read_order;

      await vi.waitFor(() => expect(refuse).toBeTypeOf("function"), WAIT);
      refuse(new Error("Build cannot stop watching that task."));
      await vi.waitFor(() => expect(rowFor(asked.id)).not.toBe(null), WAIT);
      // Clearing the inbox hold precedes the asynchronous rollback cache write.
      await announced(watchList, async () => {
        const restored = await heldList();
        return restored.tasks[0].watched && restored.read_order > unwatchedAs;
      });
      const restored = await heldList();
      expect(restored.tasks[0].watched).toBe(true);
      expect(restored.read_order).toBeGreaterThan(unwatchedAs);
      await vi.waitFor(() => expect(needsYou()).toEqual([asked.id]), WAIT);
    });
  });
});
