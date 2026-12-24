// @vitest-environment jsdom
// The timeline as keyed rows.
//
// One entry per top-level row — a message under its sequence, a folded run
// under the sequence it starts at — so the
// keyed reconciler leaves a row nobody changed exactly where it is. The line
// ruled above the first entry of a day is a row too, under that day. A folded
// run keeps its children out of the document until it is opened. The tail
// can show five rows below its head.

import { describe, expect, it } from "vitest";
import { activityRunDigestsAt, activityRunDrawn, cutRunKeyAt, pressedActivityRun, revealThreadSequence, timelineEntries } from "../src/core/thread.js";

const toolCall = (sequence, summary, extra = {}) => ({
  type: "event",
  data: { sequence, event: "tool_use", summary, created_at: "2026-09-06T18:03:11.412Z", ...extra },
});

const message = (sequence, body) => ({ type: "message", data: { sequence, role: "agent", body } });

const lifecycle = (sequence) => ({
  type: "event",
  data: { sequence, event: "done", summary: "Reported done", created_at: "2026-09-06T18:04:00.000Z" },
});

const build = (items, options = {}) => timelineEntries(items, "Claude Code", "th-1", options.digests || [], options);

const keysOf = (built) => built.entries.map((entry) => entry.key);

const drawn = (built) => {
  document.body.innerHTML = `<div class="thread-items">${built.entries.map((entry) => entry.html).join("")}</div>`;
  return document.querySelector(".thread-items");
};

