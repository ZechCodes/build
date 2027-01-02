// @vitest-environment jsdom
// Which bubble each row and roll-up wears (#425), and that reading never
// takes an alert's bubble away.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { alertsAt, alertsAtPlaces, alertsOnDevices, bubbleHtml, bubbleOf } from "../src/core/attentionBubble.js";
import { rememberAlertSupport, writeAlerts } from "../src/core/alertCache.js";
import { isPassedUpOn, loadAlerts, openAlertsOn } from "../src/core/alertStore.js";
import { writeCached } from "../src/core/localCache.js";
import { tasksAddress, tasksRecord } from "../src/core/trackerCache.js";
import { conversationUnreadCount, rosterUnreadCount } from "../src/core/conversationUnread.js";
import { createConversationInbox } from "../src/core/conversationInbox.js";
import { liveFeedSnapshot } from "../src/core/feedMerge.js";
import { subscribeUnreadConversations } from "../src/core/inboxAttention.js";
import { paintDirectoryRail, paintFaceCount, WORKSPACE_TABS } from "../src/core/directoryRail.js";
import { entryHtml } from "../src/core/globalSearchRows.js";
import { taskRowHtml } from "../src/core/trackerListRender.js";
import { unreadBadgeHtml } from "../src/core/toolbarRender.js";
import { alertsBeneath, subtaskAlertRows } from "../src/core/taskSubtaskAlerts.js";
import { subtaskRowHtml } from "../src/core/taskSubtaskSectionRender.js";
import { subtaskAskRowsHtml } from "../src/core/taskSubtaskAskRender.js";
import { alertOf } from "./alertsFixture.js";
import { columns, task as wireTask } from "./trackerWireFixture.js";

const NOW = Date.parse("2026-12-23T12:00:00Z");
let deviceId;
let devices = 0;

const put = async (...alerts) => {
  await rememberAlertSupport(deviceId, { alerts: { v1: true } });
  await writeAlerts(deviceId, alerts);
  await loadAlerts([deviceId]);
};
const hold = async (...alerts) => {
  await put(...alerts);
  await vi.waitFor(() => expect(alertsAt(deviceId, "device").asks + alertsAt(deviceId, "device").updates)
    .toBe(alerts.filter(({ state, holder }) => state === "open" && holder.kind === "user").length));
};

const taskAlert = (fields = {}) => alertOf({
  source: { kind: "task", task_id: "task-2", number: 2, comment_id: "c-1" },
  place: { project_id: "project-1", task_ids: ["task-2", "task-1"] }, ...fields,
});
const agentAlert = (agentId, fields = {}) => alertOf({
  source: { kind: "agent", entity_id: "run-1", agent_id: agentId, message_id: "m-1" },
  place: { project_id: "project-1", workspace_id: "workspace-1", agent_id: agentId }, ...fields,
});

const passedUpBy = (agentId) => ({ agent_id: agentId, name: agentId, at: "2026-12-23T09:30:00Z" });

beforeEach(() => { deviceId = `bubble-device-${++devices}`; });

