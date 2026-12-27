// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://127.0.0.1:9443/app/"}
// Requests on a device that keeps alerts (#1978). Voice reads them from the
// alert cache the panel shows, and answers the one alert the user heard. A
// comment ends nothing there.
import { ask, askedOf, dialog, everyTransport, openPage, PERMISSIONS, press, taskBridge, voiceFeed, voiceOn, voiceSettings, waitingTask } from "./voiceTaskFixture.js";
import { expect, it, vi } from "vitest";
import { App } from "../src/appState.js";
import { readAlertRecord, rememberAlertSupport, writeAlerts } from "../src/core/alertCache.js";
import { alertDraft, noteOnAlertDraft } from "../src/core/alertDrafts.js";
import { takeWantedAlert } from "../src/core/alertWanted.js";
import { threadCacheAddress } from "../src/core/conversationCache.js";
import { writeCached } from "../src/core/localCache.js";
import { deviceId } from "./voiceBridgeFixture.js";

const TRIES = "Three tries or five?";
const SERVERS = "How many servers may I delete?";
const retry = (...asks) => waitingTask(1, "Retry uploads", asks);
const lostReply = () => Object.assign(new Error("Could not reach the HTTPS bridge."), { error_code: "network", uncertain: true });
const refusedBy = (message) => Object.assign(new Error(message), { error_code: "invalid_params", bridgeRefusal: true });
const draftOn = (alert) => alertDraft(deviceId, alert.id);

/** An ask an agent raised in its own chat, which is no task's. */
const DROP = "May I drop the old index?";
const chatAsk = (over = {}) => ({ title: "Relay fixer", text: DROP,
  source: { kind: "agent", entity_id: "run-7", agent_id: "agent-7", message_id: "message-7" },
  place: { project_id: "relay", agent_id: "agent-7" }, raised_by: { kind: "agent", agent_id: "agent-7" }, ...over });

const CHAT = { deviceId, entityId: "run-7", agentId: "agent-7", conversationId: "conversation-7", threadId: "thread-7" };
const windowWith = (body) => ({ thread_id: CHAT.threadId, deliveredSequence: 1,
  items: [{ type: "message", data: { id: "message-7", role: "assistant", sequence: 1, body } }] });

/** The project's conversation, with the agent of `chatAsk` and another in it.
 * `message` is what the app has saved of the one that raised the ask, if anything. */
async function agentsListed(message = DROP) {
  voiceFeed().projects = voiceFeed().projects.map((project) => ({ ...project, entity_id: CHAT.entityId,
    projectRoster: { agents: [{ id: CHAT.agentId, name: "Relay fixer", conversation_id: CHAT.conversationId, thread_id: CHAT.threadId },
      { id: "agent-8", name: "Docs writer" }] } }));
  if (message) await writeCached(threadCacheAddress(CHAT), windowWith(message));
}

/** Answers, pressing Send answer when the user is asked first. Says what was on screen. */
async function answerShown(call, request, text) {
  const answered = call("answer_request", { request, text });
  if (voiceSettings().permissions.answer !== "ask") return { answer: await answered };
  const shown = (await dialog("#voice-action-scrim")).textContent;
  await press("[data-voice-choice]");
  return { answer: await answered, shown };
}

it.each(everyTransport(PERMISSIONS))("ends the one ask the user answered, over %s on %s", async (transport, permission) => {
  voiceSettings().permissions.answer = permission;
  const server = taskBridge(retry(ask("tc-1", TRIES), ask("tc-2", SERVERS)));
  const call = await voiceOn(server, { transport });
  const { rows } = await call.thenUserSpeaks("list_requests");
  expect(rows.map(({ request }) => request).sort()).toEqual([SERVERS, TRIES]);
  const { id } = rows.find(({ request }) => request === TRIES);

  const { answer, shown = "" } = await answerShown(call, id, "Three.");
  expect(answer).toEqual({ status: "answered" });
  expect(shown).not.toMatch(/clear/iu);
  expect(server.answers).toEqual([{ alert_id: server.raisedWith("tc-1").id, text: "Three.", operation_id: expect.any(String) }]);
  // The agent gets the answer once, not as a comment too.
  expect(server.comments).toEqual([]);
  expect(server.raisedWith("tc-2").state).toBe("open");
  await expect(call("list_requests")).resolves.toMatchObject({ rows: [{ request: SERVERS }] });
});