describe("the timeline's keyed rows", () => {
  it("keys a message by its sequence, and everything between two messages by its first", () => {
    const built = build([message(1, "start"), toolCall(2, "Read a.js"), toolCall(3, "Read b.js"), lifecycle(4)]);

    // The message here carries no time, so the day is ruled above the first
    // entry that does.
    expect(keysOf(built)).toEqual(["1", "date:2026-09-06", "2"]);
    expect(built.itemCount).toBe(4);
  });

  it("names a run's key on the row itself, as the fold has always been named", () => {
    const built = build([toolCall(7, "Read a.js"), toolCall(8, "Read b.js")]);
    const run = drawn(built).querySelector(".thread-activity-run");

    expect(run.dataset.activityRun).toBe("7");
    expect(run.dataset.activityThrough).toBe("8");
  });

  it("draws an older collapsed run as a head with nothing under it", () => {
    const built = build([toolCall(7, "Read a.js"), toolCall(8, "Read b.js"), message(9, "Done")]);
    const timeline = drawn(built);

    expect(timeline.querySelector(".thread-activity-group-list")).toBe(null);
    expect(timeline.textContent).not.toContain("Read a.js");
    expect(timeline.querySelector(".thread-activity-group-toggle").textContent).toBe("See 2 past actions");
    expect(timeline.querySelector(".thread-activity-group-toggle").getAttribute("aria-expanded")).toBe("false");
  });

  it("keeps an unread action and an omitted digest span addressable inside a mixed run", () => {
    const action = { type: "message", data: {
      sequence: 70, role: "agent", task_action: { action: "moved", task_id: "task-1", number: 1 },
    } };
    const digests = [
      { from_sequence: 5, through_sequence: 50, rows: 46 },
      { from_sequence: 71, through_sequence: 80, rows: 10 },
    ];
    const built = build([toolCall(50, "First"), action, toolCall(80, "Second"), message(81, "Done")],
      { digests, unreadFrom: 70 });
    const timeline = drawn(built);
    const run = timeline.querySelector("[data-activity-run]");
    expect(keysOf(built)).toEqual(["date:2026-09-06", "unread", "50", "81"]);
    expect(built.entryKeyOf(70)).toBe("50");
    expect(cutRunKeyAt(timeline, 75)).toBe("50");
    expect(run.dataset.activityFrom).toBe("5");
    expect(run.dataset.activityThrough).toBe("80");
    expect(run.querySelector(".thread-activity-group-toggle").textContent).toBe("See 57 past actions");
  });

  const said = (sequence, fields) => ({ type: "message", data: { sequence, role: "agent", body: "", ...fields } });
  const taskNotice = (sequence, fields = {}) => said(sequence, {
    role: "user", from_build: true, from_task: { task_id: "task-9", number: 459, title: "Fold" },
    task_notice: { action: "commented", comment_id: `tc-${sequence}`, actor: { kind: "user" }, ...fields },
  });
  const STATUS_LINES = [
    ["a notice that mentions the user", (sequence) => taskNotice(sequence, { mentions_user: true })],
    ["a dependency notice", (sequence) => said(sequence, {
      role: "user", from_task: { task_id: "task-9", number: 448, title: "Fold" },
      operation_id: `task-dependency-notice-${sequence}`, body: "Task #448 — Fold (task-9) is unblocked.",
    })],
    ["a notice of Build's own", (sequence) => said(sequence, { role: "user", from_build: true, body: "Approved review #459 is waiting to be merged." })],
    ["a task action", (sequence) => said(sequence, { task_action: { action: "moved", task_id: "task-1", number: 1, to: "done" } })],
    ["a lifecycle event", lifecycle],
    ["an unknown event", (sequence) => toolCall(sequence, "Something", { event: "some_new_kind" })],
  ];

  it.each(STATUS_LINES)("folds %s between two messages into one group", (_name, line) => {
    const items = [message(1, "start"), toolCall(2, "Read a.js"), line(3), toolCall(4, "Read b.js"), message(5, "Done")];
    const built = build(items);
    expect(keysOf(built).filter((key) => /^\d+$/.test(key))).toEqual(["1", "2", "5"]);
    expect(built.entryKeyOf(3)).toBe("2");
    expect(drawn(built).querySelector(".thread-activity-group-toggle").textContent).toBe("See 3 past actions");
    const opened = drawn(build(items, { openRuns: new Set(["2"]) }));
    expect([...opened.querySelectorAll(".thread-activity-group-list > [data-sequence]")].map((row) => row.dataset.sequence))
      .toEqual(["2", "3", "4"]);
  });

  it("folds every kind of status line together, under the newest one's words", () => {
    const lines = STATUS_LINES.map(([, line], index) => line(index + 2));
    const timeline = drawn(build([message(1, "start"), ...lines, said(8, { body: "Hello", role: "user" })]));
    expect(timeline.querySelectorAll(".thread-activity-run")).toHaveLength(1);
    expect(timeline.querySelector(".thread-activity-group-toggle").textContent).toBe("See 6 past actions");
    expect(timeline.querySelector(".thread-activity-group-head .thread-activity-preview").textContent).toBe("some new kind: Something");
  });

  const undelivered = (sequence) => said(sequence, {
    role: "user", from_task: { task_id: "task-9", number: 448, title: "Fold" },
    operation_id: `task-dependency-notice-${sequence}`, body: "Task #448 — Fold (task-9) could not be delivered: agent missing.",
  });
  const agentFailed = (sequence) => said(sequence, {
    role: "user", from_build: true, from_task: { task_id: "task-9", number: 448, title: "Fold" },
    body: "Agent @agent:agent-2 failed while handling #448: out of memory",
  });
  const event = (kind, extra) => (sequence) => toolCall(sequence, "Why it happened", { event: kind, ...extra });
  const troubleOf = (timeline) => timeline.querySelector(".thread-activity-group-head > .thread-activity-trouble")?.textContent;

  it.each([
    ["a blocker", [event("blocked")], "!1 blocked"],
    ["a blocked review", [event("review_blocked")], "!1 blocked"],
    ["an agent idle without reporting", [event("idle_unreported")], "!1 blocked"],
    ["a failed run", [event("run_failed")], "!1 failed"],
    ["a failed recovery", [event("recovery_failed")], "!1 failed"],
    ["an agent that failed on a task", [agentFailed], "!1 failed"],
    ["a notice that was not delivered", [undelivered], "!1 failed"],
    ["several of both", [event("run_failed"), event("blocked"), undelivered, event("review_blocked"), event("blocked")], "!3 blocked, 2 failed"],
    ["a blocker folded under a call", [event("blocked", { parent_sequence: 2 })], "!1 blocked"],
  ])("marks %s on the group's line, open or shut", (_name, lines, mark) => {
    const items = [message(1, "start"), toolCall(2, "Task(review)"), ...lines.map((line, index) => line(index + 3)), toolCall(20, "Read b.js"), message(21, "Done")];
    expect(troubleOf(drawn(build(items)))).toBe(mark);
    expect(troubleOf(drawn(build(items, { openRuns: new Set(["2"]) })))).toBe(mark);
  });

  it("marks nothing for a failed tool call or an ordinary status line", () => {
    const lines = STATUS_LINES.map(([, line], index) => line(index + 3));
    const items = [message(1, "start"), toolCall(2, "Bash npm test", { outcome: "error" }), ...lines, event("worktree_deleted")(19), message(21, "Done")];
    const timeline = drawn(build(items));
    expect(timeline.querySelector(".thread-activity-group-head")).not.toBe(null);
    expect(timeline.querySelector(".thread-activity-trouble")).toBe(null);
  });

  it("marks trouble the newest group keeps behind its preview, and adds no mark when every row shows", () => {
    const calls = (from, count) => Array.from({ length: count }, (_, index) => toolCall(from + index, "Read a.js"));
    expect(troubleOf(drawn(build([event("blocked")(1), ...calls(2, 8)])))).toBe("!1 blocked");
    expect(drawn(build([event("blocked")(1), ...calls(2, 3)])).querySelector(".thread-activity-trouble")).toBe(null);
  });

  it("says a short group's time once", () => {
    const at = "2026-09-06T18:05:00.000Z";
    const timesOf = (items) => [...drawn(build(items)).querySelectorAll(".thread-activity-run time")].map((time) => time.dateTime);
    const marksOf = (items) => drawn(build(items)).querySelectorAll(".thread-activity-run .thread-activity-outcome").length;
    const call = toolCall(2, "Read a.js", { created_at: at, outcome: "ok" });
    const timed = (sequence) => { const line = taskNotice(sequence); line.data.created_at = at; return line; };
    expect(timesOf([call, timed(3)])).toEqual([at]);
    expect(timesOf([timed(1), call])).toEqual([at]);
    expect(marksOf([timed(1), call])).toBe(1);
    expect(timesOf([lifecycle(2), timed(3)])).toEqual([lifecycle(2).data.created_at]);
    // A task line prints no time of its own, so the group says it for them.
    expect(timesOf([timed(1), timed(2)])).toEqual([at]);
  });

  it.each([
    ["the user", { role: "user" }],
    ["this agent", {}],
    ["another agent", { role: "user", from_agent: { id: "agent-2", name: "Reviewer" } }],
    ["this agent to another", { sent_to: { id: "agent-2", name: "Reviewer" } }],
  ])("ends a group at a message from %s", (_name, fields) => {
    const built = build([toolCall(2, "Read a.js"), said(3, { body: "Words", ...fields }), toolCall(4, "Read b.js")]);
    expect(keysOf(built).filter((key) => /^\d+$/.test(key))).toEqual(["2", "3", "4"]);
  });

  it("names every digest under a group, including one the page shipped no row of", () => {
    const digests = [[2, 10], [12, 20], [22, 30]].map(([from_sequence, through_sequence]) => ({ from_sequence, through_sequence, rows: 9 }));
    const built = build([toolCall(10, "First"), lifecycle(11), lifecycle(21), toolCall(30, "Last"), message(31, "Done")], { digests });
    const run = drawn(built).querySelector("[data-activity-run]");
    expect(activityRunDigestsAt(document, "10")).toEqual([2, 12, 22]);
    expect(run.querySelector(".thread-activity-group-toggle").textContent).toBe("See 29 past actions");
    expect(cutRunKeyAt(document, 15)).toBe("10");
  });

  it("reveals a lifecycle row inside an open group", () => {
    const built = build([toolCall(2, "Read a.js"), lifecycle(3), message(4, "Done")], { openRuns: new Set(["2"]) });
    expect(drawn(built).querySelector(".thread-activity-group-list > [data-sequence='3']").textContent).toContain("reported done");
  });

  it("draws an open run's children from the window, live on every delta", () => {
    const held = [toolCall(7, "Read a.js"), toolCall(8, "Read b.js")];
    const open = { openRuns: new Set(["7"]) };
    const timeline = drawn(build(held, open));

    expect(timeline.querySelector(".thread-activity-group-list")).not.toBeNull();
    expect(timeline.querySelectorAll(".thread-activity-group-list > .thread-activity")).toHaveLength(2);

    const grown = drawn(build([...held, toolCall(9, "Read c.js")], open));

    expect(grown.querySelectorAll(".thread-activity-group-list > .thread-activity")).toHaveLength(3);
    expect(grown.textContent).toContain("Read c.js");
  });

  it("keeps an opened fold open when paging prepends rows to it", () => {
    const built = build([toolCall(5, "Earlier"), toolCall(6, "First previously held")], { openRuns: new Set(["6"]) });
    const timeline = drawn(built);
    expect(timeline.querySelector(".thread-activity-group-list")).not.toBeNull();
    expect(timeline.querySelector(".thread-activity-run").dataset.activityOpenKeys).toBe("6");
  });

  it("draws an open run's fetched items, with anything newer than them beside", () => {
    const built = build([toolCall(20, "Read c.js"), toolCall(21, "Read d.js")], {
      openRuns: new Set(["20"]),
      runItemsOf: (key) => (key === "20" ? [toolCall(18, "Read a.js"), toolCall(19, "Read b.js"), toolCall(20, "Read c.js")] : undefined),
    });
    const rows = [...drawn(built).querySelectorAll(".thread-activity-group-list > .thread-activity")];

    expect(rows.map((row) => row.dataset.sequence)).toEqual(["18", "19", "20", "21"]);
  });

  it("falls back to the window when the fetch has not landed", () => {
    const built = build([toolCall(20, "Read c.js")], { openRuns: new Set(["20"]), runItemsOf: () => undefined });

    expect(drawn(built).querySelectorAll(".thread-activity-group-list > .thread-activity")).toHaveLength(1);
  });

  it("says the same bytes for a row nothing moved under", () => {
    const items = [message(1, "start"), toolCall(2, "Read a.js")];

    expect(build(items).entries).toEqual(build(items).entries);
  });

  it("draws the run open without asking for children a second time", () => {
    const items = [toolCall(2, "Read a.js")];

    const runHtml = (built) => built.entries.find((entry) => entry.key === "2").html;

    expect(runHtml(build(items, { openRuns: new Set(["2"]) }))).not.toBe(runHtml(build(items)));
  });
});

