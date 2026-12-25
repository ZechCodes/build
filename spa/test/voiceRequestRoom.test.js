// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://127.0.0.1:9443/app/"}
// The answers of one reply share the model's room (#1976), and only a request
// the user heard whole can be answered (#1978). So one that did not fit beside
// the others was not heard, and what an answer came to is always told whole.
import { ask, PERMISSIONS, press, taskBridge, voiceFeed, voiceOn, voiceSettings, waitingTask } from "./voiceTaskFixture.js";
import { expect, it } from "vitest";
import { threadCacheAddress } from "../src/core/conversationCache.js";
import { writeCached } from "../src/core/localCache.js";
import { bytesAsRead } from "../src/core/voiceAgent/listAnswers.js";
import { deviceId } from "./voiceBridgeFixture.js";

const ROOM = 4096;
/** What marks one answer off from the next, at most. */
const BETWEEN = 32;
/** What is kept free for each call of the fullest reply. */
const KEPT_FREE = 480;
const SHORT = "Three tries or five?";
const LONG = `May I delete the old bucket?\n${"It has the uploads of one more month. ".repeat(40)}`;
const together = (answers) => answers.reduce((sum, answer) => sum + bytesAsRead(answer), 0) + BETWEEN * (answers.length - 1);

const listed = Array.from({ length: 70 }, (_, at) => waitingTask(at + 10, `Repaint the railing along the north pier ${at}`, []));
const LISTS = Array.from({ length: 5 }, () => ["find_tasks", { project: "Build Relay" }]);

/** Every list was shortened, and says so. */
function expectShortened(lists) {
  for (const { total, rows, note } of lists) {
    expect(rows.length).toBeGreaterThan(0);
    expect(note).toContain(`${total - rows.length} more not shown. Ask again with offset ${rows.length}.`);
  }
}

const CHAT = { deviceId, entityId: "run-7", agentId: "agent-7", conversationId: "conversation-7", threadId: "thread-7" };
/** Where an ask can be raised, on a bridge with many tasks. */
const PLACES = {
  "on a task": async (body) => taskBridge(waitingTask(1, "Retry uploads", [ask("tc-1", body)]), ...listed),
  "in an agent's chat": async (body) => {
    const server = taskBridge(waitingTask(1, "Pick the logo", []), ...listed);
    server.add({ title: "Relay fixer", text: body.split("\n")[0], source: { kind: "agent", entity_id: CHAT.entityId, agent_id: CHAT.agentId, message_id: "message-7" },
      place: { project_id: "relay", agent_id: CHAT.agentId }, raised_by: { kind: "agent", agent_id: CHAT.agentId } });
    voiceFeed().projects = voiceFeed().projects.map((project) => ({ ...project, entity_id: CHAT.entityId,
      projectRoster: { agents: [{ id: CHAT.agentId, name: "Relay fixer", conversation_id: CHAT.conversationId, thread_id: CHAT.threadId }] } }));
    await writeCached(threadCacheAddress(CHAT), { thread_id: CHAT.threadId, deliveredSequence: 1,
      items: [{ type: "message", data: { id: "message-7", role: "assistant", sequence: 1, body } }] });
    return server;
  },
};
const waitingId = async (call) => (await call("list_requests")).rows[0].id;

it.each(Object.keys(PLACES))("doesn't count a request %s as heard when it did not fit beside long lists", async (place) => {
  const server = await PLACES[place](LONG);
  const call = await voiceOn(server);
  const id = await waitingId(call);
  const [read, ...lists] = await call.together(["read_task", { task: id }], ...LISTS);
  call.userSpeaks();
  expect(read).toMatchObject({ status: "looked_up", requests: [], note: expect.stringMatching(/not shown.*on its own/iu) });
  expect(JSON.stringify(read)).not.toContain("one more month");
  expectShortened(lists);
  expect(together([read, ...lists])).toBeLessThanOrEqual(ROOM);
  await expect(call("answer_request", { request: id, text: "Yes." })).resolves.toMatchObject({ error: "request_not_heard" });
  expect(server.answers).toEqual([]);

  // On its own there is room for all of it.
  const alone = await call.thenUserSpeaks("read_task", { task: id });
  expect(alone.requests).toEqual([{ id, request: LONG }]);
  await expect(call("answer_request", { request: id, text: "Yes." })).resolves.toEqual({ status: "answered" });
});

it.each(Object.keys(PLACES))("gives a short request %s whole beside long lists, and takes its answer", async (place) => {
  const server = await PLACES[place](SHORT);
  const call = await voiceOn(server);
  const id = await waitingId(call);
  const [read, ...lists] = await call.together(["read_task", { task: id }], ...LISTS);
  call.userSpeaks();
  expect(read.requests).toEqual([{ id, request: SHORT }]);
  expectShortened(lists);
  await expect(call("answer_request", { request: id, text: "Three." })).resolves.toEqual({ status: "answered" });
});

/** Answers the request beside as many lists as a reply can have, and says
 * what each came to. Where the user is asked, the lists do not wait for them. */
async function answeredBesideLists(server, beforeAnswer = () => {}) {
  const call = await voiceOn(server);
  await call.thenUserSpeaks("list_requests");
  const reply = call.together(["answer_request", { request: "#1", text: "Three." }], ...LISTS, ...LISTS.slice(3));
  if (voiceSettings().permissions.answer === "ask") {
    await new Promise((done) => { setTimeout(done, 400); });
    beforeAnswer();
    await press("[data-voice-choice]");
  } else beforeAnswer();
  const [outcome, ...lists] = await reply;
  expectShortened(lists);
  expect(together([outcome, ...lists])).toBeLessThanOrEqual(ROOM);
  expect(bytesAsRead(outcome)).toBeLessThanOrEqual(KEPT_FREE);
  return outcome;
}

it.each(PERMISSIONS)("says that a request was answered, beside long lists, on %s", async (permission) => {
  voiceSettings().permissions.answer = permission;
  const server = await PLACES["on a task"](SHORT);
  await expect(answeredBesideLists(server)).resolves.toEqual({ status: "answered" });
  expect(server.answers).toHaveLength(1);
});

it.each(PERMISSIONS)("says whole why an answer was not used, beside long lists, on %s", async (permission) => {
  voiceSettings().permissions.answer = permission;
  const server = await PLACES["on a task"](SHORT);
  const first = "Five, and wait a minute between them. ".repeat(40);
  const outcome = await answeredBesideLists(server, () => server.end(server.raisedWith("tc-1").id, { kind: "user" }, { text: first }));
  expect(outcome).toEqual({ error: "request_already_ended", hint: expect.stringMatching(/no longer waiting.*This answer was not used\.$/u),
    standing_answer: expect.stringMatching(/^Five, and wait a minute/u) });
});

it.each(PERMISSIONS)("says whole why the bridge refused an answer, beside long lists, on %s", async (permission) => {
  voiceSettings().permissions.answer = permission;
  const server = await PLACES["on a task"](SHORT);
  server.operations["alerts.answer"] = async () => {
    throw Object.assign(new Error("Not taken, for a long reason. ".repeat(40)), { error_code: "invalid_params", bridgeRefusal: true });
  };
  await expect(answeredBesideLists(server)).resolves.toMatchObject({ error: "answer_refused", hint: expect.stringContaining("Build did not take the answer: Not taken") });
});