it("leaves an ask open on the bridge when the task only gets a comment", async () => {
  const server = taskBridge(retry(ask("tc-1", TRIES)));
  await server.answer("tasks.comment", { task_id: "task-1", reply_to: "tc-1", body: "Three." });
  const { alerts } = await server.answer("alerts.list", {});
  expect(alerts).toHaveLength(1);
});

it("asks which of two requests on one task is meant", async () => {
  const server = taskBridge(retry(ask("tc-1", TRIES), ask("tc-2", SERVERS)));
  const call = await voiceOn(server);
  await call.thenUserSpeaks("list_requests");
  const asked = await call("answer_request", { request: "#1", text: "Three." });
  expect(asked).toMatchObject({ error: "ambiguous" });
  expect(asked.choices.map(({ request }) => request).sort()).toEqual([SERVERS, TRIES]);
  expect(server.answers).toEqual([]);
});

it.each(PERMISSIONS)("answers nothing the user has not heard, on %s", async (permission) => {
  voiceSettings().permissions.answer = permission;
  const server = taskBridge(retry(ask("tc-1", TRIES)));
  const call = await voiceOn(server);
  await expect(call("answer_request", { request: "#1", text: "Three." })).resolves.toEqual({
    error: "request_not_heard", hint: expect.stringMatching(/read it to them/iu), choices: [expect.objectContaining({ request: TRIES })] });
  // Given to voice, but the user has not spoken since.
  await expect(call("answer_request", { request: "#1", text: "Three." })).resolves.toMatchObject({ error: "request_not_heard" });
  expect(server.answers).toEqual([]);
  call.userSpeaks();
  expect((await answerShown(call, "#1", "Three.")).answer).toEqual({ status: "answered" });
});

it("doesn't answer an unheard request because the user heard another on its task", async () => {
  const server = taskBridge(retry(ask("tc-1", TRIES)));
  const call = await voiceOn(server);
  const { rows: [{ id }] } = await call.thenUserSpeaks("list_requests");
  await openPage(retry(ask("tc-1", TRIES), ask("tc-9", SERVERS)));
  await writeAlerts(deviceId, [server.add({ ...chatAsk(), text: SERVERS, title: "Retry uploads",
    source: { kind: "task", task_id: "task-1", number: 1, comment_id: "tc-9" }, place: { project_id: "relay", task_ids: ["task-1"] } })]);
  await vi.waitFor(async () => expect((await call("list_requests")).rows).toHaveLength(2));
  // The one that was heard can still be answered: its answer ends no other.
  await expect(call("answer_request", { request: id, text: "Three." })).resolves.toEqual({ status: "answered" });
  await expect(call("answer_request", { request: "#1", text: "Three." })).resolves.toMatchObject({ error: "request_not_heard" });
  expect(server.answers).toHaveLength(1);
});

it("says so when somebody else answered first", async () => {
  const server = taskBridge(retry(ask("tc-1", TRIES)));
  const call = await voiceOn(server);
  await call.thenUserSpeaks("list_requests");
  server.end(server.raisedWith("tc-1").id, { kind: "user" }, { text: "Five." });

  const answer = await call("answer_request", { request: "#1", text: "Three." });
  expect(answer).toEqual({ error: "request_already_ended", hint: expect.stringContaining("was not used"), standing_answer: "Five." });
  await expect(call("list_requests")).resolves.toMatchObject({ rows: [] });
});

