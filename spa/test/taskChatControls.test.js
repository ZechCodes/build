/** @vitest-environment jsdom */
// The task's own message and its controls in the chat (#467): what the full
// page says and edits, on the conversation's own face.

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { columns, comment, task as wireTask } from "./trackerWireFixture.js";
import { chooseTaskAction, openTaskInfo, taskAction } from "./taskHeaderControls.js";

const notifyError = vi.fn();
vi.mock("../src/core/notify.js", () => ({ notifyError: (...args) => notifyError(...args), notifySuccess: vi.fn() }));

const deviceId = "dev-1", projectId = "proj-1", taskId = "task-1", projectKey = "dev-1|proj-1";
const base = wireTask({
  id: taskId, project_id: projectId, number: 467, title: "Full task controls", status: "in_progress",
  body: "The controls are **missing**.\n\n- [ ] Add them", created_by: { kind: "user" }, created_at: "2026-08-20T10:00:00Z",
});
const SAID = [comment({ id: "tc-1", task_id: taskId, body: "On it." })];

let host, call, chat, cache, readOnly, serverTask, answerUpdate, answerAttachment;
const query = (selector) => host.querySelector(selector);
const message = () => query("[data-task-chat-message]");
const updates = () => call.mock.calls.filter(([method]) => method === "tasks.update").map(([, params]) => params);
const status = () => query("[data-task-status-chip]").getAttribute("aria-label");
const choose = (value) => {
  query("[data-task-status-chip]").click();
  query(`.task-meta [data-action="${value}"]`).click();
};

async function mount(over = {}, timeline = SAID) {
  serverTask = { ...base, ...over };
  await cache.writeTasksRecord(deviceId, projectId, cache.tasksRecord([serverTask], columns()));
  await cache.writeTaskRecord(deviceId, projectId, taskId, { task: serverTask, timeline });
  const { rememberTaskChecklistSupport } = await import("../src/core/taskChecklistSupport.js");
  await rememberTaskChecklistSupport(deviceId, { tasks: { bodyPrecondition: true } });
  const { mountTaskChat } = await import("../src/core/taskChat.js");
  call = vi.fn((method, params) => {
    if (method === "tasks.get") return Promise.resolve({ task: serverTask, timeline });
    if (method === "tasks.attachment") return answerAttachment(params);
    return method === "tasks.update" ? answerUpdate(params) : Promise.resolve({});
  });
  chat = mountTaskChat(host, {
    deviceId, projectId, projectKey, taskId, callRpc: call, feed: () => ({}), header: "single", readOnly: () => readOnly,
  });
  await vi.waitFor(() => expect(query("[data-task-status-chip]")).not.toBeNull());
}

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  document.body.innerHTML = '<div id="pane"></div>';
  host = document.querySelector("#pane");
  readOnly = false;
  answerAttachment = async () => ({});
  answerUpdate = async ({ task_id: _task, body_sha256: _sha, ...patch }) => {
    serverTask = { ...serverTask, ...patch };
    return { task: serverTask };
  };
  cache = await import("../src/core/trackerCache.js");
});
afterEach(() => { chat?.dispose(); chat = null; });

it("opens the conversation with the task's own message, above the earlier button", async () => {
  await mount({ attachments: [{ path: "tasks/task-1/shot.png", name: "shot.png", mime: "image/png", bytes: 12 }] });
  expect(message().hidden).toBe(false);
  expect(message().querySelector(".task-actor-name").textContent).toBe("You");
  expect(message().querySelector("time").getAttribute("datetime")).toBe(base.created_at);
  expect(message().querySelector(".task-page-body strong").textContent).toBe("missing");
  expect(message().textContent).toContain("shot.png");
  const after = (selector) => message().compareDocumentPosition(query(selector)) & Node.DOCUMENT_POSITION_FOLLOWING;
  expect(after("[data-task-chat-earlier]")).toBeTruthy();
  expect(after("[data-task-chat-transcript]")).toBeTruthy();
});

it("keeps the card of a picture that failed when the message's files are drawn again", async () => {
  const shot = (name) => ({ path: `tasks/task-1/${name}`, name, mime: "image/png", size: 12 });
  const phases = () => [...message().querySelectorAll(".media-card")].map((card) => card.dataset.mediaPhase);
  const asked = () => call.mock.calls.filter(([method, params]) =>
    method === "tasks.attachment" && JSON.stringify(params).includes("first.png")).length;
  answerAttachment = async () => { throw new Error("permission denied"); };
  await mount({ attachments: [shot("first.png")] });
  await vi.waitFor(() => expect(phases()).toEqual(["failed"]));
  serverTask = { ...serverTask, attachments: [shot("first.png"), shot("second.png")] };
  await cache.writeTaskRecord(deviceId, projectId, taskId, { task: serverTask, timeline: SAID });
  await vi.waitFor(() => expect(phases()).toEqual(["failed", "failed"]));
  expect(asked(), "a refusal is not asked again by itself").toBe(1);
});

