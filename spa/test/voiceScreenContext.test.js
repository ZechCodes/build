// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://127.0.0.1:9443/app/"}
// What `get_context` says of the screen (#2023): the open chat, the page in the
// workspace area, and the questions the user can see there.
import { ask, dialog, olderTaskBridge, openAgentChat, openTaskChat, press, taskBridge, voiceFeed, voiceOn, voiceSettings, waitingTask } from "./voiceTaskFixture.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/appState.js";
import { writeAlerts } from "../src/core/alertCache.js";
import { openAlertsOn } from "../src/core/alertStore.js";
import { createAlertPanelSlot } from "../src/core/alertPanel.js";
import { threadCacheAddress } from "../src/core/conversationCache.js";
import { disposeLayout, initLayout, revealFace, setConversationShown, setPanelOpen } from "../src/core/layoutController.js";
import { writeCached } from "../src/core/localCache.js";
import { libraryAddress } from "../src/core/projectPages/records.js";
import { createNeedsYouRows, needsYouAlerts } from "../src/core/needsYouAlerts.js";
import { threadHtml } from "../src/core/thread.js";
import { dismissAllNotices } from "../src/core/notify.js";
import { ANSWER_BYTES, bytesAsRead } from "../src/core/voiceAgent/listAnswers.js";
import { deviceId } from "./voiceBridgeFixture.js";

const PROJECT = { deviceId, projectId: "relay" };
const DESKTOP = 1400;
const TABLET = 700;
const PHONE = 400;
const FIXER = { id: expect.stringMatching(/^agent-/), name: "Upload fixer" };
const RELAY = { of: "project", id: expect.stringMatching(/^project-/), name: "Build Relay" };
const RETRY = { of: "task", id: expect.stringMatching(/^task-/), name: "Retry uploads" };
const CHAT = { deviceId, entityId: "run-7", agentId: "agent-1", conversationId: "conversation-7", threadId: "thread-7" };

/** A task whose questions were asked a minute apart, the last one newest. */
const at = (minute) => `2026-12-24T08:${String(minute).padStart(2, "0")}:00Z`;
const retry = (...bodies) => waitingTask(42, "Retry uploads",
  bodies.map((body, index) => ask(`tc-${index + 1}`, body, { created_at: at(index) })));
const questions = (count) => Array.from({ length: count }, (_, index) => `Question ${index + 1}?`);
const pageOf = ({ task }, over) => ({ name: "trackerTask", ...PROJECT, taskId: task.id, ...over });
const requestsOf = ({ questions_on_screen: shown }) => shown.map(({ request }) => request);

/** A question an agent asked in its own chat, which is no task's. */
const inChat = (id, over = {}) => ({ title: "Upload fixer", text: "May I drop the old index?", created_at: at(30),
  source: { kind: "agent", entity_id: CHAT.entityId, agent_id: "agent-1", message_id: id },
  place: { project_id: "relay", agent_id: "agent-1" }, raised_by: { kind: "agent", agent_id: "agent-1" }, ...over });

function screen(width) {
  window.innerWidth = width;
  document.body.innerHTML = `<main id="view"></main><aside id="side-panel"><nav id="inbox-rail"></nav><section id="conversation-host"></section></aside>
    <div id="console-region"></div>`;
  disposeLayout();
  initLayout();
}

/** The chat panel on the chat that was opened, as a press on it leaves it. */
function showChat() {
  setConversationShown(true);
  revealFace("detail");
}

const terminal = (size) => { document.querySelector("#console-region").dataset.size = size; };

const PAGE = "#view";
const PANEL = "#conversation-host";
const placed = (pane, tag) => {
  const element = document.createElement(tag);
  document.querySelector(pane).append(element);
  return element;
};