it("knows of an answer that arrived before the user spoke, and sends nothing", async () => {
  const server = taskBridge(retry(ask("tc-1", TRIES)));
  const call = await voiceOn(server);
  const { rows: [{ id }] } = await call.thenUserSpeaks("list_requests");
  await writeAlerts(deviceId, [server.end(server.raisedWith("tc-1").id, { kind: "user" }, { text: "Five." })]);
  await vi.waitFor(async () => expect((await call("list_requests")).rows).toEqual([]));

  await expect(call("answer_request", { request: id, text: "Three." })).resolves.toMatchObject({
    error: "request_ended", hint: expect.stringContaining("Nothing was done") });
  expect(server.answers).toEqual([]);
});

it("sends nothing when the ask ends while the user is asked on screen", async () => {
  voiceSettings().permissions.answer = "ask";
  const server = taskBridge(retry(ask("tc-1", TRIES)));
  const call = await voiceOn(server);
  await call.thenUserSpeaks("list_requests");
  const answered = call("answer_request", { request: "#1", text: "Three." });
  await dialog("#voice-action-scrim");
  const alert = server.end(server.raisedWith("tc-1").id, { kind: "user" }, { text: "Five." });
  await writeAlerts(deviceId, [alert]);
  await vi.waitFor(async () => expect((await readAlertRecord(deviceId)).alerts[alert.id].state).toBe("answered"));
  await press("[data-voice-choice]");
  expect((await answered).error).toBeTruthy();
  expect(server.answers).toEqual([]);
});

it.each(["was lost", "arrived"])("reports an unknown outcome when the answer %s, and sends the same operation again", async (outcome) => {
  const server = taskBridge(retry(ask("tc-1", TRIES)));
  const call = await voiceOn(server);
  await call.thenUserSpeaks("list_requests");
  const answers = server.operations["alerts.answer"];
  server.operations["alerts.answer"] = async (params) => {
    if (outcome === "arrived") await answers(params);
    else server.answers.push(params);
    throw lostReply();
  };
  await expect(call("answer_request", { request: "#1", text: "Three." })).resolves.toEqual({
    status: "unknown", hint: expect.stringMatching(/could not tell/iu) });

  server.operations["alerts.answer"] = answers;
  await call.thenUserSpeaks("list_requests");
  await expect(call("answer_request", { request: "#1", text: "Three." })).resolves.toEqual({ status: "answered" });
  const [first, second] = server.answers;
  expect(second).toEqual(first);
  expect(server.raisedWith("tc-1").resolution.text).toBe("Three.");
});

it("says why the bridge refused an answer, which leaves the ask open", async () => {
  const server = taskBridge(retry(ask("tc-1", TRIES)));
  const call = await voiceOn(server);
  await call.thenUserSpeaks("list_requests");
  server.operations["alerts.answer"] = async () => { throw refusedBy("That answer names no option."); };
  await expect(call("answer_request", { request: "#1", text: "Three." })).resolves.toEqual({
    error: "answer_refused", hint: expect.stringContaining("names no option") });
  await expect(call("list_requests")).resolves.toMatchObject({ rows: [{ request: TRIES }] });
});

it("keeps what the user has half-written in the alerts panel", async () => {
  const server = taskBridge(retry(ask("tc-1", TRIES), ask("tc-2", SERVERS)));
  const call = await voiceOn(server);
  const { rows } = await call.thenUserSpeaks("list_requests");
  const [written, empty] = ["tc-1", "tc-2"].map(server.raisedWith);
  await noteOnAlertDraft(deviceId, written.id, { text: "Five, but only" });
  server.operations["alerts.answer"] = async () => { throw lostReply(); };
  for (const { id } of rows) await call("answer_request", { request: id, text: "Three." });
  expect(draftOn(written).text).toBe("Five, but only");
  // With nothing written, the panel holds the spoken words to send again.
  expect(draftOn(empty).text).toBe("Three.");
});

