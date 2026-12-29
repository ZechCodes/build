// #1614: watched conversations fall into Unread / Working / Idle / Done,
// filtered by project and kind, with the active row held in place for 5 s
// when it would vanish from an expanded group.
import { describe, expect, it } from "vitest";
import { DONE_VISIBLE_MS, HOLD_MS, createInboxGroups, projectInboxGroups } from "../src/core/inboxGroups.js";

const HOUR = 3600 * 1000;
const NOW = 1_000 * HOUR;
const ALL = new Set(["unread", "working", "idle", "done", "closed"]);

const row = (key, over = {}) => ({
  key, kind: "chat", projectKey: "p1", unreadCount: 0, working: false, done: false,
  doneAtMs: null, lastMessageMs: null, ...over,
});
const opts = (over = {}) => ({ deviceIds: [], projectKeys: [], kinds: [], expanded: ALL, activeKey: null, now: NOW, ...over });
const keys = (result) => Object.fromEntries(Object.entries(result.groups).map(([name, rows]) => [name, rows.map((r) => r.key)]));

describe("unread conversations (#303)", () => {
  const mixed = [
    row("agent-a", { unreadCount: 3 }),
    row("agent-a", { unreadCount: 5, lastMessageMs: NOW }),
    row("task-a", { kind: "task", unreadCount: 1, projectKey: "p2" }),
    row("read", { unreadCount: 0 }),
    row("done", { kind: "task", unreadCount: 9, done: true, doneAtMs: NOW }),
    row("closed", { kind: "task", unreadCount: 9, closed: true, closedAtMs: NOW }),
  ];

  it("counts each unread agent and task once, however many messages wait", () => {
    const result = createInboxGroups().project(mixed, opts());
    expect(result.unreadConversations).toBe(2);
    expect(result.totalUnread).toBe(6);
  });

  it("counts behind collapsed groups and filters, in both groupings", () => {
    const options = opts({ expanded: new Set(), projectKeys: ["p1"], kinds: ["chat"] });
    const result = createInboxGroups().project(mixed, options);
    expect(result.unreadConversations).toBe(2);
    expect(projectInboxGroups(result, [], options).unreadConversations).toBe(2);
  });

  it("counts waiting entries once, even when filtered, folded or also carrying alerts", () => {
    const alerts = { asks: 2, updates: 1 };
    const rows = [
      row("both", { unreadCount: 4, alerts }),
      row("question", { kind: "task", level: "alerts", alerts }),
      row("update", { done: true, alerts: { asks: 0, updates: 1 } }),
      row("muted", { level: "muted", alerts }),
      row("later", { alerts, snooze: { until: new Date(NOW + HOUR).toISOString() } }),
    ];
    const result = createInboxGroups().project(rows, opts({ kinds: ["chat"], expanded: new Set() }));
    expect(result.unreadConversations).toBe(3);
    expect(result.totalUnread).toBe(4);
  });
});