const fold = (panel) => panel.querySelector("[data-alert-fold]").click();
/** The alert panel of a chat or page in `pane`, unfolded. */
const slots = [];
async function alertPanel(pane, place) {
  const host = placed(pane, "div");
  host.hidden = true;
  const slot = createAlertPanelSlot({ deviceId, nameOf: () => "Upload fixer" });
  slots.push(slot);
  slot.show(host, place);
  await vi.waitFor(() => expect(host.hidden).toBe(false));
  // The panel keeps a place as folded as the user left it, here in an earlier test.
  if (host.querySelector('[data-alert-fold][aria-expanded="false"]')) fold(host);
  return host;
}
const onTask = ({ task }) => ({ kind: "task", taskId: task.id });
const onAgent = { kind: "agent", agentId: "agent-1" };
const nextCard = (panel) => panel.querySelector('[data-alert-step="1"]').click();

/** The rows of Needs you on the project's Tasks page. */
function needsYou() {
  App.route = { name: "project", ...PROJECT, tab: "tasks" };
  const list = placed(PAGE, "ul");
  createNeedsYouRows({ deviceId, nameOf: () => "Upload fixer" }).paint(list, needsYouAlerts(deviceId, { projectId: "relay" }));
  return list;
}

beforeEach(() => {
  voiceFeed().projects = voiceFeed().projects.map((project) => ({ ...project, entity_id: CHAT.entityId,
    projectRoster: { agents: [{ id: "agent-1", name: "Upload fixer", conversation_id: CHAT.conversationId, thread_id: CHAT.threadId },
      { id: "agent-8", name: "Docs writer" }] } }));
  screen(DESKTOP);
});
/** jsdom lays nothing out, so everything stands in the window unless a test says otherwise. */
const boxOf = (top, height = 40) => ({ top, bottom: top + height, left: 0, right: 300, width: 300, height });
beforeEach(() => { vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(boxOf(0)); });
afterEach(() => {
  slots.splice(0).forEach((slot) => slot.dispose());
  vi.restoreAllMocks();
  setConversationShown(false);
  disposeLayout();
});

describe("the chat panel", () => {
  it("says that no chat is open", async () => {
    const call = await voiceOn(taskBridge());
    expect(await call("get_context")).toMatchObject({ status: "looked_up", chat_panel: null, in_front: "workspace" });
  });

  it("names the agent whose chat is open", async () => {
    openAgentChat("agent-1");
    showChat();
    const call = await voiceOn(taskBridge());
    const { chat_panel: chat, agent, in_front: front } = await call("get_context");
    expect(chat).toEqual({ shows: "agent_chat", ...FIXER });
    expect(chat.id).toBe(agent.id);
    expect(front).toBe("both");
  });

  it("names the task whose chat is open", async () => {
    const task = retry();
    openTaskChat(task);
    showChat();
    const call = await voiceOn(taskBridge(task));
    const { chat_panel: chat } = await call("get_context");
    expect(chat).toEqual({ shows: "task_chat", id: RETRY.id, number: 42, name: "Retry uploads" });
  });

  it("says which project's thread is open", async () => {
    voiceFeed().projects = voiceFeed().projects.map((project) => ({ ...project,
      projectRoster: { agents: [{ id: "agent-9", name: "Project agent", kind: "project" }], project_agent: "agent-9", project_agent_id: "agent-9" } }));
    openAgentChat("agent-9");
    showChat();
    const call = await voiceOn(taskBridge());
    const { chat_panel: chat } = await call("get_context");
    expect(chat).toMatchObject({ shows: "project_thread", project: "Build Relay" });
  });

  it("names nothing of a chat on a device voice may not see", async () => {
    openAgentChat("agent-1", "laptop");
    showChat();
    const call = await voiceOn(taskBridge());
    App.devices = [...App.devices, { id: "laptop", name: "Laptop" }];
    expect((await call("get_context")).chat_panel).toEqual({ hidden: true });
  });
});