const OPTIONS = [{ id: "option-1", label: "Blue" }, { id: "option-2", label: "Green" }, { id: "option-3", label: "Black and white" }];
it.each([
  ["single", "green", { option_ids: ["option-2"] }, "one"],
  ["single", "Neither, use red.", { text: "Neither, use red." }, "one"],
  ["multi", "blue, green", { option_ids: ["option-1", "option-2"] }, "any"],
  ["multi", "Blue and green", { option_ids: ["option-1", "option-2"] }, "any"],
  ["multi", "Black and white", { option_ids: ["option-3"] }, "any"],
  ["multi", "Blue, but darker", { text: "Blue, but darker" }, "any"],
])("sends the options the user chose, or their words: %s, %s", async (selection, text, sent, choose) => {
  const server = taskBridge(waitingTask(1, "Pick the logo", []));
  server.add(chatAsk({ options: OPTIONS, selection }));
  await agentsListed();
  const call = await voiceOn(server);
  const { rows: [row] } = await call.thenUserSpeaks("list_requests");
  expect(row).toMatchObject({ options: ["Blue", "Green", "Black and white"], choose });
  await expect(call("answer_request", { request: row.id, text })).resolves.toEqual({ status: "answered" });
  expect(server.answers).toEqual([{ alert_id: expect.any(String), operation_id: expect.any(String), ...sent }]);
});

it("lists every open ask the user holds, wherever it was raised", async () => {
  const done = waitingTask(3, "Rename the bucket", [ask("tc-3", "Which name?")]);
  Object.assign(done.task, { status: "done", state: "closed" });
  const server = taskBridge(retry(ask("tc-1", TRIES)), done);
  server.add(chatAsk());
  server.add(chatAsk({ text: "Muted", holder: { kind: "agent", agent_id: "agent-1" } }));
  server.add(chatAsk({ text: "The index is gone.", kind: "update" }));
  await agentsListed();
  const call = await voiceOn(server);
  const listed = await call("list_requests");
  expect(askedOf(listed).sort()).toEqual([["Relay fixer", "May I drop the old index?"], ["Rename the bucket", "Which name?"], ["Retry uploads", TRIES]]);
  expect(listed.note).toMatch(/1 update.*need no answer/iu);
});

it("names the updates only in the whole list, not in one place's", async () => {
  const server = taskBridge(retry(ask("tc-1", TRIES)));
  server.add(chatAsk({ kind: "update" }));
  const call = await voiceOn(server);
  expect((await call("list_requests")).note).toMatch(/update/iu);
  expect((await call("list_requests", { project: "Build Relay" })).note ?? "").not.toMatch(/update/iu);
});

it("lists an ask whose agent the app has no row for", async () => {
  const server = taskBridge(waitingTask(1, "Pick the logo", []));
  server.add(chatAsk());
  const call = await voiceOn(server);
  await expect(call("list_requests")).resolves.toMatchObject({ rows: [{ name: "Relay fixer", project: "Build Relay", request: "May I drop the old index?" }] });
  const read = await call.thenUserSpeaks("read_task", { task: (await call("list_requests")).rows[0].id });
  expect(read).toMatchObject({ requests: [{ request: DROP, request_cut: true }], note: expect.stringMatching(/could not read/iu) });
});

it("answers an ask in an agent's chat, named by the agent, and tells it from the agent who asks nothing", async () => {
  const server = taskBridge(waitingTask(1, "Pick the logo", []));
  const alert = server.add(chatAsk());
  await agentsListed();
  const call = await voiceOn(server);
  await call.thenUserSpeaks("list_requests");
  await expect(call("answer_request", { request: "Docs writer", text: "Yes." })).resolves.toMatchObject({ error: expect.any(String) });
  expect(server.answers).toEqual([]);
  await expect(call("answer_request", { request: "Relay fixer", text: "Yes." })).resolves.toEqual({ status: "answered" });
  expect(server.answers).toEqual([expect.objectContaining({ alert_id: alert.id, text: "Yes." })]);
});

/** Messages whose first line, all their alert has, is not all they ask. */
const LONGER = [
  "May I change these, in this order:\n\n1. The uploader\n2. The index",
  "Can I ship it?\nIt deletes the production index first.",
  "I found two problems with the upload.\nMay I delete the old bucket and everything in it?",
];
const firstOf = (message) => message.split("\n")[0];

