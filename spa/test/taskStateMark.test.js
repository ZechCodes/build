// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { stateMarkHtml } from "../src/core/trackerChips.js";
import { taskHeadHtml } from "../src/core/trackerTaskRender.js";

const mark = (task) => {
  const host = document.createElement("div");
  host.innerHTML = stateMarkHtml(task);
  return host.firstElementChild;
};

const tasksCss = readFileSync(resolve("src/styles/tasks.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const rules = [...tasksCss.matchAll(/([^{}]+)\{([^}]*)\}/g)].map(([, selector, body]) => [selector.trim(), body]);
const colourOf = (selector) => {
  const [, body] = rules.find(([name]) => name === selector) || [, ""];
  return body.match(/(?:^|[\s;])color:\s*([^;]+)/)?.[1].trim();
};

describe("a task's state mark", () => {
  it("is an empty box while the task is open", () => {
    const open = mark({ state: "open", status: "in_progress" });
    expect(open.classList).toContain("task-state-open");
    expect(open.querySelector("svg").classList).toContain("lucide-square");
    expect(open.getAttribute("aria-label")).toBe("Open");
  });

  it("is a checked box once the task is done, closed or not", () => {
    for (const state of ["open", "closed"]) {
      const done = mark({ state, status: "done" });
      expect(done.classList).toContain("task-mark-done");
      expect(done.querySelector("svg").classList).toContain("lucide-square-check");
    }
  });

  it("is a slashed box for a task closed without being done", () => {
    const closed = mark({ state: "closed", status: "backlog" });
    expect(closed.classList).toContain("task-state-closed");
    expect(closed.querySelector("svg").classList).toContain("lucide-square-slash");
    expect(closed.getAttribute("aria-label")).toBe("Closed");
  });

  it("labels both forms of completed task Done", () => {
    for (const state of ["open", "closed"]) {
      const done = mark({ state, status: "done" });
      expect(done.classList).toContain("task-state-done");
      expect(done.getAttribute("aria-label")).toBe("Done");
    }
  });

  it("is green while open and violet once closed", () => {
    expect(colourOf(".task-state")).toBe("var(--green)");
    expect(colourOf(".task-state-closed")).toBe("var(--violet)");
    expect(tasksCss).not.toMatch(/\.task-mark-[a-z]+ \{[^}]*color:/);
  });

  it("is never a circle", () => {
    for (const task of [{ state: "open" }, { state: "open", status: "done" }, { state: "closed" }]) {
      expect(stateMarkHtml(task)).not.toContain("circle");
    }
  });

  it("names the task outcome at the head of the task's page", () => {
    const said = (task) => {
      const host = document.createElement("div");
      host.innerHTML = taskHeadHtml({ title: "t", number: 1, updated_at: null, ...task });
      return host.querySelector(".task-page-state").textContent;
    };
    expect(said({ state: "open", status: "ready" })).toBe("Open");
    expect(said({ state: "open", status: "done" })).toBe("Done");
    expect(said({ state: "closed", status: "done" })).toBe("Done");
    expect(said({ state: "closed", status: "backlog" })).toBe("Closed");
  });
});
