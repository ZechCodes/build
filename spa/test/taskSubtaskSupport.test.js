import { beforeEach, expect, it } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { wipeCache } from "../src/core/localCache.js";
import { capabilitiesOf } from "../src/core/bridgeApi/v1/index.js";
import { NO_SUBTASK_SUPPORT, readSubtaskSupport, rememberSubtaskSupport } from "../src/core/taskSubtaskSupport.js";

globalThis.indexedDB = new IDBFactory();
globalThis.IDBKeyRange = IDBKeyRange;
beforeEach(async () => { await wipeCache(); });

it("reads both sub-task capabilities by name from the greeting", () => {
  const both = capabilitiesOf({ api_version: "3.24.0", capabilities: ["tasks.subtasks", "tasks.listSubtasks"] });
  expect(both.tasks).toMatchObject({ subtasks: true, listSubtasks: true });
  const neither = capabilitiesOf({ api_version: "3.24.0", capabilities: [] });
  expect(neither.tasks).toMatchObject({ subtasks: false, listSubtasks: false });
});

it("answers no support for a device it has never heard greet", async () => {
  expect(NO_SUBTASK_SUPPORT).toEqual({ subtasks: false, listSubtasks: false });
  expect(await readSubtaskSupport("device")).toEqual(NO_SUBTASK_SUPPORT);
  expect(await readSubtaskSupport("")).toEqual(NO_SUBTASK_SUPPORT);
});

it("keeps the latest greeting's support, downgrade included, and ignores a superseded one", async () => {
  await rememberSubtaskSupport("device", { tasks: { subtasks: true, listSubtasks: true } });
  expect(await readSubtaskSupport("device")).toEqual({ subtasks: true, listSubtasks: true });
  await rememberSubtaskSupport("device", { tasks: {} }, () => false);
  expect(await readSubtaskSupport("device")).toEqual({ subtasks: true, listSubtasks: true });
  await rememberSubtaskSupport("device", { tasks: { subtasks: true } });
  expect(await readSubtaskSupport("device")).toEqual({ subtasks: true, listSubtasks: false });
  expect(await readSubtaskSupport("other")).toEqual(NO_SUBTASK_SUPPORT);
});
