// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prepareStatusGroups } from "../src/core/inboxFolds.js";
import { wipeUiRecords } from "../src/core/localUiStore.js";
import { createConversationInbox } from "../src/core/conversationInbox.js";
import { liveFeedSnapshot } from "../src/core/feedMerge.js";
import { syncDiagnostics } from "../src/core/syncDiagnostics.js";
import { chooseKind, chosenLabel, offered, toggleFilter } from "./fixtures/inboxFilterControls.js";

const NOW = Date.parse("2026-12-14T12:00:00Z");
const agent = (id, fields = {}) => ({ id, watched: true, unread_count: 0, last_message_at: "2026-12-14T11:52:00Z", ...fields });

function feedOf(device, agents) {
  return liveFeedSnapshot({
    items: [{ kind: "branch", project_id: "project-1", run_id: `${device}-run`, agents }],
    runs: [{ project_id: "project-1", run_id: `${device}-project-run`, agents: [] }],
  }, { projects: [{ id: "project-1", name: device === "laptop" ? "Build" : "Surf", entity_id: `${device}-project-run` }] }, {
    workspaces: [{ id: "workspace-1", name: "main", project_id: "project-1", entity_id: `${device}-run`, status: "ready" }],
  }, device);
}

function twoDevices() {
  const laptop = feedOf("laptop", [agent("worker", { name: "Rail fix", unread_count: 2 }), agent("quiet", { name: "Quiet" })]);
  const server = feedOf("server", [agent("surfer", { name: "Wave", unread_count: 1 })]);
  return Object.fromEntries(Object.keys(laptop).map((key) => [key, Array.isArray(laptop[key]) ? [...laptop[key], ...(server[key] || [])] : laptop[key]]));
}

const devices = [{ id: "laptop", name: "Laptop" }, { id: "server", name: "Server" }];
let list, calls, readPass, inbox, extra;
const names = (scope = "#inbox-list") => [...document.querySelectorAll(`${scope} .conversation-name`)].map((e) => e.textContent);
const update = (more = {}) => inbox.update({ list, visible: true, feed: twoDevices(), devices, route: { name: "home" }, now: NOW, ...extra, ...more });
function mount(options = {}) {
  inbox = createConversationInbox({ redraw: () => { calls.redraw(); update(); }, open: calls.open, create: calls.create,
    renderTask: (_, render) => render(), readPass, ...options });
}

