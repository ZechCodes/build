// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { revealThreadSequence, threadHtml } from "../src/core/thread.js";

const SPAWNING_CALL_SEQUENCE = 10;

const spawningCall = {
  type: "event",
  data: {
    event: "tool_use",
    sequence: SPAWNING_CALL_SEQUENCE,
    summary: "Agent review the parser",
    created_at: "2026-09-01T12:00:00Z",
  },
};

const subagentThought = {
  type: "event",
  data: {
    event: "reasoning",
    sequence: 11,
    parent_sequence: SPAWNING_CALL_SEQUENCE,
    summary: "The lock has to move before the parser can be re-entrant.",
    created_at: "2026-09-01T12:00:01Z",
  },
};

const subagentCall = {
  type: "event",
  data: {
    event: "tool_use",
    sequence: 11,
    parent_sequence: SPAWNING_CALL_SEQUENCE,
    summary: "Agent read the parser",
    created_at: "2026-09-01T12:00:01Z",
  },
};

const grandchildCall = {
  type: "event",
  data: {
    event: "tool_use",
    sequence: 20,
    parent_sequence: 11,
    summary: "Read spa/src/core/patchList.js",
    created_at: "2026-09-01T12:00:02Z",
  },
};

const laterCall = {
  type: "event",
  data: {
    event: "tool_use",
    sequence: 12,
    summary: "Read bridge/src/app.rs",
    created_at: "2026-09-01T12:00:02Z",
  },
};

// What folds under which row is what these tests are about, and a run draws
// what it stands for only when the reader has it open (core/thread.js
// `activityRunHtml`). So every run is open here.
const EVERY_RUN_OPEN = { has: () => true };

const paint = (items) => {
  document.body.innerHTML = threadHtml({ items }, { openRuns: EVERY_RUN_OPEN });
  const scroller = document.querySelector(".thread-items");
  scroller.scrollTo = vi.fn();
  return scroller;
};

const rowOfSequence = (sequence) => document.querySelector(`[data-sequence="${sequence}"]`);

const collapsedLabel = (items) => {
  const host = document.createElement("div");
  host.innerHTML = threadHtml({ items: [...items, { type: "message", data: { role: "agent", body: "Done." } }] });
  return host.querySelector(".thread-activity-group-toggle").textContent;
};

describe("rows that fold under the call that spawned them", () => {
  it("draws a parented row inside its parent's fold and never as a row of its own", () => {
    const items = [spawningCall, subagentThought, laterCall];
    paint(items);

    const runs = [...document.querySelectorAll(".thread-activity-group")];
    expect(runs).toHaveLength(1);
    const rowsTheReaderCanSee = 2;
    expect(runs[0].querySelector(".thread-activity-group-list").children).toHaveLength(rowsTheReaderCanSee);
    // Two rows to see, three in the run: the folded thought counts too.
    expect(collapsedLabel(items)).toBe("See 3 past actions");

    const parent = rowOfSequence(SPAWNING_CALL_SEQUENCE);
    expect(parent.tagName).toBe("DETAILS");
    const children = parent.querySelector(".thread-activity-children");
    expect(children.textContent).toContain("The lock has to move");
    expect(document.querySelectorAll(".thread-activity-children")).toHaveLength(1);
  });

  it("folds a spawned agent's own spawn under it, at every depth", () => {
    const items = [spawningCall, subagentCall, grandchildCall, laterCall];
    paint(items);

    for (const sequence of [SPAWNING_CALL_SEQUENCE, 11, 20, 12]) {
      expect(document.querySelectorAll(`[data-sequence="${sequence}"]`)).toHaveLength(1);
    }
    expect(rowOfSequence(11).closest(".thread-activity-children").parentElement).toBe(
      rowOfSequence(SPAWNING_CALL_SEQUENCE),
    );
    expect(rowOfSequence(20).closest(".thread-activity-children").parentElement).toBe(rowOfSequence(11));

    const rowsTheReaderCanSee = 2;
    expect(document.querySelector(".thread-activity-group-list").children).toHaveLength(rowsTheReaderCanSee);
    // Two rows to see, four in the run: the spawning call stands for
    // everything the subagent it started did, at every depth.
    expect(collapsedLabel(items)).toBe("See 4 past actions");
    document.body.innerHTML = threadHtml({ items });
    expect(document.querySelector(".thread-activity-group-toggle")).toBeNull();
    expect(rowOfSequence(20)).not.toBeNull();
  });

  it("draws a row once and stops when two rows name each other as parent", () => {
    const first = { type: "event", data: { event: "tool_use", sequence: 30, parent_sequence: 31, summary: "first" } };
    const second = { type: "event", data: { event: "tool_use", sequence: 31, parent_sequence: 30, summary: "second" } };

    paint([first, second, laterCall]);

    for (const sequence of [30, 31]) {
      expect(document.querySelectorAll(`[data-sequence="${sequence}"]`).length).toBeLessThanOrEqual(1);
    }
    expect(rowOfSequence(12)).not.toBe(null);
  });

  it("draws a row whose parent is above the window flat, exactly once, until the parent arrives", () => {
    const items = [subagentThought, laterCall];
    paint(items);

    expect(document.querySelectorAll(".thread-activity-children")).toHaveLength(0);
    expect(document.querySelector(".thread-activity-group-list").children).toHaveLength(2);
    // Both rows count, the thought as much as the call.
    expect(collapsedLabel(items)).toBe("See 2 past actions");
    expect(document.querySelectorAll(`[data-sequence="${subagentThought.data.sequence}"]`)).toHaveLength(1);

    paint([spawningCall, subagentThought, laterCall]);

    expect(document.querySelectorAll(".thread-activity-children")).toHaveLength(1);
    expect(document.querySelector(".thread-activity-group-list").children).toHaveLength(2);
  });

  it("reveals the row a sequence names, opening every fold over it", () => {
    const scroller = paint([spawningCall, subagentThought, laterCall]);

    expect(revealThreadSequence(scroller, SPAWNING_CALL_SEQUENCE)).toBe(true);
    expect(rowOfSequence(SPAWNING_CALL_SEQUENCE).open).toBe(true);
    expect(document.querySelector(".thread-activity-group-list")).not.toBeNull();
  });

  it("does nothing for a sequence no row carries, or for one that is not a number", () => {
    const scroller = paint([spawningCall, laterCall]);

    expect(revealThreadSequence(scroller, 4242)).toBe(false);
    expect(revealThreadSequence(scroller, '"] , [data-sequence')).toBe(false);
  });
});
