/** @vitest-environment jsdom */
// #144: a task in review is assigned to whoever is reviewing it, and its
// search result says who that is — "In review · you" or the reviewer's name —
// from the cached assignee alone.

import { describe, expect, it } from "vitest";
import { taskRowHtml } from "../src/core/trackerListRender.js";
import { columns, task } from "./trackerWireFixture.js";

const LABELS = { "agent-astra": "review · Astra reviewer" };
const context = { columns: columns(), agentLabels: LABELS, href: (one) => `#/tasks/${one.id}` };
const astra = { kind: "agent", agent_id: "agent-astra" };

const parsed = (html) => {
  const host = document.createElement("div");
  host.innerHTML = html;
  return host.firstElementChild;
};
const rowStatus = (over) => parsed(taskRowHtml(task(over), context)).querySelector(".task-status").textContent;

describe("who a task in review is with", () => {
  it("names the reviewing agent, or the user as you, on the list row", () => {
    expect(rowStatus({ status: "in_review", assignee: astra })).toBe("In review · review · Astra reviewer");
    expect(rowStatus({ status: "in_review", assignee: { kind: "user" } })).toBe("In review · you");
  });

  it("says nothing more for an unheld review or any other column", () => {
    expect(rowStatus({ status: "in_review", assignee: null })).toBe("In review");
    expect(rowStatus({ status: "in_progress", assignee: { kind: "user" } })).toBe("In progress");
  });
});
