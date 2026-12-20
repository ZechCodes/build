import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTaskOpeningHistory, taskHistorySelection } from "../src/core/taskOpeningHistory.js";

const mounted = [];
const scope = { deviceId: "device", projectId: "project", taskId: "task" };

function opening(over = {}) {
  let record = { task: { id: "task", number: 12, read_through: "tc-read" }, timeline: [{ id: "tc-first" }],
    timeline_incarnation: "store", next_cursor: "older" };
  const read = vi.fn(async () => false);
  const recovery = createTaskOpeningHistory({ ...scope, ...over }, {
    selection: () => taskHistorySelection(record), eligible: () => true, read,
  });
  mounted.push(recovery);
  recovery.advance();
  return {
    read,
    update(changes) { record = { ...record, ...changes }; recovery.advance(); },
  };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  mounted.splice(0).forEach((recovery) => recovery.dispose());
  vi.useRealTimers();
});

it("keeps a cursor refresh bounded and gives a new retained gap its own budget", async () => {
  const task = opening();
  await vi.advanceTimersByTimeAsync(1000);
  expect(task.read.mock.calls).toEqual([["older"], ["older"]]);

  task.update({ next_cursor: "refreshed" });
  await vi.advanceTimersByTimeAsync(1000);
  expect(task.read).toHaveBeenCalledTimes(2);

  task.update({ timeline: [{ id: "tc-new-boundary" }] });
  await vi.advanceTimersByTimeAsync(1000);
  expect(task.read.mock.calls).toEqual([["older"], ["older"], ["refreshed"], ["refreshed"]]);
});

it("keeps budgets independent for the same task number and ID across projects", async () => {
  const first = opening({ projectId: "first" });
  await vi.advanceTimersByTimeAsync(1000);
  expect(first.read).toHaveBeenCalledTimes(2);

  const second = opening({ projectId: "second" });
  await vi.advanceTimersByTimeAsync(1000);
  expect(first.read).toHaveBeenCalledTimes(2);
  expect(second.read).toHaveBeenCalledTimes(2);
});