describe("levels and alerts (#578)", () => {
  const asks = { asks: 1, updates: 0 };
  const task = (key, over = {}) => row(key, { kind: "task", level: "alerts", watched: false, ...over });
  const old = { done: true, doneAtMs: NOW - DONE_VISIBLE_MS };

  it("lists a task at Alerts, in Unread while its alert is open, and never a muted one", () => {
    const rows = [task("asking", { alerts: asks }), task("quiet"), task("muted", { level: "muted" }), row("unwatched", { watched: false })];
    const result = createInboxGroups().project(rows, opts());
    expect(keys(result)).toMatchObject({ unread: ["asking"], idle: ["quiet"] });
    expect(result.matchCount).toBe(2);
    expect(result.totalUnread).toBe(0);
  });

  it("lists a muted row only for an alert passed up to the user, finished or not, and snoozed under Snoozed", () => {
    const muted = { level: "muted", alerts: asks, passedUp: true };
    const rows = [task("asks", muted), task("finished", { ...old, ...muted }), task("parent", { ...muted, passedUp: false }),
      task("later", { ...muted, snooze: { until: new Date(NOW + 60_000).toISOString() } })];
    const result = createInboxGroups().project(rows, opts());
    expect(keys(result)).toMatchObject({ unread: ["asks", "finished"], snoozed: ["later"] });
    expect(result.unreadConversations).toBe(2);
    expect(result.matchCount).toBe(3);
    expect(projectInboxGroups(result, [], opts()).matchedRows.map((r) => r.key)).toEqual(["asks", "finished"]);
  });

  it.each(["alerts", "messages"])("brings a finished task at %s up only while its alert is open", (level) => {
    const at = { level, watched: level === "messages" };
    const rows = [task("asks", { ...old, ...at, alerts: asks }), task("aged", { ...old, ...at }), task("recent", { ...at, done: true, doneAtMs: NOW })];
    const result = createInboxGroups().project(rows, opts());
    expect(keys(result)).toMatchObject({ unread: ["asks"], idle: [], done: ["recent"] });
    expect(projectInboxGroups(result, [], opts()).matchedRows.map((r) => r.key)).toEqual(["asks"]);
  });
});

describe("classification", () => {
  it("keeps a discarded task out of Done and Unread while retaining recent history", () => {
    const closed = row("closed", { kind: "task", closed: true, closedAtMs: NOW, unreadCount: 3 });
    const done = row("completed", { kind: "task", done: true, doneAtMs: NOW });
    const result = createInboxGroups().project([closed, done], opts());
    expect(result.groups.done).toEqual([done]);
    expect(result.groups.closed).toEqual([closed]);
    expect(result.totalUnread).toBe(0);
    expect(result.nextAt).toBe(NOW + DONE_VISIBLE_MS);
  });

  it("puts finished rows in Done and gives unread priority over working", () => {
    const rows = [
      row("u", { unreadCount: 2, working: true }),
      row("d", { done: true, doneAtMs: NOW - HOUR, working: true }),
      row("w", { working: true }),
      row("i"),
    ];
    expect(keys(createInboxGroups().project(rows, opts()))).toEqual({
      unread: ["u"], working: ["w"], idle: ["i"], snoozed: [], done: ["d"], closed: [],
    });
  });

  it.each(["chat", "task"])("excludes a completed %s from Unread and filtered totals until reopened", kind => {
    const groups = createInboxGroups();
    const finished = row("finished", { kind, unreadCount: 3, done: true, doneAtMs: NOW });
    const old = { ...finished, key: "old", doneAtMs: NOW - DONE_VISIBLE_MS };
    const rows = [finished, old, row("open", { unreadCount: 2, projectKey: "p2" })];
    const result = groups.project(rows, opts({ projectKeys: ["p1"] }));
    expect(keys(result)).toEqual({ unread: [], working: [], idle: [], snoozed: [], done: ["finished"], closed: [] });
    expect(result.totalUnread).toBe(2);
    expect(result.hiddenUnread).toBe(2);
    expect(result.nextAt).toBe(NOW + DONE_VISIBLE_MS);
    const reopened = groups.project([{ ...finished, done: false }], opts());
    expect(keys(reopened).unread).toEqual(["finished"]);
    expect(reopened.totalUnread).toBe(3);
  });

  it("shows done for 72 h from completion, then omits it", () => {
    const rows = [
      row("fresh", { done: true, doneAtMs: NOW - DONE_VISIBLE_MS + 1 }),
      row("expired", { done: true, doneAtMs: NOW - DONE_VISIBLE_MS }),
    ];
    const result = createInboxGroups().project(rows, opts());
    expect(keys(result).done).toEqual(["fresh"]);
    expect(Object.values(result.groups).flat().map((r) => r.key)).not.toContain("expired");
    expect(result.nextAt).toBe(NOW + 1);
  });

  it("omits read Done rows without evidence they finished in the last 72 hours", () => {
    const result = createInboxGroups().project([row("d", { done: true })], opts());
    expect(keys(result).done).toEqual([]);
    expect(result.nextAt).toBeNull();
  });

  it("returns the original row objects", () => {
    const r = row("a");
    expect(createInboxGroups().project([r], opts()).groups.idle[0]).toBe(r);
  });

  it("dedups by key, keeping the latest message and counting it once", () => {
    const older = row("a", { unreadCount: 2, lastMessageMs: 1 });
    const newer = row("a", { unreadCount: 3, lastMessageMs: 2 });
    const result = createInboxGroups().project([older, newer, row("b", { lastMessageMs: 5 })], opts());
    expect(result.groups.unread).toEqual([newer]);
    expect(keys(result).idle).toEqual(["b"]);
    expect(result.totalUnread).toBe(3);
  });

  it("keeps the first of duplicates with the same or no message time", () => {
    const first = row("a");
    const second = row("a");
    expect(createInboxGroups().project([first, second], opts()).groups.idle).toEqual([first]);
  });
});

