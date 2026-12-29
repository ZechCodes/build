// @vitest-environment jsdom
// What `get_context` says when the screen changed since the user began to speak,
// or changes while it is being read (#2118).
import { ask, dialog, openAgentChat, openTaskChat, press, taskBridge, voiceFeed, voiceOn, voiceSettings, waitingTask } from "./voiceTaskFixture.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/appState.js";
import { deviceKey } from "../src/core/deviceKey.js";
import { disposeLayout, initLayout } from "../src/core/layoutController.js";
import { ANSWER_BYTES, bytesAsRead } from "../src/core/voiceAgent/listAnswers.js";
import { shareVoiceSelection } from "../src/core/voiceAgent/selectionShare.js";
import { deviceId } from "./voiceBridgeFixture.js";

const PROJECT = { deviceId, projectId: "relay" };
const [ONE, TWO, THREE, FOUR, FIVE, SIX] = ["Retry uploads", "Name the ports", "Sort the logs", "Trim the cache", "Pack the kit", "Close the valve"]
  .map((title, index) => waitingTask(index + 1, title, []));
const TASKS = [ONE, TWO, THREE, FOUR, FIVE, SIX];
/** In another order than the app lists them. */
const AGENTS = { fixer: "agent-1", writer: "agent-2", tester: "agent-3" };

const project = (id, name) => ({ entity_id: `home-${id}`, key: `${deviceId}:${id}`, projectKey: deviceKey(deviceId, id), id, projectId: id, name, deviceId, kind: "project" });
const workspace = (id, name) => ({ id, name, project_id: "relay", projectKey: deviceKey(deviceId, "relay"), deviceId, entity_id: `chat-${id}`, status: "ready" });

const moment = () => new Promise((done) => { setTimeout(done, 5); });
/** The user goes to another page or chat, and the app hears of it. */
async function goTo(open) {
  open();
  window.dispatchEvent(new Event("hashchange"));
  await moment();
}
const page = (route) => () => { App.route = route; };
const inbox = page({ name: "inbox" });
const taskPage = ({ task }) => page({ name: "trackerTask", ...PROJECT, taskId: task.id });
const workspacePage = (workspaceId) => page({ name: "workspace", ...PROJECT, workspaceId, tab: "files" });
const projectPage = (projectId) => page({ name: "project", deviceId, projectId, tab: "tasks" });
const chatOf = (name) => () => openAgentChat(AGENTS[name]);
const taskChat = (task) => () => openTaskChat(task);

const names = (rows) => rows.map(({ name }) => name);

beforeEach(() => {
  document.body.innerHTML = '<main id="view"></main><aside id="side-panel"><section id="conversation-host"></section></aside><div id="console-region"></div>';
  disposeLayout();
  initLayout();
  App.viewingContext.clear?.();
  voiceFeed().projects = [project("relay", "Build Relay"), project("attic", "Attic"), project("cellar", "Cellar")];
  voiceFeed().projects[0].projectRoster = { agents: Object.entries(AGENTS).map(([name, id]) => ({ id, name })) };
  voiceFeed().workspaces = [workspace("w1", "tools-roof"), workspace("w2", "attic-stairs"), workspace("w3", "paint")];
});

/** What voice is told after the user spoke while they went from one to the next. */
async function spokenThrough(first, ...others) {
  await goTo(first);
  const call = await voiceOn(taskBridge(...TASKS));
  await moment();
  const heard = { spokenSince: performance.now() };
  await moment();
  for (const next of others) await goTo(next);
  return { call, heard, context: await call("get_context", {}, undefined, heard) };
}