describe("the workspace area", () => {
  const seen = async (route, server = taskBridge()) => {
    App.route = route;
    const call = await voiceOn(server);
    return (await call("get_context")).workspace_area;
  };

  it.each([
    ["nothing", { name: "inbox" }, null],
    ["the tasks", { name: "project", ...PROJECT, tab: "tasks" }, { page: "Tasks", ...RELAY, view: "dashboard" }],
    ["a retired board link", { name: "project", ...PROJECT, tab: "tasks", view: "board" }, { page: "Tasks", ...RELAY, view: "dashboard" }],
    ["a file", { name: "project", ...PROJECT, tab: "files", file: "src/upload/retry.js", line: 40 },
      { page: "Files", ...RELAY, file: "src/upload/retry.js", line: 40 }],
    ["a commit", { name: "project", ...PROJECT, tab: "changes", commit: "4be1c02" }, { page: "Changes", ...RELAY, commit: "4be1c02" }],
    ["project settings", { name: "project", ...PROJECT, tab: "settings", section: "secrets" }, { page: "Project settings", ...RELAY, section: "Secrets" }],
    ["a branch", { name: "branch", ...PROJECT, branch: "fix/retry", tab: "files", file: "a.js" }, { page: "Files", of: "branch", name: "fix/retry", file: "a.js" }],
    ["app settings", { name: "account", page: "settings", section: "voice-agent" }, { page: "Settings", section: "Voice agent" }],
    ["device settings", { name: "device", id: deviceId, section: "models" }, { page: "Settings", of: "device", id: expect.stringMatching(/^device-/), name: expect.any(String), section: "Models & roles" }],
    ["a project in device settings", { name: "device", id: deviceId, section: "projects", project: "relay" }, { page: "Project settings", ...RELAY, section: "General" }],
  ])("says that it shows %s", async (_, route, area) => {
    expect(await seen(route)).toEqual(area);
  });

  it.each([
    ["a project", {}], ["a workspace", { name: "workspace", workspaceId: "w-1", tab: "tasks" }],
  ])("says which task's page is open in %s", async (_, over) => {
    const task = retry();
    expect(await seen(pageOf(task, over), taskBridge(task))).toEqual({ page: "Task", ...RETRY, number: 42 });
  });

  it("says which revision, file and commit of a review are open", async () => {
    const task = retry();
    const review = { revision: 2, mode: "commit", commit: "4be1c02", directoryId: "d-1", path: "src/retry.js", line: 7 };
    expect(await seen(pageOf(task, { review }), taskBridge(task)))
      .toEqual({ page: "Review", ...RETRY, number: 42, view: "changes", revision: 2, commit: "4be1c02", file: "src/retry.js", line: 7 });
  });

  it("names a page an agent made by its title", async () => {
    await writeCached(libraryAddress(PROJECT), { pages: [{ id: "page-1", title: "Release plan" }], assets: [] });
    expect(await seen({ name: "project", ...PROJECT, tab: "page", pageId: "page-1" })).toEqual({ page: "Release plan", ...RELAY });
  });

  it("says that a terminal is open below, or over the page", async () => {
    App.route = { name: "project", ...PROJECT, tab: "files", file: "a.js" };
    const call = await voiceOn(taskBridge());
    terminal("collapsed");
    expect((await call("get_context")).workspace_area).toEqual({ page: "Files", ...RELAY, file: "a.js" });
    terminal("half");
    expect((await call("get_context")).workspace_area).toEqual({ page: "Files", ...RELAY, file: "a.js", terminal_open: true });
    terminal("full");
    expect((await call("get_context")).workspace_area).toEqual({ page: "Terminal", ...RELAY, covered_page: "Files" });
  });

  it("names nothing of a page on a device voice may not see", async () => {
    const call = await voiceOn(taskBridge());
    App.devices = [...App.devices, { id: "laptop", name: "Laptop" }];
    App.route = { name: "project", deviceId: "laptop", projectId: "secret", tab: "files", file: "plan.md" };
    expect((await call("get_context")).workspace_area).toEqual({ hidden: true });
  });
});

describe("which of the two is in front", () => {
  const files = { name: "project", ...PROJECT, tab: "files" };
  const looks = async (width, arrange) => {
    openAgentChat("agent-1");
    App.route = files;
    screen(width);
    arrange();
    const { in_front: front, chat_panel: chat, workspace_area: area } = await (await voiceOn(taskBridge()))("get_context");
    return [front, Boolean(chat.open_behind), Boolean(area.open_behind)];
  };

  it.each([
    ["both on a desktop", DESKTOP, showChat, ["both", false, false]],
    ["the chat over the page on a phone", PHONE, showChat, ["chat", false, true]],
    ["the page over the chat on a phone", PHONE, () => { showChat(); setPanelOpen(false); }, ["workspace", true, false]],
    ["the list of chats over both on a phone", PHONE, () => { showChat(); revealFace("list"); }, ["inbox", true, true]],
    ["the chat where too little is left of the page", TABLET, showChat, ["chat", false, true]],
    ["the page beside the list of chats", DESKTOP, () => { showChat(); revealFace("list"); }, ["workspace", true, false]],
  ])("is %s", async (_, width, arrange, expected) => {
    expect(await looks(width, arrange)).toEqual(expected);
  });
});

