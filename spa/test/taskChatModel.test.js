// The task conversation's model (#1665): which timeline entries a chat may
// draw, and how they fall into messages, action runs and dividers.

import { describe, expect, it, vi } from "vitest";
import { comment, event } from "./trackerWireFixture.js";
import { chatDateLabel } from "../src/core/chatPresentation.js";
import { actionRunLabel, taskChatItems, taskChatTimeline } from "../src/core/taskChatModel.js";

const taskChatRows = (record, owner) => taskChatTimeline(record, owner).visible;
const TASK = "task-A";
const owner = { taskId: TASK, projectId: "p1" };
const agent = (id = "agent-1") => ({ kind: "agent", agent_id: id });
const moved = (id, at, over = {}) =>
  event({ id, task_id: TASK, at, actor: agent(), kind: "moved", payload: { from: "ready", to: "in_progress" }, ...over });
const said = (id, at, over = {}) =>
  comment({ id, task_id: TASK, created_at: at, author: agent(), body: `body ${id}`, ...over });
const record = (timeline, task = {}) => ({ task: { id: TASK, project_id: "p1", ...task }, timeline });
const itemsOf = (timeline, options = {}) =>
  taskChatItems(taskChatRows(record(timeline), owner), { now: new Date("2026-08-21T18:00:00"), ...options });
const shape = (items) => items.map((item) => (item.type === "actions" ? `actions:${item.rows.map((row) => row.key).join("+")}` : `${item.type}:${item.key}`));

describe("which entries a task chat may draw", () => {
  it("draws nothing from a record that is another task's or another project's", () => {
    expect(taskChatRows(record([said("tc-1", "2026-08-21T10:00:00")], { id: "task-B" }), owner)).toEqual([]);
    expect(taskChatRows(record([said("tc-1", "2026-08-21T10:00:00")], { project_id: "p2" }), owner)).toEqual([]);
    expect(taskChatRows(null, owner)).toEqual([]);
  });

  it("keeps an agent event only when it names this task and the agent that did it", () => {
    const rows = taskChatRows(record([
      moved("te-1", "2026-08-21T10:00:00"),
      moved("te-2", "2026-08-21T10:00:01", { task_id: "task-B" }),
      moved("te-3", "2026-08-21T10:00:02", { task_id: undefined }),
      moved("te-4", "2026-08-21T10:00:03", { actor: { kind: "agent" } }),
      moved("te-5", "2026-08-21T10:00:04", { actor: { kind: "agent", agent_id: "  " } }),
    ]), owner);

    expect(rows.map((row) => row.key)).toEqual(["te-1"]);
  });

  it("never reads the assignee or the clock as provenance", () => {
    // The same agent is assigned and acted a second later on another task:
    // neither fact makes the second event this task's.
    const rows = taskChatRows(record([
      moved("te-1", "2026-08-21T10:00:00"),
      moved("te-2", "2026-08-21T10:00:01", { task_id: "task-B" }),
    ], { assignee: agent() }), owner);

    expect(rows.map((row) => row.key)).toEqual(["te-1"]);
  });

  it("drops a comment or a user event filed under another task, and a repeated id", () => {
    const rows = taskChatRows(record([
      said("tc-1", "2026-08-21T10:00:00"),
      said("tc-2", "2026-08-21T10:01:00", { task_id: "task-B" }),
      event({ id: "te-3", task_id: "task-B", at: "2026-08-21T10:02:00" }),
      said("tc-1", "2026-08-21T10:00:00"),
      event({ id: "te-4", task_id: TASK, at: "2026-08-21T10:03:00", kind: "closed" }),
    ]), owner);

    expect(rows.map((row) => row.key)).toEqual(["tc-1", "te-4"]);
  });

  it("does not draw an action that only restates a comment already drawn", () => {
    const rows = taskChatRows(record([
      said("tc-1", "2026-08-21T10:00:00"),
      moved("te-2", "2026-08-21T10:00:00", { kind: "commented", payload: { comment_id: "tc-1" } }),
    ]), owner);

    expect(rows.map((row) => row.key)).toEqual(["tc-1"]);
  });
});

