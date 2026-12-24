// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://127.0.0.1:9443/app/"}
// Requests on a device that keeps alerts (#1978). Voice reads them from the
// alert cache the panel shows, and answers the one alert the user heard. A
// comment ends nothing there.
import { ask, askedOf, dialog, everyTransport, PERMISSIONS, press, taskBridge, voiceFeed, voiceOn, voiceSettings, waitingTask } from "./voiceTaskFixture.js";
import { expect, it, vi } from "vitest";
import { App } from "../src/appState.js";
import { readAlertRecord, writeAlerts } from "../src/core/alertCache.js";
import { alertDraft, noteOnAlertDraft } from "../src/core/alertDrafts.js";
import { takeWantedAlert } from "../src/core/alertWanted.js";
import { deviceId } from "./voiceBridgeFixture.js";

const TRIES = "Three tries or five?";
const SERVERS = "How many servers may I delete?";
const retry = (...asks) => waitingTask(1, "Retry uploads", asks);
const lostReply = () => Object.assign(new Error("Could not reach the HTTPS bridge."), { error_code: "network", uncertain: true });
const refusedBy = (message) => Object.assign(new Error(message), { error_code: "invalid_params", bridgeRefusal: true });
const draftOn = (alert) => alertDraft(deviceId, alert.id);

/** An ask an agent raised in its own chat, which is no task's. */
const chatAsk = (over = {}) => ({ title: "Relay fixer", text: "May I drop the old index?",
  source: { kind: "agent", entity_id: "run-7", agent_id: "agent-7", message_id: "message-7" },
  place: { project_id: "relay", agent_id: "agent-7" }, raised_by: { kind: "agent", agent_id: "agent-7" }, ...over });

/** The project's conversation, with the agent of `chatAsk` and another in it. */
function agentsListed() {
  voiceFeed().projects = voiceFeed().projects.map((project) => ({ ...project, entity_id: "run-7",
    projectRoster: { agents: [{ id: "agent-7", name: "Relay fixer" }, { id: "agent-8", name: "Docs writer" }] } }));
}

/** Answers, pressing Continue when the user is asked first. Says what was on screen. */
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
  agentsListed();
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
  agentsListed();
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
});

it("answers an ask in an agent's chat, named by the agent, and tells it from the agent who asks nothing", async () => {
  const server = taskBridge(waitingTask(1, "Pick the logo", []));
  const alert = server.add(chatAsk());
  agentsListed();
  const call = await voiceOn(server);
  await call.thenUserSpeaks("list_requests");
  await expect(call("answer_request", { request: "Docs writer", text: "Yes." })).resolves.toMatchObject({ error: expect.any(String) });
  expect(server.answers).toEqual([]);
  await expect(call("answer_request", { request: "Relay fixer", text: "Yes." })).resolves.toEqual({ status: "answered" });
  expect(server.answers).toEqual([expect.objectContaining({ alert_id: alert.id, text: "Yes." })]);
});

/** An asking comment whose first line is not all of it. */
const LONG = "May I change these, in this order:\n\n1. The uploader\n2. The index";
it("reads a request whole before it is answered, when its alert has only the first line", async () => {
  const server = taskBridge(retry(ask("tc-1", LONG)));
  const call = await voiceOn(server);
  const { rows: [row], note } = await call.thenUserSpeaks("list_requests");
  expect(row).toMatchObject({ request: "May I change these, in this order:", request_cut: true });
  expect(note).toMatch(/read_task/u);
  await expect(call("answer_request", { request: row.id, text: "Yes." })).resolves.toMatchObject({ error: "request_cut_short" });
  expect(server.answers).toEqual([]);

  const read = await call.thenUserSpeaks("read_task", { task: row.id });
  expect(read.requests).toEqual([{ id: row.id, request: LONG }]);
  expect(read.comments).toEqual([]);
  await expect(call("answer_request", { request: row.id, text: "Yes." })).resolves.toEqual({ status: "answered" });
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
  agentsListed();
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
  agentsListed();
  const call = await voiceOn(server);
  await expect(call("get_context")).resolves.toMatchObject({ requests_waiting_on_user: 3 });
});
