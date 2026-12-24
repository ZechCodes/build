// #470: which side is greyed when the open chat is not of the open page, and
// what the shade over it offers.
import { describe, expect, it } from "vitest";
import { agentChat, belongs, placeOf, routeChat, shadeModel, taskChat } from "../src/core/mismatchShadeModel.js";

const DEVICE = "dev";
const project = (id, name) => ({ id, project_id: id, deviceId: DEVICE, projectKey: `${DEVICE}/${id}`, name });
const workspace = (projectId, id, name) => ({ id, project_id: projectId, deviceId: DEVICE, projectKey: `${DEVICE}/${projectId}`, name, directories: [] });
const agent = (projectId, workspaceId, agentId, over = {}) => ({
  key: `chat:["${DEVICE}/${projectId}","${agentId}"]`, kind: "chat", agentId, deviceId: DEVICE, projectId, workspaceId,
  projectKey: `${DEVICE}/${projectId}`, name: agentId, pinned: false, done: false, lastMessageMs: 0,
  route: { name: workspaceId ? "workspace" : "project", deviceId: DEVICE, projectId, ...(workspaceId ? { workspaceId, tab: "changes" } : {}), agent: agentId },
  ...over,
});
const feed = {
  projects: [project("build", "Build"), project("site", "Site")],
  workspaces: [workspace("build", "pay", "Payment work"), workspace("build", "land", "Landing"), workspace("site", "docs", "Docs")],
};
const coordinator = agent("build", null, "coordinator", { pinned: true });
const planner = agent("build", null, "planner");
const builder = agent("build", "pay", "builder", { lastMessageMs: 5 });
const checker = agent("build", "pay", "checker", { lastMessageMs: 9 });
const retired = agent("build", "pay", "retired", { lastMessageMs: 99, done: true });
const writer = agent("build", "land", "writer");
const editor = agent("site", "docs", "editor");
const rows = [coordinator, planner, builder, checker, retired, writer, editor];

const pageOf = (projectId, workspaceId) => placeOf(
  { name: workspaceId ? "workspace" : "project", deviceId: DEVICE, projectId, ...(workspaceId ? { workspaceId } : {}) }, feed);
const BUILD = pageOf("build");
const SITE = pageOf("site");
const PAY = pageOf("build", "pay");
const LAND = pageOf("build", "land");
const task = (id, number, over = {}) => ({ id, number, title: `Task ${number}`, status: "todo", state: "open", updated_at: "2026-12-20T00:00:00Z", assignee: null, ...over });
const held = (agentId) => ({ assignee: { kind: "agent", agent_id: agentId } });
const taskRow = (projectId, taskId) => ({ kind: "task", key: `task:${taskId}`, taskId, deviceId: DEVICE, projectId, projectKey: `${DEVICE}/${projectId}` });
const openTask = (tasks, id, projectId = "build") => taskChat(taskRow(projectId, id), { tasks }, rows);
const kinds = (model) => model.choices.map((choice) => choice.kind);
const named = (model, kind) => model.choices.find((choice) => choice.kind === kind);

describe("the open page", () => {
  it("is a named project or workspace, and nothing else", () => {
    expect(BUILD).toMatchObject({ kind: "project", name: "Build" });
    expect(PAY).toMatchObject({ kind: "workspace", name: "Payment work", projectKey: "dev/build" });
    expect(placeOf({ name: "trackerTask", deviceId: DEVICE, projectId: "build", taskId: "t" }, feed)).toMatchObject({ kind: "project" });
    expect(placeOf({ name: "inbox" }, feed)).toBeNull();
    expect(placeOf({ name: "account" }, feed)).toBeNull();
  });
  it("is nothing until the cached records name it", () => {
    expect(placeOf({ name: "project", deviceId: DEVICE, projectId: "build" }, { projects: [], workspaces: [] })).toBeNull();
  });
});