describe("the bubble", () => {
  it("keeps the number beside the highest priority alert", () => {
    expect(bubbleOf({ asks: 2, updates: 1, unread: 5 })).toMatchObject({ mark: "?", number: "5", label: "2 questions, 5 unread" });
    expect(bubbleOf({ asks: 0, updates: 1, unread: 5 })).toMatchObject({ mark: "!", number: "5", label: "1 update, 5 unread" });
    expect(bubbleOf({ asks: 0, updates: 0, unread: 5 })).toMatchObject({ mark: "5", label: "5 unread" });
    expect(bubbleOf({})).toBeNull();
  });

  it.each([
    [{}, "", null],
    [{ unread: 3 }, "3", "3 unread"],
    [{ asks: 1 }, "?", "1 question"],
    [{ asks: 1, unread: 3 }, "?3", "1 question, 3 unread"],
    [{ updates: 1 }, "!", "1 update"],
    [{ updates: 2, unread: 3 }, "!3", "2 updates, 3 unread"],
    [{ asks: 1, updates: 1, unread: 3 }, "?3", "1 question, 3 unread"],
  ])("shows %j in one accessible pill", (counts, text, label) => {
    document.body.innerHTML = bubbleHtml(counts);
    expect(document.body.textContent).toBe(text);
    expect(document.body.querySelectorAll("[role=img]")).toHaveLength(label ? 1 : 0);
    expect(document.body.firstElementChild?.getAttribute("aria-label") ?? null).toBe(label);
  });

  it("keeps large counts exact in words on compact surfaces", () => {
    document.body.innerHTML = bubbleHtml({ asks: 1, unread: 1234 }, { compact: true });
    expect(document.body.textContent).toBe("?99+");
    expect(document.body.firstElementChild.getAttribute("aria-label")).toBe("1 question, 1234 unread");
  });

  it.each([
    [{ asks: 1, updates: 2, unread: 4 }, "4", "4 unread conversations, 1 question", "badge inbox-unread alert-ask"],
    [{ updates: 2, unread: 4 }, "4", "4 unread conversations, 2 updates", "badge inbox-unread alert-update"],
    [{ unread: 4 }, "4", "4 unread conversations", "badge inbox-unread"],
    [{ asks: 1, unread: 0 }, "", null, null],
    [{ updates: 1, unread: 1234 }, "99", "1234 unread conversations, 1 update", "badge inbox-unread alert-update"],
  ])("shows only the count for %j in count-only mode", (counts, number, label, classes) => {
    const options = { countOnly: true, compact: "99", unreadLabel: (count) => `${count} unread conversations` };
    document.body.innerHTML = bubbleHtml(counts, options);
    expect(document.body.textContent).toBe(number);
    expect(document.body.firstElementChild?.getAttribute("aria-label") ?? null).toBe(label);
    expect(document.body.firstElementChild?.className ?? null).toBe(classes);
  });

  it("says itself in words, so its colour is never the only sign", () => {
    document.body.innerHTML = bubbleHtml({ asks: 1 });
    const bubble = document.body.firstElementChild;
    expect(bubble.getAttribute("role")).toBe("img");
    expect(bubble.getAttribute("aria-label")).toBe("1 question");
  });

  it("counts one alert once where two rows of a group both show it", async () => {
    await hold(taskAlert());
    expect(alertsAt(deviceId, "task", "task-1")).toEqual({ asks: 1, updates: 0 });
    expect(alertsAt(deviceId, "task", "task-2")).toEqual({ asks: 1, updates: 0 });
    expect(alertsAtPlaces([
      { deviceId, kind: "task", id: "task-1" }, { deviceId, kind: "task", id: "task-2" },
    ])).toEqual({ asks: 1, updates: 0 });
  });

  const NOTHING = { asks: 0, updates: 0 };
  const ONE = { asks: 1, updates: 0 };
  const everywhere = (kind, id) => [alertsAt(deviceId, kind, id), alertsAt(deviceId, "workspace", "workspace-1"),
    alertsAt(deviceId, "project", "project-1"), alertsOnDevices([deviceId])];
  const agentAt = (level) => writeCached({ deviceId, entityId: "run-1", kind: "row" },
    { kind: "branch", run_id: "run-1", agents: [{ id: "a-1", level, watched: level === "messages" }] });
  const tasksAt = (levels) => writeCached(tasksAddress(deviceId, "project-1"),
    tasksRecord(Object.entries(levels).map(([id, level]) => ({ id, level, watched: level === "messages" })), []));

  it.each([["messages", ONE], ["alerts", ONE], ["muted", NOTHING]])("counts an agent's alert nowhere or everywhere by its level: %s", async (level, counts) => {
    await agentAt(level);
    await put(agentAlert("a-1"));
    await vi.waitFor(() => expect(everywhere("agent", "a-1")).toEqual([counts, counts, counts, counts]));
    expect(openAlertsOn(deviceId)).toHaveLength(1);
  });

  it("follows the level as it changes", async () => {
    await agentAt("alerts");
    await put(agentAlert("a-1"));
    expect(alertsAt(deviceId, "agent", "a-1")).toEqual(ONE);
    await agentAt("muted");
    await vi.waitFor(() => expect(alertsAt(deviceId, "agent", "a-1")).toEqual(NOTHING));
    await agentAt("messages");
    await vi.waitFor(() => expect(alertsAt(deviceId, "agent", "a-1")).toEqual(ONE));
  });

  it("goes by the task that asks, not the parent it shows on", async () => {
    await tasksAt({ "task-1": "messages", "task-2": "muted" });
    await put(taskAlert());
    await vi.waitFor(() => expect(alertsAt(deviceId, "task", "task-1")).toEqual(NOTHING));
    expect(alertsBeneath(deviceId, "task-1")).toEqual([]);
    await tasksAt({ "task-1": "muted", "task-2": "alerts" });
    await vi.waitFor(() => expect(alertsAt(deviceId, "task", "task-1")).toEqual(ONE));
  });

  it("goes by the agent an alert is placed on, whatever its task's level", async () => {
    await agentAt("messages");
    await tasksAt({ "task-2": "muted" });
    await put(taskAlert({ place: { project_id: "project-1", workspace_id: "workspace-1", agent_id: "a-1" } }));
    await vi.waitFor(() => expect(everywhere("agent", "a-1")).toEqual([ONE, ONE, ONE, ONE]));
  });

  it("leaves out an alert whose thread is gone, which no row can explain", async () => {
    await put(agentAlert("a-1", { place: { project_id: "project-1" }, detached: { body: "Which one?" } }));
    expect(alertsOnDevices([deviceId])).toEqual(NOTHING);
    expect(openAlertsOn(deviceId)).toHaveLength(1);
  });

  it("counts an agent's alert once it moves to the user", async () => {
    const alert = agentAlert("a-1", { holder: { kind: "agent", agent_id: "owner" } });
    await put(alert);
    expect(alertsOnDevices([deviceId])).toEqual(NOTHING);
    await put({ ...alert, revision: alert.revision + 100, holder: { kind: "user" } });
    await vi.waitFor(() => expect(alertsOnDevices([deviceId])).toEqual(ONE));
  });

  it("counts a muted agent's alert once other agents have passed it up to the user, and only on the one that asked", async () => {
    await agentAt("muted");
    const alert = agentAlert("a-1", { holder: { kind: "agent", agent_id: "owner" }, surfaced: [passedUpBy("a-2")] });
    await put(alert);
    expect(alertsOnDevices([deviceId])).toEqual(NOTHING);
    expect(isPassedUpOn(deviceId, "agent", "a-1")).toBe(false);
    await put({ ...alert, revision: alert.revision + 100, holder: { kind: "user" } });
    await vi.waitFor(() => expect(everywhere("agent", "a-1")).toEqual([ONE, ONE, ONE, ONE]));
    expect(alertsAt(deviceId, "agent", "a-2")).toEqual(NOTHING);
    expect(["a-1", "a-2"].map((id) => isPassedUpOn(deviceId, "agent", id))).toEqual([true, false]);
    await put({ ...alert, revision: alert.revision + 200, state: "answered", holder: { kind: "user" } });
    await vi.waitFor(() => expect(everywhere("agent", "a-1")).toEqual([NOTHING, NOTHING, NOTHING, NOTHING]));
    expect(isPassedUpOn(deviceId, "agent", "a-1")).toBe(false);
  });

  it("gives a passed-up question to the task that asks, not its parent", async () => {
    await tasksAt({ "task-1": "muted", "task-2": "muted" });
    await put(taskAlert({ surfaced: [passedUpBy("a-2")] }));
    await vi.waitFor(() => expect(isPassedUpOn(deviceId, "task", "task-2")).toBe(true));
    expect(isPassedUpOn(deviceId, "task", "task-1")).toBe(false);
  });

  it("leaves out what an owner holds", async () => {
    await hold(agentAlert("a-1", { holder: { kind: "agent", agent_id: "owner" } }));
    expect(alertsAt(deviceId, "agent", "a-1")).toEqual({ asks: 0, updates: 0 });
  });
});