describe("ordering", () => {
  it("sorts by last message descending, undated last, ties stable", () => {
    const rows = [row("none1"), row("t1", { lastMessageMs: 10 }), row("new", { lastMessageMs: 30 }),
      row("none2"), row("t2", { lastMessageMs: 10 })];
    expect(keys(createInboxGroups().project(rows, opts())).idle).toEqual(["new", "t1", "t2", "none1", "none2"]);
  });

  it("ignores working, unread size and completion time when sorting", () => {
    const rows = [
      row("a", { unreadCount: 9, lastMessageMs: 1 }),
      row("b", { unreadCount: 1, lastMessageMs: 2 }),
    ];
    expect(keys(createInboxGroups().project(rows, opts())).unread).toEqual(["b", "a"]);
  });
});

describe("filters and counts", () => {
  const rows = [
    row("p1chat", { unreadCount: 2 }),
    row("p1task", { kind: "task", unreadCount: 3 }),
    row("p2chat", { projectKey: "p2", unreadCount: 4 }),
    row("p2idle", { projectKey: "p2" }),
  ];

  it("filters by project", () => {
    const result = createInboxGroups().project(rows, opts({ projectKeys: ["p2"] }));
    expect(keys(result)).toEqual({ unread: ["p2chat"], working: [], idle: ["p2idle"], snoozed: [], done: [], closed: [] });
    expect(result.totalUnread).toBe(9);
    expect(result.hiddenUnread).toBe(5);
  });

  it("filters by kind", () => {
    const result = createInboxGroups().project(rows, opts({ kinds: ["task"] }));
    expect(keys(result).unread).toEqual(["p1task"]);
    expect(result.hiddenUnread).toBe(6);
  });

  it("combines project and kind", () => {
    const result = createInboxGroups().project(rows, opts({ projectKeys: ["p1"], kinds: ["chat"] }));
    expect(keys(result).unread).toEqual(["p1chat"]);
    expect(result.hiddenUnread).toBe(7);
  });

  it("filters by device and combines it with project and kind", () => {
    const mixed = [...rows.map(one => ({ ...one, deviceId: "d1" })),
      row("d2chat", { deviceId: "d2", unreadCount: 1 }), row("d2task", { deviceId: "d2", kind: "task" })];
    const onDevice = createInboxGroups().project(mixed, opts({ deviceIds: ["d2"] }));
    expect(keys(onDevice)).toEqual({ unread: ["d2chat"], working: [], idle: ["d2task"], snoozed: [], done: [], closed: [] });
    expect(onDevice.hiddenUnread).toBe(9);
    const combined = createInboxGroups().project(mixed, opts({ deviceIds: ["d1"], projectKeys: ["p2"], kinds: ["chat"] }));
    expect(keys(combined)).toEqual({ unread: ["p2chat"], working: [], idle: ["p2idle"], snoozed: [], done: [], closed: [] });
  });

  it("counts the conversations that match the filters, whichever groups are open", () => {
    const aged = row("aged", { done: true, doneAtMs: NOW - DONE_VISIBLE_MS });
    const all = createInboxGroups().project([...rows, aged], opts({ expanded: new Set() }));
    expect(all.matchCount).toBe(4);
    expect(createInboxGroups().project(rows, opts({ projectKeys: ["p2"] })).matchCount).toBe(2);
  });

  it("has nothing hidden without filters", () => {
    const result = createInboxGroups().project(rows, opts());
    expect(result.totalUnread).toBe(9);
    expect(result.hiddenUnread).toBe(0);
  });

  it("does not count unread of a collapsed group as hidden", () => {
    const result = createInboxGroups().project(rows, opts({ expanded: new Set() }));
    expect(result.hiddenUnread).toBe(0);
    expect(result.groups.unread).toHaveLength(3);
  });
});