// A shut run holds no rows, so the only way back to a call folded inside one is
// the span the head carries. Both of these are what the pane presses on.
describe("finding a run in the document", () => {
  const spawningCall = toolCall(7, "Task(review the parser)");
  const subagentCall = toolCall(9, "Read a.js", { parent_sequence: 7 });

  it("answers the run a press landed on, and nothing for a press beside one", () => {
    const timeline = drawn(build([spawningCall, subagentCall, message(10, "done"), toolCall(11, "Read b.js")]));

    const head = timeline.querySelector(".thread-activity-group-head");
    const toggle = head.querySelector("button");
    for (const target of [head, toggle, head.querySelector(".thread-activity-preview"), head.querySelector("time")]) {
      expect(pressedActivityRun(target)).toEqual({ key: "7", toggle });
    }
    expect(pressedActivityRun(timeline.querySelector(".thread-activity-run-preview .thread-activity-preview"))).toBe(null);
    expect(pressedActivityRun(timeline.querySelector('[data-activity-run="11"] time'))).toBe(null);
    expect(pressedActivityRun(timeline)).toBe(null);
    expect(pressedActivityRun(null)).toBe(null);
  });

  it("answers the entry a held call is drawn in, including one folded under another call", () => {
    const built = build([message(1, "start"), spawningCall, subagentCall]);

    expect(built.entryKeyOf(9)).toBe("7");
    expect(built.entryKeyOf(7)).toBe("7");
    expect(built.entryKeyOf(1)).toBe("1");
    expect(built.entryKeyOf(4242)).toBe(null);
    expect(built.entryKeyOf("not a sequence")).toBe(null);
    expect(activityRunDrawn(drawn(built), "7")).toBe(true);
    expect(activityRunDrawn(drawn(built), "9")).toBe(false);
  });

  // A subagent's calls fold under the call that spawned it wherever they land,
  // so the run that spawned one can reach across a later run (#158). Which run
  // holds a call is what owns it, not which run's numbers cover it.
  it("answers the run that owns a call, not a later run whose span covers it", () => {
    const built = build([
      toolCall(1, "Task(first)"),
      message(2, "between"),
      toolCall(90, "Task(second)"),
      message(91, "between"),
      toolCall(100, "Read a.js", { parent_sequence: 1 }),
      message(101, "between"),
      toolCall(110, "Read b.js", { parent_sequence: 90 }),
    ]);

    expect(built.entryKeyOf(100)).toBe("1");
    expect(built.entryKeyOf(110)).toBe("90");
    // A message between them is a row of its own, whichever runs reach over it.
    expect(built.entryKeyOf(91)).toBe("91");
  });

  it("answers the run a call the window never held is cut into, and nothing inside the held half", () => {
    const digests = [{ from_sequence: 10, through_sequence: 50, tool_calls: 40, rows: 40, last_tool_call: null }];
    const timeline = drawn(build([message(1, "start"), toolCall(50, "Read z.js"), message(60, "done")], { digests }));

    expect(cutRunKeyAt(timeline, 12)).toBe("50");
    expect(cutRunKeyAt(timeline, 50)).toBe(null);
    expect(cutRunKeyAt(timeline, 9)).toBe(null);
    expect(cutRunKeyAt(timeline, "not a sequence")).toBe(null);
  });
});


describe("missing timeline sequences", () => {
  it.each([null, undefined, NaN])("never turns a missing target %s into sequence zero", (target) => {
    const scroller = document.createElement("div");
    scroller.innerHTML = '<details data-activity-run="5" data-activity-from="0"><div data-sequence="0"></div></details>';
    expect(cutRunKeyAt(scroller, target)).toBeNull();
    expect(revealThreadSequence(scroller, target)).toBe(false);
    expect(scroller.querySelector("details").open).toBe(false);
  });

  it.each([null, undefined])("does not assign sequence zero to a folded child with sequence %s", (sequence) => {
    const built = build([toolCall(1, "parent"), toolCall(sequence, "unassigned child", { parent_sequence: 1 })]);
    expect(built.entryKeyOf(0)).toBeNull();
    expect(built.entryKeyOf(sequence)).toBeNull();
    expect(built.entryKeyOf(1)).toBe("1");
  });
});