describe("the questions on screen", () => {
  it("lists none when none can be seen, and says nothing of those waiting elsewhere", async () => {
    const call = await voiceOn(taskBridge(retry("Three tries or five?")));
    const context = await call("get_context");
    expect(context.questions_on_screen).toEqual([]);
    expect(context).not.toHaveProperty("more_questions_on_screen");
    expect(context.requests_waiting_on_user).toBe(1);
  });

  it("lists none that the open task's page doesn't draw", async () => {
    const task = retry(...questions(7));
    App.route = pageOf(task);
    const call = await voiceOn(taskBridge(task));
    const context = await call("get_context");
    expect(context.questions_on_screen).toEqual([]);
    expect(context).not.toHaveProperty("more_questions_on_screen");
    expect(context.requests_waiting_on_user).toBe(7);
  });

  it("gives the question on the open task's page, with its options, and takes an answer to it", async () => {
    const task = retry("How often should a failed upload be retried?");
    const server = taskBridge(task);
    server.add({ ...server.raisedWith("tc-1"), options: [{ id: "a", label: "Three times" }, { id: "b", label: "Five times" }], selection: "single" });
    App.route = pageOf(task);
    const call = await voiceOn(server);
    await alertPanel(PAGE, onTask(task));
    const { questions_on_screen: [question] } = await call.thenUserSpeaks("get_context");
    expect(question).toEqual({ id: expect.stringMatching(/^request-/), asked_by: "Upload fixer", about: "#42 Retry uploads",
      request: "How often should a failed upload be retried?", options: ["Three times", "Five times"], choose: "one", shown_in: ["workspace_area"] });
    expect(server.reads).toEqual([]);
    expect(server.answers).toEqual([]);

    expect(await call("answer_request", { request: question.id, text: "Three times" })).toEqual({ status: "answered" });
    expect(server.answers).toHaveLength(1);
  });

  it("gives only the card the alert panel shows, and none once it is folded", async () => {
    const task = retry("Three tries or five?", "Which queue comes first?");
    App.route = pageOf(task);
    const server = taskBridge(task);
    const call = await voiceOn(server);
    const panel = await alertPanel(PAGE, onTask(task));
    const first = await call("get_context");
    expect(requestsOf(first)).toEqual(["Which queue comes first?"]);
    expect(first).not.toHaveProperty("more_questions_on_screen");
    expect(first.requests_waiting_on_user).toBe(2);

    nextCard(panel);
    expect(requestsOf(await call("get_context"))).toEqual(["Three tries or five?"]);
    fold(panel);
    const folded = await call("get_context");
    expect(folded.questions_on_screen).toEqual([]);
    expect(folded).not.toHaveProperty("more_questions_on_screen");
    fold(panel);
    expect(requestsOf(await call("get_context"))).toEqual(["Three tries or five?"]);
  });

  it("doesn't take the other cards of the panel as heard", async () => {
    const task = retry("Three tries or five?", "Which queue comes first?");
    App.route = pageOf(task);
    const server = taskBridge(task);
    const call = await voiceOn(server);
    const panel = await alertPanel(PAGE, onTask(task));
    const { questions_on_screen: [{ id: heard }] } = await call.thenUserSpeaks("get_context");
    nextCard(panel);
    const { questions_on_screen: [{ id: unheard }] } = await call("get_context");
    expect(unheard).not.toBe(heard);
    expect(await call("answer_request", { request: unheard, text: "Three" })).toMatchObject({ error: "request_not_heard" });
    expect(server.answers).toEqual([]);
  });

  it("doesn't take a question as heard that came after the user spoke", async () => {
    const task = retry("Three tries or five?");
    App.route = pageOf(task);
    const server = taskBridge(task);
    const call = await voiceOn(server);
    await alertPanel(PAGE, onTask(task));
    call.userSpeaks();
    const { questions_on_screen: [{ id }] } = await call("get_context");
    expect(await call("answer_request", { request: id, text: "Three" })).toMatchObject({ error: "request_not_heard" });
    expect(server.answers).toEqual([]);
  });

  it("gives an agent's question in its open chat, with the message behind it", async () => {
    await writeCached(threadCacheAddress(CHAT), { thread_id: CHAT.threadId, deliveredSequence: 1, items: [{ type: "message",
      data: { id: "message-7", role: "assistant", sequence: 1, body: "May I drop the old index?\n\nNothing has used it for a month." } }] });
    const server = taskBridge();
    server.add(inChat("message-7"));
    openAgentChat("agent-1");
    showChat();
    const call = await voiceOn(server);
    await alertPanel(PANEL, onAgent);
    const { questions_on_screen: shown } = await call("get_context");
    expect(shown).toEqual([{ id: expect.stringMatching(/^request-/), asked_by: "Upload fixer",
      request: "May I drop the old index?\n\nNothing has used it for a month.", shown_in: ["chat_panel"] }]);
  });

  it("gives a question whose message is on screen, and not once that is scrolled away", async () => {
    const server = taskBridge();
    server.add(inChat("message-7", { detached: { body: "May I drop the old index?" } }));
    openAgentChat("agent-1");
    showChat();
    const call = await voiceOn(server);
    const thread = placed(PANEL, "div");
    thread.innerHTML = threadHtml({ id: "thread-7", items: [{ type: "message", data: { id: "message-7", sequence: 1, role: "agent",
      body: "May I drop the old index?", created_at: at(30), alert: server.raisedWith("message-7") } }] }, { place: { deviceId } });
    expect(requestsOf(await call("get_context"))).toEqual(["May I drop the old index?"]);
    thread.querySelector(".thread-body").getBoundingClientRect = () => boxOf(-90);
    expect(requestsOf(await call("get_context"))).toEqual([]);
  });

  it("lists a question once that shows in the chat and on the page", async () => {
    const task = retry("Three tries or five?");
    openTaskChat(task);
    showChat();
    App.route = pageOf(task);
    const call = await voiceOn(taskBridge(task));
    await alertPanel(PANEL, onTask(task));
    await alertPanel(PAGE, onTask(task));
    const { questions_on_screen: shown } = await call("get_context");
    expect(shown.map(({ shown_in: where }) => where)).toEqual([["chat_panel", "workspace_area"]]);
  });

  it("leaves out the questions of a chat or page behind the other", async () => {
    const task = retry("Three tries or five?");
    const server = taskBridge(task);
    server.add(inChat("message-7", { detached: { body: "May I drop the old index?" } }));
    openAgentChat("agent-1");
    App.route = pageOf(task);
    screen(PHONE);
    showChat();
    const call = await voiceOn(server);
    await alertPanel(PAGE, onTask(task));
    placed(PANEL, "p").dataset.drawsAlert = server.raisedWith("message-7").id;
    expect(requestsOf(await call("get_context"))).toEqual(["May I drop the old index?"]);
    setPanelOpen(false);
    expect(requestsOf(await call("get_context"))).toEqual(["Three tries or five?"]);
    terminal("full");
    expect(requestsOf(await call("get_context"))).toEqual([]);
  });

  it("gives those under Needs you, while that list is drawn", async () => {
    const call = await voiceOn(taskBridge(retry("Three tries or five?")));
    App.route = { name: "project", ...PROJECT, tab: "tasks" };
    expect(requestsOf(await call("get_context"))).toEqual([]);
    const list = needsYou();
    expect(requestsOf(await call("get_context"))).toEqual(["Three tries or five?"]);
    list.remove();
    expect(requestsOf(await call("get_context"))).toEqual([]);
  });

  it("gives the newest five of seven and counts the others", async () => {
    const call = await voiceOn(taskBridge(retry(...questions(7))));
    needsYou();
    const context = await call("get_context");
    expect(requestsOf(context)).toEqual(["Question 7?", "Question 6?", "Question 5?", "Question 4?", "Question 3?"]);
    expect(context.more_questions_on_screen).toBe(2);
  });

  it("looks at the page as often for sixty waiting questions as for one", async () => {
    const looks = async (count) => {
      const call = await voiceOn(taskBridge(retry(...questions(count))));
      const list = needsYou();
      const asked = vi.spyOn(Element.prototype, "querySelectorAll");
      const context = await call("get_context");
      const times = asked.mock.calls.filter(([selector]) => selector === "[data-draws-alert]").length;
      asked.mockRestore();
      list.remove();
      return { times, shown: context.questions_on_screen.length + (context.more_questions_on_screen ?? 0) };
    };
    const one = await looks(1);
    expect(one).toEqual({ times: expect.any(Number), shown: 1 });
    expect(one.times).toBeGreaterThan(0);
    expect(await looks(60)).toEqual({ times: one.times, shown: 60 });
  });

  it("cuts a long question, says so, keeps its options, and takes no answer to it", async () => {
    const task = retry(`May I delete it? ${"The old index is large. ".repeat(400)}`);
    const server = taskBridge(task);
    const options = ["Yes, delete it", "No, keep it"];
    server.add({ ...server.raisedWith("tc-1"), selection: "multi", options: options.map((label, index) => ({ id: `o-${index}`, label })) });
    App.route = pageOf(task);
    const call = await voiceOn(server);
    await alertPanel(PAGE, onTask(task));
    const { questions_on_screen: [question] } = await call.thenUserSpeaks("get_context");
    expect(question).toMatchObject({ request_cut: true, options, choose: "any" });
    expect(question.request).toMatch(/^May I delete it\?/);
    expect(await call("answer_request", { request: question.id, text: "Yes, delete it" })).toMatchObject({ error: expect.any(String) });
    expect(server.answers).toEqual([]);
  });

  it("holds a short question with long options to the limit of any other request", async () => {
    const task = retry("Which of these? ".padEnd(136, "?"));
    const server = taskBridge(task);
    const options = Array.from({ length: 6 }, (_, index) => ({ id: `o-${index}`, label: `${index}${"<".repeat(79)}` }));
    server.add({ ...server.raisedWith("tc-1"), selection: "single", options });
    App.route = pageOf(task);
    const call = await voiceOn(server);
    await alertPanel(PAGE, onTask(task));
    const { questions_on_screen: [question] } = await call.thenUserSpeaks("get_context");
    expect(question.request_cut).toBe(true);
    expect(await call("answer_request", { request: question.id, text: "The first" })).toMatchObject({ error: expect.any(String) });
    expect(server.answers).toEqual([]);
  });

  it("says that a question is cut whose message Build has not saved", async () => {
    const server = taskBridge();
    server.add(inChat("message-7"));
    openAgentChat("agent-1");
    showChat();
    const call = await voiceOn(server);
    await alertPanel(PANEL, onAgent);
    const { questions_on_screen: [question] } = await call("get_context");
    expect(question).toMatchObject({ request: "May I drop the old index?", request_cut: true });
  });

  it("leaves room for seven more calls that the same reply makes later", async () => {
    const elsewhere = Array.from({ length: 30 }, (_, index) => waitingTask(100 + index, `Waiting task ${index}`, [ask(`tc-e${index}`, "Go on?")]));
    const call = await voiceOn(taskBridge(...elsewhere));
    // Voice waits this long for more calls. Here that ends when the test says so, however busy the machine is.
    const setTimer = globalThis.setTimeout;
    const waits = [];
    vi.spyOn(globalThis, "setTimeout").mockImplementation((run, ms, ...rest) => ms === 150 ? waits.push(run) : setTimer(run, ms, ...rest));
    const reply = call.reply();
    const first = reply("get_context");
    await Promise.race([first, new Promise((resolve) => { setTimer(resolve, 1000); })]);
    // What a call is answered with when it can't be read is never shortened.
    const later = await Promise.all(Array.from({ length: 7 }, () =>
      reply("submit_verdict", { decision: "approve", review_task_number: 42, revision_number: 3, comment_for_author: "Fine" })));
    for (const run of waits.splice(0)) run();
    const sizes = [await first, ...later].map(bytesAsRead);
    expect(Math.min(...sizes.slice(1))).toBeGreaterThan(300);
    expect(sizes.reduce((sum, size) => sum + size + 32, -32)).toBeLessThanOrEqual(ANSWER_BYTES);
  });

  it.each([ANSWER_BYTES, 3000])("keeps an answer within %i bytes, whatever the questions hold", async (room) => {
    const task = retry(...questions(6).map((text) => `${text} ${"<b>détails</b> ".repeat(60)}`));
    const server = taskBridge(task);
    for (const entry of task.timeline) {
      server.add({ ...server.raisedWith(entry.id), selection: "single",
        options: Array.from({ length: 6 }, (_, index) => ({ id: `o-${index}`, label: `${index}${"<".repeat(79)}` })) });
    }
    const call = await voiceOn(server, { room });
    needsYou();
    const context = await call("get_context");
    expect(context.status).toBe("looked_up");
    expect(bytesAsRead(context)).toBeLessThanOrEqual(room);
    expect(context.questions_on_screen.length + context.more_questions_on_screen).toBe(6);
    for (const { options } of context.questions_on_screen) expect(options).toHaveLength(6);
  });

  it("leaves the field out where the bridge keeps no alerts", async () => {
    const task = retry("Three tries or five?");
    App.route = pageOf(task);
    const server = olderTaskBridge(task);
    const call = await voiceOn(server);
    const context = await call("get_context");
    expect(context.workspace_area.page).toBe("Task");
    expect(context).not.toHaveProperty("questions_on_screen");
    expect(server.reads).toEqual([]);
  });

  it("keeps to the devices the user shares", async () => {
    const task = retry("Three tries or five?");
    openTaskChat(task, "laptop");
    showChat();
    voiceSettings().shareAcrossDevices = false;
    const server = taskBridge(task);
    const call = await voiceOn(server);
    App.devices = [...App.devices, { id: "laptop", name: "Laptop" }];
    placed(PANEL, "p").dataset.drawsAlert = server.raisedWith("tc-1").id;
    const context = await call("get_context");
    expect(context.chat_panel).toEqual({ hidden: true });
    expect(context.questions_on_screen).toEqual([]);
  });
});