it.each(LONGER)("reads a request whole before it is answered, when only its first line is known: %s", async (message) => {
  const server = taskBridge(retry(ask("tc-1", message)));
  const call = await voiceOn(server, { saved: false });
  const { rows: [row], note } = await call.thenUserSpeaks("list_requests");
  expect(row).toMatchObject({ request: firstOf(message), request_cut: true });
  expect(note).toMatch(/read_task/u);
  const early = await call.thenUserSpeaks("answer_request", { request: row.id, text: "Yes." });
  expect(early).toMatchObject({ error: "request_cut_short", choices: [{ request_cut: true }] });
  // Hearing the first line twice is still not hearing the request.
  await expect(call("answer_request", { request: row.id, text: "Yes." })).resolves.toMatchObject({ error: "request_cut_short" });
  expect(server.answers).toEqual([]);

  const read = await call.thenUserSpeaks("read_task", { task: row.id });
  expect(read.requests).toEqual([{ id: row.id, request: message }]);
  expect(read.comments).toEqual([]);
  expect(read.note).toBeUndefined();
  await expect(call("answer_request", { request: row.id, text: "Yes." })).resolves.toEqual({ status: "answered" });
});

it.each(LONGER)("gives the whole message at once when the app has it saved: %s", async (message) => {
  const server = taskBridge(retry(ask("tc-1", message)));
  const call = await voiceOn(server);
  const { rows: [row] } = await call.thenUserSpeaks("list_requests");
  expect(row).toMatchObject({ request: message });
  expect(row).not.toHaveProperty("request_cut");
  expect(server.reads).toEqual([]);
  await expect(call("answer_request", { request: row.id, text: "Yes." })).resolves.toEqual({ status: "answered" });
});

const DETAIL = "Everything in it goes, and there is no copy.";
/** An ask that has its own short line, with the detail in the message. */
const ownLine = (server) => { Object.assign(server.raisedWith("tc-1"), { text: "Delete the bucket?" }); return server; };
it("gives the message with an alert's own line, which alone is not the request", async () => {
  const unsaved = await voiceOn(ownLine(taskBridge(retry(ask("tc-1", DETAIL)))), { saved: false });
  await expect(unsaved("list_requests")).resolves.toMatchObject({ rows: [{ request: "Delete the bucket?", request_cut: true }] });
  await openPage(retry(ask("tc-1", DETAIL)));
  const { rows: [row] } = await unsaved("list_requests");
  expect(row.request).toBe(`Delete the bucket?\n\n${DETAIL}`);
  expect(row).not.toHaveProperty("request_cut");
});

it("needs the whole message of an ask in an agent's own chat too", async () => {
  const server = taskBridge(waitingTask(1, "Pick the logo", []));
  server.add(chatAsk());
  await agentsListed(null);
  const call = await voiceOn(server);
  const { rows: [row] } = await call.thenUserSpeaks("list_requests");
  expect(row).toMatchObject({ request: DROP, request_cut: true });
  await expect(call("answer_request", { request: "Relay fixer", text: "Yes." })).resolves.toMatchObject({ error: "request_cut_short" });
  // The chat's end can't be read: this bridge serves none.
  const unread = await call.thenUserSpeaks("read_task", { task: row.id });
  expect(unread).toMatchObject({ requests: [{ request: DROP, request_cut: true }], note: expect.stringMatching(/could not read/iu) });
  expect(unread.note).not.toMatch(/too long/iu);
  await expect(call("answer_request", { request: row.id, text: "Yes." })).resolves.toMatchObject({ error: "request_cut_short" });
  expect(server.answers).toEqual([]);

  const message = `${DROP}\n${DETAIL}`;
  await writeCached(threadCacheAddress(CHAT), windowWith(message));
  await expect(call.thenUserSpeaks("read_task", { task: row.id })).resolves.toMatchObject({ requests: [{ id: row.id, request: message }] });
  await expect(call("answer_request", { request: row.id, text: "Yes." })).resolves.toEqual({ status: "answered" });
});

