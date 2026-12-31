// @vitest-environment jsdom
// The number on a folded run.
//
// A run of a thousand rows ships as a hundred: the bridge caps how much of
// one run travels and sends the run's total beside it. The toggle subtracts
// whatever the preview already shows.

import { describe, expect, it } from "vitest";
import { threadHtml, timelineEntries } from "../src/core/thread.js";

const toolCall = (sequence, summary, extra = {}) => ({
  type: "event",
  data: { sequence, event: "tool_use", summary, created_at: "2026-09-06T18:03:11.412Z", ...extra },
});

const reasoning = (sequence, summary) => ({
  type: "event",
  data: { sequence, event: "reasoning", summary, created_at: "2026-09-06T18:03:11.412Z" },
});

const message = (sequence, body) => ({ type: "message", data: { sequence, role: "agent", body } });

// The digest is what a run's HEAD counts, and the rows it stands for are what
// it draws when open — both readings are here, so every run is open.
const EVERY_RUN_OPEN = { has: () => true };

const paint = (thread) => {
  document.body.innerHTML = threadHtml(thread, { openRuns: EVERY_RUN_OPEN });
  return document.querySelector(".thread-activity-group");
};

const labelOn = (group) => group.querySelector(".thread-activity-group-toggle").textContent;
const collapsedLabel = (thread) => {
  const host = document.createElement("div");
  host.innerHTML = threadHtml(thread);
  return labelOn(host);
};
const rowText = (group, sequence) =>
  group.querySelector(`[data-sequence="${sequence}"] .thread-activity-preview`).textContent;
const headOutcome = (group) => group.querySelector(".thread-activity-group-head .thread-activity-outcome").dataset.outcome;

describe("updates to a fetched run", () => {
  const digests = [{ from_sequence: 2, through_sequence: 100, rows: 99, tool_calls: 99 }];
  const paintFetched = (held, fetched) => {
    const { entries } = timelineEntries(held, "Agent", "thread", digests, {
      openRuns: new Set(["2"]), runItemsOf: (key) => key === "2" ? fetched : null,
    });
    document.body.innerHTML = entries.map((entry) => entry.html).join("");
  };

  it("paints a later in-place tool result below the fetched end", () => {
    const fetched = Array.from({ length: 99 }, (_, index) => toolCall(index + 2, `Read ${index + 2}.js`));
    fetched[0].data = { ...fetched[0].data, updated_sequence: 101, outcome: "ok" };
    paintFetched([
      message(1, "Start"), fetched[0],
      toolCall(100, "Read 100.js\n→ Tool finished", { updated_sequence: 102, outcome: "ok" }),
    ], fetched);
    expect(document.querySelector('[data-sequence="100"] .thread-activity-outcome')?.dataset.outcome).toBe("ok");
    expect(document.querySelector('[data-sequence="100"]').textContent).toContain("Tool finished");
  });

  it("keeps a newer fetched result when the window holds an older copy", () => {
    paintFetched([
      message(1, "Start"), toolCall(2, "Read 2.js"),
      toolCall(100, "Read 100.js", { updated_sequence: 101, outcome: "error" }),
    ], [toolCall(2, "Read 2.js"), toolCall(100, "Read 100.js\n→ Tool finished", { updated_sequence: 102, outcome: "ok" })]);
    expect(document.querySelector('[data-sequence="100"] .thread-activity-outcome').dataset.outcome).toBe("ok");
  });

  it("updates a fetched descendant across a message without importing another run", () => {
    const parent = toolCall(2, "Agent(Inspect)");
    const child = toolCall(100, "Read child.js", { parent_sequence: 2 });
    paintFetched([
      message(1, "Start"), parent, message(50, "Another run"), toolCall(60, "Read unrelated.js"),
      { ...child, data: { ...child.data, updated_sequence: 102, summary: "Read child.js\n→ Child finished", outcome: "ok" } },
    ], [parent, child]);
    const first = document.querySelector(".thread-activity-group");
    expect(first.querySelector('[data-sequence="100"] .thread-activity-outcome')?.dataset.outcome).toBe("ok");
    expect(first.querySelector('[data-sequence="60"]')).toBeNull();
    expect(first.textContent).not.toContain("unrelated.js");
  });
});

