/** @vitest-environment jsdom */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { columns, task } from "./trackerWireFixture.js";

let composerOptions;
vi.mock("../src/core/changeEvents.js", () => ({
  bridgeCapabilities: () => ({ tasks: {} }), watchChanges: () => ({ dispose() {} }),
}));
vi.mock("../src/core/deviceReconnect.js", () => ({
  deviceSession: () => null,
  deviceWatch: () => ({ away: () => false, reconnecting: () => false, moved: () => () => {} }),
}));
vi.mock("../src/core/notify.js", () => ({ notifyError() {} }));
vi.mock("../src/core/taskComposer.js", () => ({
  openTaskComposer: (_host, options) => { composerOptions = options; return { isOpen: () => true, close() {} }; },
}));

const scope = { deviceId: "move-device", projectId: "move-project" };
let pane, fence, host, summaries, cache;

beforeEach(async () => {
  vi.resetModules();
  globalThis.indexedDB = new IDBFactory(); globalThis.IDBKeyRange = IDBKeyRange;
  document.body.innerHTML = '<div id="host"></div>';
  host = document.querySelector("#host");
  fence = await import("../src/core/taskMutationFence.js");
  const held = task({ id: "move-task", project_id: scope.projectId, title: "Move me",
    review_summary: { mode: "snapshot", status: "open" } });
  const tracker = await import("../src/core/trackerCache.js");
  await tracker.writeTasksRecord(scope.deviceId, scope.projectId, { tasks: [held], columns: columns() });
  cache = await import("../src/core/localCache.js");
  summaries = await import("../src/core/taskSummaryCache.js");
  const { nextTaskRead } = await import("../src/core/taskReadOrder.js");
  const order = await nextTaskRead();
  const ticket = await summaries.beginSummaryQuery(scope, {}, order);
  await summaries.landSummaryPage(ticket, { summary: true, basis: "before-move", next_cursor: "old-next",
    identities: {}, tasks: [{ id: held.id, project_id: scope.projectId, title: held.title, number: 1,
      state: "open", status: "backlog", review_summary: held.review_summary }] }, { read: order });
  const paneCall = vi.fn(async (method) => {
    if (method === "tasks.list") return { tasks: [held] };
    if (method === "tasks.get") return { task: held, timeline: [] };
    return {};
  });
  const { mountTasksPane } = await import("../src/core/trackerTasksPane.js");
  pane = mountTasksPane(host, { ...scope, projectKey: "move-device|move-project", callRpc: paneCall,
    feed: () => ({ items: [], projects: [], workspaces: [] }), catalog: () => ({ providers: [] }), navigate() {} });
  await vi.waitFor(() => expect(host.querySelector("[data-dashboard-tab]")).not.toBeNull());
});

afterEach(() => {
  pane?.dispose();
  fence?.resetTaskMutationFences();
});

it("projects an actual create action response compactly without claiming full query membership", async () => {
  host.querySelector("[data-task-new]").click();
  const created = task({ id: "new-task", project_id: scope.projectId, number: 2, title: "A new task", body: "large body excluded",
    attachments: [{ id: "file", name: "file" }], dependencies: { blocked: true, waiting_on_count: 1,
      waiting_on: [{ task_id: "prerequisite" }] } });
  composerOptions.onFiled({ task: created }, {});
  await vi.waitFor(async () => expect((await cache.readCached(summaries.summaryAddress(scope, created.id)))?.value?.task?.title)
    .toBe(created.title));
  const projected = (await cache.readCached(summaries.summaryAddress(scope, created.id))).value.task;
  expect(projected.attachment_count).toBe(1);
  expect(projected).not.toHaveProperty("body");
  expect(projected).not.toHaveProperty("attachments");
  expect(projected.dependencies).toEqual({ blocked: true, waiting_on_count: 1 });
  const prior = await summaries.readSummaryQuery(scope, {});
  expect(prior.ids).toEqual(["move-task"]);
  expect(prior.stale).toBe(true);
  await vi.waitFor(() => expect(fence.taskMutationsPending(scope.deviceId)).toBe(0));
});
