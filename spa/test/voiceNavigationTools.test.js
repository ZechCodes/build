// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { App, go } from "../src/app.js";
import { deviceKey } from "../src/core/deviceKey.js";
import { placedRows } from "../src/core/voiceAgent/voiceRows.js";
import { taskConversationKey } from "../src/core/inboxConversations.js";
import { NAVIGATION_TOOL_PLANS } from "../src/core/voiceAgent/navigationTools.js";

vi.mock("../src/app.js", async () => ({ ...await import("../src/appState.js"), go: vi.fn(() => true) }));

it("distinguishes duplicate task names in choices and the navigation preview", async () => {
  App.devices = [{ id: "machine", name: "Workstation" }];
  const devices = [{ id: "machine", name: "Workstation" }];
  const listed = [["p1", "Atlas", 8], ["p2", "Mercury", 21]].map(([id, name, number]) => {
    const project = { id, name, deviceId: "machine", projectKey: deviceKey("machine", id) };
    const key = taskConversationKey({ projectKey: project.projectKey, taskId: "t" });
    return { project, row: { kind: "task", key, number, name: "Fix layout", target: { kind: "task", deviceId: "machine", projectId: id } } };
  });
  const { tasks: choices } = placedRows({ agents: [], projects: [], workspaces: [], tasks: listed.map(({ row }) => row) }, {
    devices, environments: [], projects: listed.map(({ project }) => project),
    taskLists: listed.map(({ project }) => ({ project, tasks: [{ id: "t" }] })) });
  const choose = vi.fn(async ({ choices }) => choices[1]);
  const plan = await NAVIGATION_TOOL_PLANS.navigate({ name: "Fix layout" }, {
    resolve: () => ({ choices }), choose,
  });
  expect(choose.mock.calls[0][0].choices.map(({ qualified }) => qualified)).toEqual([
    "#8 Fix layout · Atlas · Workstation", "#21 Fix layout · Mercury · Workstation",
  ]);
  expect(plan.target).toBe("#21 Fix layout · Mercury · Workstation");
});

it("names a task's project, not its id, when the project itself isn't listed", () => {
  const project = { id: "p1", deviceId: "machine", projectKey: deviceKey("machine", "p1") };
  const row = { kind: "task", number: 8, name: "Fix layout", projectName: "Atlas",
    key: taskConversationKey({ projectKey: project.projectKey, taskId: "t" }),
    target: { kind: "task", deviceId: "machine", projectId: "p1" } };
  const { tasks: [task] } = placedRows({ agents: [], projects: [], workspaces: [], tasks: [row] },
    { devices: [{ id: "machine", name: "Workstation" }], environments: [], projects: [],
      taskLists: [{ project, tasks: [{ id: "t" }] }] });
  expect(task.qualified).toBe("#8 Fix layout · Atlas · Workstation");
});

it("opens the project itself when its destination row inherits the current task route", async () => {
  App.devices = [{ id: "machine", name: "Workstation" }];
  App.route = { name: "trackerTask", projectId: "p", deviceId: "machine", taskId: "task-8" };
  const row = { kind: "project", qualified: "Atlas · Workstation", target: {
    kind: "project", key: deviceKey("machine", "p"), projectId: "p", deviceId: "machine", route: App.route,
  } };
  const plan = await NAVIGATION_TOOL_PLANS.navigate({ name: "Atlas", kind: "project" }, {
    resolve: () => ({ row }), currentRow: async () => row,
  });
  expect(await plan.execute((effect) => effect())).toEqual({ status: "opened" });
  expect(go).toHaveBeenCalledWith({ name: "project", projectId: "p", deviceId: "machine" }, expect.objectContaining({
    authorize: expect.any(Function), beforeCommit: expect.any(Function),
  }));
});
