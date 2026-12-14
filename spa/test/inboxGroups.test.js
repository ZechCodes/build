// #1614: watched conversations fall into Unread / Working / Idle / Done,
// filtered by project and kind, with the active row held in place for 5 s
// when it would vanish from an expanded group.
import { describe, expect, it } from "vitest";
import { DONE_VISIBLE_MS, HOLD_MS, createInboxGroups } from "../src/core/inboxGroups.js";

const HOUR = 3600 * 1000;
const NOW = 1_000 * HOUR;
const ALL = new Set(["unread", "working", "idle", "done"]);

const row = (key, over = {}) => ({
  key, kind: "chat", projectKey: "p1", unreadCount: 0, working: false, done: false,
  doneAtMs: null, lastMessageMs: null, ...over,
});
const opts = (over = {}) => ({ projectKey: null, kind: null, expanded: ALL, activeKey: null, now: NOW, ...over });
const keys = (result) => Object.fromEntries(Object.entries(result.groups).map(([name, rows]) => [name, rows.map((r) => r.key)]));

describe("classification", () => {
  it("puts unread first, then done, then working, else idle", () => {
    const rows = [
      row("u", { unreadCount: 2, working: true, done: true, doneAtMs: NOW - HOUR }),
      row("d", { done: true, doneAtMs: NOW - HOUR, working: true }),
      row("w", { working: true }),
      row("i"),
    ];
    expect(keys(createInboxGroups().project(rows, opts()))).toEqual({
      unread: ["u"], working: ["w"], idle: ["i"], done: ["d"],
    });
  });

  it("keeps unread even when done long ago", () => {
    const rows = [row("old", { unreadCount: 1, done: true, doneAtMs: NOW - 30 * 24 * HOUR })];
    expect(keys(createInboxGroups().project(rows, opts())).unread).toEqual(["old"]);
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

  it("keeps a done row with unknown completion visible without an expiry", () => {
    const result = createInboxGroups().project([row("d", { done: true })], opts());
    expect(keys(result).done).toEqual(["d"]);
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
    const result = createInboxGroups().project(rows, opts({ projectKey: "p2" }));
    expect(keys(result)).toEqual({ unread: ["p2chat"], working: [], idle: ["p2idle"], done: [] });
    expect(result.totalUnread).toBe(9);
    expect(result.hiddenUnread).toBe(5);
  });

  it("filters by kind", () => {
    const result = createInboxGroups().project(rows, opts({ kind: "task" }));
    expect(keys(result).unread).toEqual(["p1task"]);
    expect(result.hiddenUnread).toBe(6);
  });

  it("combines project and kind", () => {
    const result = createInboxGroups().project(rows, opts({ projectKey: "p1", kind: "chat" }));
    expect(keys(result).unread).toEqual(["p1chat"]);
    expect(result.hiddenUnread).toBe(7);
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

  it("holds the active row in its expanded group for 5 s after it would enter a collapsed one", () => {
    const groups = createInboxGroups();
    groups.project([row("a", { working: true })], opts({ activeKey: "a", expanded: collapsedIdle }));
    const held = groups.project([row("a")], opts({ activeKey: "a", expanded: collapsedIdle, now: NOW + 100 }));
    expect(keys(held).working).toEqual(["a"]);
    expect(keys(held).idle).toEqual([]);
    expect(held.nextAt).toBe(NOW + 100 + HOLD_MS);

    const stillHeld = groups.project([row("a")], opts({ activeKey: "a", expanded: collapsedIdle, now: NOW + 100 + HOLD_MS - 1 }));
    expect(keys(stillHeld).working).toEqual(["a"]);

    const released = groups.project([row("a")], opts({ activeKey: "a", expanded: collapsedIdle, now: NOW + 100 + HOLD_MS }));
    expect(keys(released)).toEqual({ unread: [], working: [], idle: ["a"], done: [] });
    expect(released.nextAt).toBeNull();
  });

  it("does not hold a row moving into an expanded group", () => {
    const groups = createInboxGroups();
    groups.project([row("a", { working: true })], opts({ activeKey: "a" }));
    expect(keys(groups.project([row("a")], opts({ activeKey: "a" }))).idle).toEqual(["a"]);
  });

  it("does not hold a row that is not active", () => {
    const groups = createInboxGroups();
    groups.project([row("a", { working: true })], opts({ activeKey: "b", expanded: collapsedIdle }));
    expect(keys(groups.project([row("a")], opts({ activeKey: "b", expanded: collapsedIdle }))).idle).toEqual(["a"]);
  });

  it("does not hold a row leaving a collapsed group", () => {
    const groups = createInboxGroups();
    const expanded = new Set(["unread", "done"]);
    groups.project([row("a", { working: true })], opts({ activeKey: "a", expanded }));
    expect(keys(groups.project([row("a")], opts({ activeKey: "a", expanded }))).idle).toEqual(["a"]);
  });

  it("holds an active done row that ages out until 5 s after expiry", () => {
    const groups = createInboxGroups();
    const done = row("a", { done: true, doneAtMs: NOW - DONE_VISIBLE_MS + 10 });
    const first = groups.project([done], opts({ activeKey: "a" }));
    expect(first.nextAt).toBe(NOW + 10);
    const aged = groups.project([done], opts({ activeKey: "a", now: NOW + 20 }));
    expect(keys(aged).done).toEqual(["a"]);
    expect(aged.nextAt).toBe(NOW + 10 + HOLD_MS);
    const gone = groups.project([done], opts({ activeKey: "a", now: NOW + 10 + HOLD_MS }));
    expect(keys(gone).done).toEqual([]);
    expect(gone.nextAt).toBeNull();
  });

  it("cancels the hold when the row returns to its group", () => {
    const groups = createInboxGroups();
    const o = (now) => opts({ activeKey: "a", expanded: collapsedIdle, now });
    groups.project([row("a", { working: true })], o(NOW));
    groups.project([row("a")], o(NOW + 1000));
    const back = groups.project([row("a", { working: true })], o(NOW + 2000));
    expect(keys(back).working).toEqual(["a"]);
    expect(back.nextAt).toBeNull();
    // Leaving again starts a fresh 5 s, not the old timer.
    const again = groups.project([row("a")], o(NOW + 4000));
    expect(keys(again).working).toEqual(["a"]);
    expect(again.nextAt).toBe(NOW + 4000 + HOLD_MS);
    expect(keys(groups.project([row("a")], o(NOW + 1000 + HOLD_MS))).working).toEqual(["a"]);
  });

  it("shows the latest row data while held, sorted by its latest message, never duplicated", () => {
    const groups = createInboxGroups();
    const o = (now) => opts({ activeKey: "a", expanded: collapsedIdle, now });
    groups.project([row("a", { working: true, lastMessageMs: 1 }), row("b", { working: true, lastMessageMs: 5 })], o(NOW));
    const latest = row("a", { lastMessageMs: 9 });
    const held = groups.project([latest, row("b", { working: true, lastMessageMs: 5 }), latest], o(NOW + 1));
    expect(held.groups.working).toEqual([latest, expect.objectContaining({ key: "b" })]);
    expect(Object.values(held.groups).flat().filter((r) => r.key === "a")).toHaveLength(1);
  });

  it("keeps the original timer when a held row moves between hidden places", () => {
    const groups = createInboxGroups();
    const expanded = new Set(["unread", "working"]);
    const o = (now) => opts({ activeKey: "a", expanded, now });
    groups.project([row("a", { working: true })], o(NOW));
    groups.project([row("a")], o(NOW + 1000));
    const moved = groups.project([row("a", { done: true, doneAtMs: NOW })], o(NOW + 2000));
    expect(keys(moved).working).toEqual(["a"]);
    expect(moved.nextAt).toBe(NOW + 1000 + HOLD_MS);
  });

  it("keeps independent timers for rows that left while each was active", () => {
    const groups = createInboxGroups();
    const o = (activeKey, now) => opts({ activeKey, expanded: collapsedIdle, now });
    const working = [row("a", { working: true }), row("b", { working: true })];
    groups.project(working, o("a", NOW));
    groups.project([row("a"), row("b", { working: true })], o("a", NOW + 1000));
    groups.project([row("a"), row("b", { working: true })], o("b", NOW + 2000));
    const both = groups.project([row("a"), row("b")], o("b", NOW + 3000));
    expect(keys(both).working).toEqual(["a", "b"]);
    expect(both.nextAt).toBe(NOW + 1000 + HOLD_MS);
    const one = groups.project([row("a"), row("b")], o("b", NOW + 1000 + HOLD_MS));
    expect(keys(one).working).toEqual(["b"]);
    expect(one.nextAt).toBe(NOW + 3000 + HOLD_MS);
  });

  it("lets unread promotion override a hold immediately, even into a collapsed group", () => {
    const groups = createInboxGroups();
    const expanded = new Set(["working"]);
    const o = (now) => opts({ activeKey: "a", expanded, now });
    groups.project([row("a", { working: true })], o(NOW));
    groups.project([row("a")], o(NOW + 1));
    const promoted = groups.project([row("a", { unreadCount: 1 })], o(NOW + 2));
    expect(keys(promoted)).toEqual({ unread: ["a"], working: [], idle: [], done: [] });
    expect(promoted.nextAt).toBeNull();
  });

  it("does not start a hold for an unread promotion", () => {
    const groups = createInboxGroups();
    const expanded = new Set(["working"]);
    groups.project([row("a", { working: true })], opts({ activeKey: "a", expanded }));
    expect(keys(groups.project([row("a", { unreadCount: 1 })], opts({ activeKey: "a", expanded }))).unread).toEqual(["a"]);
  });

  it("drops a held row immediately when it is unwatched", () => {
    const groups = createInboxGroups();
    const o = (now) => opts({ activeKey: "a", expanded: collapsedIdle, now });
    groups.project([row("a", { working: true })], o(NOW));
    groups.project([row("a")], o(NOW + 1));
    const unwatched = groups.project([], o(NOW + 2));
    expect(keys(unwatched).working).toEqual([]);
    expect(unwatched.nextAt).toBeNull();
    expect(keys(groups.project([row("a")], o(NOW + 3))).idle).toEqual(["a"]);
  });

  it("drops holds immediately when an explicit filter changes", () => {
    const groups = createInboxGroups();
    const o = (over) => opts({ activeKey: "a", expanded: collapsedIdle, ...over });
    groups.project([row("a", { working: true })], o({}));
    groups.project([row("a")], o({ now: NOW + 1 }));
    const kindFiltered = groups.project([row("a")], o({ now: NOW + 2, kind: "chat" }));
    expect(keys(kindFiltered)).toEqual({ unread: [], working: [], idle: ["a"], done: [] });
    expect(kindFiltered.nextAt).toBeNull();

    groups.project([row("a", { working: true })], o({ now: NOW + 3, kind: "chat" }));
    groups.project([row("a")], o({ now: NOW + 4, kind: "chat" }));
    const projectFiltered = groups.project([row("a")], o({ now: NOW + 5, kind: "chat", projectKey: "p1" }));
    expect(keys(projectFiltered).idle).toEqual(["a"]);
  });

  it("drops a hold when its group is collapsed", () => {
    const groups = createInboxGroups();
    groups.project([row("a", { working: true })], opts({ activeKey: "a", expanded: collapsedIdle }));
    groups.project([row("a")], opts({ activeKey: "a", expanded: collapsedIdle, now: NOW + 1 }));
    const collapsed = groups.project([row("a")], opts({ activeKey: "a", expanded: new Set(), now: NOW + 2 }));
    expect(keys(collapsed).idle).toEqual(["a"]);
    expect(collapsed.nextAt).toBeNull();
  });

  it("reports the earliest of hold and done expiries", () => {
    const groups = createInboxGroups();
    const o = (now) => opts({ activeKey: "a", expanded: collapsedIdle, now });
    const done = row("d", { done: true, doneAtMs: NOW - DONE_VISIBLE_MS + 3000 });
    groups.project([row("a", { working: true }), done], o(NOW));
    expect(groups.project([row("a"), done], o(NOW + 1)).nextAt).toBe(NOW + 3000);
  });

  it("leaves the caller's rows and expanded set untouched", () => {
    const rows = Object.freeze([Object.freeze(row("b", { lastMessageMs: 1 })), Object.freeze(row("a", { lastMessageMs: 2 }))]);
    const expanded = new Set(["idle"]);
    createInboxGroups().project(rows, opts({ expanded }));
    expect([...expanded]).toEqual(["idle"]);
  });
});