describe("a folded run drawn from its digest", () => {
  const digest = (from, through, rows, lastToolCall = null) => ({
    from_sequence: from,
    through_sequence: through,
    rows,
    last_tool_call: lastToolCall,
  });

  it("draws a newest-only run as one folded row with the exact whole-run count", () => {
    document.body.innerHTML = threadHtml({
      items: [message(1, "Start"), toolCall(100, "Read newest.js"), message(101, "Done")],
      activityDigests: [digest(2, 100, 99, { sequence: 100, summary: "Read newest.js" })],
    });
    const group = document.querySelector(".thread-activity-group");
    expect(labelOn(group)).toBe("See 99 past actions");
    expect(group.querySelector(".thread-activity-group-head .thread-activity-preview").textContent).toBe("Read newest.js");
    expect(document.querySelectorAll(".thread-activity-group")).toHaveLength(1);
    expect(group.querySelectorAll(".thread-activity-group-list")).toHaveLength(0);
  });

  it("uses the outcome of a newer digested call when a delta only holds the latest thought", () => {
    const group = paint({
      items: [toolCall(2, "Read old.js"), reasoning(100, "Thinking")],
      activityDigests: [digest(2, 100, 99, { sequence: 90, summary: "Read newest.js", outcome: "ok" })],
    });
    expect(labelOn(group)).toBe("Show fewer past actions");
    expect(headOutcome(group)).toBe("ok");
    expect(rowText(group, 100)).toBe("Thinking");
  });

  it("counts digested rows outside a partially cached preview", () => {
    const thread = {
      items: [toolCall(1529, "Read spa/src/core/thread.js"), toolCall(1530, "Bash(cargo test)", { outcome: "ok" })],
      activityDigests: [
        digest(412, 1531, 1000, {
          sequence: 1530,
          created_at: "2026-09-06T18:03:11.412Z",
          summary: "Bash(cargo test)",
          outcome: "ok",
        }),
      ],
    };
    const group = paint(thread);

    expect(collapsedLabel(thread)).toBe("See 998 past actions");
    expect(rowText(group, 1530)).toBe("Bash(cargo test)");
    expect(headOutcome(group)).toBe("ok");
    expect(group.querySelectorAll(".thread-activity-group-list .thread-activity")).toHaveLength(2);
  });

  it("adds the rows that arrived after the page was cut", () => {
    const thread = {
      items: [toolCall(1530, "Bash(cargo test)"), toolCall(1532, "Edit bridge/src/app.rs")],
      activityDigests: [digest(412, 1531, 1000, { sequence: 1530, summary: "Bash(cargo test)", outcome: "ok" })],
    };

    expect(collapsedLabel(thread)).toBe("See 999 past actions");
    expect(rowText(paint(thread), 1532)).toBe("Edit bridge/src/app.rs");
  });

  it("keeps the disclosure absent while a five-row preview fills from the cache", () => {
    const items = [1, 2, 3, 4, 5].map((sequence) => toolCall(sequence, `Read ${sequence}.js`));
    const digests = [digest(1, 5, 5)];
    const draw = (preview) => {
      const { entries } = timelineEntries(items.slice(-3), "Agent", "thread", digests, { previewItemsOf: () => preview });
      document.body.innerHTML = entries.map((entry) => entry.html).join("");
      return document.querySelector(".thread-activity-group");
    };

    expect(draw([]).querySelector(".thread-activity-group-toggle")).toBeNull();
    const group = draw(items);
    expect(group.querySelector(".thread-activity-group-toggle")).toBeNull();
    expect(group.querySelectorAll(".thread-activity-run-preview > [data-sequence]")).toHaveLength(5);
  });

  it("shows the last digested call's outcome and time when the run holds none", () => {
    const group = paint({
      items: [reasoning(1600, "Reading the review.")],
      activityDigests: [
        digest(412, 1600, 1000, {
          sequence: 1530,
          created_at: "2026-09-06T18:03:11.412Z",
          summary: "Bash(cargo test)\n→ 412 passed",
          outcome: "error",
        }),
      ],
    });

    expect(headOutcome(group)).toBe("error");
    expect(group.querySelector(".thread-activity-group-head time").dateTime).toBe("2026-09-06T18:03:11.412Z");
  });

  it("gives each run between messages its own digest", () => {
    document.body.innerHTML = threadHtml({
      items: [
        toolCall(10, "Read a.js"),
        message(11, "Reading the parser."),
        toolCall(12, "Read b.js"),
      ],
      activityDigests: [digest(1, 10, 40), digest(12, 12, 300)],
    });

    expect(
      [...document.querySelectorAll(".thread-activity-group")].map(labelOn),
    ).toEqual(["See 40 past actions", "See 299 past actions"]);
  });

  it("joins compact messages to activity without requesting extra preview digests", () => {
    const sent = message(5, "I reviewed it.");
    sent.data.sent_to = { id: "reviewer", name: "Reviewer" };
    const digests = [digest(1, 4, 4), digest(6, 10, 5)];
    const items = [toolCall(4, "Read the diff"), sent, toolCall(10, "Run the tests")];
    const { entries, previewDigests } = timelineEntries(items, "Agent", "thread", digests, {
      detail: { activity: true, otherAgents: false },
      previewItemsOf: () => [toolCall(3, "Check the branch")],
    });
    expect(previewDigests).toEqual([digests[1]]);
    document.body.innerHTML = entries.map((entry) => entry.html).join("");
    const group = document.querySelector(".thread-activity-group");
    expect(group.dataset.activityDigests).toBe("1:4 6:10");
    expect(rowText(group, 3)).toBe("Check the branch");
    expect(group.querySelector('details[data-sequence="5"] summary').textContent).toContain("To Reviewer");
  });

  // A conversation shipped whole, and every run written since the page was
  // cut: nothing has a digest, so the rows in hand are the count.
  it("counts the rows in hand when no digest reaches the run", () => {
    const thread = { items: [toolCall(1, "Read a.js"), reasoning(2, "Thinking."), toolCall(3, "Read b.js"), message(4, "Done")] };

    expect(collapsedLabel(thread)).toBe("See 3 past actions");
    expect(rowText(paint(thread), 3)).toBe("Read b.js");
  });

  // A subagent's rows fold under the call that spawned them: they are never
  // rows of their own, so counting what the reader can see says one where the
  // run holds four.
  it("counts the rows a subagent made under the call that spawned it", () => {
    const thread = {
      items: [
        toolCall(2, "Task(review the parser)"),
        toolCall(3, "Read spa/src/core/thread.js", { parent_sequence: 2 }),
        toolCall(4, "Grep patchList", { parent_sequence: 2 }),
        toolCall(5, "Bash(npm test)", { parent_sequence: 2 }),
        message(6, "Done"),
      ],
    };
    const group = paint(thread);

    expect(group.querySelectorAll(".thread-activity-group-list > .thread-activity")).toHaveLength(1);
    expect(collapsedLabel(thread)).toBe("See 4 past actions");
    expect(rowText(group, 5)).toBe("Bash(npm test)");
  });

  it("tops the digest up with the subagent rows that arrived after it", () => {
    const thread = {
      items: [
        toolCall(2, "Task(review the parser)"),
        toolCall(3, "Read spa/src/core/thread.js", { parent_sequence: 2 }),
        toolCall(4, "Grep patchList", { parent_sequence: 2 }),
        toolCall(5, "Bash(npm test)", { parent_sequence: 2 }),
        message(6, "Done"),
      ],
      activityDigests: [
        digest(2, 2, 1, { sequence: 2, summary: "Task(review the parser)", outcome: "ok" }),
      ],
    };

    expect(collapsedLabel(thread)).toBe("See 4 past actions");
  });

  it("counts reasoning in a run that called no tool", () => {
    const thread = {
      items: [reasoning(1, "Thinking."), reasoning(2, "Still thinking."), message(3, "Done")],
      activityDigests: [digest(1, 2, 2, null)],
    };

    expect(collapsedLabel(thread)).toBe("See 2 past actions");
    expect(rowText(paint(thread), 2)).toBe("Still thinking.");
  });
});
