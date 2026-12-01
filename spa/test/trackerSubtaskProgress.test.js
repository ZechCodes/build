import { describe, expect, it } from "vitest";
import { childrenOf, isTopLevel, subtaskProgress, topLevelOnly } from "../src/core/trackerSubtaskProgress.js";

const counts = (over = {}) => ({ required: 5, required_done: 3, later_open: 0, reviews_open: 0, asks_open: 0, ...over });
const task = (over = {}) => ({ id: "t", number: 1, title: "the ask", status: "in_progress", state: "open", ...over });

describe("a card's sub-task progress", () => {
  it("has none for a task with no children", () => {
    expect(subtaskProgress(task())).toBe(null);
    expect(subtaskProgress(null)).toBe(null);
  });

  it("counts required children done out of required, with a bar", () => {
    expect(subtaskProgress(task({ subtasks: counts() }))).toEqual({
      bar: { done: 3, required: 5 }, count: "3 of 5", doneNote: "", hint: "", review: "", asks: "", counted: true,
    });
  });

  it("draws no bar or count when every child is later or a review", () => {
    const progress = subtaskProgress(task({ subtasks: counts({ required: 0, required_done: 0, later_open: 2, reviews_open: 1 }) }));
    expect(progress).toMatchObject({ bar: null, count: "", review: "Review open", counted: true });
  });

  it("knows whether its counts name any child at all", () => {
    expect(subtaskProgress(task({ subtasks: counts({ required: 0, required_done: 0 }) })).counted).toBe(false);
    expect(subtaskProgress(task({ subtasks: counts({ required: 0, required_done: 0, asks_open: 1 }) })).counted).toBe(true);
  });

  it("says Done with the later children still open", () => {
    const progress = subtaskProgress(task({ status: "done", subtasks: counts({ required: 2, required_done: 2, later_open: 2 }) }));
    expect(progress).toMatchObject({ count: "2 of 2", doneNote: "Done · 2 left for later", hint: "" });
  });

  it("says Done with the required children a lenient move left open", () => {
    expect(subtaskProgress(task({ status: "done", subtasks: counts({ required: 3, required_done: 2 }) })).doneNote)
      .toBe("Done · 1 required still open");
    expect(subtaskProgress(task({ status: "done", subtasks: counts({ required: 3, required_done: 1, later_open: 1 }) })).doneNote)
      .toBe("Done · 2 required still open · 1 left for later");
    expect(subtaskProgress(task({ status: "done", subtasks: counts({ required: 1, required_done: 1 }) })).doneNote).toBe("");
  });

  it("hints Sub-tasks done until the parent itself reaches Done", () => {
    expect(subtaskProgress(task({ subtasks: counts({ required: 2, required_done: 2 }) })).hint).toBe("Sub-tasks done");
    expect(subtaskProgress(task({ status: "done", subtasks: counts({ required: 2, required_done: 2 }) })).hint).toBe("");
    expect(subtaskProgress(task({ subtasks: counts({ required: 0, required_done: 0, later_open: 1 }) })).hint).toBe("");
  });

  it("says how many reviews and questions its children hold", () => {
    expect(subtaskProgress(task({ subtasks: counts({ reviews_open: 2, asks_open: 1 }) }))).toMatchObject({
      review: "2 reviews open", asks: "1 question for you",
    });
    expect(subtaskProgress(task({ subtasks: counts({ asks_open: 3 }) })).asks).toBe("3 questions for you");
  });

  it("reads malformed counts as nothing rather than as NaN", () => {
    expect(subtaskProgress(task({ subtasks: { required: "x", required_done: 9, later_open: -1 } }))).toEqual({
      bar: null, count: "", doneNote: "", hint: "", review: "", asks: "", counted: false,
    });
    expect(subtaskProgress(task({ subtasks: counts({ required: 2, required_done: 7 }) })).count).toBe("2 of 2");
  });
});

describe("which tasks the board shows", () => {
  const top = task({ id: "top" });
  const child = task({ id: "child", links: { parent_task_id: "top" } });
  const someday = task({ id: "someday", later: true });
  const laterChild = task({ id: "later-child", later: true, links: { parent_task_id: "top" } });

  it("calls a task top-level when it has no parent and is not later", () => {
    expect([top, child, someday, laterChild].map(isTopLevel)).toEqual([true, false, false, false]);
  });

  it("narrows to top-level only when the bridge lists sub-tasks and the reader has not asked to see them", () => {
    const all = [top, child, someday, laterChild];
    expect(topLevelOnly(all, { listSubtasks: true }, false)).toEqual([top]);
    expect(topLevelOnly(all, { listSubtasks: true }, true)).toBe(all);
    expect(topLevelOnly(all, { listSubtasks: false }, false)).toBe(all);
  });

  it("finds a parent's direct children in number order", () => {
    const second = task({ id: "second", number: 3, links: { parent_task_id: "top" } });
    const first = task({ id: "first", number: 2, links: { parent_task_id: "top" } });
    const grandchild = task({ id: "grand", number: 4, links: { parent_task_id: "first" } });
    expect(childrenOf([second, top, grandchild, first], "top").map((one) => one.id)).toEqual(["first", "second"]);
  });
});
