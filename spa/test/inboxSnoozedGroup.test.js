// #343: everything snoozed stands under Snoozed until its snooze ends, watched
// or not, and comes back by itself at the end.
import { describe, expect, it } from "vitest";
import { createInboxGroups, projectInboxGroups } from "../src/core/inboxGroups.js";

const MINUTE = 60_000;
const NOW = Date.parse("2026-12-22T12:00:00Z");
const ALL = new Set(["unread", "working", "idle", "snoozed", "done", "closed"]);
const until = (ms) => ({ until: new Date(ms).toISOString() });
const row = (key, over = {}) => ({ key, kind: "chat", projectKey: "p1", unreadCount: 0, working: false, done: false,
  doneAtMs: null, lastMessageMs: null, ...over });
const opts = (over = {}) => ({ deviceIds: [], projectKeys: [], kinds: [], expanded: ALL, activeKey: null, now: NOW, ...over });
const groupOf = (result, key) => Object.keys(result.groups).find((name) => result.groups[name].some((one) => one.key === key)) ?? null;

describe("the Snoozed group", () => {
  it("takes a snoozed row whatever else is true of it", () => {
    const snooze = until(NOW + MINUTE);
    const rows = [row("working", { working: true, snooze }), row("done", { done: true, doneAtMs: NOW - 90 * 24 * 60 * MINUTE, snooze }),
      row("closed", { kind: "task", closed: true, closedAtMs: NOW, snooze }), row("idle", { snooze: { until: null } }),
      row("unwatched", { watched: false, snooze })];
    const result = createInboxGroups().project(rows, opts());
    expect(result.groups.snoozed.map((one) => one.key)).toEqual(rows.map((one) => one.key));
  });

  it("lists an unwatched row only while it is snoozed", () => {
    const groups = createInboxGroups();
    const rows = [row("a", { watched: false, snooze: until(NOW + MINUTE) }), row("b", { watched: false })];
    expect(groupOf(groups.project(rows, opts()), "a")).toBe("snoozed");
    expect(groupOf(groups.project(rows, opts()), "b")).toBe(null);
    expect(groupOf(groups.project(rows, opts({ now: NOW + MINUTE })), "a")).toBe(null);
  });

  it("names the next end, and gives the row back at that moment with nothing new arriving", () => {
    const groups = createInboxGroups();
    const rows = [row("a", { working: true, snooze: until(NOW + MINUTE) }), row("b", { snooze: until(NOW + 5 * MINUTE) }),
      row("c", { snooze: { until: null } })];
    const first = groups.project(rows, opts());
    expect(first.nextAt).toBe(NOW + MINUTE);
    const second = groups.project(rows, opts({ now: first.nextAt }));
    expect(groupOf(second, "a")).toBe("working");
    expect(groupOf(second, "b")).toBe("snoozed");
    expect(second.nextAt).toBe(NOW + 5 * MINUTE);
    const third = groups.project(rows, opts({ now: second.nextAt }));
    expect(groupOf(third, "c")).toBe("snoozed");
    expect(third.nextAt).toBe(null);
  });

  it("names an end hidden by a filter, since totals cover hidden rows", () => {
    const rows = [row("a", { projectKey: "p2", snooze: until(NOW + MINUTE) })];
    expect(createInboxGroups().project(rows, opts({ projectKeys: ["p1"] })).nextAt).toBe(NOW + MINUTE);
  });

  it("moves the open row at once when it is snoozed and when it is unsnoozed", () => {
    const groups = createInboxGroups();
    const open = opts({ activeKey: "a", expanded: new Set(["unread", "idle"]) });
    groups.project([row("a")], open);
    expect(groupOf(groups.project([row("a", { snooze: { until: null } })], open), "a")).toBe("snoozed");
    expect(groupOf(groups.project([row("a")], open), "a")).toBe("idle");
    const inSnoozed = opts({ activeKey: "a", expanded: new Set(["snoozed"]) });
    groups.project([row("a", { snooze: { until: null } })], inSnoozed);
    expect(groupOf(groups.project([row("a")], inSnoozed), "a")).toBe("idle");
  });
});

describe("Inbox grouped by project hides what is snoozed (#420)", () => {
  const catalog = [{ projectKey: "p1", deviceId: "d1" }];
  const byProject = (groups, rows, over = {}, listed = catalog) =>
    projectInboxGroups(groups.project(rows, opts(over)), listed, opts(over));
  const keysIn = (result) => result.groups["project:p1"]?.map((one) => one.key);
  const ENDS = { timed: until(NOW + MINUTE), indefinite: { until: null } };

  it.each(Object.entries(ENDS))("leaves out %s snoozes of tasks and chats, and every count of them", (_name, snooze) => {
    const rows = [row("chat", { snooze }), row("task", { kind: "task", snooze }), row("unwatched", { watched: false, snooze }),
      row("working", { working: true, snooze }), row("open", { unreadCount: 2 })];
    const groups = createInboxGroups();
    const result = byProject(groups, rows);
    expect(keysIn(result)).toEqual(["open"]);
    expect(result.matchedRows.map((one) => one.key)).toEqual(["open"]);
    expect(result.matchCount).toBe(1);
    expect(result.totalUnread).toBe(2);
    expect(groups.project(rows, opts()).groups.snoozed.map((one) => one.key)).toEqual(["chat", "task", "unwatched", "working"]);
  });

  it("keeps a listed project whose rows are all snoozed, and drops it under a type filter or without a listing", () => {
    const rows = [row("a", { snooze: { until: null } })];
    expect(byProject(createInboxGroups(), rows).groups).toEqual({ "project:p1": [] });
    expect(byProject(createInboxGroups(), rows, { kinds: ["chat"] }).groups).toEqual({});
    expect(byProject(createInboxGroups(), rows, {}, []).groups).toEqual({});
  });

  it("names the next end while the row is hidden, and lists the row at that moment with nothing new arriving", () => {
    const groups = createInboxGroups();
    const rows = [row("chat", { snooze: until(NOW + MINUTE) }), row("task", { kind: "task", snooze: until(NOW + 5 * MINUTE) }),
      row("held", { snooze: { until: null } }), row("unwatched", { watched: false, snooze: until(NOW + MINUTE) }),
      row("finished", { kind: "task", done: true, doneAtMs: NOW, snooze: until(NOW + MINUTE) })];
    const before = byProject(groups, rows);
    expect(keysIn(before)).toEqual([]);
    expect(before.nextAt).toBe(NOW + MINUTE);
    const first = byProject(groups, rows, { now: before.nextAt });
    expect(keysIn(first)).toEqual(["chat"]);
    expect(first.nextAt).toBe(NOW + 5 * MINUTE);
    expect(keysIn(byProject(groups, rows, { now: first.nextAt }))).toEqual(["chat", "task"]);
  });

  it("hides the open row at once when it is snoozed and returns it at once when it is unsnoozed", () => {
    const groups = createInboxGroups();
    const open = { activeKey: "a" };
    expect(keysIn(byProject(groups, [row("a")], open))).toEqual(["a"]);
    expect(keysIn(byProject(groups, [row("a", { snooze: { until: null } })], open))).toEqual([]);
    expect(keysIn(byProject(groups, [row("a")], open))).toEqual(["a"]);
  });
});
