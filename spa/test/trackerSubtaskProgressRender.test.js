/** @vitest-environment jsdom */
import { describe, expect, it } from "vitest";
import { subtaskProgressHtml } from "../src/core/trackerSubtaskProgressRender.js";
import { subtaskProgress } from "../src/core/trackerSubtaskProgress.js";
import { task } from "./trackerWireFixture.js";

const counts = (over = {}) => ({ required: 5, required_done: 3, later_open: 0, reviews_open: 0, asks_open: 0, ...over });
const render = (one, asks = 0) => {
  const host = document.createElement("div");
  host.innerHTML = subtaskProgressHtml(one, subtaskProgress(one, asks));
  return host;
};
const parent = (over = {}) => task({ id: "p-1", number: 1, title: "the ask", ...over });

const linesOf = (bar) => [...bar.querySelectorAll(".task-progress-line")].map((line) => ({
  count: line.style.getPropertyValue("--line-total"), drawn: line.style.getPropertyValue("--line-drawn"), states: dashStates(line),
}));
const dashStates = (row) => [...row.querySelectorAll("[data-progress-state]")].map((dash) => dash.dataset.progressState);

describe("a parent’s progress", () => {
  it("draws a left-hand counter and one dash per cached or counted sub-task", () => {
    const drawn = render(parent({ subtasks: counts(), progress: { subtasks: { done: 3, total: 5,
      states: ["done", "in_progress", "done", "done", "open"].map((status) => ({ status })) },
    } }));
    const bar = drawn.querySelector(".task-progress [role=progressbar]");
    expect(bar.getAttribute("aria-valuenow")).toBe("3");
    expect(bar.getAttribute("aria-valuemax")).toBe("5");
    expect(bar.getAttribute("aria-valuetext")).toBe("Tasks: 3 of 5 done");
    expect(bar.previousElementSibling.textContent).toBe("3/5");
    expect(dashStates(bar)).toEqual(["done", "done", "done", "under-way", "not-started"]);
  });

  it("says Done with what is left for later", () => {
    const drawn = render(parent({ status: "done", subtasks: counts({ required: 2, required_done: 2, later_open: 2 }) }));
    expect(drawn.querySelector(".task-subtask-note").textContent).toBe("Done · 2 left for later");
  });

  it("hints Sub-tasks done, the open review and the question waiting on the user", () => {
    const task = parent({ subtasks: counts({ required: 2, required_done: 2, reviews_open: 1, asks_open: 1 }) });
    const drawn = render(task, 1);
    expect(render(task).querySelector(".task-subtask-asks")).toBeNull();
    const notes = [...drawn.querySelectorAll(".task-subtask-facts > *")].map((one) => one.textContent);
    expect(notes).toEqual(["Sub-tasks done", "Review open", "1 question for you"]);
  });
});

const progressOf = (statuses) => ({
  done: statuses.filter((status) => status === "done").length, total: statuses.length,
  states: statuses.map((status) => ({ status })),
});
const rowsOf = (drawn) => [...drawn.querySelectorAll(".task-progress-rows > .task-progress")];

describe("the progress rows", () => {
  const everyRow = () => render(parent({ progress: {
    subtasks: progressOf(["done", "open"]), dependents: progressOf(["open"]), blockers: progressOf(["done", "done"]),
  } }));

  it("run what holds the task up, its own pieces, then what it holds up", () => {
    expect(rowsOf(everyRow()).map((row) => row.dataset.progressKind)).toEqual(["blockers", "subtasks", "dependents"]);
  });

  it("each read icon, counter, dashes, label", () => {
    const rows = rowsOf(everyRow());
    expect(rows.map((row) => [...row.children].map((part) => part.className)))
      .toEqual(Array(3).fill(["task-progress-icon", "task-progress-count", "task-progress-dashes", "task-progress-label"]));
    const glyphs = rows.map((row) => row.querySelector("svg").getAttribute("class").match(/lucide-([\w-]+)/)[1]);
    expect(glyphs).toEqual(["octagon-minus", "square-check", "flag-checkered"]);
    expect(rows.map((row) => row.querySelector(".task-progress-label").textContent)).toEqual(["Waiting on", "Tasks", "Blocking"]);
  });

  it("say the count in words on hover and to a screen reader, once", () => {
    const rows = rowsOf(everyRow());
    const words = ["Waiting on: 2 of 2 done", "Tasks: 1 of 2 done", "Blocking: 0 of 1 done"];
    expect(rows.map((row) => row.title)).toEqual(words);
    const bars = rows.map((row) => row.querySelector("[role=progressbar]"));
    expect(bars.map((bar) => bar.getAttribute("aria-valuetext"))).toEqual(words);
    expect(bars.map((bar) => bar.getAttribute("aria-label"))).toEqual(["Waiting on", "Tasks", "Blocking"]);
    for (const row of rows)
      expect([...row.children].filter((part) => part.getAttribute("aria-hidden") !== "true")).toHaveLength(1);
  });

  it("hold nothing to press, so a tap opens the task", () => {
    expect(everyRow().querySelector(".task-progress-rows").querySelector("a,button,[tabindex]")).toBeNull();
  });
});

