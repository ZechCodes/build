import { describe, expect, it, vi } from "vitest";
import { movedTaskFields, writeTaskStatus } from "../src/core/trackerStatusWrite.js";

const task = (number, status, over = {}) => ({ id: `task-${number}`, number, status, state: "open", ...over });

describe("writing a task status", () => {
  it.each([["in_review", "open"], ["closed", "closed"]])("updates only the status for %s", async (status, state) => {
    const call = vi.fn();
    await writeTaskStatus(call, task(1, "ready"), status, [{ id: "closed" }]);
    expect(call).toHaveBeenCalledExactlyOnceWith("tasks.update", { task_id: "task-1", status });
    expect(movedTaskFields(status)).toEqual({ status, state });
  });

  it.each(["ready", "backlog"])("uses the reopen result when legacy columns are cached and the bridge returns %s", async (status) => {
    const closed = task(1, "ready", { state: "closed" });
    const call = vi.fn().mockResolvedValueOnce({ task: { ...closed, status, state: "open" } });
    await writeTaskStatus(call, closed, "ready", [{ id: "ready", name: "Ready" }]);
    expect(call).toHaveBeenNthCalledWith(1, "tasks.reopen", { task_id: closed.id });
    if (status === "backlog") expect(call).toHaveBeenNthCalledWith(2, "tasks.update", { task_id: closed.id, status: "ready" });
    expect(call).toHaveBeenCalledTimes(status === "ready" ? 1 : 2);
  });
});