describe("what was open while the user spoke", () => {
  it.each([
    ["tasks", [taskPage(THREE), taskPage(ONE), taskPage(TWO)], ["Sort the logs", "Retry uploads", "Name the ports"]],
    ["workspaces", ["w3", "w1", "w2"].map(workspacePage), ["paint", "tools-roof", "attic-stairs"]],
    ["projects", ["cellar", "attic", "relay"].map(projectPage), ["Cellar", "Attic", "Build Relay"]],
    ["agents", ["writer", "tester", "fixer"].map(chatOf), ["writer", "tester", "fixer"]],
  ])("lists the %s in the order they were open", async (kind, pages, order) => {
    const { context } = await spokenThrough(...pages);
    expect(names(context[`${kind}_open_while_user_spoke`])).toEqual(order);
    expect(context.note).toMatch(/changed after the user began speaking/u);
    expect(context).not.toHaveProperty("nothing_open_when_user_began");
    expect(context).not.toHaveProperty("nothing_open_now");
  });

  it.each([
    ["tasks", taskPage(ONE), taskPage(TWO), ["Retry uploads", "Name the ports", "Retry uploads"]],
    ["workspaces", workspacePage("w1"), workspacePage("w2"), ["tools-roof", "attic-stairs", "tools-roof"]],
    ["projects", projectPage("attic"), projectPage("relay"), ["Attic", "Build Relay", "Attic"]],
    ["agents", chatOf("fixer"), chatOf("writer"), ["fixer", "writer", "fixer"]],
  ])("ends the %s with what is open now when the user went back", async (kind, one, other, order) => {
    const { context } = await spokenThrough(one, other, inbox, other, one);
    expect(names(context[`${kind}_open_while_user_spoke`])).toEqual(order);
  });

  it("still names the task and workspace that are open now", async () => {
    const task = await spokenThrough(taskPage(ONE), taskPage(TWO));
    expect(task.context.task).toMatchObject({ name: "Name the ports" });
    expect(task.context.note).toBe("The open task changed after the user began speaking.");
  });

  it("takes a task's page and its chat for the same task", async () => {
    const same = await spokenThrough(taskChat(ONE), taskPage(ONE));
    expect(same.context).not.toHaveProperty("tasks_open_while_user_spoke");
  });

  it("lists the tasks whose chats were open", async () => {
    const { context } = await spokenThrough(taskChat(TWO), taskChat(ONE));
    expect(names(context.tasks_open_while_user_spoke)).toEqual(["Name the ports", "Retry uploads"]);
    expect(context.task).toMatchObject({ name: "Retry uploads" });
  });

  it("says when nothing was open before, and when nothing is now", async () => {
    const opened = await spokenThrough(inbox, taskPage(ONE));
    expect(opened.context).toMatchObject({ nothing_open_when_user_began: ["project", "task"], task: { name: "Retry uploads" } });
    expect(names(opened.context.tasks_open_while_user_spoke)).toEqual(["Retry uploads"]);
    expect(opened.context).not.toHaveProperty("nothing_open_now");
  });

  it("says when what was open is closed", async () => {
    const { context } = await spokenThrough(workspacePage("w1"), inbox);
    expect(context).toMatchObject({ nothing_open_now: ["project", "workspace"], workspace: null });
    expect(names(context.workspaces_open_while_user_spoke)).toEqual(["tools-roof"]);
    expect(context).not.toHaveProperty("nothing_open_when_user_began");
  });

  it("doesn't say that nothing was open where voice may not see what was", async () => {
    App.devices = [...App.devices, { id: "laptop", name: "Laptop" }];
    const { context } = await spokenThrough(page({ name: "trackerTask", deviceId: "laptop", projectId: "p", taskId: "t" }), taskPage(ONE));
    expect(names(context.tasks_open_while_user_spoke)).toEqual(["Retry uploads"]);
    expect(context).not.toHaveProperty("nothing_open_when_user_began");
    expect(JSON.stringify(context)).not.toContain("laptop");
  });

  it("says nothing of a change where there was none, or before the user spoke", async () => {
    await goTo(taskPage(TWO));
    const { context } = await spokenThrough(taskPage(ONE), taskPage(ONE));
    expect(Object.keys(context).filter((field) => /while_user_spoke|nothing_open|note/u.test(field))).toEqual([]);
  });

  it("keeps the first and the latest three of many", async () => {
    const { context } = await spokenThrough(...TASKS.map(taskPage));
    expect(names(context.tasks_open_while_user_spoke)).toEqual(["Retry uploads", "Trim the cache", "Pack the kit", "Close the valve"]);
  });

  it("shortens the lists rather than give no answer in a small room", async () => {
    const { call, heard, context } = await spokenThrough(...TASKS.map(taskPage));
    const room = bytesAsRead(context) - 100;
    const shorter = await call("get_context", {}, { fit: async (packed) => packed(room) }, heard);
    expect(shorter.status).toBe("looked_up");
    expect(names(shorter.tasks_open_while_user_spoke)).toEqual(["Retry uploads", "Close the valve"]);
    expect(bytesAsRead(shorter)).toBeLessThanOrEqual(room);
  });

  it("asks nothing more about this task and this workspace than before", async () => {
    const task = await spokenThrough(taskPage(ONE), taskPage(TWO));
    expect(await task.call("status", { name: "this task" }, undefined, task.heard)).toMatchObject({ rows: [{ name: "Name the ports" }] });
    await goTo(workspacePage("w1"));
    await goTo(workspacePage("w2"));
    expect(await task.call("status", { name: "this workspace" }, undefined, task.heard)).toMatchObject({ rows: [{ name: "attic-stairs" }] });
  });
});