describe("a place below messages", () => {
  it.each([["messages", 3], ["alerts", 0], ["muted", 0], [undefined, 3]])("at %s counts %i unread", (level, count) => {
    const agent = { watched: true, unread_count: 3, ...(level ? { level } : null) };
    expect(conversationUnreadCount(agent)).toBe(count);
    expect(rosterUnreadCount([agent])).toBe(count);
  });
});

describe("the Inbox", () => {
  let inbox, list, heard, stop;
  const agent = (id, fields = {}) => ({ id, name: id, watched: true, level: "messages", unread_count: 0, last_message_at: "2026-12-23T11:52:00Z", ...fields });
  const feedOf = (agents) => liveFeedSnapshot({
    items: [{ kind: "branch", project_id: "project-1", run_id: "run-1", agents }],
    runs: [{ project_id: "project-1", run_id: "project-run", agents: [] }],
  }, { projects: [{ id: "project-1", name: "Build", entity_id: "project-run" }] }, {
    workspaces: [{ id: "workspace-1", name: "main", project_id: "project-1", entity_id: "run-1", status: "ready" }],
  }, deviceId);
  const update = (agents, extra = {}) => inbox.update({ list, visible: true, feed: feedOf(agents), devices: [{ id: deviceId, name: "Laptop" }],
    route: { name: "home" }, now: NOW, ...extra });
  const bubbleIn = (name) => [...list.querySelectorAll(".conversation-row")]
    .find((row) => row.querySelector(".conversation-name").textContent === name)?.querySelector(".conversation-count");

  beforeEach(() => {
    document.body.innerHTML = '<div id="inbox-rail"><div id="inbox-header"></div><div id="inbox-list"></div></div>';
    list = document.querySelector("#inbox-list");
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    inbox = createConversationInbox({ redraw: () => {}, open: () => {}, create: () => {}, renderTask: (_, render) => render(),
      readPass: { prepare: vi.fn(), run: vi.fn(), isRunning: () => false } });
    heard = [];
    stop = subscribeUnreadConversations((count, alerts) => heard.push([count, alerts]));
  });
  afterEach(() => stop());

  it("wears each row's own bubble, and lists a row with an alert under Unread", async () => {
    await hold(agentAlert("Asks"), agentAlert("Tells", { kind: "update" }));
    update([agent("Asks", { unread_count: 4 }), agent("Tells", { level: "alerts" }), agent("Talks", { unread_count: 2 }), agent("Quiet")]);
    expect(bubbleIn("Asks").textContent).toBe("?4");
    expect(bubbleIn("Asks").getAttribute("aria-label")).toBe("1 question, 4 unread");
    expect(bubbleIn("Tells").textContent).toBe("!");
    expect(bubbleIn("Talks").textContent).toBe("2");
    expect([...list.querySelectorAll("#group-unread .conversation-name")].map((name) => name.textContent).sort()).toEqual(["Asks", "Talks", "Tells"]);
    expect(heard.at(-1)).toEqual([3, { asks: 1, updates: 1 }]);
  });

  it("keeps the bubble when the messages are read", async () => {
    await hold(agentAlert("Asks"));
    update([agent("Asks", { unread_count: 1 })]);
    update([agent("Asks")]);
    expect(bubbleIn("Asks").textContent).toBe("?");
    expect(list.querySelector("#group-unread .conversation-context").textContent).not.toContain("Idle");
  });

  it("lists a muted agent under Unread while its passed-up question is open, with no unread number", async () => {
    const alert = agentAlert("Asks", { surfaced: [passedUpBy("Lead")] });
    const agents = [agent("Asks", { level: "muted", watched: false, unread_count: 7 }), agent("Lead", { level: "muted", watched: false })];
    const unread = () => [...list.querySelectorAll("#group-unread .conversation-name")].map((name) => name.textContent);
    await hold(alert);
    update(agents);
    expect(unread()).toEqual(["Asks"]);
    expect(bubbleIn("Asks").textContent).toBe("?");
    expect(heard.at(-1)).toEqual([1, { asks: 1, updates: 0 }]);
    update(agents, { face: "projects", folds: new Map() });
    expect([...list.querySelectorAll(".conversation-name")].map((name) => name.textContent)).toEqual(["Asks"]);
    // It goes at once, even while the reader stands on it.
    const activeKey = list.querySelector(".conversation-row").dataset.key;
    await hold({ ...alert, revision: alert.revision + 100, state: "cleared" });
    update(agents, { activeKey });
    expect(list.querySelectorAll(".conversation-row")).toHaveLength(0);
    expect(heard.at(-1)).toEqual([0, { asks: 0, updates: 0 }]);
  });

  it("refreshes a folded heading when only the number changes", async () => {
    await hold(agentAlert("Asks"));
    for (const n of [4, 7]) {
      update([agent("Asks", { unread_count: n })], { face: "projects", folds: new Map([[`${deviceId}/project-1`, true]]) });
      const heading = list.querySelector(".conversation-heading");
      expect(heading.querySelector(".conversation-count").textContent).toBe(`?${n}`);
      expect(heading.getAttribute("aria-label")).toBe(`Build, 1 conversation, 1 question, ${n} unread`);
    }
  });

  it("shows a project's alerts on its heading, each with its row", async () => {
    await hold(agentAlert("Asks"));
    update([agent("Asks", { level: "alerts" })], { face: "projects", folds: new Map([[`${deviceId}/project-1`, true]]) });
    const heading = list.querySelector(".conversation-heading");
    expect(heading.querySelector(".conversation-heading-bubble").textContent).toBe("?");
    expect(heading.getAttribute("aria-label")).toBe("Build, 1 conversation, 1 question");
  });
});