it("draws dependents and blockers without sub-task support, done first and unknown last", () => {
  const one = parent({ progress: {
    dependents: { done: 1, total: 7, states: [
      { status: "paused" }, { status: "open", blocked: "other" }, { status: "open" }, { status: "open", blocked: "this" },
      { status: "in_review" }, { status: "in_progress" }, { status: "done" },
    ] },
    blockers: progressOf(["open", "in_progress", "done"]),
  } });
  const drawn = render(one);
  expect(drawn.querySelector('[data-progress-kind="subtasks"]')).toBeNull();
  const [blockers, dependents] = rowsOf(drawn);
  expect(dependents.querySelector(".task-progress-count").textContent).toBe("1/7");
  expect(dashStates(dependents)).toEqual(
    ["done", "under-way", "under-way", "not-started", "not-started", "not-started", "unknown"]);
  expect([...dependents.querySelectorAll(".task-progress-dash")].map((dash) => dash.title)).toEqual([
    "Done", "In progress", "In review", "Waiting on this task", "Waiting on other prerequisites", "Not started", "Status unavailable",
  ]);
  expect(blockers.querySelector(".task-progress-count").textContent).toBe("1/3");
  expect(dashStates(blockers)).toEqual(["done", "under-way", "not-started"]);
});

it("counts a blocked dependent as not started, whatever else it says", () => {
  const drawn = render(parent({ progress: { dependents: { done: 0, total: 1, states: [{ status: "in_progress", blocked: "other" }] } } }));
  expect(dashStates(drawn)).toEqual(["not-started"]);
});

it("uses older counts with grey dashes when state lists are absent", () => {
  const drawn = render(parent({ subtasks: counts(), dependencies: { blocks_count: 2, waiting_on_count: 1 } }));
  expect([...drawn.querySelectorAll(".task-progress-count")].map((counter) => counter.textContent))
    .toEqual(["0/1", "3/5", "0/2"]);
  // A sub-task count says how many are done, so only what is left is unknown.
  expect(dashStates(drawn)).toEqual(["unknown", "done", "done", "done", ...Array(4).fill("unknown")]);
});

it.each([
  ["compact progress", { progress: { dependents: { done: 52, total: 63, states: Array(50).fill({ status: "done" }) } } },
    "52/63", "52", "done"],
  ["older dependency counts", { dependencies: { blocks_count: 63 } }, "0/63", "0", "unknown"],
])("caps dashes with %s and keeps the exact counter", (_source, fields, counter, done, state) => {
  const row = render(parent(fields)).querySelector('[data-progress-kind="dependents"]');
  expect(row.querySelector(".task-progress-count").textContent).toBe(counter);
  const bar = row.querySelector("[role=progressbar]");
  expect(bar.getAttribute("aria-valuemax")).toBe("63");
  expect(bar.getAttribute("aria-valuenow")).toBe(done);
  expect(dashStates(bar)).toEqual(Array(50).fill(state));
  // The stylesheet counts what is left out, from the line's total and its dashes.
  expect(linesOf(bar)).toEqual([{ count: "63", drawn: "50", states: Array(50).fill(state) }]);
});

describe("the sub-task row's lines", () => {
  const states = (counts) => Object.entries(counts).flatMap(([status, number]) => Array(number).fill({ status }));
  const linesFor = (subtasks) => linesOf(render(parent({ progress: { subtasks } })).querySelector("[role=progressbar]"));
  const shape = (lines) => lines.map(({ count, states: drawn }) => [Number(count), [...new Set(drawn)]]);

  it.each([
    ["58 of 60, two in progress", { done: 58, total: 60, states: states({ in_progress: 2, done: 48 }) },
      [[58, ["done"]], [2, ["under-way"]]]],
    ["a mix of all three", { done: 3, total: 9, states: states({ open: 2, done: 3, in_review: 1, in_progress: 3 }) },
      [[3, ["done"]], [4, ["under-way"]], [2, ["not-started"]]]],
    ["only waiting", { done: 0, total: 40, states: states({ open: 40 }) }, [[40, ["not-started"]]]],
    ["more unfinished tasks than the wire's states", { done: 4, total: 74, states: states({ in_progress: 10, open: 40 }) },
      [[4, ["done"]], [10, ["under-way"]], [60, ["not-started", "unknown"]]]],
    ["an older bridge that cut the unfinished tasks", { done: 58, total: 60, states: states({ done: 50 }) },
      [[58, ["done"]], [2, ["unknown"]]]],
    ["a status this app does not know", { done: 1, total: 3, states: states({ paused: 1, done: 1, in_progress: 1 }) },
      [[1, ["done"]], [1, ["under-way"]], [1, ["unknown"]]]],
    ["more states than the exact counts allow", { done: 2, total: 3, states: states({ in_progress: 2, open: 2 }) },
      [[2, ["done"]], [1, ["under-way"]]]],
  ])("split %s by status with exact counts", (_case, subtasks, expected) => {
    expect(shape(linesFor(subtasks))).toEqual(expected);
  });

  it("draw a bounded number of dashes and keep the exact count", () => {
    expect(linesFor({ done: 950, total: 999, states: states({ open: 49 }) }).map(({ count, drawn }) => [count, drawn]))
      .toEqual([["950", "200"], ["49", "49"]]);
  });

  it("stay one progress bar, while the other rows stay one line", () => {
    const mixed = { done: 1, total: 3, states: states({ done: 1, in_progress: 1, open: 1 }) };
    const rows = rowsOf(render(parent({ progress: { subtasks: mixed, blockers: mixed, dependents: mixed } })));
    expect(rows.map((row) => row.querySelectorAll("[role=progressbar]").length)).toEqual([1, 1, 1]);
    expect(rows.map((row) => row.querySelectorAll(".task-progress-line").length)).toEqual([1, 3, 1]);
  });
});