describe("a page that changes while voice reads the screen", () => {
  const allow = (permissions) => { voiceSettings().permissions = { ...voiceSettings().permissions, ...permissions }; };
  /** An answer that gets its room only after `change`. */
  const waitsFor = (change) => ({ fit: async (packed) => { const answer = packed(ANSWER_BYTES); await change(); return answer; } });
  const once = (change) => { let left = 1; return async () => { if (left--) await change(); }; };

  async function onTask(task) {
    await goTo(taskPage(task));
    const call = await voiceOn(taskBridge(...TASKS));
    await moment();
    return { call, heard: { spokenSince: performance.now() } };
  }
  const expectBoth = (context) => {
    expect(context).toMatchObject({ status: "looked_up", task: { name: "Name the ports" }, workspace_area: { name: "Name the ports" } });
    expect(names(context.tasks_open_while_user_spoke)).toEqual(["Retry uploads", "Name the ports"]);
  };

  it("answers with what is open now, and what was open before", async () => {
    const { call, heard } = await onTask(ONE);
    const answer = call("get_context", {}, undefined, heard);
    await goTo(taskPage(TWO));
    expectBoth(await answer);
  });

  it("does so when the answer had to wait for its room", async () => {
    const { call, heard } = await onTask(ONE);
    expectBoth(await call("get_context", {}, waitsFor(once(() => goTo(taskPage(TWO)))), heard));
  });

  it("does so while it asks the user whether voice may look", async () => {
    allow({ lookup: "ask" });
    const { call, heard } = await onTask(ONE);
    const answer = call("get_context", {}, undefined, heard);
    await dialog(".voice-action-preview");
    await goTo(taskPage(TWO));
    await press("[data-voice-choice='0']");
    expectBoth(await answer);
  });

  it("answers in the end when the screen never holds still", async () => {
    const { call, heard } = await onTask(ONE);
    let looks = 0;
    const answer = await call("get_context", {}, waitsFor(() => { looks += 1; return goTo(taskPage(TASKS[looks % 2])); }), heard);
    expect(answer).toMatchObject({ status: "looked_up" });
    expect(looks).toBeLessThanOrEqual(3);
  });

  it("gives the questions on the page the user went to", async () => {
    const asking = waitingTask(7, "Choose a queue", [ask("tc-1", "Which queue comes first?")]);
    await goTo(taskPage(ONE));
    const server = taskBridge(ONE, asking);
    const call = await voiceOn(server);
    const { questions_on_screen: [question] } = await call("get_context", {}, waitsFor(once(() => goTo(() => {
      taskPage(asking)();
      const drawn = document.createElement("p");
      drawn.dataset.drawsAlert = server.raisedWith("tc-1").id;
      document.querySelector("#view").append(drawn);
      vi.spyOn(drawn, "getBoundingClientRect").mockReturnValue({ top: 0, bottom: 40, left: 0, right: 300, width: 300, height: 40 });
    }))));
    expect(question).toMatchObject({ request: "Which queue comes first?" });
  });

  it("tells nothing once the user has stopped lookups", async () => {
    const { call, heard } = await onTask(ONE);
    const answer = await call("get_context", {}, waitsFor(once(async () => {
      Object.assign(voiceSettings(), { revision: 2, permissions: { ...voiceSettings().permissions, lookup: "never" } });
      await goTo(taskPage(TWO));
    })), heard);
    expect(answer).toEqual({ error: "denied" });
  });

  it.each([
    ["status", { name: "this task" }],
    ["change_task_status", { tasks: ["#1"], status: "done" }],
    ["navigate", { target: "Attic" }],
  ])("still refuses %s when the page changed under it", async (name, args) => {
    allow({ status: "always" });
    const { call, heard } = await onTask(ONE);
    const answer = call(name, args, undefined, heard);
    await goTo(taskPage(TWO));
    expect(await answer).toEqual({ error: "denied" });
  });
});

describe("a selection the user shared", () => {
  const filePage = (path) => page({ name: "project", ...PROJECT, tab: "files", file: path });
  const waitsForPage = (next) => ({ fit: async (packed) => { await goTo(next); return packed(ANSWER_BYTES); } });
  const select = (text) => App.viewingContext.setSelection([{ kind: "selection", path: "notes.md", text, line_start: 3, line_end: 4 }]);

  it("is told on the page it was shared from, and no other", async () => {
    App.viewingContext.setEnabled?.(true);
    await goTo(inbox);
    const call = await voiceOn(taskBridge(...TASKS));
    await goTo(filePage("notes.md"));
    select("the tide table");
    await shareVoiceSelection();
    expect((await call("get_context")).selection).toMatchObject({ text: "the tide table" });
    const answer = await call("get_context", {}, waitsForPage(filePage("other.md")));
    expect(JSON.stringify(answer)).not.toContain("the tide table");
  });
});
