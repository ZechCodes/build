// @vitest-environment jsdom
// Which bubble each row and roll-up wears (#425), and that reading never
// takes an alert's bubble away.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { alertsAt, alertsAtPlaces, bubbleHtml, bubbleOf } from "../src/core/attentionBubble.js";
import { rememberAlertSupport, writeAlerts } from "../src/core/alertCache.js";
import { loadAlerts } from "../src/core/alertStore.js";
import { conversationUnreadCount, rosterUnreadCount } from "../src/core/conversationUnread.js";
import { createConversationInbox } from "../src/core/conversationInbox.js";
import { liveFeedSnapshot } from "../src/core/feedMerge.js";
import { subscribeInboxAttentionCount } from "../src/core/inboxAttention.js";
import { paintDirectoryRail, paintFaceCount, WORKSPACE_TABS } from "../src/core/directoryRail.js";
import { entryHtml } from "../src/core/globalSearchRows.js";
import { overviewHtml } from "../src/core/agentOverview.js";
import { taskCardHtml } from "../src/core/trackerBoardRender.js";
import { taskRowHtml } from "../src/core/trackerListRender.js";
import { unreadBadgeHtml } from "../src/core/toolbarRender.js";
import { alertsBeneath, subtaskAlertRows } from "../src/core/taskSubtaskAlerts.js";
import { subtaskAskRowsHtml } from "../src/core/taskSubtaskAskRender.js";
import { alertOf } from "./alertsFixture.js";
import { columns, task as wireTask } from "./trackerWireFixture.js";

const NOW = Date.parse("2026-12-23T12:00:00Z");
let deviceId;
let devices = 0;

const hold = async (...alerts) => {
  await rememberAlertSupport(deviceId, { alerts: { v1: true } });
  await writeAlerts(deviceId, alerts);
  await loadAlerts([deviceId]);
  await vi.waitFor(() => expect(alertsAt(deviceId, "device").asks + alertsAt(deviceId, "device").updates)
    .toBe(alerts.filter(({ state, holder }) => state === "open" && holder.kind === "user").length));
};

const taskAlert = (fields = {}) => alertOf({
  source: { kind: "task", task_id: "task-2", number: 2, comment_id: "c-1" },
  place: { project_id: "project-1", task_ids: ["task-1", "task-2"] }, ...fields,
});
const agentAlert = (agentId, fields = {}) => alertOf({
  source: { kind: "agent", entity_id: "run-1", agent_id: agentId, message_id: "m-1" },
  place: { project_id: "project-1", workspace_id: "workspace-1", agent_id: agentId }, ...fields,
});

beforeEach(() => { deviceId = `bubble-device-${++devices}`; });

describe("the bubble", () => {
  it("puts a question over an update, and an update over the number", () => {
    expect(bubbleOf({ asks: 2, updates: 1, unread: 5 })).toMatchObject({ mark: "?", label: "2 questions" });
    expect(bubbleOf({ asks: 0, updates: 1, unread: 5 })).toMatchObject({ mark: "!", label: "1 update" });
    expect(bubbleOf({ asks: 0, updates: 0, unread: 5 })).toMatchObject({ mark: "5", label: "5 unread" });
    expect(bubbleOf({})).toBeNull();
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
    stop = subscribeInboxAttentionCount((count, alerts) => heard.push([count, alerts]));
  });
  afterEach(() => stop());

  it("wears each row's own bubble, and lists a row with an alert under Unread", async () => {
    await hold(agentAlert("Asks"), agentAlert("Tells", { kind: "update" }));
    update([agent("Asks", { unread_count: 4 }), agent("Tells", { level: "alerts" }), agent("Talks", { unread_count: 2 }), agent("Quiet")]);
    expect(bubbleIn("Asks").textContent).toBe("?");
    expect(bubbleIn("Asks").getAttribute("aria-label")).toBe("1 question");
    expect(bubbleIn("Tells").textContent).toBe("!");
    expect(bubbleIn("Talks").textContent).toBe("2");
    expect([...list.querySelectorAll("#group-unread .conversation-name")].map((name) => name.textContent).sort()).toEqual(["Asks", "Talks", "Tells"]);
    expect(heard.at(-1)).toEqual([6, { asks: 1, updates: 1 }]);
  });

  it("keeps the bubble when the messages are read", async () => {
    await hold(agentAlert("Asks"));
    update([agent("Asks", { unread_count: 1 })]);
    update([agent("Asks")]);
    expect(bubbleIn("Asks").textContent).toBe("?");
    expect(list.querySelector("#group-unread .conversation-context").textContent).not.toContain("Idle");
  });

  it("shows a project's alerts on its heading, listed row or not", async () => {
    await hold(agentAlert("Muted one"));
    update([agent("Muted one", { watched: false, level: "muted" }), agent("Quiet")], { face: "projects", folds: new Map([[`${deviceId}/project-1`, true]]) });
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

  it.each([["row", taskRowHtml], ["card", taskCardHtml]])("wears an alert raised beneath it on its %s", async (_name, html) => {
    await hold(taskAlert());
    const parent = drawn(html(wireTask({ id: "task-1", number: 1, watched: true }), context()));
    expect([parent.textContent, parent.getAttribute("aria-label")]).toEqual(["?", "1 question"]);
    expect(drawn(html(wireTask({ id: "task-9", number: 9, watched: true }), context())).textContent).toBe("3");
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
  });
});

describe("the faces around a page", () => {
  it("says a tab's alert in words, and goes back to its number", () => {
    const host = document.createElement("nav");
    paintDirectoryRail(host, { tabs: WORKSPACE_TABS, active: "changes", onSelect: () => {} });
    const cell = host.querySelector("[data-tab=tasks]");
    const badge = cell.querySelector(".dirtab-count");
    paintFaceCount(cell, 4, { asks: 0, updates: 2 });
    expect([badge.textContent, badge.getAttribute("aria-label"), badge.classList.contains("alert-update")]).toEqual(["!", "2 updates", true]);
    paintFaceCount(cell, 4);
    expect([badge.textContent, badge.getAttribute("aria-label"), badge.classList.contains("alert-update")]).toEqual(["4", "4 unread", false]);
  });

  it("wears an agent's and a workspace's alerts in the menus and search", async () => {
    await hold(agentAlert("a-1"));
    document.body.innerHTML = unreadBadgeHtml(5, "main", { deviceId, kind: "workspace", id: "workspace-1" });
    expect(document.body.firstElementChild.getAttribute("aria-label")).toBe("1 question in main");
    document.body.innerHTML = entryHtml({ type: "row", key: "k", row: { kind: "agent", name: "One", context: "", status: "", unreadCount: 0,
      href: "#/a", badge: {}, target: { deviceId, agentId: "a-1" } } });
    expect(document.querySelector(".badge.alert-ask").textContent).toBe("?");
  });

  it("puts a workspace that needs the user first in the overview", () => {
    document.body.innerHTML = overviewHtml([], { workspaces: [{ workspaceId: "w-1", name: "Quiet" }, { workspaceId: "w-2", name: "Asking" }],
      alertsOf: (_kind, id) => ({ asks: id === "w-2" ? 1 : 0, updates: 0 }) });
    const headings = [...document.querySelectorAll("h2")];
    expect(headings.map((heading) => heading.textContent.trim())).toEqual(["Asking", "Quiet"]);
    expect([...document.querySelectorAll(".rail-overview-need")].map((bubble) => bubble.textContent)).toEqual(["?"]);
  });
});
