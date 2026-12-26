// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://127.0.0.1:9443/app/"}
// What `get_context` says of the screen (#2023): the open chat, the page in the
// workspace area, and the questions the user can see there.
import { ask, dialog, olderTaskBridge, openAgentChat, openTaskChat, press, taskBridge, voiceFeed, voiceOn, voiceSettings, waitingTask } from "./voiceTaskFixture.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/appState.js";
import { threadCacheAddress } from "../src/core/conversationCache.js";
import { disposeLayout, initLayout, revealFace, setConversationShown, setPanelOpen } from "../src/core/layoutController.js";
import { writeCached } from "../src/core/localCache.js";
import { libraryAddress } from "../src/core/projectPages/records.js";
import { paintTaskDashboard } from "../src/core/trackerDashboardRender.js";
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

/** The project's Tasks page, as its own renderer draws one section of the dashboard. */
function drawDashboard(dashboardTab) {
  const body = document.createElement("div");
  document.querySelector("#view").append(body);
  paintTaskDashboard(body, { needsYou: [] }, { dashboardTab, href: () => "#", onDashboardTab() {} });
}

beforeEach(() => {
  voiceFeed().projects = voiceFeed().projects.map((project) => ({ ...project, entity_id: CHAT.entityId,
    projectRoster: { agents: [{ id: "agent-1", name: "Upload fixer", conversation_id: CHAT.conversationId, thread_id: CHAT.threadId },
      { id: "agent-8", name: "Docs writer" }] } }));
  screen(DESKTOP);
});
afterEach(() => { vi.restoreAllMocks(); setConversationShown(false); disposeLayout(); });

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
    ["the board", { name: "project", ...PROJECT, tab: "tasks", view: "board" }, { page: "Tasks", ...RELAY, view: "board" }],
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

  it("gives the question on the open task's page, with its options, and takes an answer to it", async () => {
    const task = retry("How often should a failed upload be retried?");
    const server = taskBridge(task);
    server.add({ ...server.raisedWith("tc-1"), options: [{ id: "a", label: "Three times" }, { id: "b", label: "Five times" }], selection: "single" });
    App.route = pageOf(task);
    const call = await voiceOn(server);
    const { questions_on_screen: [question] } = await call.thenUserSpeaks("get_context");
    expect(question).toEqual({ id: expect.stringMatching(/^request-/), asked_by: "Upload fixer", about: "#42 Retry uploads",
      request: "How often should a failed upload be retried?", options: ["Three times", "Five times"], choose: "one", shown_in: ["workspace_area"] });
    expect(server.reads).toEqual([]);
    expect(server.answers).toEqual([]);

    expect(await call("answer_request", { request: question.id, text: "Three times" })).toEqual({ status: "answered" });
    expect(server.answers).toHaveLength(1);
  });

  it("doesn't take a question as heard that came after the user spoke", async () => {
    const task = retry("Three tries or five?");
    App.route = pageOf(task);
    const server = taskBridge(task);
    const call = await voiceOn(server);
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
    const { questions_on_screen: shown } = await call("get_context");
    expect(shown).toEqual([{ id: expect.stringMatching(/^request-/), asked_by: "Upload fixer",
      request: "May I drop the old index?\n\nNothing has used it for a month.", shown_in: ["chat_panel"] }]);
  });

  it("lists a question once that shows in the chat and on the page", async () => {
    const task = retry("Three tries or five?");
    openTaskChat(task);
    showChat();
    App.route = pageOf(task);
    const call = await voiceOn(taskBridge(task));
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
    expect(requestsOf(await call("get_context"))).toEqual(["May I drop the old index?"]);
    setPanelOpen(false);
    expect(requestsOf(await call("get_context"))).toEqual(["Three tries or five?"]);
    terminal("full");
    expect(requestsOf(await call("get_context"))).toEqual([]);
  });

  it("gives those under Needs you, while that list is drawn", async () => {
    App.route = { name: "project", ...PROJECT, tab: "tasks" };
    const call = await voiceOn(taskBridge(retry("Three tries or five?")));
    expect(requestsOf(await call("get_context"))).toEqual([]);
    drawDashboard("needsYou");
    expect(requestsOf(await call("get_context"))).toEqual(["Three tries or five?"]);
    document.querySelector("#view").replaceChildren();
    drawDashboard("active");
    expect(requestsOf(await call("get_context"))).toEqual([]);
  });

  it("gives the newest five of seven and counts the others", async () => {
    const task = retry(...questions(7));
    App.route = pageOf(task);
    const call = await voiceOn(taskBridge(task));
    const context = await call("get_context");
    expect(requestsOf(context)).toEqual(["Question 7?", "Question 6?", "Question 5?", "Question 4?", "Question 3?"]);
    expect(context.more_questions_on_screen).toBe(2);
  });

  it("cuts a long question, says so, keeps its options, and takes no answer to it", async () => {
    const task = retry(`May I delete it? ${"The old index is large. ".repeat(400)}`);
    const server = taskBridge(task);
    const options = ["Yes, delete it", "No, keep it"];
    server.add({ ...server.raisedWith("tc-1"), selection: "multi", options: options.map((label, index) => ({ id: `o-${index}`, label })) });
    App.route = pageOf(task);
    const call = await voiceOn(server);
    const { questions_on_screen: [question] } = await call.thenUserSpeaks("get_context");
    expect(question).toMatchObject({ request_cut: true, options, choose: "any" });
    expect(question.request).toMatch(/^May I delete it\?/);
    expect(await call("answer_request", { request: question.id, text: "Yes, delete it" })).toMatchObject({ error: expect.any(String) });
    expect(server.answers).toEqual([]);
  });

  it("says that a question is cut whose message Build has not saved", async () => {
    const server = taskBridge();
    server.add(inChat("message-7"));
    openAgentChat("agent-1");
    showChat();
    const call = await voiceOn(server);
    const { questions_on_screen: [question] } = await call("get_context");
    expect(question).toMatchObject({ request: "May I drop the old index?", request_cut: true });
  });

  it.each([ANSWER_BYTES, 3000])("keeps an answer within %i bytes, whatever the questions hold", async (room) => {
    const task = retry(...questions(6).map((text) => `${text} ${"<b>détails</b> ".repeat(60)}`));
    const server = taskBridge(task);
    for (const entry of task.timeline) {
      server.add({ ...server.raisedWith(entry.id), selection: "single",
        options: Array.from({ length: 6 }, (_, index) => ({ id: `o-${index}`, label: `${index}${"<".repeat(79)}` })) });
    }
    App.route = pageOf(task);
    const context = await (await voiceOn(server, { room }))("get_context");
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
    const call = await voiceOn(taskBridge(task));
    App.devices = [...App.devices, { id: "laptop", name: "Laptop" }];
    const context = await call("get_context");
    expect(context.chat_panel).toEqual({ hidden: true });
    expect(context.questions_on_screen).toEqual([]);
  });
});

