// The kanban's model: which tasks stand in which column, and what a move does.

import { describe, expect, it, vi } from "vitest";
import { boardColumns, columnOf, moveParams, nextColumn, withMovedTask, writeTaskStatus } from "../src/core/trackerBoardModel.js";

const task = (number, status, over = {}) => ({ id: `task-${number}`, number, status, state: "open", ...over });

describe("the board", () => {
  it("draws one column per column the project has, in their order", () => {
    expect(boardColumns(null, []).map((column) => column.id)).toEqual([
      "backlog", "ready", "in_progress", "in_review", "done", "closed",
    ]);
  });

  // A column is not a filter somebody typed — it is what `status` says.
  it("draws an empty column, because a column is not a filter", () => {
    const board = boardColumns(null, [task(1, "backlog")]);
    expect(board.find((column) => column.id === "done").tasks).toEqual([]);
  });

  it("puts each task in the column its status names, in the order given", () => {
    const board = boardColumns(null, [task(3, "ready"), task(2, "backlog"), task(1, "ready")]);
    expect(board.find((column) => column.id === "ready").tasks.map((one) => one.number)).toEqual([3, 1]);
  });

  // Losing a card is worse than drawing one the client cannot name.
  it("gives a task whose status names no column a column of its own, at the end", () => {
    const board = boardColumns(null, [task(1, "icebox")]);
    const stray = board[board.length - 1];
    expect([stray.id, stray.unknown, stray.tasks.map((one) => one.number)]).toEqual(["icebox", true, [1]]);
    expect(board).toHaveLength(7);
  });

  it("keeps legacy completed tasks in Done and sends discarded tasks to Closed", () => {
    const rejected = { mode: "pull_request", task_id: "task-4", status: "rejected" };
    const board = boardColumns(null, [
      task(1, "in_progress", { state: "closed" }), task(2, "done", { state: "closed" }),
      task(3, "closed"), task(4, "done", { review_summary: rejected }),
      task(5, "done", { review_summary: rejected }),
    ]);
    expect(board.find((column) => column.id === "closed").tasks.map((one) => one.number)).toEqual([1, 3, 4]);
    expect(board.find((column) => column.id === "done").tasks.map((one) => one.number)).toEqual([2, 5]);
  });

  it("uses the same Closed column with a legacy server's cached columns", () => {
    const columns = [{ id: "ready", name: "Ready" }, { id: "done", name: "Done" }];
    const board = boardColumns(columns, [task(1, "ready", { state: "closed" })]);
    expect(board.at(-1)).toMatchObject({ id: "closed", name: "Closed", unknown: false, tasks: [task(1, "ready", { state: "closed" })] });
  });

  it("uses the columns the bridge answered when it has answered", () => {
    const columns = [{ id: "icebox", name: "Icebox" }, { id: "shipping", name: "Shipping" }];
    expect(boardColumns(columns, [task(1, "icebox")]).map((column) => column.name)).toEqual(["Icebox", "Shipping", "Closed"]);
  });
});

describe("moving a card", () => {
  it.each(["ready", "backlog"])("uses the reopen result when legacy columns are cached and the bridge returns %s", async (status) => {
    const closed = task(1, "ready", { state: "closed" });
    const call = vi.fn().mockResolvedValueOnce({ task: { ...closed, status, state: "open" } });
    await writeTaskStatus(call, closed, "ready", [{ id: "ready", name: "Ready" }]);
    expect(call).toHaveBeenNthCalledWith(1, "tasks.reopen", { task_id: closed.id });
    if (status === "backlog") expect(call).toHaveBeenNthCalledWith(2, "tasks.update", { task_id: closed.id, status: "ready" });
    expect(call).toHaveBeenCalledTimes(status === "ready" ? 1 : 2);
  });

  it("names the column a status stands in", () => {
    expect(columnOf(null, "in_review").name).toBe("In review");
    expect(columnOf(null, "icebox")).toBeNull();
  });

  // The keyboard's half of dragging.
  it("steps left and right through the columns", () => {
    expect(nextColumn(null, "ready", 1).id).toBe("in_progress");
    expect(nextColumn(null, "ready", -1).id).toBe("backlog");
  });

  // Wrapping from Done to Backlog is never what a repeated key press meant.
  it("stops at the ends rather than wrapping", () => {
    expect(nextColumn(null, "backlog", -1)).toBeNull();
    expect(nextColumn(null, "closed", 1)).toBeNull();
  });

  it("starts a task standing outside the columns at the first one", () => {
    expect(nextColumn(null, "icebox", 1).id).toBe("backlog");
  });

  // Moving a card is what a move is; the whole record would invite rewriting a
  // title nobody touched.
  it("is tasks.update narrowed to one field", () => {
    expect(moveParams("task-1", "in_review")).toEqual({ task_id: "task-1", status: "in_review" });
  });

  it("applies the move to the list, so the optimistic paint and the pushed one agree", () => {
    const tasks = [task(1, "backlog"), task(2, "ready")];
    expect(withMovedTask(tasks, "task-1", "done").map((one) => one.status)).toEqual(["done", "ready"]);
    expect(tasks[0].status).toBe("backlog");
  });
});
