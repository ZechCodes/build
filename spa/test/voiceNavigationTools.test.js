// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { App, go } from "../src/app.js";
import { deviceKey } from "../src/core/deviceKey.js";
import * as context from "../src/core/voiceAgent/context.js";
import { NAVIGATION_TOOL_PLANS } from "../src/core/voiceAgent/navigationTools.js";

vi.mock("../src/app.js", async () => ({ ...await import("../src/appState.js"), go: vi.fn(() => true) }));

it("distinguishes duplicate task names in choices and the navigation preview", async () => {
  App.devices = [{ id: "machine", name: "Workstation" }];
  const makeRow = (number, project) => context.qualifyVoiceRow({
    kind: "task", number, name: "Fix layout", badge: { name: project },
    target: { kind: "task", deviceId: "machine" },
  });
  const choices = [makeRow(8, "Atlas"), makeRow(21, "Mercury")];
  const choose = vi.fn(async ({ choices }) => choices[1]);
  const plan = await NAVIGATION_TOOL_PLANS.navigate({ name: "Fix layout" }, {
    resolve: () => ({ choices }), choose,
  });
  expect(choose.mock.calls[0][0].choices.map(({ qualified }) => qualified)).toEqual([
    "#8 Fix layout · Atlas · Workstation", "#21 Fix layout · Mercury · Workstation",
  ]);
  expect(plan.target).toBe("#21 Fix layout · Mercury · Workstation");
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
