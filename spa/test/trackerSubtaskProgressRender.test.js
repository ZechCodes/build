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
  expect(dashStates(drawn)).toEqual(Array(8).fill("unknown"));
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
  // The stylesheet counts what is left out, from the total and the dashes drawn.
  expect(bar.style.getPropertyValue("--progress-total")).toBe("63");
  expect(bar.querySelector(".task-progress-overflow").hasAttribute("data-past-limit")).toBe(true);
});

it("marks no overflow of its own at exactly the dash limit", () => {
  const bar = render(parent({ progress: { subtasks: progressOf(Array(50).fill("open")) } })).querySelector("[role=progressbar]");
  expect(dashStates(bar)).toHaveLength(50);
  expect(bar.querySelector("[data-past-limit]")).toBeNull();
});
