// The contract's own answer to tasks.set_level, cached as the app caches it.
import "fake-indexeddb/auto";
import { expect, it } from "vitest";
import setLevel from "../../fixtures/api/v1/tasks.set_level.json";
import { levelOf } from "../src/core/attentionLevel.js";
import { readCached } from "../src/core/localCache.js";
import { captureTaskAction, dispatchTaskAction } from "../src/core/taskActionDispatch.js";
import { nextTaskRead } from "../src/core/taskReadOrder.js";
import { summaryAddress, writeSummaryTask } from "../src/core/taskSummaryCache.js";

it("stops following a task whose answer leaves watched out", async () => {
  const answered = setLevel.result.task;
  expect(answered).not.toHaveProperty("watched");
  const scope = { deviceId: "dev-1", projectId: answered.project_id };
  await writeSummaryTask(scope, { ...answered, level: "messages", watched: true, unread_count: 2 }, await nextTaskRead());

  const owner = captureTaskAction({ ...scope, taskId: answered.id, task: answered, callRpc: async () => setLevel.result });
  await dispatchTaskAction(owner, setLevel.method, setLevel.params);

  const { task } = (await readCached(summaryAddress(scope, answered.id))).value;
  expect(task.watched).toBe(false);
  expect(levelOf(task)).toBe("alerts");
});