it("reads the task from its device when the saved one is older than the ask", async () => {
  const server = taskBridge(retry(ask("tc-1", LONGER[1])));
  const older = structuredClone(server.tasks.get("task-1"));
  older.timeline = [];
  const call = await voiceOn(server, { saved: false });
  await openPage(older);
  const read = await call.thenUserSpeaks("read_task", { task: "#1" });
  expect(read.requests).toEqual([{ id: expect.any(String), request: LONGER[1] }]);
  await expect(call("answer_request", { request: "#1", text: "Yes." })).resolves.toEqual({ status: "answered" });
});

it("says the message could not be read when a task's can't, and answers nothing", async () => {
  const server = taskBridge(retry(ask("tc-1", LONGER[1])));
  const older = structuredClone(server.tasks.get("task-1"));
  older.timeline = [];
  const call = await voiceOn(server, { saved: false });
  await openPage(older);
  server.failing.add("task-1");
  const read = await call.thenUserSpeaks("read_task", { task: "#1" });
  expect(read).toMatchObject({ requests: [{ request: "Can I ship it?", request_cut: true }], note: expect.stringMatching(/could not read.*open it in Build/iu) });
  await expect(call("answer_request", { request: "#1", text: "Yes." })).resolves.toMatchObject({ error: "request_cut_short" });
  expect(server.answers).toEqual([]);
});

it("shows the whole request on screen, not only its first line", async () => {
  voiceSettings().permissions.answer = "ask";
  const call = await voiceOn(taskBridge(retry(ask("tc-1", LONGER[1]))));
  await call.thenUserSpeaks("list_requests");
  const { answer, shown } = await answerShown(call, "#1", "Yes.");
  expect(shown).toContain("It deletes the production index first.");
  expect(answer).toEqual({ status: "answered" });
});

it("sends the user to Build for a message too long to read out, however plain its first line", async () => {
  const server = taskBridge(retry(ask("tc-1", `Can I ship it?\n${"It changes the index. ".repeat(200)}`)));
  const call = await voiceOn(server);
  await expect(call.thenUserSpeaks("list_requests")).resolves.toMatchObject({ rows: [{ request: "Can I ship it?", request_cut: true }] });
  const read = await call.thenUserSpeaks("read_task", { task: "#1" });
  expect(read).toMatchObject({ requests: [{ request_cut: true }], note: expect.stringMatching(/too long.*open it in Build/iu) });
  expect(read.note).not.toMatch(/could not read/iu);
  await expect(call("answer_request", { request: "#1", text: "Yes." })).resolves.toMatchObject({
    error: "request_too_long", hint: expect.stringMatching(/open it in Build/iu) });
  expect(server.answers).toEqual([]);
});

it("doesn't take a new ask as heard because it arrived and the user spoke", async () => {
  const server = taskBridge(retry());
  const call = await voiceOn(server);
  const asking = retry(ask("tc-1", LONGER[1]));
  await openPage(asking);
  await writeAlerts(deviceId, [server.add({ ...chatAsk(), text: "Can I ship it?", title: "Retry uploads",
    source: { kind: "task", task_id: "task-1", number: 1, comment_id: "tc-1" }, place: { project_id: "relay", task_ids: ["task-1"] } })]);
  await vi.waitFor(async () => expect(await call("get_context")).toMatchObject({ requests_waiting_on_user: 1 }));
  call.userSpeaks();
  await expect(call("answer_request", { request: "#1", text: "Yes." })).resolves.toMatchObject({
    error: "request_not_heard", choices: [{ request: LONGER[1] }] });
  expect(server.answers).toEqual([]);
  call.userSpeaks();
  await expect(call("answer_request", { request: "#1", text: "Yes." })).resolves.toEqual({ status: "answered" });
});

it("leaves an approval Build itself asks for to its own page", async () => {
  const server = taskBridge(waitingTask(1, "Pick the logo", []));
  server.add(chatAsk({ raised_by: { kind: "build" }, text: "Review revision 2",
    source: { kind: "task", task_id: "task-1", number: 1, comment_id: "tc-5" }, place: { project_id: "relay", task_ids: ["task-1"] } }));
  const call = await voiceOn(server);
  await call.thenUserSpeaks("list_requests");
  await expect(call("answer_request", { request: "#1", text: "Approve." })).resolves.toMatchObject({ error: "open_request_in_build" });
  expect(server.answers).toEqual([]);
});