beforeEach(async () => {
  await wipeUiRecords();
  await prepareStatusGroups();
  document.body.innerHTML = '<div id="inbox-rail"><div id="inbox-header"></div><div id="inbox-list"></div></div>';
  list = document.querySelector("#inbox-list");
  calls = { redraw: vi.fn(), open: vi.fn(), create: vi.fn() };
  extra = {};
  readPass = { prepare: vi.fn(), run: vi.fn(), isRunning: vi.fn(() => false) };
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

it("times rendered aggregate counts without forwarding conversation content", () => {
  const record = vi.spyOn(syncDiagnostics, "inbox");
  try {
    mount();
    update({ visible: false });
    expect(record).not.toHaveBeenCalled();
    update();
    expect(record.mock.calls).toEqual([[3, { asks: 0, updates: 0 }]]);
  } finally { record.mockRestore(); }
});

it("lists every device's conversations under one header and opens the row that was pressed", () => {
  mount();
  update();
  expect(names("#group-unread").sort()).toEqual(["Rail fix", "Wave"]);
  expect(document.querySelector("#inbox-header .inbox-title").textContent.trim()).toBe("Inbox");
  expect(document.querySelector("#group-unread .conversation-context").textContent).toMatch(/^(Build Laptop|Surf Server) · main$/);
  document.querySelector("#group-unread .conversation-row button").click();
  expect(calls.open).toHaveBeenCalledWith(expect.objectContaining({ kind: "chat", route: expect.any(Object), deviceId: expect.any(String) }));
});

const headingFor = (group) => list.querySelector(`[data-inbox-group="${group}"] .conversation-heading`);

it("keeps all groups folded on the next mount", async () => {
  mount();
  update();
  headingFor("unread").click();
  inbox.dispose();
  await prepareStatusGroups();
  mount();
  update();
  expect(list.querySelector(".conversation-heading[aria-expanded=true]")).toBeNull();
});

it("moves an active row into Unread without opening the group", () => {
  mount();
  update();
  headingFor("unread").click();
  headingFor("idle").click();
  const activeKey = list.querySelector("#group-idle .conversation-row").dataset.key;
  const feed = twoDevices();
  update({ feed, activeKey });
  feed.items[0].agents[1].unread_count = 1;
  update({ feed, activeKey });
  expect(headingFor("unread").getAttribute("aria-label")).toBe("Unread, 3 conversations, 4 unread");
  expect(headingFor("unread").getAttribute("aria-expanded")).toBe("false");
});

it("combines the device, project and type filters, counts them, and resets them together", () => {
  mount();
  update();
  const badge = document.querySelector(".inbox-filter-count");
  const count = () => document.querySelector("[data-inbox-filter-count]").textContent;
  expect(count()).toBe("3 conversations");
  toggleFilter("device", "server");
  expect(names("#group-unread")).toEqual(["Wave"]);
  expect(badge.textContent).toBe("1");
  expect(count()).toBe("1 conversation");
  expect(document.querySelector(".conversation-banner [role=status]").textContent).toBe("2 unread messages are not shown");
  chooseKind("task");
  expect(names("#group-unread")).toEqual([]);
  expect(badge.textContent).toBe("2");
  expect(count()).toBe("0 conversations");
  document.querySelector("[data-inbox-filter-reset]").click();
  expect(names("#group-unread").sort()).toEqual(["Rail fix", "Wave"]);
  expect(chosenLabel("device")).toBe("All Devices");
  expect(badge.hidden).toBe(true);
});

it("shows the conversations of every chosen device and project, and counts each filter once", () => {
  mount();
  update();
  const badge = document.querySelector(".inbox-filter-count");
  toggleFilter("device", "laptop");
  toggleFilter("device", "server");
  expect(names("#group-unread").sort()).toEqual(["Rail fix", "Wave"]);
  expect(chosenLabel("device")).toBe("Laptop & 1 more");
  expect(badge.textContent).toBe("1");
  toggleFilter("project", "server/project-1");
  toggleFilter("project", "laptop/project-1");
  expect(names("#group-unread").sort()).toEqual(["Rail fix", "Wave"]);
  expect(chosenLabel("project")).toBe("Surf · Server & 1 more");
  expect(badge.textContent).toBe("2");
  toggleFilter("project", "server/project-1");
  expect(names("#group-unread")).toEqual(["Rail fix"]);
});

it("drops only the project filters that the chosen devices do not offer", () => {
  mount();
  update();
  toggleFilter("project", "laptop/project-1");
  toggleFilter("project", "server/project-1");
  toggleFilter("device", "server");
  expect(chosenLabel("project")).toBe("Surf · Server");
  expect(offered("project")).toEqual(["Surf Server"]);
  expect(names("#group-unread")).toEqual(["Wave"]);
});

it("shows collapsed unread activity for matching conversations on each device", () => {
  mount();
  const feed = twoDevices();
  feed.projects[1] = { ...feed.projects[1], name: feed.projects[0].name };
  feed.tasks = [{ taskId: "quiet-task", title: "Quiet task", deviceId: "laptop",
    projectId: "project-1", projectKey: "laptop/project-1", unreadCount: 0 }];
  extra = { feed, face: "projects", folds: new Map([["laptop/project-1", true], ["server/project-1", true]]) };
  update();
  const heading = (device) => list.querySelector(`[data-inbox-group="project:${device}/project-1"] .conversation-heading`);
  const unread = (device) => heading(device)?.getAttribute("aria-label").includes(" unread");
  expect(unread("laptop")).toBe(true);
  expect(unread("server")).toBe(true);
  const server = feed.items.find(row => row.deviceId === "server");
  server.agents[0].ended_at = new Date(NOW).toISOString();
  update();
  expect(unread("laptop")).toBe(true);
  expect(unread("server")).toBe(false);
  toggleFilter("device", "laptop");
  expect(heading("server")).toBeNull();
  toggleFilter("project", "laptop/project-1");
  expect(unread("laptop")).toBe(true);
  chooseKind("task");
  expect(unread("laptop")).toBe(false);
  expect(heading("laptop").getAttribute("aria-label")).toMatch(/, 1 conversation$/);
  chooseKind("");
  expect(unread("laptop")).toBe(true);
  update({ face: "inbox" });
  expect(list.querySelector('[data-inbox-group="unread"] .conversation-heading').getAttribute("aria-label"))
    .toBe("Unread, 1 conversation");
});

it("lets a shell own the device filter", () => {
  const onDeviceFilter = vi.fn((ids) => { extra = { deviceFilter: ids }; });
  mount({ onDeviceFilter });
  update({ deviceFilter: ["laptop"] });
  expect(names("#group-unread")).toEqual(["Rail fix"]);
  expect(chosenLabel("device")).toBe("Laptop");
  extra = { deviceFilter: ["laptop"] };
  toggleFilter("device", "server");
  expect(onDeviceFilter).toHaveBeenLastCalledWith(["laptop", "server"]);
  expect(names("#group-unread").sort()).toEqual(["Rail fix", "Wave"]);
  toggleFilter("device", "laptop");
  expect(names("#group-unread")).toEqual(["Wave"]);
  update({ deviceFilter: [] });
  expect(names("#group-unread").sort()).toEqual(["Rail fix", "Wave"]);
});

it("marks the shell's selection, and nothing when the shell says nothing is selected", () => {
  mount();
  update();
  const key = document.querySelector("#group-unread .conversation-row").dataset.key;
  const current = () => document.querySelector("#inbox-list [aria-current]")?.dataset.conversationKey;
  update({ activeKey: key });
  expect(current()).toBe(key);
  update({ activeKey: null, route: { name: "workspace", deviceId: "laptop", projectId: "project-1", workspaceId: "workspace-1", agent: "worker" } });
  expect(current()).toBeUndefined();
});

it("uses the latest navigation and read identity when a row keeps its appearance", () => {
  readPass.run.mockResolvedValue(null);
  mount();
  const currentFeed = (name, generation, workspaceId) => {
    const feed = feedOf("laptop", [agent("worker", { name, unread_count: 2, thread_generation_revision: generation })]);
    return { ...feed, workspaces: [{ ...feed.workspaces[0], id: workspaceId }] };
  };
  update({ feed: currentFeed("Rail fix", 1, "first") });
  const button = document.querySelector("#group-unread .conversation-row button");
  update({ feed: currentFeed("Updated rail fix", 2, "second") });
  expect(button.querySelector(".conversation-name").textContent).toBe("Updated rail fix");
  update({ feed: currentFeed("Updated rail fix", 3, "latest") });
  expect(document.querySelector("#group-unread .conversation-row button")).toBe(button);
  const latest = expect.objectContaining({ deviceId: "laptop", threadGeneration: 3,
    route: expect.objectContaining({ workspaceId: "latest" }) });
  button.click();
  expect(calls.open).toHaveBeenCalledWith(latest);
  document.querySelector("[data-inbox-mark-read]").click();
  expect(readPass.run).toHaveBeenCalledWith([latest]);
});

it("marks only the unread conversations the filters show, frozen at the click", async () => {
  let finish;
  readPass.run.mockImplementation(() => {
    readPass.isRunning.mockReturnValue(true);
    return new Promise((resolve) => { finish = resolve; });
  });
  mount();
  update();
  toggleFilter("device", "server");
  expect(readPass.prepare).toHaveBeenLastCalledWith([expect.objectContaining({ name: "Wave" })]);
  const button = document.querySelector("[data-inbox-mark-read]");
  button.click();
  expect(readPass.run).toHaveBeenCalledOnce();
  expect(readPass.run.mock.calls[0][0].map((row) => row.name)).toEqual(["Wave"]);
  expect(button.getAttribute("aria-disabled")).toBe("true");
  readPass.isRunning.mockReturnValue(false);
  finish({ marked: 1, failed: 0, unproven: 0 });
  await vi.waitFor(() => expect(document.querySelector(".conversation-notice").textContent).toBe("Marked 1 conversation read"));
  expect(button.getAttribute("aria-disabled")).toBe("false");
  update({ now: NOW + 60_000 });
  expect(document.querySelector(".conversation-notice").hidden).toBe(true);
});

it("drops a late retry notice when filters change and uses the current rows on the next click", async () => {
  const pending = Promise.withResolvers();
  readPass.run.mockReturnValueOnce(pending.promise).mockResolvedValue({ marked: 1, failed: 0, unproven: 0 });
  mount();
  update();
  toggleFilter("device", "server");
  const button = document.querySelector("[data-inbox-mark-read]");
  button.click();
  toggleFilter("device", "server");
  toggleFilter("device", "laptop");
  pending.resolve({ marked: 0, failed: 0, unproven: 1 });
  await pending.promise;
  expect(document.querySelector(".conversation-notice").hidden).toBe(true);
  button.click();
  expect(readPass.run.mock.calls.map(([rows]) => rows.map(row => row.name))).toEqual([["Wave"], ["Rail fix"]]);
});

it("keeps saying what stayed unread until the reader acts", async () => {
  readPass.run.mockResolvedValue({ marked: 0, failed: 0, unproven: 2 });
  mount();
  update();
  document.querySelector("[data-inbox-mark-read]").click();
  const notice = document.querySelector(".conversation-notice");
  await vi.waitFor(() => expect(notice.textContent).toBe("2 conversations could not be confirmed and stay unread. Try again."));
  update({ now: NOW + 3_600_000 });
  expect(notice.hidden).toBe(false);
  chooseKind("chat");
  expect(notice.hidden).toBe(true);
});

it("shows no last-activity time on any row and schedules no clock redraw (#201)", () => {
  mount();
  expect(update()).toBeNull();
  expect(list.querySelectorAll(".conversation-row")).not.toHaveLength(0);
  expect(list.querySelector(".conversation-row time")).toBeNull();
  update({ face: "projects", folds: new Map() });
  expect(list.querySelector(".conversation-row time")).toBeNull();
  expect(update({ visible: false })).toBeNull();
});

describe("tasks grouped by project (#201)", () => {
  const taskRow = (taskId, fields = {}) => ({ taskId, title: taskId, number: 7, deviceId: "laptop", projectId: "project-1",
    projectKey: "laptop/project-1", unreadCount: 0, statusLabel: "In progress", facts: "Assigned", lastMessageMs: NOW - 1000, ...fields });
  const feedWith = (tasks) => ({ ...twoDevices(), tasks });
  const projectRows = () => names('[data-inbox-group="project:laptop/project-1"]');
  const key = (taskId) => `task:${JSON.stringify(["laptop/project-1", taskId])}`;
  const tasks = () => [taskRow("Open task"), taskRow("Done task", { done: true, doneAtMs: NOW - 1000, statusLabel: "Done" }),
    taskRow("Closed task", { closed: true, closedAtMs: NOW - 1000, statusLabel: "Closed" })];

  it("remembers open Done and Closed when empty, hidden and restored", async () => {
    mount();
    extra = { feed: feedWith(tasks()) };
    update();
    headingFor("done").click();
    headingFor("closed").click();
    update({ feed: feedWith([]) });
    expect(list.querySelector("[data-inbox-group=closed]").hidden).toBe(true);
    inbox.dispose();
    await prepareStatusGroups();
    mount();
    update();
    expect(names("#group-closed")).toEqual(["Closed task"]);
    expect(names("#group-done")).toEqual(["Done task"]);
  });

  it("lists only active watched tasks beside every agent row, and keeps Done in the status grouping", () => {
    mount();
    update({ feed: feedWith(tasks()), face: "projects", folds: new Map(), activeKey: key("Done task") });
    expect(projectRows()).toEqual(["Rail fix", "Open task", "Quiet"].sort((a, b) => projectRows().indexOf(a) - projectRows().indexOf(b)));
    expect(projectRows()).toHaveLength(3);
    extra = { feed: feedWith(tasks()), face: "inbox", activeKey: key("Done task") };
    update();
    for (const group of ["idle", "done", "closed"]) list.querySelector(`[data-inbox-group="${group}"] .conversation-heading`).click();
    const shownTasks = [...list.querySelectorAll('[data-kind="task"] .conversation-name')].map(e => e.textContent).sort();
    expect(shownTasks).toEqual(["Closed task", "Done task", "Open task"]);
  });

  it("says the task's column and follows a move from In progress to In review", () => {
    mount();
    const context = () => list.querySelector('[data-kind="task"] .conversation-context').textContent;
    update({ feed: feedWith([taskRow("Open task")]), face: "projects", folds: new Map() });
    expect(context()).toBe("#7 · In progress · Assigned");
    update({ feed: feedWith([taskRow("Open task", { statusLabel: "In review" })]), face: "projects", folds: new Map() });
    expect(context()).toBe("#7 · In review · Assigned");
  });

  it("drops a selected task the moment it is unwatched or finishes", () => {
    mount();
    const selected = { face: "projects", folds: new Map(), activeKey: key("Open task") };
    update({ feed: feedWith([taskRow("Open task")]), ...selected });
    expect(projectRows()).toContain("Open task");
    update({ feed: feedWith([]), ...selected });
    expect(projectRows()).not.toContain("Open task");
    update({ feed: feedWith([taskRow("Open task")]), ...selected });
    update({ feed: feedWith([taskRow("Open task", { done: true, doneAtMs: NOW, unreadCount: 2 })]), ...selected });
    expect(projectRows()).not.toContain("Open task");
  });
});

it.each([
  ["no project", [], null],
  ["one project", ["laptop/project-1"], "laptop/project-1"],
  ["two projects", ["laptop/project-1", "server/project-1"], null],
])("starts a new agent from the filter only when it names one project: %s", (_label, chosen, projectKey) => {
  mount();
  update();
  chosen.forEach((key) => toggleFilter("project", key));
  document.querySelector("#inbox-add button").click();
  document.querySelector('[data-inbox-create="agent"]').click();
  expect(calls.create).toHaveBeenCalledWith("agent", projectKey, document.querySelector("#inbox-add button"));
});

it("only says caught up when a chosen device's list is in the cache", () => {
  mount({ onDeviceFilter: vi.fn() });
  const hint = () => document.querySelector("#group-unread .conversation-empty").textContent;
  const empty = (boards) => ({ ...liveFeedSnapshot({}, {}, {}, "laptop"),
    devices: Object.fromEntries(Object.entries(boards).map(([id, boardListed]) => [id, { boardListed }])) });
  update({ feed: empty({}) });
  expect(hint()).toBe("No conversations synced yet");
  update({ feed: empty({ laptop: true, server: false }) });
  expect(hint()).toBe("You’re all caught up");
  update({ feed: empty({ laptop: true, server: false }), deviceFilter: ["server"] });
  expect(hint()).toBe("No conversations synced yet");
});

it("puts every device's unread count on the app icon, whatever the filters list", () => {
  const icon = { setAppBadge: vi.fn(async () => {}), clearAppBadge: vi.fn(async () => {}) };
  vi.stubGlobal("navigator", icon);
  try {
    mount();
    update();
    expect(icon.setAppBadge).toHaveBeenLastCalledWith(3);
    toggleFilter("device", "server");
    expect(icon.setAppBadge).toHaveBeenCalledTimes(1);
    update({ feed: feedOf("laptop", [agent("quiet")]) });
    expect(icon.clearAppBadge).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllGlobals();
  }
});

const pinTime = "2026-12-13T11:00:00.000000000Z";

it.each(["inbox", "projects"])("keeps pins above every fold in %s, with no heading, count or duplicate", (face) => {
  mount();
  const feed = feedOf("laptop", [
    agent("quiet", { name: "Quiet", watched: false, level: "muted", inbox_pinned_at: pinTime, unread_count: 8 }),
    agent("busy", { name: "Busy", unread_count: 3, inbox_pinned_at: "2026-12-13T11:00:00.000000001Z" }),
    agent("other", { name: "Other", unread_count: 1 }),
  ]);
  extra = { feed, face, folds: new Map([["laptop/project-1", true]]) };
  update();
  const first = () => list.querySelector(".inbox-open > [data-inbox-group]");
  expect(first().dataset.inboxGroup).toBe("pinned");
  expect(first().querySelector(".conversation-heading, .conversation-group-count, [aria-expanded]")).toBeNull();
  expect(names("[data-inbox-group=pinned]")).toEqual(["Quiet", "Busy"]);
  expect(first().querySelector(".conversation-context").textContent).toContain("Build");
  expect(first().querySelectorAll(".conversation-count")).toHaveLength(1);
  expect(names().filter(name => name === "Busy")).toEqual(["Busy"]);
  expect(readPass.prepare.mock.lastCall[0].map(row => row.agentId)).toEqual(["busy", "other"]);
  first().querySelector("[data-conversation-key]").click();
  expect(calls.open).toHaveBeenCalledWith(expect.objectContaining({ agentId: "quiet", inbox_pinned_at: pinTime }));
  if (face === "inbox") {
    list.querySelector("[data-inbox-mark-read]").click();
    expect(readPass.run.mock.lastCall[0].map(row => row.agentId)).toEqual(["busy", "other"]);
  }
  for (const item of feed.items[0].agents) delete item.inbox_pinned_at;
  update();
  expect(list.querySelector("[data-inbox-group=pinned]")).toBeNull();
});

it("keeps the selected control and keyboard focus while pinning, reading and unpinning", () => {
  mount();
  const feed = feedOf("laptop", [agent("a", { name: "Reader", unread_count: 2 })]);
  const current = feed.items[0].agents[0];
  extra = { feed };
  update();
  const button = list.querySelector("[data-conversation-key]");
  extra.activeKey = button.dataset.conversationKey;
  button.focus();
  current.inbox_pinned_at = pinTime;
  update();
  expect(list.querySelector("[data-inbox-group=pinned] [aria-current]")).toBe(button);
  expect(document.activeElement).toBe(button);
  current.unread_count = 0;
  update();
  expect(button.querySelector(".conversation-count")).toBeNull();
  expect(document.activeElement).toBe(button);
  delete current.inbox_pinned_at;
  update();
  expect(list.querySelector("[data-inbox-group=pinned]")).toBeNull();
  expect(document.activeElement).toBe(headingFor("idle"));
  headingFor("idle").click();
  expect(list.querySelector("#group-idle [aria-current]").dataset.conversationKey).toBe(extra.activeKey);
});

it.each(["inbox", "projects"])("keeps a snoozed pin in place and out of Mark all read until its deadline in %s", (face) => {
  mount();
  const end = NOW + 60000;
  const feed = feedOf("laptop", [
    agent("a", { name: "Sleeping", unread_count: 3, working: true, inbox_pinned_at: pinTime, snooze: { until: new Date(end).toISOString() } }),
    agent("b", { name: "Awake", unread_count: 1, inbox_pinned_at: pinTime }),
  ]);
  extra = { feed, face };
  expect(update()).toBe(end);
  const pinned = "[data-inbox-group=pinned]";
  const first = list.querySelector(pinned + " .conversation-row");
  expect(names(pinned)).toEqual(["Sleeping", "Awake"]);
  const mark = first.querySelector(".conversation-snooze");
  expect(mark.textContent).toBe("zzz");
  expect(mark.getAttribute("aria-label")).toMatch(/^Snoozed until /);
  expect(first.querySelector(".conversation-count, .conversation-working")).toBeNull();
  expect(readPass.prepare.mock.lastCall[0].map(row => row.agentId)).toEqual(["b"]);
  vi.setSystemTime(end);
  update({ now: end });
  expect(names(pinned)).toEqual(["Sleeping", "Awake"]);
  expect(first.querySelector(".conversation-snooze")).toBeNull();
  expect(first.querySelector(".conversation-count").textContent).toBe("3");
  expect(readPass.prepare.mock.lastCall[0].map(row => row.agentId)).toEqual(["a", "b"]);
});
