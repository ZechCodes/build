import { expect, it } from "vitest";
import { DONE_VISIBLE_MS, createInboxGroups, projectInboxGroups } from "../src/core/inboxGroups.js";
import { watchedTaskEntries } from "../src/core/watchedTaskRows.js";

const now = Date.parse("2027-01-01T12:00:00Z");
const project = { deviceId: "d", projectKey: "d/p", id: "p", name: "Build" };
const first = "2026-12-01T00:00:00.000000001Z";
const second = "2026-12-01T00:00:00.000000002Z";
const row = (key, over = {}) => ({ ...project, key, kind: "chat", inbox_pinned_at: first, unreadCount: 0, ...over });
const options = { expanded: new Set(["unread", "pinned"]), now };
const views = (rows, filters = {}) => {
  const status = createInboxGroups().project(rows, { ...options, ...filters });
  return [status, projectInboxGroups(status, [project], filters)];
};
const keys = (rows) => rows.map(({ key }) => key);

it("orders by pin time then key, retaining old, closed and muted pins just once in both views", () => {
  const old = now - DONE_VISIBLE_MS - 100;
  const rows = [
    row("done", { done: true, doneAtMs: old, lastMessageMs: old }),
    row("closed", { kind: "task", closed: true, closedAtMs: old, lastMessageMs: old + 1 }),
    row("undated", { level: "muted", working: true }),
    row("active", { inbox_pinned_at: second, lastMessageMs: now, unreadCount: 2 }),
    row("done", { done: true, doneAtMs: old, lastMessageMs: old - 1 }),
    row("ordinary", { inbox_pinned_at: undefined, lastMessageMs: now + 1 }),
  ];
  for (const view of views(rows)) {
    expect(keys(view.groups.pinned)).toEqual(["closed", "done", "undated", "active"]);
    expect(keys(Object.values(view.groups).flat())).toEqual(["closed", "done", "undated", "active", "ordinary"]);
    expect(view.matchCount).toBe(5);
  }
});

it("keeps every filter and counts unread pins before filtering, including alerts", () => {
  const rows = [
    row("shown", { kind: "task", unreadCount: 2 }),
    row("agent", { alerts: { asks: 1, updates: 0 } }),
    row("elsewhere", { kind: "task", projectKey: "d/q", unreadCount: 1 }),
    row("remote", { kind: "task", deviceId: "other", unreadCount: 3 }),
  ];
  for (const view of views(rows, { deviceIds: ["d"], projectKeys: ["d/p"], kinds: ["task"] })) {
    expect(view.groups).toMatchObject({ pinned: [rows[0]] });
    expect(view).toMatchObject({ totalUnread: 6, hiddenUnread: 4, matchCount: 1, unreadConversations: 4 });
    expect(view.unreadRows).toEqual(rows);
  }
});

it("keeps a muted, snoozed task among the pins and schedules the exact snooze deadline", () => {
  const snooze = { until: new Date(now + 1000).toISOString() };
  const rows = [row("quiet", { kind: "task", level: "muted", snooze })];
  const [status, projects] = views(rows);
  expect(status.groups.snoozed).toEqual([]);
  expect(status.groups.pinned).toEqual(rows);
  expect(projects.groups.pinned).toEqual(rows);
  expect(projects.matchCount).toBe(1);
  expect(projects.nextAt).toBe(now + 1000);
  for (const view of views(rows, { now: projects.nextAt })) expect(view.groups.pinned).toEqual(rows);
});

it.each(["activeKey", "engagedKey"])("moves a row with %s immediately on pin and unpin, even out of a hold", (key) => {
  const grouping = createInboxGroups();
  const draw = fields => grouping.project([row("a", fields)], { ...options, [key]: "a" }).groups;
  draw({ inbox_pinned_at: undefined, unreadCount: 2 });
  expect(draw({ inbox_pinned_at: undefined }).unread).toHaveLength(1);
  expect(draw({})).toMatchObject({ pinned: [{ key: "a" }], unread: [], idle: [] });
  expect(draw({ inbox_pinned_at: undefined }).idle).toHaveLength(1);
  expect(draw({ done: true }).pinned).toHaveLength(1);
  expect(draw({ done: true, inbox_pinned_at: undefined }).pinned).toBeUndefined();
});

it("includes a muted task from the cached list without making it watched or unread", () => {
  const task = { id: "t", status: "done", title: "Quiet", watched: false, level: "muted", inbox_pinned_at: first, unread_count: 4 };
  const entries = watchedTaskEntries([{ project, tasks: [task] }], { includeFinished: true });
  expect(entries).toMatchObject([{ taskId: "t", inbox_pinned_at: first, watched: false, unreadCount: 0 }]);
});

it("ignores new messages when ordering pins and puts a fresh pin after the remaining ones", () => {
  const firstPin = row("a", { lastMessageMs: 1 });
  const lastPin = row("b", { lastMessageMs: 2, inbox_pinned_at: second });
  const pins = (a, b) => views([a, b]).map(({ groups }) => keys(groups.pinned));
  expect(pins(firstPin, lastPin)).toEqual([["a", "b"], ["a", "b"]]);
  expect(pins(firstPin, { ...lastPin, lastMessageMs: now, unreadCount: 1 })).toEqual([["a", "b"], ["a", "b"]]);
  expect(pins({ ...firstPin, inbox_pinned_at: undefined }, lastPin)).toEqual([["b"], ["b"]]);
  const fresh = { ...firstPin, inbox_pinned_at: "2026-12-02T00:00:00.000000000Z" };
  expect(pins(fresh, lastPin)).toEqual([["b", "a"], ["b", "a"]]);
});

it("returns an indefinitely snoozed pin to Snoozed on unpin even while it is selected", () => {
  const grouping = createInboxGroups();
  const quiet = row("a", { snooze: { until: null } });
  const selected = { ...options, activeKey: "a" };
  expect(grouping.project([quiet], selected).groups.pinned).toEqual([quiet]);
  const released = { ...quiet, inbox_pinned_at: undefined };
  const status = grouping.project([released], selected);
  expect(status.groups.snoozed).toEqual([released]);
  expect(status.groups.pinned).toBeUndefined();
  expect(projectInboxGroups(status, [project], {}).matchCount).toBe(0);
});
