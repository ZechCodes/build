/** @vitest-environment jsdom */
// #1224: a parent's card says how far its sub-tasks got and can open them.
import { describe, expect, it } from "vitest";
import { taskCardHtml } from "../src/core/trackerBoardRender.js";
import { columns, task } from "./trackerWireFixture.js";

const counts = (over = {}) => ({ required: 5, required_done: 3, later_open: 0, reviews_open: 0, asks_open: 0, ...over });
const child = (over) => task({ links: { parent_task_id: "p-1" }, ...over });
const context = (over = {}) => ({
  columns: columns(), agentLabels: {}, href: (one) => `#/tasks/${one.id}`,
  subtaskSupport: { subtasks: true, listSubtasks: true },
  subtasksExpanded: () => false,
  subtaskChildren: () => [],
  ...over,
});
const card = (one, over) => {
  const host = document.createElement("div");
  host.innerHTML = taskCardHtml(one, context(over));
  return host.querySelector(".task-card");
};
const parent = (over = {}) => task({ id: "p-1", number: 1, title: "the ask", ...over });

describe("a parent's card", () => {
  it("draws a bar and 'N of M' for its required children", () => {
    const drawn = card(parent({ subtasks: counts() }));
    const bar = drawn.querySelector(".task-progress [role=progressbar]");
    expect(bar.getAttribute("aria-valuenow")).toBe("3");
    expect(bar.getAttribute("aria-valuemax")).toBe("5");
    expect(bar.getAttribute("aria-valuetext")).toBe("3 of 5 sub-tasks done");
    expect(drawn.querySelector(".task-progress-count").textContent).toBe("3 of 5");
  });

  it("says Done with what is left for later", () => {
    const drawn = card(parent({ status: "done", subtasks: counts({ required: 2, required_done: 2, later_open: 2 }) }));
    expect(drawn.querySelector(".task-subtask-note").textContent).toBe("Done · 2 left for later");
  });

  it("hints Sub-tasks done, the open review and the question waiting on the user", () => {
    const drawn = card(parent({ subtasks: counts({ required: 2, required_done: 2, reviews_open: 1, asks_open: 1 }) }));
    const notes = [...drawn.querySelectorAll(".task-subtask-facts > *")].map((one) => one.textContent);
    expect(notes).toEqual(["Sub-tasks done", "Review open", "1 question for you"]);
  });

  it("offers a closed disclosure that names what it opens", () => {
    const toggle = card(parent({ subtasks: counts() })).querySelector("[data-subtasks-toggle]");
    expect(toggle.dataset.subtasksToggle).toBe("p-1");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.getAttribute("type")).toBe("button");
    expect(toggle.textContent.trim()).toBe("Sub-tasks");
    expect(card(parent({ subtasks: counts() })).querySelector(".task-card-children")).toBeNull();
  });

  it("lists its direct children when open: number, title, column and the later mark, each a link", () => {
    const children = [
      child({ id: "c-2", number: 2, title: "first piece", status: "done" }),
      child({ id: "c-3", number: 3, title: "someday", status: "backlog", later: true }),
    ];
    const drawn = card(parent({ subtasks: counts() }), { subtasksExpanded: (id) => id === "p-1", subtaskChildren: () => children });
    const toggle = drawn.querySelector("[data-subtasks-toggle]");
    const list = drawn.querySelector(".task-card-children");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(toggle.getAttribute("aria-controls")).toBe(list.id);
    expect(list.getAttribute("data-keyed-list")).toBeNull();
    const rows = [...list.querySelectorAll("li")].map((row) => ({
      href: row.querySelector("a").getAttribute("href"),
      number: row.querySelector(".task-number").textContent,
      title: row.querySelector(".task-subtask-title").textContent,
      column: row.querySelector(".task-status").textContent,
      later: row.querySelector(".task-subtask-later")?.textContent ?? "",
    }));
    expect(rows).toEqual([
      { href: "#/tasks/c-2", number: "#2", title: "first piece", column: "Done", later: "" },
      { href: "#/tasks/c-3", number: "#3", title: "someday", column: "Backlog", later: "Later" },
    ]);
  });

  it("never says there are none while the counts say there are", () => {
    for (const one of [counts(), counts({ required: 0, required_done: 0, later_open: 1 }),
      counts({ required: 0, required_done: 0, reviews_open: 1 })]) {
      const drawn = card(parent({ subtasks: one }), { subtasksExpanded: () => true });
      const list = drawn.querySelector(".task-card-children");
      expect(list.textContent.trim()).toBe("");
      expect(drawn.querySelector("[data-subtasks-toggle]").getAttribute("aria-controls")).toBe(list.id);
    }
  });

  it("says so when an open disclosure has no children and the counts name none", () => {
    const none = counts({ required: 0, required_done: 0 });
    const drawn = card(parent({ subtasks: none }), { subtasksExpanded: () => true });
    expect(drawn.querySelector(".task-card-children").textContent.trim()).toBe("No sub-tasks yet");
  });
});

describe("a card without sub-task facts", () => {
  it("draws nothing new for a task with no children", () => {
    expect(card(parent()).querySelector(".task-card-subtasks")).toBeNull();
  });

  it("draws today's card against a bridge that does not list sub-tasks", () => {
    const flat = card(parent({ subtasks: counts() }), { subtaskSupport: { subtasks: false, listSubtasks: false } });
    expect(flat.querySelector(".task-card-subtasks")).toBeNull();
    const absent = card(parent({ subtasks: counts() }), { subtaskSupport: undefined });
    expect(absent.querySelector(".task-card-subtasks")).toBeNull();
  });
});