it("draws the message's files in the state each is known to be in", async () => {
  const { taskMessageParts } = await import("../src/core/trackerTaskRender.js");
  const shot = { path: "tasks/task-1/first.png", name: "first.png", mime: "image/png", size: 12 };
  const parts = taskMessageParts({ ...base, attachments: [shot] }, { stateOf: () => ({ phase: "failed" }) });
  host.innerHTML = parts.find(({ name }) => name === "attachments").html;
  expect(query(".media-card").dataset.mediaPhase).toBe("failed");
});

it("copies the message as a comment is copied: an agent's words, as written", async () => {
  const agent = { kind: "agent", agent_id: "agent-1" };
  const { taskChatMessageHeadHtml } = await import("../src/core/taskChatRender.js");
  const copied = (over) => {
    host.innerHTML = taskChatMessageHeadHtml({ ...base, ...over }, { now: Date.now(), identities: {} });
    return query(".message-copy")?.getAttribute("data-copy-text");
  };
  expect(copied({ created_by: agent })).toBe(base.body);
  expect(copied({ created_by: agent, body: "" }), "no words to copy").toBeUndefined();
  expect(copied({}), "the user's own, as on their comments").toBeUndefined();
});

it("shows nothing extra for a task without a body", async () => {
  await mount({ body: "" });
  expect(message().hidden).toBe(true);
  expect(host.textContent).not.toContain("No description");
});

it("says nothing about an empty conversation under a task that has a message", async () => {
  await mount({}, []);
  expect(query("[data-task-chat-empty]").hidden).toBe(true);
});

it("moves the status at once, before the bridge has answered", async () => {
  answerUpdate = () => new Promise(() => {});
  await mount();
  expect(status()).toBe("Status: In progress");
  choose("in_review");
  await vi.waitFor(() => expect(status()).toBe("Status: In review"));
  await vi.waitFor(() => expect(updates()).toEqual([{ task_id: taskId, status: "in_review" }]));
});

it("puts a refused status back and says why", async () => {
  answerUpdate = () => Promise.reject(new Error("The bridge said no"));
  await mount();
  choose("in_review");
  await vi.waitFor(() => expect(notifyError).toHaveBeenCalledWith("Could not move this task", "The bridge said no"));
  await vi.waitFor(() => expect(status()).toBe("Status: In progress"));
});

it("keeps a priority chip to press when nobody has set one, and sets it from Task info", async () => {
  await mount();
  expect(query("[data-task-priority-chip]").textContent).toBe("No priority");
  query("[data-task-priority-chip]").click();
  const select = document.querySelector("#task-info-scrim #task-priority");
  select.value = "high";
  select.dispatchEvent(new Event("change"));
  await vi.waitFor(() => expect(query("[data-task-priority-chip]").textContent).toBe("High"));
  await vi.waitFor(() => expect(updates()).toEqual([{ task_id: taskId, priority: "high" }]));
});

it("opens the page's assignee picker and Task info", async () => {
  await mount();
  query("[data-task-assign]").click();
  expect(document.querySelector("#task-assign-scrim [role=dialog]")).not.toBeNull();
  expect(openTaskInfo(host).querySelector("#task-labels")).not.toBeNull();
});

it("edits the body in place", async () => {
  await mount();
  await vi.waitFor(() => expect(taskAction(host, "edit-body")).not.toBeNull());
  chooseTaskAction(host, "edit-body");
  const field = message().querySelector("textarea");
  expect(field.value).toBe(base.body);
  field.value = "Rewritten.";
  field.dispatchEvent(new Event("input", { bubbles: true }));
  field.closest("form").requestSubmit();
  await vi.waitFor(() => expect(updates()[0]).toMatchObject({ task_id: taskId, body: "Rewritten." }));
  await vi.waitFor(() => expect(message().querySelector(".task-page-body").textContent.trim()).toBe("Rewritten."));
});

it("ticks a checklist item in the message, and puts a refused tick back", async () => {
  await mount();
  const box = () => message().querySelector("input[data-task-index]");
  await vi.waitFor(() => expect(box().disabled).toBe(false));
  answerUpdate = () => Promise.reject(new Error("offline"));
  box().click();
  await vi.waitFor(() => expect(notifyError).toHaveBeenCalledWith("Could not save this checklist", expect.anything()));
  await vi.waitFor(() => expect(box().checked).toBe(false));
});

it("writes nothing while the project is archived", async () => {
  readOnly = true;
  await mount();
  choose("in_review");
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(status()).toBe("Status: In progress");
  expect(taskAction(host, "edit-body")).toBeNull();
  expect(updates()).toEqual([]);
});