/** The screen goes on while the user decides, and while an answer waits for its turn. */
describe("what changed since voice asked for the screen", () => {
  const twoCards = async () => {
    voiceSettings().permissions = { ...voiceSettings().permissions, lookup: "ask" };
    const task = retry("Three tries or five?", "Which queue comes first?");
    App.route = pageOf(task);
    const server = taskBridge(task);
    const call = await voiceOn(server);
    return { server, call, panel: await alertPanel(PAGE, onTask(task)) };
  };
  const dismissed = (server, commentId) =>
    writeAlerts(deviceId, [server.end(server.raisedWith(commentId).id, { kind: "user" })]);
  /** What voice gets when `change` comes before the user's Continue. */
  async function approvedAfter(call, change) {
    const answer = call("get_context");
    await dialog(".voice-action-preview");
    await change();
    await press("[data-voice-choice='0']");
    return answer;
  }

  it("doesn't read the messages of another agent that took the name before the user allowed it", async () => {
    voiceSettings().permissions = { ...voiceSettings().permissions, lookup: "ask" };
    const call = await voiceOn(taskBridge());
    const answer = call("recent_messages", { agent: "Upload fixer" });
    expect((await dialog(".voice-action-preview")).textContent).toContain("Upload fixer");
    for (const { projectRoster } of voiceFeed().projects) {
      Object.assign(projectRoster.agents[0], { conversation_id: "conversation-9", thread_id: "thread-9" });
    }
    await press("[data-voice-choice='0']");
    expect(await answer).toEqual({ error: "stale" });
  });

  it("leaves out a question that was answered elsewhere before the user allowed the lookup", async () => {
    const { server, call, panel } = await twoCards();
    const context = await approvedAfter(call, async () => {
      await dismissed(server, "tc-2");
      await vi.waitFor(() => expect(panel.textContent).toContain("Three tries or five?"));
    });
    expect(requestsOf(context)).toEqual(["Three tries or five?"]);
    expect(context.requests_waiting_on_user).toBe(1);
  });

  it("leaves out a question that was folded away before the user allowed the lookup", async () => {
    const { call, panel } = await twoCards();
    expect((await approvedAfter(call, () => fold(panel))).questions_on_screen).toEqual([]);
  });

  it("gives the card the user went on to, and takes only that one as heard", async () => {
    const { server, call, panel } = await twoCards();
    const { questions_on_screen: [first] } = await approvedAfter(call, () => {});
    const context = await approvedAfter(call, () => nextCard(panel));
    expect(requestsOf(context)).toEqual(["Three tries or five?"]);
    expect(context.questions_on_screen[0].id).not.toBe(first.id);
    expect(server.answers).toEqual([]);
  });

  it.each([
    ["folded away", "request_not_heard", async ({ panel }) => fold(panel)],
    ["answered elsewhere, with its words still there", "request_ended", async ({ server }) => {
      placed(PAGE, "p").dataset.drawsAlert = server.raisedWith("tc-1").id;
      await dismissed(server, "tc-1");
      await vi.waitFor(() => expect(openAlertsOn(deviceId)).toEqual([]));
    }],
  ])("leaves out a question that was %s while its answer waited for room", async (_, error, change) => {
    const task = retry("Three tries or five?");
    App.route = pageOf(task);
    const server = taskBridge(task);
    const call = await voiceOn(server);
    const panel = await alertPanel(PAGE, onTask(task));
    const turn = Promise.withResolvers();
    const measured = Promise.withResolvers();
    const waiting = call("get_context", {}, { fit: async (packed) => {
      const answer = packed(ANSWER_BYTES);
      measured.resolve(answer);
      await turn.promise;
      return answer;
    } });
    const { questions_on_screen: [{ id }] } = await measured.promise;
    await change({ server, panel });
    turn.resolve();
    expect((await waiting).questions_on_screen).toEqual([]);
    call.userSpeaks();
    expect(await call("answer_request", { request: id, text: "Three" })).toMatchObject({ error });
    expect(server.answers).toEqual([]);
  });
});