describe("tasks", () => {
  const context = () => ({ columns: columns(), agentLabels: {}, href: () => "#/t", nowMs: NOW, unreadOf: () => 3,
    alertsOf: (task) => alertsAt(deviceId, "task", task.id) });
  const drawn = (html) => {
    document.body.innerHTML = html;
    return document.querySelector(".task-unread");
  };

  it("shows an alert raised beneath a task on its search result", async () => {
    await hold(taskAlert());
    const parent = drawn(taskRowHtml(wireTask({ id: "task-1", number: 1, watched: true }), context()));
    expect([parent.textContent, parent.getAttribute("aria-label")]).toEqual(["?3", "1 question, 3 unread"]);
    expect(drawn(taskRowHtml(wireTask({ id: "task-9", number: 9, watched: true }), context())).textContent).toBe("3");
  });

  it.each([[false, "?5"], [true, "?2"]])("keeps a child's unread beside its alert (finished %s)", async (finished, text) => {
    await hold(taskAlert());
    const child = wireTask({ id: "task-2", number: 2, watched: true });
    const badge = drawn(subtaskRowHtml(child, { place: { deviceId, projectId: "project-1" }, columns: columns(), list: "required",
      unread: { total: 5, own: 2, finished } }));
    expect(badge.textContent).toBe(text);
  });

  it("lists each alert beneath a parent once, leading to its own comment", async () => {
    await hold(taskAlert({ text: "**Which** one?" }), taskAlert({ kind: "update", text: "Done." }), taskAlert({
      source: { kind: "task", task_id: "task-1", number: 1 }, place: { project_id: "project-1", task_ids: ["task-1"] },
    }));
    const rows = subtaskAlertRows(deviceId, alertsBeneath(deviceId, "task-1"));
    expect(rows.map(({ labels, preview }) => [labels[0], preview])).toEqual([["Question", "Which one?"], ["Update", "Done."]]);
    document.body.innerHTML = subtaskAskRowsHtml(rows, () => "#/other");
    const links = [...document.querySelectorAll("a")];
    expect(links.map((link) => link.dataset.wantsAlert)).toEqual(rows.map(({ key }) => key));
    expect(links[0].getAttribute("href")).toContain("c-1");
    expect(links.map((link) => link.querySelector(".task-unread").textContent)).toEqual(["?", "!"]);
    const words = [...document.querySelectorAll("[data-draws-alert]")];
    expect(words.map((part) => [part.dataset.drawsAlert, part.textContent])).toEqual([[rows[0].key, "Which one?"], [rows[1].key, "Done."]]);
  });
});