describe("how a task chat groups its rows", () => {
  it("folds adjacent actions by one agent into one run, in order", () => {
    const items = itemsOf([
      moved("te-1", "2026-08-21T10:00:00"),
      moved("te-2", "2026-08-21T10:00:40"),
      moved("te-3", "2026-08-21T10:01:42"),
    ]);

    expect(shape(items)).toEqual(["day:2026-08-21", "actions:te-1+te-2+te-3"]);
    expect(items[1]).toMatchObject({ key: "run:te-1", count: 3, durationMs: 102000 });
    expect(actionRunLabel(items[1])).toBe("3 actions · 1m 42s");
  });

  it.each([false, true])("parses each timestamp once in a 1,000-action timeline (alternating: %s)", (alternating) => {
    const at = Date.UTC(2026, 7, 21, 12);
    const rows = Array.from({ length: 1000 }, (_, index) => ({
      key: `te-${index}`, type: "event", actor: agent(alternating ? `agent-${index % 2}` : "agent-1"),
      at: new Date(at + index * 1000).toISOString(),
    }));
    const parse = vi.spyOn(Date, "parse");
    let items, parses;
    try {
      items = taskChatItems(rows, { now: at });
      parses = parse.mock.calls.length;
    } finally {
      parse.mockRestore();
    }

    expect(parses).toBe(rows.length);
    expect(items).toHaveLength(alternating ? rows.length + 1 : 2);
    expect(items[1]).toMatchObject({ count: alternating ? 1 : rows.length, durationMs: alternating ? null : 999_000 });
  });

  it("uses the extrema for duration and the last readable wire stamp for speaker grouping", () => {
    const actions = [
      moved("te-1", "2026-08-21T10:03:00"),
      moved("te-2", "2026-08-21T10:00:00"),
      moved("te-3", "2026-08-21T10:02:00"),
    ];
    const valid = itemsOf(actions);
    expect(valid[1]).toMatchObject({ count: 3, durationMs: 180_000 });

    const invalid = itemsOf([
      ...actions,
      moved("te-4", "not a time"),
      moved("te-5", "2026-08-21T10:01:00"),
      moved("te-6", ""),
      said("tc-7", "2026-08-21T10:11:00"),
    ]);
    expect(invalid[1]).toMatchObject({ count: 6, durationMs: null });
    expect(invalid[2]).toMatchObject({ type: "message", head: true });
  });

  it("splits a run at a comment and at another agent", () => {
    const items = itemsOf([
      moved("te-1", "2026-08-21T10:00:00"),
      said("tc-2", "2026-08-21T10:00:10"),
      moved("te-3", "2026-08-21T10:00:20"),
      moved("te-4", "2026-08-21T10:00:30", { actor: agent("agent-2") }),
    ]);

    expect(shape(items)).toEqual(["day:2026-08-21", "actions:te-1", "message:tc-2", "actions:te-3", "actions:te-4"]);
  });

  it("keeps a run from crossing the Unread divider or a date divider", () => {
    const items = itemsOf([
      moved("te-01A", "2026-08-20T23:59:00"),
      moved("te-01B", "2026-08-21T00:00:30"),
      moved("te-01C", "2026-08-21T00:01:00"),
      moved("te-01D", "2026-08-21T00:01:30"),
    ], { boundary: "01C" });

    expect(shape(items)).toEqual([
      "day:2026-08-20", "actions:te-01A",
      "day:2026-08-21", "actions:te-01B",
      "unread:unread", "actions:te-01C+te-01D",
    ]);
  });

  it("says no duration the events do not establish", () => {
    const [, single] = itemsOf([moved("te-1", "2026-08-21T10:00:00")]);
    const [, sameInstant] = itemsOf([moved("te-1", "2026-08-21T10:00:00"), moved("te-2", "2026-08-21T10:00:00")]);
    const [, unstamped] = itemsOf([moved("te-1", "2026-08-21T10:00:00"), moved("te-2", "not a time")]);

    expect([single.durationMs, sameInstant.durationMs, unstamped.durationMs]).toEqual([null, null, null]);
    expect(actionRunLabel(single)).toBe("1 action");
    expect(actionRunLabel(sameInstant)).toBe("2 actions");
  });

  it("writes a duration in the units it spans", () => {
    expect(actionRunLabel({ count: 2, durationMs: 9000 })).toBe("2 actions · 9s");
    expect(actionRunLabel({ count: 2, durationMs: 120000 })).toBe("2 actions · 2m");
    expect(actionRunLabel({ count: 4, durationMs: 3723000 })).toBe("4 actions · 1h 2m");
  });

  it("draws a person's or Build's event as its own line, never inside a run", () => {
    const items = itemsOf([
      moved("te-1", "2026-08-21T10:00:00"),
      event({ id: "te-2", task_id: TASK, at: "2026-08-21T10:00:10", kind: "closed" }),
      moved("te-3", "2026-08-21T10:00:20"),
    ]);

    expect(shape(items)).toEqual(["day:2026-08-21", "actions:te-1", "event:te-2", "actions:te-3"]);
  });
});

