// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from "vitest";
import { HOVER_LEAVE_MS, HOVER_OPEN_MS } from "../src/core/hoverOpen.js";
import { closeInboxRowActions, renderInboxGroups, mountInboxAdd } from "../src/core/inboxGroupView.js";

const row = { kind: "chat", key: "a", name: "Agent <strong>", project: "Build", unreadCount: 4 };
let list, model, change;
const stackOf = (id) => list.querySelector(`[data-inbox-group=${id}]`).parentElement.className;
const groupIds = (stack) => [...list.querySelectorAll(`.${stack} > [data-inbox-group]:not([hidden])`)].map((e) => e.dataset.inboxGroup);
const press = (element, key) => element.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));

beforeEach(() => {
  document.body.innerHTML = '<div id="inbox-list"></div><div id="inbox-add"></div>';
  list = document.querySelector("#inbox-list");
  change = vi.fn();
  model = { groups: { unread: [row], working: [], idle: [], snoozed: [], done: [], closed: [] }, hiddenUnread: 0,
    activeKey: "a", expanded: new Set(["unread"]),
    onToggle: change, onOpen: change, onClear: change, onMarkRead: change, renderTask: (_, render) => render() };
});

it("keeps keyed rows and keyboard focus on redraw, with safe names and live counts", () => {
  renderInboxGroups(list, model);
  expect([...list.querySelectorAll("[data-inbox-group]:not([hidden])")].map(e => e.dataset.inboxGroup))
    .toEqual(["unread", "working", "idle", "done"]);
  expect(list.querySelectorAll('[aria-expanded=true]')).toHaveLength(1);
  const button = list.querySelector(".conversation-row button");
  expect(button.textContent).toContain(row.name);
  expect(button.getAttribute("aria-current")).toBe("page");
  expect(button.dataset.conversationKey).toBe("a");
  button.focus();
  button.click();
  expect(change).toHaveBeenCalledWith("a");
  model.groups.unread = [{ ...row, unreadCount: 0 }];
  renderInboxGroups(list, model);
  expect(document.activeElement).toBe(button);
  expect(button.querySelector(".conversation-count")).toBeNull();
  list.querySelector("[data-inbox-group=working] button").click();
  expect(change).toHaveBeenCalledWith("working");
});

it("tells conversations from tasks by icon and says a row's status", () => {
  model.groups.unread = [row, { kind: "task", key: "t", name: "#7 Ship it", title: "Ship it", number: 7, project: "Build", unreadCount: 1 }];
  renderInboxGroups(list, model);
  const [chat, task] = list.querySelectorAll(".conversation-row");
  expect(chat.querySelector(".conversation-icon").getAttribute("aria-label")).toBe("Chat, Idle");
  expect(chat.querySelector(".conversation-icon svg").getAttribute("class")).toContain("lucide-bot");
  expect(task.querySelector(".conversation-icon").getAttribute("aria-label")).toBe("Task, Idle");
  expect(task.querySelector(".conversation-icon svg").getAttribute("class")).toContain("lucide-square-check");
  expect(task.querySelector(".conversation-name").textContent).toBe("Ship it");
  expect(task.querySelector(".conversation-context").textContent).toBe("Build · #7");
});

it("updates provider artwork without replacing the focused row", () => {
  model.groups.unread = [
    { ...row, provider: "claude_adk" },
    { ...row, key: "codex", provider: "codex_app_server" },
    { ...row, key: "unknown", provider: "custom" },
  ];
  renderInboxGroups(list, model);
  const button = list.querySelector('[data-conversation-key="a"]');
  button.focus();
  const icon = (key) => list.querySelector(`[data-conversation-key="${key}"] .conversation-icon [data-harness-icon]`);
  expect(icon("a").dataset.harnessIcon).toBe("claude_adk");
  expect(icon("codex").dataset.harnessIcon).toBe("codex_app_server");
  expect(icon("unknown").querySelector(".lucide-bot")).not.toBeNull();
  model.groups.unread[0] = { ...row, provider: "opencode" };
  renderInboxGroups(list, model);
  expect(document.activeElement).toBe(button);
  expect(icon("a").dataset.harnessIcon).toBe("opencode");
  expect(icon("a").querySelectorAll(".rail-harness-icon-variant svg")).toHaveLength(2);
});

it("says where a conversation lives on its second line", () => {
  model.groups.unread = [{ ...row, key: "p", deviceName: "Laptop" }, { ...row, key: "w", detail: "main" },
    { kind: "task", key: "s", title: "Child", number: 9, parent: { number: 3 }, project: "Surf", facts: "In review", unreadCount: 2 }];
  renderInboxGroups(list, model);
  expect([...list.querySelectorAll(".conversation-context")].map((e) => e.textContent))
    .toEqual(["Build Laptop · Project", "Build · main", "Surf · #3 › #9 · In review"]);
});