describe("belonging", () => {
  it.each([
    ["a project agent", "its project", coordinator, BUILD, true],
    ["a project agent", "a workspace of its project", coordinator, PAY, true],
    ["a project agent", "another project", coordinator, SITE, false],
    ["a workspace agent", "its workspace", builder, PAY, true],
    ["a workspace agent", "its own project's pages", builder, BUILD, true],
    ["a workspace agent", "another workspace of the project", builder, LAND, false],
    ["a workspace agent", "another project", builder, SITE, false],
  ])("%s beside %s", (_who, _where, row, place, answer) => {
    expect(belongs(agentChat(row), place)).toBe(answer);
  });
  it("reads a chat with no cached row, such as a new agent's, from its route", () => {
    const chat = routeChat({ name: "workspace", deviceId: DEVICE, projectId: "build", workspaceId: "pay", newAgent: true });
    expect(belongs(chat, PAY)).toBe(true);
    expect(belongs(chat, LAND)).toBe(false);
    expect(chat.name).toBe("the open chat");
  });
  it("puts a task with its project, and with the workspace of the agent working on it", () => {
    const tasks = [task("a", 1, held("builder")), task("b", 2), task("c", 3, { assignee: { kind: "project_agent" } })];
    expect(belongs(openTask(tasks, "a"), BUILD)).toBe(true);
    expect(belongs(openTask(tasks, "a"), PAY)).toBe(true);
    expect(belongs(openTask(tasks, "a"), LAND)).toBe(false);
    expect(belongs(openTask(tasks, "a"), SITE)).toBe(false);
    expect(belongs(openTask(tasks, "b"), BUILD)).toBe(true);
    expect(belongs(openTask(tasks, "b"), PAY)).toBe(false);
    expect(belongs(openTask(tasks, "c"), PAY)).toBe(false);
  });
  it("greys nothing on a guess: an unread task list or an unknown assignee belongs", () => {
    expect(belongs(taskChat(taskRow("build", "a"), null, rows), PAY)).toBe(true);
    expect(belongs(openTask([task("a", 1, held("nobody"))], "a"), PAY)).toBe(true);
    expect(belongs(openTask([], "gone"), PAY)).toBe(true);
  });
});

describe("the shade", () => {
  const shade = (over) => shadeModel({ place: LAND, chat: agentChat(builder), side: "chat", feed, rows, record: { tasks: [] }, ...over });
  it("is not there when the sides match, or when one is missing", () => {
    expect(shade({ place: PAY })).toBeNull();
    expect(shade({ place: null })).toBeNull();
    expect(shade({ chat: null })).toBeNull();
  });
  it("covers the page while the reader is on the chat, and offers what the chat belongs to", () => {
    const record = { tasks: [task("a", 1, held("builder")), task("b", 2, { ...held("builder"), status: "in_progress" }),
      task("z", 3, { ...held("builder"), status: "in_progress", state: "closed" })] };
    const model = shade({ record });
    expect(model.covers).toBe("page");
    expect(model.note).toBe("Switch to Landing");
    expect(kinds(model)).toEqual(["Task", "Project", "Workspace"]);
    expect(named(model, "Task")).toMatchObject({ name: "#2 Task 2", route: { name: "trackerTask", deviceId: DEVICE, projectId: "build", taskId: "b" } });
    expect(named(model, "Project")).toMatchObject({ name: "Build", route: { name: "project", projectId: "build" } });
    expect(named(model, "Workspace")).toMatchObject({ name: "Payment work", route: { name: "workspace", workspaceId: "pay" } });
  });
  it("offers only what exists", () => {
    expect(kinds(shade())).toEqual(["Project", "Workspace"]);
    expect(kinds(shade({ place: SITE, chat: agentChat(coordinator) }))).toEqual(["Project"]);
  });
  it("keeps the chat's own address on its own page, so the URL still names it", () => {
    const own = (chat) => shade({ place: SITE, chat });
    expect(named(own(agentChat(builder)), "Workspace").route.agent).toBe("builder");
    expect(named(own(agentChat(builder)), "Project").route.agent).toBeUndefined();
    expect(named(own(agentChat(coordinator)), "Project").route.agent).toBe("coordinator");
    // A chat the panel keeps to itself stays out of the page's address.
    expect(named(own(agentChat(builder, { local: true })), "Workspace").route.agent).toBeUndefined();
  });
  it("offers an open task itself, its project and its agent's workspace", () => {
    const tasks = [task("a", 1, held("builder"))];
    const model = shade({ chat: openTask(tasks, "a"), record: { tasks } });
    expect(kinds(model)).toEqual(["Task", "Project", "Workspace"]);
    expect(named(model, "Task").route.taskId).toBe("a");
  });
  it("covers the chat while the reader is on the page, and offers chats that match", () => {
    const model = shade({ side: "page", place: PAY, chat: agentChat(writer) });
    expect(model.covers).toBe("chat");
    expect(model.note).toBe("Switch to writer");
    expect(kinds(model)).toEqual(["Project agent", "Workspace agent", "Another agent"]);
    expect(named(model, "Project agent").row).toBe(coordinator);
    // The one most recently heard from, never a finished one ahead of it.
    expect(named(model, "Workspace agent").row).toBe(checker);
  });
  it("offers a workspace agent only on a workspace, and a project agent only where one is known", () => {
    expect(kinds(shade({ side: "page", place: BUILD, chat: agentChat(editor) }))).toEqual(["Project agent", "Another agent"]);
    expect(kinds(shade({ side: "page", place: SITE, chat: agentChat(builder) }))).toEqual(["Another agent"]);
  });
  it("names an open task by its number and title", () => {
    const tasks = [task("a", 1, held("builder"))];
    expect(shade({ side: "page", chat: openTask(tasks, "a") }).note).toBe("Switch to #1 Task 1");
  });
});