describe("who a message is headed by", () => {
  const heads = (timeline, options) => itemsOf(timeline, options).filter((item) => item.type === "message").map((item) => item.head);

  it("heads the first message of an author's run and not the ones that follow", () => {
    expect(heads([
      said("tc-1", "2026-08-21T10:00:00"),
      said("tc-2", "2026-08-21T10:01:00"),
      said("tc-3", "2026-08-21T10:02:00", { author: { kind: "user" } }),
      said("tc-4", "2026-08-21T10:03:00"),
    ])).toEqual([true, false, true, true]);
  });

  it("heads a message again after ten minutes, a divider or an event line", () => {
    expect(heads([said("tc-1", "2026-08-21T10:00:00"), said("tc-2", "2026-08-21T10:10:00")])).toEqual([true, true]);
    expect(heads([said("tc-1", "2026-08-21T23:59:00"), said("tc-2", "2026-08-22T00:00:30")])).toEqual([true, true]);
    expect(heads([said("tc-01A", "2026-08-21T10:00:00"), said("tc-01B", "2026-08-21T10:01:00")], { boundary: "01B" })).toEqual([true, true]);
    expect(heads([
      said("tc-1", "2026-08-21T10:00:00"),
      event({ id: "te-2", task_id: TASK, at: "2026-08-21T10:00:10", kind: "closed" }),
      said("tc-3", "2026-08-21T10:00:20"),
    ])).toEqual([true, true]);
  });

  it("keeps an agent's actions in that agent's column, and names whoever else acted", () => {
    const items = itemsOf([
      said("tc-1", "2026-08-21T10:00:00"),
      moved("te-2", "2026-08-21T10:00:10"),
      said("tc-3", "2026-08-21T10:00:20"),
      moved("te-4", "2026-08-21T10:00:30", { actor: agent("agent-2") }),
    ]);

    expect(items.slice(1).map((item) => item.head)).toEqual([true, false, false, true]);
  });

  it("marks a pending question", () => {
    const [, question] = itemsOf([said("tc-1", "2026-08-21T10:00:00", { ask_pending: true })]);
    expect(question).toMatchObject({ type: "message", question: true });
  });
});

describe("how a day is named", () => {
  const now = new Date("2026-12-15T09:00:00");
  it("says Today, Yesterday, then the date, with the year once it is not this one", () => {
    expect(chatDateLabel("2026-12-15", now)).toBe("Today");
    expect(chatDateLabel("2026-12-14", now)).toBe("Yesterday");
    expect(chatDateLabel("2026-12-07", now)).toBe("Mon, Dec 7");
    expect(chatDateLabel("2025-12-14", now)).toBe("Sun, Dec 14, 2025");
  });

  it("puts one divider before each day's first item and none before an unstamped row", () => {
    const items = itemsOf([
      said("tc-1", "2026-08-20T10:00:00"),
      said("tc-2", "2026-08-21T10:00:00"),
      said("tc-3", ""),
    ]);
    expect(shape(items)).toEqual(["day:2026-08-20", "message:tc-1", "day:2026-08-21", "message:tc-2", "message:tc-3"]);
    expect(items[2].label).toBe("Today");
  });
});