it("shows hidden unread messages above the groups", () => {
  renderInboxGroups(list, { ...model, hiddenUnread: 5 });
  expect(list.querySelector(".conversation-banner [role=status]").textContent).toBe("5 unread messages are not shown");
  list.querySelector("[data-inbox-clear]").click();
  expect(change).toHaveBeenCalledTimes(1);
  renderInboxGroups(list, model);
  expect(list.querySelector(".conversation-banner").hidden).toBe(true);
});

it("offers three creation actions through a keyboard menu", () => {
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  const anchor = document.querySelector("#inbox-add");
  mountInboxAdd(anchor, change);
  anchor.querySelector("button").click();
  const actions = [...anchor.querySelectorAll('[role=menuitem]')];
  expect(actions.map(item => item.textContent.trim())).toEqual(["New Agent", "New Task", "New Project"]);
  expect(anchor.querySelector("button").getAttribute("aria-label")).toBe("Create an agent, task, or project");
  expect(actions.map(item => item.querySelector(".new-icon > svg").classList[1])).toEqual(["lucide-bot", "lucide-square-check", "lucide-folders"]);
  actions[1].click();
  expect(change).toHaveBeenCalledWith("task");
  vi.unstubAllGlobals();
});

it("opens the creation menu under a resting mouse without choosing anything", () => {
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  vi.useFakeTimers();
  const anchor = document.querySelector("#inbox-add");
  const control = mountInboxAdd(anchor, change);
  const over = (target) => {
    const event = new MouseEvent("pointerover", { bubbles: true });
    Object.defineProperty(event, "pointerType", { value: "mouse" });
    target.dispatchEvent(event);
  };
  over(anchor.querySelector(".caret"));
  vi.advanceTimersByTime(HOVER_OPEN_MS - 1);
  expect(control.isOpen()).toBe(false);
  vi.advanceTimersByTime(1);
  expect(control.isOpen()).toBe(true);
  over(anchor.querySelector("[role=menuitem]"));
  vi.advanceTimersByTime(HOVER_OPEN_MS * 2);
  expect(control.isOpen()).toBe(true);
  expect(change).not.toHaveBeenCalled();
  over(list);
  vi.advanceTimersByTime(HOVER_LEAVE_MS);
  expect(control.isOpen()).toBe(false);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("shows the held status and project without repeating the agent name", () => {
  model.groups.unread = [{ ...row, name: "Tracker", unreadCount: 0, done: true }];
  renderInboxGroups(list, model);
  expect(list.querySelector(".conversation-name").textContent).toBe("Tracker");
  expect(list.querySelector(".conversation-context").textContent).toBe("Done · Build · Project");
});

it("follows keyboard focus to the row or the folded group that now contains it", () => {
  renderInboxGroups(list, model);
  list.querySelector(".conversation-row button").focus();
  model.groups.unread = [];
  model.groups.working = [{ ...row, working: true, unreadCount: 0 }];
  model.expanded.add("working");
  renderInboxGroups(list, model);
  expect(document.activeElement).toBe(list.querySelector("#group-working .conversation-row button"));
  model.groups.working = [];
  model.groups.idle = [{ ...row, unreadCount: 0 }];
  renderInboxGroups(list, model);
  expect(document.activeElement).toBe(list.querySelector("[data-inbox-group=idle] .conversation-heading"));
});

it("says no last-activity time and names the unread badge (#201)", () => {
  const now = new Date(2025, 4, 15, 12).getTime();
  model.groups.unread = [{ ...row, lastMessageMs: now - 8 * 60 * 1000 }, { ...row, key: "b", lastMessageMs: now - 5000 }];
  renderInboxGroups(list, { ...model, now });
  expect(list.querySelector("time")).toBeNull();
  expect(list.querySelector('.conversation-count[role=img][aria-label="4 unread"]')).not.toBeNull();
});

it("gives a row without a badge or working mark no meta cell, and the time passing changes nothing (#201)", () => {
  const now = Date.parse("2026-12-14T12:00:00Z");
  model.groups.unread = [{ ...row, unreadCount: 0, lastMessageMs: now }];
  renderInboxGroups(list, { ...model, now });
  const button = list.querySelector(".conversation-row button");
  const before = button.outerHTML;
  expect(button.querySelector(".conversation-meta")).toBeNull();
  renderInboxGroups(list, { ...model, now: now + 86_400_000 });
  expect(list.querySelector(".conversation-row button")).toBe(button);
  expect(button.outerHTML).toBe(before);
});

it("reports the current task display even when its visual fields match", () => {
  const task = { ...row, kind: "task", taskId: "task", title: "Task", number: 1, readThrough: "first" };
  const renderTask = vi.fn((_, present) => present());
  const next = { ...task, readThrough: "latest" };
  model.groups.unread = [task];
  renderInboxGroups(list, { ...model, renderTask });
  const standing = list.querySelector(".conversation-row");
  model.groups.unread = [next];
  renderInboxGroups(list, { ...model, renderTask });
  expect(list.querySelector(".conversation-row")).toBe(standing);
  expect(renderTask).toHaveBeenLastCalledWith(next, expect.any(Function));
  model.expanded.clear();
  renderInboxGroups(list, { ...model, renderTask });
  expect(renderTask).toHaveBeenCalledTimes(2);
});

it("marks a working row that has nothing unread", () => {
  model.groups.working = [{ ...row, key: "w", unreadCount: 0, working: true }];
  model.expanded.add("working");
  renderInboxGroups(list, model);
  expect(list.querySelector("#group-working .conversation-working")).not.toBeNull();
  expect(list.querySelector("#group-unread .conversation-working")).toBeNull();
});

it("rests collapsed groups on the foot and reads expanded ones from the top, each in order", () => {
  renderInboxGroups(list, model);
  expect(groupIds("inbox-open")).toEqual(["unread"]);
  expect(groupIds("inbox-anchored")).toEqual(["working", "idle", "done"]);
  model.expanded = new Set(["unread", "done"]);
  renderInboxGroups(list, model);
  model.expanded = new Set(["unread", "done", "working"]);
  renderInboxGroups(list, model);
  expect(groupIds("inbox-open")).toEqual(["unread", "working", "done"]);
  expect(groupIds("inbox-anchored")).toEqual(["idle"]);
  model.expanded = new Set(["done"]);
  renderInboxGroups(list, model);
  expect(groupIds("inbox-open")).toEqual(["done"]);
  expect(groupIds("inbox-anchored")).toEqual(["unread", "working", "idle"]);
});

it("keeps focus on a heading as its group changes place", () => {
  renderInboxGroups(list, model);
  const heading = list.querySelector("[data-inbox-group=idle] .conversation-heading");
  heading.focus();
  model.expanded.add("idle");
  renderInboxGroups(list, model);
  expect(stackOf("idle")).toBe("inbox-open");
  expect(document.activeElement).toBe(heading);
  expect(heading.getAttribute("aria-expanded")).toBe("true");
  expect(heading.parentElement.matches("[data-inbox-group]")).toBe(true);
});

it("walks headings and rows with the arrow keys", () => {
  model.groups.unread = [row, { ...row, key: "b" }];
  renderInboxGroups(list, model);
  const stops = [...list.querySelectorAll("[data-inbox-group]:not([hidden]) .conversation-heading, .conversation-row button")];
  stops[0].focus();
  press(stops[0], "ArrowDown");
  expect(document.activeElement).toBe(stops[1]);
  press(stops[1], "End");
  expect(document.activeElement).toBe(stops.at(-1));
  press(stops.at(-1), "ArrowUp");
  expect(document.activeElement).toBe(stops.at(-2));
  press(stops.at(-2), "Home");
  expect(document.activeElement).toBe(stops[0]);
});

it("offers Mark all read beside the open Unread heading only while something can be marked", () => {
  const button = () => list.querySelector("[data-inbox-group=unread] > [data-inbox-mark-read]");
  renderInboxGroups(list, { ...model, markRead: { count: 2, busy: false } });
  expect(button().hidden).toBe(false);
  expect(button().textContent.trim()).toBe("Mark all read");
  // The fixed trailing totals remain separate from Mark all read.
  const counts = [...list.querySelectorAll("[data-inbox-group]:not([hidden]) > .conversation-group-count")].map(count => count.textContent);
  expect(counts).toHaveLength(4);
  expect(counts.every(count => /^\d+$/.test(count))).toBe(true);
  button().click();
  expect(change).toHaveBeenCalledTimes(1);
  renderInboxGroups(list, { ...model, markRead: { count: 2, busy: true } });
  expect(button().getAttribute("aria-disabled")).toBe("true");
  button().click();
  expect(change).toHaveBeenCalledTimes(1);
  renderInboxGroups(list, { ...model, markRead: { count: 0, busy: false } });
  expect(button().hidden).toBe(true);
  renderInboxGroups(list, { ...model, expanded: new Set(), markRead: { count: 2, busy: false } });
  expect(button().hidden).toBe(true);
});

it("moves focus to the Unread heading when Mark all read leaves", () => {
  renderInboxGroups(list, { ...model, markRead: { count: 1, busy: false } });
  list.querySelector("[data-inbox-mark-read]").focus();
  renderInboxGroups(list, { ...model, markRead: { count: 0, busy: false } });
  expect(document.activeElement).toBe(list.querySelector("[data-inbox-group=unread] .conversation-heading"));
});

it("announces what a Mark all read pass did", () => {
  renderInboxGroups(list, { ...model, notice: { text: "Marked 2 conversations read" } });
  const notice = list.querySelector(".conversation-notice[role=status]");
  expect(notice.hidden).toBe(false);
  expect(notice.textContent).toBe("Marked 2 conversations read");
  renderInboxGroups(list, model);
  expect(notice.hidden).toBe(true);
});

const task = { kind: "task", key: "t", title: "Ship it", name: "#7 Ship it", number: 7, project: "Build", unreadCount: 2, lastMessageMs: 1000 };
const actionOf = (id, key = "t") => list.querySelector(`.conversation-row[data-key="${key}"] [data-row-action="${id}"]`);
const SNOOZE = { id: "snooze", label: "Snooze", icon: "", description: "", options: [{ id: "snooze", label: "Snooze",
  options: [{ id: "snooze:hour", label: "1 hour", description: "" }, { id: "snooze:indefinite", label: "Until I turn it on", description: "" }] }] };
const WATCHING = { id: "unwatch", label: "Stop watching", icon: "", description: "Turn off to remove this from your Inbox" };
/** The task's row alone offers actions. */
const taskActions = (onChoose = change) => ({ optionsFor: (key) => (key === "t" ? [WATCHING, SNOOZE] : []), onChoose });
const choices = () => document.querySelector('body > [role="menu"]');

it("keeps the count alone on the first line, and the actions outside the row's own button", () => {
  model.groups.unread = [task, row];
  renderInboxGroups(list, { ...model, rowActions: taskActions() });
  expect([...list.querySelector(".conversation-meta").children].map(each => each.className || each.localName))
    .toEqual(["conversation-count"]);
  const strip = actionOf("unwatch").parentElement;
  expect(strip.getAttribute("aria-label")).toBe("Actions for Ship it");
  expect(strip.parentElement.matches(".conversation-row")).toBe(true);
  expect(actionOf("unwatch").getAttribute("aria-label")).toBe("Stop watching Ship it");
  expect(actionOf("snooze").getAttribute("aria-expanded")).toBe("false");
  expect(actionOf("unwatch", "a")).toBeNull();
});

it("turns Watch off from the row without opening it", () => {
  const onChoose = vi.fn();
  model.groups.unread = [task];
  renderInboxGroups(list, { ...model, rowActions: taskActions(onChoose) });
  actionOf("unwatch").click();
  expect(onChoose).toHaveBeenCalledExactlyOnceWith("t", "unwatch");
  expect(change).not.toHaveBeenCalled();
});

it("shuts a button's list on a second press and on Escape, with focus back on the button", () => {
  model.groups.unread = [task];
  renderInboxGroups(list, { ...model, rowActions: taskActions() });
  const pressSnooze = () => {
    actionOf("snooze").dispatchEvent(new Event("pointerdown", { bubbles: true }));
    actionOf("snooze").click();
  };
  pressSnooze();
  expect(choices()).not.toBeNull();
  pressSnooze();
  expect(choices()).toBeNull();
  actionOf("snooze").focus();
  press(actionOf("snooze"), "ArrowDown");
  expect(document.activeElement.textContent).toContain("1 hour");
  press(document.activeElement, "Escape");
  expect(choices()).toBeNull();
  expect(document.activeElement).toBe(actionOf("snooze"));
});

it("keeps a button's list open across a repaint and shuts it when its row leaves or the pane hides", () => {
  const watching = { ...model, rowActions: taskActions() };
  model.groups.unread = watching.groups.unread = [task];
  renderInboxGroups(list, watching);
  actionOf("snooze").click();
  watching.groups.unread = [{ ...task, unreadCount: 3 }];
  renderInboxGroups(list, watching);
  expect(choices()).not.toBeNull();
  expect(actionOf("snooze").getAttribute("aria-expanded")).toBe("true");
  watching.groups.unread = [];
  renderInboxGroups(list, watching);
  expect(choices()).toBeNull();
  watching.groups.unread = [task];
  renderInboxGroups(list, watching);
  actionOf("snooze").click();
  closeInboxRowActions(list);
  expect(choices()).toBeNull();
  actionOf("snooze").click();
  list.replaceChildren();
  renderInboxGroups(list, watching);
  expect(choices()).toBeNull();
});