/** Voice reads the screen before each request, so saying so each time tells the user nothing. */
describe("on the user's own screen", () => {
  const notices = () => [...document.querySelectorAll("#notices .notice-summary")].map(({ textContent }) => textContent);
  const allowed = (lookup) => { voiceSettings().permissions = { ...voiceSettings().permissions, lookup }; };
  afterEach(dismissAllNotices);

  it("shows no notice when voice has read it", async () => {
    allowed("always");
    const call = await voiceOn(taskBridge(retry("Three tries or five?")));
    expect(await call("get_context")).toMatchObject({ status: "looked_up" });
    expect(notices()).toEqual([]);
  });

  it("still says what voice looked up for the user", async () => {
    allowed("always");
    const call = await voiceOn(taskBridge(retry("Three tries or five?")));
    expect(await call("list_requests")).toMatchObject({ status: "looked_up" });
    expect(notices()).toEqual([expect.stringMatching(/^Looked up /u)]);
  });

  it("still asks when lookups are set to Ask, and shows no notice once allowed", async () => {
    allowed("ask");
    const call = await voiceOn(taskBridge());
    const answer = call("get_context");
    expect((await dialog(".voice-action-preview")).textContent).toContain("Read Build context");
    await press("[data-voice-choice='0']");
    expect(await answer).toMatchObject({ status: "looked_up" });
    expect(notices()).toEqual([]);
  });

  it("still tells voice nothing when the user says no", async () => {
    allowed("ask");
    const call = await voiceOn(taskBridge());
    const answer = call("get_context");
    await press("[data-voice-cancel]");
    expect(await answer).toEqual({ error: "declined" });
  });

  it("is still refused when lookups are set to Never", async () => {
    allowed("never");
    const call = await voiceOn(taskBridge());
    expect(await call("get_context")).toEqual({ error: "denied" });
    expect(document.querySelector(".voice-action-preview")).toBeNull();
  });
});