describe("the faces around a page", () => {
  it("says a tab's alert in words, and goes back to its number", () => {
    const host = document.createElement("nav");
    paintDirectoryRail(host, { tabs: WORKSPACE_TABS, active: "changes", onSelect: () => {} });
    const cell = host.querySelector("[data-tab=tasks]");
    const badge = cell.querySelector(".dirtab-count");
    paintFaceCount(cell, 4, { asks: 0, updates: 2 });
    expect([badge.textContent, badge.getAttribute("aria-label"), badge.classList.contains("alert-update")]).toEqual(["!4", "2 updates, 4 unread", true]);
    paintFaceCount(cell, 4);
    expect([badge.textContent, badge.getAttribute("aria-label"), badge.classList.contains("alert-update")]).toEqual(["4", "4 unread", false]);
  });

  it("wears an agent's and a workspace's alerts in the menus and search", async () => {
    await hold(agentAlert("a-1"));
    document.body.innerHTML = unreadBadgeHtml(5, "main", { deviceId, kind: "workspace", id: "workspace-1" });
    expect(document.body.firstElementChild.getAttribute("aria-label")).toBe("1 question, 5 unread in main");
    document.body.innerHTML = entryHtml({ type: "row", key: "k", row: { kind: "agent", name: "One", context: "", status: "", unreadCount: 0,
      href: "#/a", badge: {}, target: { deviceId, agentId: "a-1" } } });
    expect(document.querySelector(".badge.alert-ask").textContent).toBe("?");
  });
});