describe("active-row hold", () => {
  const collapsedIdle = new Set(["unread", "working", "done"]);
  const at = (now, activeKey = "a", over = {}) => opts({ activeKey, expanded: collapsedIdle, now, ...over });
  const working = (key, over = {}) => row(key, { working: true, ...over });

  it("stops counting a read chat held in Unread as soon as its last alert clears", () => {
    const groups = createInboxGroups();
    const waiting = groups.project([row("a", { alerts: { asks: 1, updates: 0 } })], at(NOW));
    expect(waiting.unreadConversations).toBe(1);
    const held = groups.project([row("a")], at(NOW + 1));
    expect(keys(held).unread).toEqual(["a"]);
    expect(held.unreadConversations).toBe(0);
  });

  it("holds the active row indefinitely while it stays active", () => {
    const groups = createInboxGroups();
    groups.project([working("a")], at(NOW));
    for (const now of [NOW + 100, NOW + 30_000, NOW + 600_000]) {
      const held = groups.project([row("a")], at(now));
      expect(keys(held)).toEqual({ unread: [], working: ["a"], idle: [], snoozed: [], done: [], closed: [] });
      expect(held.nextAt).toBeNull();
    }
  });

  it("releases the hold 5 s after the user navigates away", () => {
    const groups = createInboxGroups();
    groups.project([working("a")], at(NOW));
    groups.project([row("a")], at(NOW + 30_000));
    const navigated = groups.project([row("a")], at(NOW + 40_000, "b"));
    expect(keys(navigated).working).toEqual(["a"]);
    expect(navigated.nextAt).toBe(NOW + 40_000 + HOLD_MS);
    expect(keys(groups.project([row("a")], at(NOW + 40_000 + HOLD_MS - 1, "b"))).working).toEqual(["a"]);
    const released = groups.project([row("a")], at(NOW + 40_000 + HOLD_MS, "b"));
    expect(keys(released)).toEqual({ unread: [], working: [], idle: ["a"], snoozed: [], done: [], closed: [] });
    expect(released.nextAt).toBeNull();
  });

  it("treats no active row as navigating away", () => {
    const groups = createInboxGroups();
    groups.project([working("a")], at(NOW));
    groups.project([row("a")], at(NOW + 1));
    expect(groups.project([row("a")], at(NOW + 2, null)).nextAt).toBe(NOW + 2 + HOLD_MS);
  });

  it("holds a change that first arrives within 5 s of navigating away", () => {
    const groups = createInboxGroups();
    groups.project([working("a")], at(NOW));
    expect(keys(groups.project([working("a")], at(NOW + 1000, "b"))).working).toEqual(["a"]);
    const late = groups.project([row("a")], at(NOW + 3000, "b"));
    expect(keys(late).working).toEqual(["a"]);
    expect(late.nextAt).toBe(NOW + 1000 + HOLD_MS);
    expect(keys(groups.project([row("a")], at(NOW + 1000 + HOLD_MS, "b"))).idle).toEqual(["a"]);
  });

  it("does not hold a change arriving 5 s or more after navigating away", () => {
    const groups = createInboxGroups();
    groups.project([working("a")], at(NOW));
    groups.project([working("a")], at(NOW + 1000, "b"));
    expect(keys(groups.project([row("a")], at(NOW + 1000 + HOLD_MS, "b"))).idle).toEqual(["a"]);
  });

  it("immediately removes a completed row from Unread, even during a hold", () => {
    const groups = createInboxGroups();
    const active = opts({ activeKey: "a", expanded: new Set(["unread"]) });
    const unread = row("a", { unreadCount: 2 });
    groups.project([unread], active);
    expect(keys(groups.project([row("a")], active)).unread).toEqual(["a"]);
    const finished = { ...unread, done: true, doneAtMs: NOW };
    expect(keys(groups.project([finished], active)).done).toEqual(["a"]);
    expect(keys(groups.project([unread], active)).unread).toEqual(["a"]);
    expect(keys(groups.project([finished], active)).unread).toEqual([]);
  });

  it.each(["unread", "done"])("moves a newly Closed task out of %s during the navigation grace period", (from) => {
    const groups = createInboxGroups();
    const expanded = new Set([from]);
    const previous = row("a", { kind: "task", unreadCount: 2, done: from === "done", doneAtMs: NOW });
    expect(keys(groups.project([previous], at(NOW, "a", { expanded })))[from]).toEqual(["a"]);
    groups.project([previous], at(NOW + 1, "b", { expanded }));
    const closed = { ...previous, done: false, closed: true, closedAtMs: NOW + 2 };
    const result = groups.project([closed], at(NOW + 2, "b", { expanded }));
    expect(keys(result)).toEqual({ unread: [], working: [], idle: [], snoozed: [], done: [], closed: ["a"] });
    expect(result.totalUnread).toBe(0);
  });

  it("holds an active done row that ages out until 5 s after navigation", () => {
    const groups = createInboxGroups();
    const done = row("a", { done: true, doneAtMs: NOW - DONE_VISIBLE_MS + 10 });
    expect(groups.project([done], at(NOW)).nextAt).toBe(NOW + 10);
    const aged = groups.project([done], at(NOW + 60_000));
    expect(keys(aged).done).toEqual(["a"]);
    expect(aged.nextAt).toBeNull();
    groups.project([done], at(NOW + 61_000, "b"));
    expect(keys(groups.project([done], at(NOW + 61_000 + HOLD_MS, "b"))).done).toEqual([]);
  });

  it("returns to indefinite when the user comes back during the 5 s", () => {
    const groups = createInboxGroups();
    groups.project([working("a")], at(NOW));
    groups.project([row("a")], at(NOW + 1));
    groups.project([row("a")], at(NOW + 2, "b"));
    const back = groups.project([row("a")], at(NOW + 3));
    expect(back.nextAt).toBeNull();
    expect(keys(groups.project([row("a")], at(NOW + 60_000))).working).toEqual(["a"]);
  });

  it("does not hold a row moving into an expanded group", () => {
    const groups = createInboxGroups();
    groups.project([working("a")], opts({ activeKey: "a" }));
    expect(keys(groups.project([row("a")], opts({ activeKey: "a" }))).idle).toEqual(["a"]);
  });

  it("does not hold a row that was never active", () => {
    const groups = createInboxGroups();
    groups.project([working("a")], at(NOW, "b"));
    expect(keys(groups.project([row("a")], at(NOW + 1, "b"))).idle).toEqual(["a"]);
  });

  it("does not hold a row leaving a collapsed group", () => {
    const groups = createInboxGroups();
    const expanded = new Set(["unread", "done"]);
    groups.project([working("a")], at(NOW, "a", { expanded }));
    expect(keys(groups.project([row("a")], at(NOW + 1, "a", { expanded }))).idle).toEqual(["a"]);
  });

  it("cancels the hold when the row returns to its group", () => {
    const groups = createInboxGroups();
    const expanded = new Set(["unread", "working", "idle"]);
    groups.project([working("a")], at(NOW, "a", { expanded }));
    groups.project([row("a", { done: true, doneAtMs: NOW })], at(NOW + 1, "a", { expanded }));
    expect(keys(groups.project([working("a")], at(NOW + 2, "a", { expanded }))).working).toEqual(["a"]);
    // Now shown in working, leaving to expanded idle is an ordinary move.
    expect(keys(groups.project([row("a")], at(NOW + 3, "a", { expanded }))).idle).toEqual(["a"]);
  });

  it("keeps holding in the first group when a held row moves between hidden places", () => {
    const groups = createInboxGroups();
    const expanded = new Set(["unread", "working"]);
    groups.project([working("a")], at(NOW, "a", { expanded }));
    groups.project([row("a")], at(NOW + 1, "a", { expanded }));
    expect(keys(groups.project([row("a", { done: true, doneAtMs: NOW })], at(NOW + 2, "a", { expanded }))).working).toEqual(["a"]);
  });

  it("shows the latest row data while held, sorted by its latest message, never duplicated", () => {
    const groups = createInboxGroups();
    groups.project([working("a", { lastMessageMs: 1 }), working("b", { lastMessageMs: 5 })], at(NOW));
    const latest = row("a", { lastMessageMs: 9 });
    const held = groups.project([latest, working("b", { lastMessageMs: 5 }), latest], at(NOW + 1));
    expect(held.groups.working).toEqual([latest, expect.objectContaining({ key: "b" })]);
    expect(Object.values(held.groups).flat().filter((r) => r.key === "a")).toHaveLength(1);
  });

  it("runs an independent 5 s for each row the user leaves", () => {
    const groups = createInboxGroups();
    groups.project([working("a"), working("b")], at(NOW, "a"));
    groups.project([row("a"), working("b")], at(NOW + 1000, "a"));
    groups.project([row("a"), working("b")], at(NOW + 2000, "b"));
    groups.project([row("a"), row("b")], at(NOW + 3000, "b"));
    const both = groups.project([row("a"), row("b")], at(NOW + 4000, "c"));
    expect(keys(both).working).toEqual(["a", "b"]);
    expect(both.nextAt).toBe(NOW + 2000 + HOLD_MS);
    const one = groups.project([row("a"), row("b")], at(NOW + 2000 + HOLD_MS, "c"));
    expect(keys(one).working).toEqual(["b"]);
    expect(one.nextAt).toBe(NOW + 4000 + HOLD_MS);
    expect(keys(groups.project([row("a"), row("b")], at(NOW + 4000 + HOLD_MS, "c"))).working).toEqual([]);
  });

  it("lets unread promotion override a hold immediately, even into a collapsed group", () => {
    const groups = createInboxGroups();
    const expanded = new Set(["working"]);
    groups.project([working("a")], at(NOW, "a", { expanded }));
    groups.project([row("a")], at(NOW + 1, "a", { expanded }));
    const promoted = groups.project([row("a", { unreadCount: 1 })], at(NOW + 2, "a", { expanded }));
    expect(keys(promoted)).toEqual({ unread: ["a"], working: [], idle: [], snoozed: [], done: [], closed: [] });
    const next = groups.project([row("a", { unreadCount: 2 })], at(NOW + 3, "a", { expanded }));
    expect(keys(next).unread).toEqual(["a"]);
    expect(expanded).toEqual(new Set(["working"]));
  });

  it("does not start a hold for an unread promotion", () => {
    const groups = createInboxGroups();
    const expanded = new Set(["working"]);
    groups.project([working("a")], at(NOW, "a", { expanded }));
    expect(keys(groups.project([row("a", { unreadCount: 1 })], at(NOW + 1, "a", { expanded }))).unread).toEqual(["a"]);
  });

  it("drops a held row immediately when it is unwatched", () => {
    const groups = createInboxGroups();
    groups.project([working("a")], at(NOW));
    groups.project([row("a")], at(NOW + 1));
    const unwatched = groups.project([], at(NOW + 2));
    expect(Object.values(unwatched.groups).flat()).toEqual([]);
    expect(keys(groups.project([row("a")], at(NOW + 3))).idle).toEqual(["a"]);
  });

  it("preserves a hold across matching filter changes until filtered out", () => {
    const groups = createInboxGroups();
    groups.project([working("a")], at(NOW));
    groups.project([row("a")], at(NOW + 1));
    const filter = (ms, over) => keys(groups.project([row("a")], at(NOW + ms, "a", over)));
    expect(filter(2, { kinds: ["chat"] }).working).toEqual(["a"]);
    expect(filter(3, { kinds: ["chat"], projectKeys: ["p1"] }).working).toEqual(["a"]);
    expect(filter(4, { projectKeys: ["p2"] }).working).toEqual([]);
    expect(filter(5, {}).idle).toEqual(["a"]);
  });

  it("drops a hold when its group is collapsed", () => {
    const groups = createInboxGroups();
    groups.project([working("a")], at(NOW));
    groups.project([row("a")], at(NOW + 1, "b"));
    const collapsed = groups.project([row("a")], at(NOW + 2, "b", { expanded: new Set() }));
    expect(keys(collapsed).idle).toEqual(["a"]);
    expect(collapsed.nextAt).toBeNull();
  });

  it("reports the earliest of hold and done expiries", () => {
    const groups = createInboxGroups();
    const done = row("d", { done: true, doneAtMs: NOW - DONE_VISIBLE_MS + 9000 });
    groups.project([working("a"), done], at(NOW));
    groups.project([row("a"), done], at(NOW + 1));
    expect(groups.project([row("a"), done], at(NOW + 2, "b")).nextAt).toBe(NOW + 2 + HOLD_MS);
    expect(groups.project([row("a"), row("d", { done: true, doneAtMs: NOW - DONE_VISIBLE_MS + 3000 })], at(NOW + 3, "b")).nextAt).toBe(NOW + 3000);
  });

  it("leaves the caller's rows and expanded set untouched", () => {
    const rows = Object.freeze([Object.freeze(row("b", { lastMessageMs: 1 })), Object.freeze(row("a", { lastMessageMs: 2 }))]);
    const expanded = new Set(["idle"]);
    createInboxGroups().project(rows, opts({ expanded }));
    expect([...expanded]).toEqual(["idle"]);
  });
});

it("lets a selected row leave Unread when its last alert is snoozed", () => {
  const groups = createInboxGroups();
  const options = opts({ activeKey: "a", expanded: new Set(["unread"]) });
  const active = groups.project([row("a", { alerts: { asks: 1, updates: 0 } })], options);
  expect(active.unreadConversations).toBe(1);
  const result = groups.project([row("a", { hasSnoozedAlert: true })], options);
  expect(result.unreadConversations).toBe(0);
  expect(result.unreadRows).toEqual([]);
  expect(keys(result)).toMatchObject({ unread: [], idle: ["a"] });
});

it("still holds the row after reading an unrelated message beside a snoozed alert", () => {
  const groups = createInboxGroups();
  const options = opts({ activeKey: "a", expanded: new Set(["unread"]) });
  const quiet = row("a", { hasSnoozedAlert: true });
  const unread = groups.project([{ ...quiet, unreadCount: 1 }], options);
  expect(unread.unreadConversations).toBe(1);
  const result = groups.project([quiet], options);
  expect(keys(result)).toMatchObject({ unread: ["a"], idle: [] });
  expect(result.unreadConversations).toBe(0);
});
