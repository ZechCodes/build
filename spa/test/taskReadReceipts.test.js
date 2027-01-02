// @vitest-environment jsdom
import { expect, it } from "vitest";
import { timelineRows } from "../src/core/trackerTimeline.js";
import { timelineHtml } from "../src/core/trackerTaskRender.js";
import { comment } from "./trackerWireFixture.js";

const waiting = { agent_id: "agent-1", name: "Build", read_at: null };
const seen = { agent_id: "agent-2", name: 'Former <img src=x> agent', read_at: "2026-08-21T10:02:00Z" };

function markup(readers) {
  const section = document.createElement("section");
  section.innerHTML = timelineHtml(timelineRows([comment({ readers })]), {});
  return section;
}

it("shows nothing for legacy comments, no audience, and a lone reader still to read", () => {
  for (const readers of [undefined, [], [waiting]]) {
    const header = markup(readers).querySelector(".task-entry-head");
    expect(header.textContent).not.toContain("Read");
    expect(header.querySelector("[aria-describedby]")).toBeNull();
  }
});

it("names former agents as text and includes the first read time", () => {
  const card = markup([seen]);
  const trigger = card.querySelector(".task-read-receipt");
  expect(trigger?.textContent).toBe("Read");
  const details = card.querySelector('[role="tooltip"]');
  expect(trigger.getAttribute("aria-describedby")).toBe(details.id);
  expect(details.textContent).toContain(seen.name);
  expect(details.querySelector("img")).toBeNull();
  expect(details.querySelector("time").dateTime).toBe(seen.read_at);
});

it("counts a recorded audience even before the first read", () => {
  const second = { ...seen, read_at: null };
  expect(markup([waiting, second]).querySelector(".task-read-receipt")?.textContent).toBe("Read 0/2");
  expect(markup([waiting, seen]).querySelector(".task-read-receipt")?.textContent).toBe("Read 1/2");
});

it("names known readers from the current roster and keeps former readers' saved names", () => {
  const host = document.createElement("section");
  host.innerHTML = timelineHtml(timelineRows([comment({ readers: [waiting, seen] })]), {
    agentLabels: { [waiting.agent_id]: "Scout" },
  });
  const tooltip = host.querySelector('[role="tooltip"]');
  expect(tooltip.textContent).toContain("Scout");
  expect(tooltip.textContent).toContain(seen.name);
});