describe("without waiting for more calls of the same reply", () => {
  /** The wait for the other calls of a reply never ends here. */
  function neverWaits() {
    const setTimer = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation((run, ms, ...rest) => ms === 150 ? -1 : setTimer(run, ms, ...rest));
  }
  const elsewhere = (count) => Array.from({ length: count }, (_, index) => waitingTask(100 + index, `Waiting task ${index}`, [ask(`tc-e${index}`, "Go on?")]));

  it("answers with five questions", async () => {
    const task = retry(...questions(5));
    App.route = pageOf(task);
    const call = await voiceOn(taskBridge(task));
    neverWaits();
    const [context] = await call.together(["get_context", {}]);
    expect(context.questions_on_screen).toHaveLength(5);
    expect(bytesAsRead(context)).toBeGreaterThan(1000);
  });

  it("cuts a long question and the waiting tasks to answer in time, and counts them all", async () => {
    const task = retry("Which comes first? ".repeat(100), ...questions(4));
    App.route = pageOf(task);
    const call = await voiceOn(taskBridge(task, ...elsewhere(30)));
    neverWaits();
    const [context] = await call.together(["get_context", {}]);
    expect(context.questions_on_screen).toHaveLength(5);
    expect(context.questions_on_screen.at(-1)).toMatchObject({ request_cut: true });
    expect(context.tasks_waiting_on_user).toBe(31);
    expect(context.waiting_tasks.length).toBeGreaterThan(0);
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
