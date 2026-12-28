// #550: which picked agents only change the chat, and which bring their page.
import { beforeEach, describe, expect, it, vi } from "vitest";

const { app, go, host } = vi.hoisted(() => ({
  app: { route: {} }, go: vi.fn(),
  host: { openConversation: vi.fn(() => true), openConversationPage: vi.fn(), focusConversation: vi.fn() },
}));
vi.mock("../src/app.js", () => ({ App: app, go }));
vi.mock("../src/core/conversationHost.js", () => host);

const { pickAgent } = await import("../src/core/agentPick.js");
const { routeFromHash } = await import("../src/core/router.js");

const BUILD = "#/device/dev/project/build";
const PAY = `${BUILD}/workspace/pay`;
const agent = (workspaceId, over = {}) => ({
  deviceId: "dev", projectId: "build", projectKey: "dev/build", workspaceId,
  route: { name: workspaceId ? "workspace" : "project", deviceId: "dev", projectId: "build", agent: "picked" }, ...over,
});
const projectAgent = agent(null, { pinned: true });
const projectWorker = agent(null);
const workspaceAgent = agent("pay");

const pickFrom = (hash, row) => {
  app.route = routeFromHash(hash);
  pickAgent(row);
};
beforeEach(() => {
  vi.clearAllMocks();
  host.openConversation.mockReturnValue(true);
});

const TASK_PAGES = [["the task dashboard", BUILD], ["a legacy link", `${BUILD}?view=board`], ["a task", `${BUILD}/tasks/t-1`]];
const OTHER_PROJECT_PAGES = [["files", `${BUILD}/files`], ["changes", `${BUILD}/changes`],
  ["settings", `${BUILD}/settings`], ["a settings section", `${BUILD}/settings/workspaces`], ["a page of its own", `${BUILD}/page/notes`]];
const WORKSPACE_PAGES = [["changes", `${PAY}/changes`], ["files", `${PAY}/files`], ["tasks", `${PAY}/tasks`],
  ["one directory", `${PAY}/directory/api/files`]];

describe("only the chat changes", () => {
  const KEEPS = [
    ...[["the project agent", projectAgent], ["a project worker", projectWorker]].flatMap(([who, row]) =>
      [...TASK_PAGES, ...OTHER_PROJECT_PAGES, ...WORKSPACE_PAGES].map(([page, hash]) => [who, page, hash, row])),
    ...[...WORKSPACE_PAGES, ...TASK_PAGES].map(([page, hash]) => ["a workspace agent", page, hash, workspaceAgent]),
  ];
  it.each(KEEPS)("for %s from %s (%s)", (_who, _page, hash, row) => {
    pickFrom(hash, row);
    expect(host.openConversation).toHaveBeenCalledExactlyOnceWith(row);
    expect(host.focusConversation).toHaveBeenCalledOnce();
    expect(host.openConversationPage).not.toHaveBeenCalled();
  });
  it("and leaves focus alone when the chat could not stand here", () => {
    host.openConversation.mockReturnValue(false);
    pickFrom(BUILD, projectAgent);
    expect(host.focusConversation).not.toHaveBeenCalled();
    expect(host.openConversationPage).not.toHaveBeenCalled();
  });
});

describe("the page moves to the agent's own", () => {
  const MOVES = [
    ...OTHER_PROJECT_PAGES.map(([page, hash]) => ["a workspace agent", `its project's ${page}`, hash, workspaceAgent]),
    ["a workspace agent", "another workspace", `${BUILD}/workspace/land/tasks`, workspaceAgent],
    ...[["the project agent", projectAgent], ["a workspace agent", workspaceAgent]].flatMap(([who, row]) => [
      [who, "another project", "#/device/dev/project/site", row],
      [who, "another project's task", "#/device/dev/project/site/tasks/t-9", row],
      [who, "the same ids on another device", "#/device/other/project/build", row],
      [who, "the same workspace id on another device", "#/device/other/project/build/workspace/pay/changes", row],
      [who, "the inbox", "#/inbox", row],
      [who, "account settings", "#/account/settings", row],
      [who, "a branch", `${BUILD}/branch/main`, row],
    ]),
  ];
  it.each(MOVES)("for %s from %s (%s)", (_who, _page, hash, row) => {
    pickFrom(hash, row);
    expect(host.openConversationPage).toHaveBeenCalledExactlyOnceWith(row.route, go);
    expect(host.openConversation).not.toHaveBeenCalled();
  });
});