it("opens the comment an ask was raised with, or the chat, standing on that ask", async () => {
  const server = taskBridge(retry(ask("tc-1", TRIES)));
  const inChat = server.add(chatAsk());
  await agentsListed();
  const call = await voiceOn(server);
  await expect(call("open_request", { request: "#1" })).resolves.toEqual({ status: "opened" });
  expect(App.route).toMatchObject({ name: "trackerTask", deviceId, projectId: "relay", taskId: "task-1", commentId: "tc-1" });
  expect(takeWantedAlert(deviceId, () => true)).toBe(server.raisedWith("tc-1").id);
  await expect(call("open_request", { request: "Relay fixer" })).resolves.toEqual({ status: "opened" });
  expect(App.route).toMatchObject({ name: "project", deviceId, projectId: "relay", agent: "agent-7" });
  expect(takeWantedAlert(deviceId, () => true)).toBe(inChat.id);
});

it("counts what waits on the user the way the list does", async () => {
  const server = taskBridge(retry(ask("tc-1", TRIES), ask("tc-2", SERVERS)));
  server.add(chatAsk());
  await agentsListed();
  const call = await voiceOn(server);
  await expect(call("get_context")).resolves.toMatchObject({ requests_waiting_on_user: 3 });
});

it("says nothing of an ask on a device the user no longer shares", async () => {
  const laptop = "laptop";
  const held = { ...chatAsk(), id: "al-laptop", kind: "ask", state: "open", holder: { kind: "user" }, revision: 1,
    created_at: "2026-12-24T08:00:00Z" };
  voiceSettings().shareAcrossDevices = true;
  const call = await voiceOn(taskBridge(retry(ask("tc-1", TRIES))));
  App.devices = [...App.devices, { id: laptop, name: "Laptop" }];
  await rememberAlertSupport(laptop, { alerts: { v1: true } });
  await writeAlerts(laptop, [held]);
  const { rows } = await vi.waitFor(async () => {
    const listed = await call.thenUserSpeaks("list_requests");
    expect(listed.rows).toHaveLength(2);
    return listed;
  });
  const { id } = rows.find(({ request }) => request === DROP);

  Object.assign(voiceSettings(), { shareAcrossDevices: false, revision: 2 });
  await writeAlerts(laptop, [{ ...held, state: "answered", revision: 2,
    resolution: { by: { kind: "user" }, at: "2026-12-24T09:00:00Z", text: "Yes, drop it." } }]);
  for (const [tool, args] of [["read_task", { task: id }], ["open_request", { request: id }], ["answer_request", { request: id, text: "No." }]]) {
    const refused = await call(tool, args);
    expect(refused, tool).toMatchObject({ error: "request_unavailable" });
    expect(JSON.stringify(refused), tool).not.toMatch(/answered|drop it/iu);
  }
});

it("shows the whole instruction behind a selected option before sending its ID", async () => {
  voiceSettings().permissions.answer = "ask";
  const server = taskBridge(waitingTask(1, "Pick the logo", []));
  const message = "Use green.\nKeep <all> the borders & shadows.";
  server.add(chatAsk({ options: [{ id: "one", label: "Green", message }], selection: "single" }));
  await agentsListed();
  const call = await voiceOn(server);
  const { rows: [row] } = await call.thenUserSpeaks("list_requests");
  const answered = call("answer_request", { request: row.id, text: "Green" });
  const card = await dialog("#voice-action-scrim");
  expect(card.textContent).toContain(DROP);
  expect(card.textContent).toContain("Green");
  expect(card.querySelector(".voice-action-text").textContent).toBe(message);
  expect(card.querySelector("[data-voice-choice]").textContent).toBe("Send answer");
  expect(server.answers).toEqual([]);
  await press("[data-voice-choice]");
  await expect(answered).resolves.toEqual({ status: "answered" });
  expect(server.answers[0].option_ids).toEqual(["one"]);
});
