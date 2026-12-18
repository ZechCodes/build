// The tracker's record vocabulary: the columns a board draws, the priorities,
// and the one tagged actor shape that names a person or an agent.

import { describe, expect, it } from "vitest";
import {
  FALLBACK_COLUMNS,
  UNASSIGNED,
  actorInitials,
  assigneeFromKey,
  assigneeKey,
  columnName,
  columnNote,
  columnsOf,
  taskLinks,
  priorityIsMarked,
  priorityLabel,
  sameAssignee,
  taskStatus,
  taskStatusChoices,
} from "../src/core/trackerModel.js";

describe("the columns a board draws", () => {
  it("draws the built-in status columns before tasks.columns has answered", () => {
    expect(columnsOf(null).map((column) => column.id)).toEqual([
      "backlog", "ready", "in_progress", "in_review", "done", "closed",
    ]);
    expect(columnsOf([]).map((column) => column.name)).toEqual(FALLBACK_COLUMNS.map((column) => column.name));
  });

  it("takes the bridge's own columns, in the bridge's own order", () => {
    const answered = [{ id: "icebox", name: "Icebox" }, { id: "shipping", name: "Shipping" }];
    expect(columnsOf(answered)).toEqual([...answered, { id: "closed", name: "Closed" }]);
  });

  // A slug is stored, not an enum, so a later per-project column set is a
  // record change. A column with no display name is still a column.
  it("draws a column the bridge named without a name under its slug", () => {
    expect(columnsOf([{ id: "icebox" }])).toEqual([{ id: "icebox", name: "icebox" }, { id: "closed", name: "Closed" }]);
  });

  it("drops a column with no slug at all — there is nothing to store on a task", () => {
    expect(columnsOf([{ name: "Nowhere" }, { id: "ready", name: "Ready" }])).toEqual([{ id: "ready", name: "Ready" }, { id: "closed", name: "Closed" }]);
  });

  it("names the column a status stands in, and says the slug for one it cannot name", () => {
    expect(columnName(null, "in_review")).toBe("In review");
    expect(columnName([{ id: "icebox", name: "Icebox" }], "icebox")).toBe("Icebox");
    expect(columnName(null, "retired_column")).toBe("retired_column");
  });

  it("answers a fresh array, so a caller that sorts the columns cannot sort the fallback", () => {
    const first = columnsOf(null);
    first.reverse();
    expect(columnsOf(null)[0].id).toBe("backlog");
  });
});

describe("priorities", () => {
  it("names each one, and calls an unknown priority none", () => {
    expect(priorityLabel("urgent")).toBe("Urgent");
    expect(priorityLabel("none")).toBe("None");
    expect(priorityLabel("screaming")).toBe("None");
  });

  // A board where every card wears a chip says nothing with one.
  it("marks only the priorities worth a chip", () => {
    expect(["none", "low", "medium", "high", "urgent"].filter(priorityIsMarked)).toEqual([
      "medium", "high", "urgent",
    ]);
  });
});

describe("legacy task status", () => {
  it("preserves completed work and reads legacy discards as Closed", () => {
    expect(taskStatus({ state: "closed", status: "done" })).toBe("done");
    expect(taskStatus({ state: "closed", status: "ready" })).toBe("closed");
  });

  describe.each([{}, { mode: "pull_request" }])("own PR summary with mode fields %j", (mode) => {
    it.each([["rejected", "done", "closed"], ["closed", "done", "closed"], ["merged", "ready", "done"]])(
      "uses the %s outcome for placement and status choices", (reviewStatus, oldStatus, status) => {
        const task = { id: "task-1", state: "open", status: oldStatus,
          review_summary: { ...mode, task_id: "task-1", workspace_id: "workspace-1", version: 2, status: reviewStatus } };
        expect(taskStatus(task)).toBe(status);
        expect(taskStatusChoices(task).map(({ id }) => id)).toEqual([status]);
        expect(taskStatus({ ...task, id: "task-2" })).toBe(oldStatus);
      },
    );
  });
});

describe("the tagged actor shape", () => {
  it("keys each kind so two reads of the same agent compare equal", () => {
    expect(assigneeKey({ kind: "user" })).toBe("user");
    expect(assigneeKey({ kind: "project_agent" })).toBe("project_agent");
    expect(assigneeKey({ kind: "agent", agent_id: "agent-7" })).toBe("agent:agent-7");
    expect(sameAssignee({ kind: "agent", agent_id: "agent-7" }, { kind: "agent", agent_id: "agent-7" })).toBe(true);
    expect(sameAssignee({ kind: "agent", agent_id: "agent-7" }, { kind: "agent", agent_id: "agent-8" })).toBe(false);
  });

  // `none` is the wire's own word for unassigned in tasks.list, so the
  // filter's value and the param it becomes are one string.
  it("keys unassigned as the word the wire uses", () => {
    expect(UNASSIGNED).toBe("none");
    expect(assigneeKey(null)).toBe("none");
    expect(sameAssignee(null, undefined)).toBe(true);
  });

  it("reads a key back into the shape the wire takes", () => {
    expect(assigneeFromKey("user")).toEqual({ kind: "user" });
    expect(assigneeFromKey("project_agent")).toEqual({ kind: "project_agent" });
    expect(assigneeFromKey("agent:agent-7")).toEqual({ kind: "agent", agent_id: "agent-7" });
    expect(assigneeFromKey("none")).toBeNull();
  });

  // What to call an actor moved to core/trackerLineWords.js with the rest of
  // the tracker's vocabulary (#63) — test/trackerActorName.test.js holds it,
  // and holds every surface that prints one to agreeing with it.

  it("wears one initial in a circle", () => {
    expect(actorInitials({ kind: "user" })).toBe("Y");
    expect(actorInitials({ kind: "project_agent" })).toBe("P");
    expect(actorInitials({ kind: "agent", agent_id: "agent-7" })).toBe("A");
    expect(actorInitials(null)).toBe("–");
  });
});

describe("a task's links", () => {
  it("answers every list, so a rail never asks whether it has one", () => {
    expect(taskLinks({ links: { branches: ["build/x"] } })).toEqual({
      workspace_ids: [], branches: ["build/x"], commits: [], conversation_ids: [], parent_task_id: null,
    });
    expect(taskLinks(null).workspace_ids).toEqual([]);
  });
});

describe("what a column means", () => {
  it("distinguishes Done and Closed", () => {
    expect(columnNote(null, "done")).toBe("The work was completed.");
    expect(columnNote(null, "closed")).toBe("The task was discarded without completing the work.");
  });
});
