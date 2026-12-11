/** @vitest-environment jsdom */
import { describe, expect, it } from "vitest";
import { inboxRowHtml } from "../src/core/inbox.js";
import { taskCardHtml } from "../src/core/trackerBoardRender.js";
import { taskRowHtml } from "../src/core/trackerListRender.js";
import { taskHeadHtml, timelineHtml } from "../src/core/trackerTaskRender.js";
import { timelineRows } from "../src/core/trackerTimeline.js";
import { watchedTaskEntries } from "../src/core/watchedTaskRows.js";
import { columns, event, task } from "./trackerWireFixture.js";

const STALLED_AT = "2026-08-21T12:00:00Z";
const context = { columns: columns(), href: () => "#/task" };
const card = (record) => taskCardHtml(record, context);
const row = (record) => taskRowHtml(record, context);
const header = (record) => taskHeadHtml(record, context);
const openTask = (fields) => task({ status: "in_progress", ...fields });

describe.each([["board card", card], ["list row", row], ["page header", header]])("%s", (_name, render) => {
  it("renders the cached stalled marker and removes it when the field clears", () => {
    const record = openTask({ stalled: STALLED_AT });
    const host = document.createElement("div");
    host.innerHTML = render(record);
    expect(host.querySelector(".task-stalled")?.textContent).toBe("Stalled");
    host.innerHTML = render(openTask());
    expect(host.querySelector(".task-stalled")).toBeNull();
  });
});

it("renders the marker on the review task header too", () => {
  const host = document.createElement("div");
  host.innerHTML = header(task({ status: "in_review", review_summary: { mode: "pull_request" }, stalled: STALLED_AT }));
  expect(host.querySelector(".task-review-title .task-stalled")?.textContent).toBe("Stalled");
  expect(host.querySelector(".task-meta [data-task-status-menu]")?.textContent).toContain("In review");
});

it("replaces working on the watched task line even when the cached agent roster is ahead", () => {
  const project = { id: "p1", deviceId: "dev-1", projectKey: "dev-1|p1", name: "Build" };
  const assigned = openTask({ watched: true, dependencies: { blocked: false }, assignee: { kind: "agent", agent_id: "agent-1" } });
  const renderLine = (record) => inboxRowHtml(watchedTaskEntries([{ project, tasks: [record], runningAgentIds: new Set(["agent-1"]) }])[0]);
  const host = document.createElement("div");
  host.innerHTML = renderLine({ ...assigned, stalled: STALLED_AT });
  expect(host.querySelector(".inbox-facts")?.textContent).toBe("Stalled");
  expect(host.querySelector(".inbox-status-running")).toBeNull();
  host.innerHTML = renderLine(assigned);
  expect(host.querySelector(".inbox-facts")?.textContent).toBe("Working");
  expect(host.querySelector(".inbox-status-running")).not.toBeNull();
});

it("says what Build recorded and names the actual idle duration", () => {
  const actor = { kind: "build" };
  const rows = timelineRows([
    event({ kind: "stalled", actor, payload: { idle_secs: 8_105 } }),
    event({ kind: "stall_cleared", actor }),
  ]);
  const host = document.createElement("div");
  host.innerHTML = timelineHtml(rows, context);
  expect([...host.querySelectorAll(".task-event-text")].map((entry) => entry.textContent)).toEqual([
    "Build recorded no agent activity for 2h 15m 5s", "Build cleared the stalled marker",
  ]);
});
