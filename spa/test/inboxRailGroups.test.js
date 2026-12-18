// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from "vitest";
import { renderInboxGroups, mountInboxAdd } from "../src/core/inboxGroupView.js";

const row = { kind: "chat", key: "a", name: "Agent <strong>", project: "Build", unreadCount: 4 };
let list, model, change;
beforeEach(() => {
  document.body.innerHTML = '<div id="inbox-list"></div><div id="inbox-add"></div>';
  list = document.querySelector("#inbox-list");
  change = vi.fn();
  model = { groups: { unread: [row], working: [], idle: [], done: [], closed: [] }, hiddenUnread: 0,
    activeKey: "a", expanded: new Set(["unread"]), projects: [{ key: "d/p", name: "Build" }],
    onFilter: change, onToggle: change, onOpen: change, onClear: change, renderTask: (_, render) => render() };
});
it("keeps keyed rows and keyboard focus on redraw, with safe names and live counts", () => {
  renderInboxGroups(list, model);
  expect([...list.querySelectorAll("[data-inbox-group]:not([hidden])")].map(e => e.dataset.inboxGroup))
    .toEqual(["unread", "working", "idle", "done"]);
  expect(list.querySelectorAll('[aria-expanded=true]')).toHaveLength(1);
  const button = list.querySelector(".conversation-row button");
  expect(button.textContent).toContain(row.name);
  expect(button.getAttribute("aria-current")).toBe("page");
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
it("updates the harness on a kept chat row and uses a neutral icon for an unknown provider", () => {
  renderInboxGroups(list, model);
  const button = list.querySelector(".conversation-row button");
  const icon = () => button.querySelector("[data-harness-icon]")?.dataset.harnessIcon;
  expect(icon()).toBe("unknown");
  model.groups.unread = [{ ...row, provider: "claude_adk" }];
  renderInboxGroups(list, model);
  expect(icon()).toBe("claude_adk");
  expect(button.querySelector(".conversation-icon").getAttribute("aria-label")).toBe("Chat, Idle");
});

it("shows hidden unread messages above the groups and exposes both filters", () => {
  renderInboxGroups(list, { ...model, hiddenUnread: 5 });
  expect(list.textContent).toContain("5 unread messages are not shown");
  list.querySelector("[data-inbox-clear]").click();
  expect(change).toHaveBeenCalledTimes(1);
  const project = list.querySelector("[data-inbox-filter=project]");
  project.value = "d/p";
  project.dispatchEvent(new Event("change", { bubbles: true }));
  expect(change).toHaveBeenCalledWith("project", "d/p");
  expect([...list.querySelector("[data-inbox-filter=kind]").options].map(o => o.value)).toEqual(["", "chat", "task"]);
});
it("offers both creation actions through a keyboard menu", () => {
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  const anchor = document.querySelector("#inbox-add");
  mountInboxAdd(anchor, change);
  anchor.querySelector("button").click();
  const actions = [...anchor.querySelectorAll('[role=menuitem]')];
  expect(actions.map(item => item.textContent.trim())).toEqual(["New Agent", "New Task"]);
  actions[1].click();
  expect(change).toHaveBeenCalledWith("task");
  vi.unstubAllGlobals();
});

it("shows the actual status of a row staying in its old group and the agent behind a topic", () => {
  model.groups.unread = [{ ...row, name: "Update rail", agentName: "Tracker", unreadCount: 0, done: true }];
  renderInboxGroups(list, model);
  expect(list.querySelector(".conversation-context").textContent).toBe("Done · Build · Tracker");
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

it("offers Clear Filters without announcing a zero count", () => {
  renderInboxGroups(list, { ...model, kind: "chat" });
  expect(list.querySelector("[data-inbox-clear]").closest("[hidden]")).toBeNull();
  expect(list.querySelector("[role=status]").textContent).toBe("");
  list.querySelector("[data-inbox-clear]").click();
  expect(change).toHaveBeenCalledOnce();
});

it("uses the render time for dates and names the unread badge", () => {
  const now = new Date(2025, 4, 15, 12).getTime();
  model.groups.unread = [{ ...row, lastMessageMs: now }];
  renderInboxGroups(list, { ...model, now });
  expect(list.querySelector("time").textContent).toBe(new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(now));
  expect(list.querySelector('.conversation-count[role=img][aria-label="4 unread"]')).not.toBeNull();
});
