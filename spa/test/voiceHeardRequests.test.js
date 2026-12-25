// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://127.0.0.1:9443/app/"}
// An answer goes only to a request voice gave the user before they last spoke.
// Otherwise "Three." could land on a question that replaced the one they heard,
// or on one shown on screen that nobody read out (#1950).
import { ask, askedOf, dialog, everyTransport, openPage, PERMISSIONS, press, olderTaskBridge,
  voiceOn, voiceSettings, waitingTask } from "./voiceTaskFixture.js";
import { expect, it } from "vitest";
import { columns } from "./trackerWireFixture.js";
import { deviceId } from "./voiceBridgeFixture.js";
import { writeTasksRecord } from "../src/core/trackerCache.js";

const TRIES = "Three tries or five?";
const SERVERS = "How many servers may I delete?";
const retry = (...asks) => waitingTask(1, "Retry uploads", asks);
const readAgain = expect.stringMatching(/read/iu);

/** The task now holds these comments, and the task list syncs. */
async function nowAsks(server, ...asks) {
  const next = retry(...asks);
  next.task.updated_at = "2026-08-21T12:00:00Z";
  server.tasks.set("task-1", next);
  await writeTasksRecord(deviceId, "relay", { tasks: [next.task], columns: columns() });
}
/** The task's request is settled elsewhere and the agent asks another. */
const replaceRequest = (server) => nowAsks(server, ask("tc-1", TRIES, { ask_pending: false }), ask("tc-9", SERVERS));

/** Answers, pressing Continue when the user is asked first. */
async function answerApproved(call, request, text) {
  const answered = call("answer_request", { request, text });
  if (voiceSettings().permissions.answer === "ask") {
    expect((await dialog("#voice-action-scrim")).textContent).toContain(text);
    await press("[data-voice-choice]");
  }
  return answered;
}

/** How the model names the request: each is tried in turn while the user says nothing more. */
const NAMED = {
  name: () => ["#1"],
  ID: (id) => [id],
  "ID, then name": (id) => [id, "#1"],
};
const cases = everyTransport(PERMISSIONS).flatMap((pair) => Object.keys(NAMED).map((way) => [...pair, way]));

it.each(cases)("sends nothing to a request that replaced the one the user heard, over %s on %s, by %s", async (transport, permission, way) => {
  voiceSettings().permissions.answer = permission;
  const server = olderTaskBridge(retry(ask("tc-1", TRIES)));
  const call = await voiceOn(server, { transport });
  const { rows: [heard] } = await call.thenUserSpeaks("list_requests");
  expect(heard.request).toBe(TRIES);
  await replaceRequest(server);

  for (const request of NAMED[way](heard.id)) {
    await expect(call("answer_request", { request, text: "Three." })).resolves.toEqual({
      error: "request_changed", hint: readAgain, choices: [expect.objectContaining({ request: SERVERS })] });
  }
  // Looking it up again does not make it something the user has answered.
  const { rows: [asked] } = await call("list_requests");
  await expect(call("answer_request", { request: asked.id, text: "Three." })).resolves.toMatchObject({ error: "request_changed" });
  expect(document.querySelector("#voice-action-scrim")).toBeNull();
  expect(server.comments).toEqual([]);

  call.userSpeaks();
  await expect(answerApproved(call, asked.id, "None.")).resolves.toEqual({ status: "answered" });
  expect(server.comments).toEqual([expect.objectContaining({ reply_to: "tc-9", body: "None." })]);
});

it.each(everyTransport(PERMISSIONS))("sends nothing to a request that is only on screen, over %s on %s", async (transport, permission) => {
  voiceSettings().permissions.answer = permission;
  const asked = retry(ask("tc-1", TRIES));
  const server = olderTaskBridge(asked);
  const call = await voiceOn(server, { transport });
  await openPage(asked);
  await expect(call("open_request", { request: "#1" })).resolves.toEqual({ status: "opened" });
  call.userSpeaks();

  await expect(call("answer_request", { request: "#1", text: "Three." })).resolves.toMatchObject({
    error: "request_changed", choices: [{ request: TRIES }] });
  expect(server.comments).toEqual([]);
  // The refusal gave voice the request, so the next answer may apply to it.
  call.userSpeaks();
  await expect(answerApproved(call, "#1", "Three.")).resolves.toEqual({ status: "answered" });
});

it("counts a request read out with its task", async () => {
  const server = olderTaskBridge(retry(ask("tc-1", TRIES)));
  const call = await voiceOn(server);
  await call.thenUserSpeaks("read_task", { task: "#1" });
  await expect(call("answer_request", { request: "#1", text: "Three." })).resolves.toEqual({ status: "answered" });
});

it("doesn't count a request that was reworded after the user heard it", async () => {
  const server = olderTaskBridge(retry(ask("tc-1", TRIES)));
  const call = await voiceOn(server);
  const { rows: [{ id }] } = await call.thenUserSpeaks("list_requests");
  await replaceRequest(server);
  server.tasks.get("task-1").timeline = [ask("tc-1", SERVERS, { task_id: "task-1" })];
  await expect(call("answer_request", { request: id, text: "Three." })).resolves.toMatchObject({
    error: "request_changed", choices: [{ request: SERVERS }] });
  expect(server.comments).toEqual([]);
});

it("counts a request in a refusal only when voice was given it", async () => {
  voiceSettings().permissions.lookup = "ask";
  const server = olderTaskBridge(retry(ask("tc-1", TRIES)));
  const call = await voiceOn(server);
  for (let time = 0; time < 2; time += 1) {
    const answer = await call("answer_request", { request: "#1", text: "Three." });
    expect(answer).toEqual({ error: "request_changed", hint: readAgain });
    call.userSpeaks();
  }
  expect(server.comments).toEqual([]);
});

it("doesn't count a list the user declined to share", async () => {
  voiceSettings().permissions.lookup = "ask";
  const server = olderTaskBridge(retry(ask("tc-1", TRIES)));
  const call = await voiceOn(server);
  const listed = call("list_requests");
  await press("#voice-action-scrim [data-voice-cancel]");
  await expect(listed).resolves.toEqual({ error: "declined" });
  call.userSpeaks();
  await expect(call("answer_request", { request: "#1", text: "Three." })).resolves.toMatchObject({ error: "request_changed" });
});

it("remembers what the user heard after they open another page", async () => {
  const server = olderTaskBridge(retry(ask("tc-1", TRIES)));
  const call = await voiceOn(server);
  const { rows: [{ id }] } = await call.thenUserSpeaks("list_requests");
  await expect(call("navigate", { name: "Build Relay", kind: "project" })).resolves.toEqual({ status: "opened" });
  await expect(call("answer_request", { request: id, text: "Three." })).resolves.toEqual({ status: "answered" });
  await expect(call("answer_request", { request: "#1", text: "Three." })).resolves.toEqual({ status: "answered" });
});

it("never suggests another name for a request that is gone", async () => {
  const server = olderTaskBridge(retry(ask("tc-1", TRIES)));
  const call = await voiceOn(server);
  const { rows: [{ id }] } = await call.thenUserSpeaks("list_requests");
  server.tasks.get("task-1").timeline = [ask("tc-1", TRIES, { ask_pending: false })];
  await writeTasksRecord(deviceId, "relay", { tasks: [{ ...server.tasks.get("task-1").task, updated_at: "2026-08-21T12:00:00Z" }], columns: columns() });
  const answer = await call("answer_request", { request: id, text: "Three." });
  expect(answer).toMatchObject({ error: "request_unavailable" });
  expect(answer.hint).not.toMatch(/name/iu);
});

/** More than one answer can hold. */
const WAITING = 30;
const everyNumber = Array.from({ length: WAITING }, (_, index) => index + 1);
const manyWaiting = () => Array.from({ length: WAITING }, (_, index) =>
  waitingTask(index + 1, `Task ${index + 1}`, [ask(`tc-${index + 1}`, `Question ${index + 1}?`)]));

async function everyPage(call, between = () => {}) {
  const pages = [];
  let offset = 0;
  while (offset !== undefined) {
    const page = await call("list_requests", { offset });
    pages.push(page);
    offset = page.next_offset;
    await between();
  }
  return pages;
}
const numbersOn = (pages) => pages.flatMap(({ rows }) => rows.map(({ number }) => number));

it.each(["always", "ask"])("names each waiting task once across pages when one can't be read at first, with lookups on %s", async (lookup) => {
  voiceSettings().permissions.lookup = lookup;
  const server = olderTaskBridge(...manyWaiting());
  server.failing.add("task-3");
  const call = await voiceOn(server);
  const lookUp = async (...args) => {
    const listed = call(...args);
    if (lookup === "ask") await press("[data-voice-choice]");
    return listed;
  };
  const pages = await everyPage(lookUp, () => server.failing.clear());

  expect(numbersOn(pages)).toEqual(everyNumber);
  expect(pages[0].rows[2]).toMatchObject({ id: expect.stringMatching(/^task-/u), name: "Task 3", waiting_on_user: true });
  // Task 3's request was never read out, so no page passes for the whole list.
  expect(pages.length).toBeGreaterThan(1);
  for (const { note } of pages) expect(note).toContain("could not read what they ask");
});

it("names each waiting task once when the task list changes between pages", async () => {
  const server = olderTaskBridge(...manyWaiting());
  const call = await voiceOn(server);
  const pages = await everyPage(call, () => writeTasksRecord(deviceId, "relay",
    { tasks: [...server.tasks.values()].reverse().map(({ task }) => task).slice(0, WAITING - 1), columns: columns() }));
  expect(numbersOn(pages)).toEqual(everyNumber);
});

it("reads the requests afresh when the list is asked for again", async () => {
  const server = olderTaskBridge(retry(ask("tc-1", TRIES)));
  const call = await voiceOn(server);
  await call("list_requests");
  await replaceRequest(server);
  await expect(call("list_requests")).resolves.toMatchObject({ rows: [{ request: SERVERS }] });
});

it("reads the requests afresh once the settings change what voice may see", async () => {
  const server = olderTaskBridge(...manyWaiting());
  server.failing.add("task-1");
  const call = await voiceOn(server);
  await call("list_requests");
  const reads = server.reads.length;
  voiceSettings().revision += 1;
  await call("list_requests", { offset: 5 });
  expect(server.reads.length).toBeGreaterThan(reads);
});

it("reaches the end of a list of over 100 requests", async () => {
  const many = Array.from({ length: 108 }, (_, index) => ask(`tc-${index}`, `Question ${index}?`));
  const call = await voiceOn(olderTaskBridge(retry(...many)));
  const pages = await everyPage(call);
  expect(new Set(pages.flatMap(askedOf).map(([, request]) => request)).size).toBe(108);
  expect(pages.length).toBeGreaterThan(1);
});

/** Requests whose question comes at the end, after all a list shows of them. */
const longRequest = (question, words = 60) => `${"The upload fails now and then. ".repeat(words)}${question}`;
const LONG = longRequest(TRIES, 10);
/** More than one answer can hold. */
const TOO_LONG = longRequest(TRIES, 200);

it.each(everyTransport(PERMISSIONS))("doesn't count a request a list cut short, over %s on %s", async (transport, permission) => {
  voiceSettings().permissions.answer = permission;
  const server = olderTaskBridge(retry(ask("tc-1", LONG)));
  const call = await voiceOn(server, { transport });
  const listed = await call.thenUserSpeaks("list_requests");
  expect(listed.rows).toEqual([expect.objectContaining({ request_cut: true })]);
  expect(LONG.startsWith(listed.rows[0].request)).toBe(true);
  expect(listed.note).toMatch(/read_task/u);

  for (const request of ["#1", listed.rows[0].id]) {
    const refused = await call("answer_request", { request, text: "Three." });
    expect(refused).toEqual({ error: "request_changed", hint: readAgain, choices: [expect.objectContaining({ request: LONG })] });
    expect(refused.choices[0]).not.toHaveProperty("request_cut");
  }
  expect(server.comments).toEqual([]);
  // The refusal gave voice the whole request, so the next answer may apply to it.
  call.userSpeaks();
  await expect(answerApproved(call, "#1", "Three.")).resolves.toEqual({ status: "answered" });
});

it.each(["the task", "the request"])("reads a long request out whole when asked for %s", async (named) => {
  const server = olderTaskBridge(retry(ask("tc-1", LONG)));
  const call = await voiceOn(server);
  const { rows: [{ id }] } = await call.thenUserSpeaks("list_requests");
  const task = await call.thenUserSpeaks("read_task", { task: named === "the task" ? "#1" : id });
  expect(task.requests).toEqual([{ id, request: LONG }]);
  // It is not among the comments again, cut short.
  expect(task.comments).toEqual([]);
  await expect(call("answer_request", { request: id, text: "Three." })).resolves.toEqual({ status: "answered" });
});

it("doesn't mark a short request as cut", async () => {
  const call = await voiceOn(olderTaskBridge(retry(ask("tc-1", TRIES))));
  const { rows: [row], note } = await call("list_requests");
  expect(row).not.toHaveProperty("request_cut");
  expect(note).toBeUndefined();
});

it.each(everyTransport(PERMISSIONS))("never answers a request too long to read out, over %s on %s", async (transport, permission) => {
  voiceSettings().permissions.answer = permission;
  const server = olderTaskBridge(retry(ask("tc-1", TOO_LONG)));
  const call = await voiceOn(server, { transport });
  const { requests: [shown], note } = await call.thenUserSpeaks("read_task", { task: "#1" });
  expect(shown.request_cut).toBe(true);
  expect(note).toMatch(/open it in Build/iu);
  for (let time = 0; time < 2; time += 1) {
    const answer = await call.thenUserSpeaks("answer_request", { request: "#1", text: "Three." });
    expect(answer).toEqual({ error: "request_too_long", hint: expect.stringMatching(/open it in Build/iu),
      choices: [expect.objectContaining({ request_cut: true })] });
  }
  expect(server.comments).toEqual([]);
});

it.each(everyTransport(PERMISSIONS))("sends nothing while another request on the task is unheard, over %s on %s", async (transport, permission) => {
  voiceSettings().permissions.answer = permission;
  const server = olderTaskBridge(retry(ask("tc-1", TRIES)));
  const call = await voiceOn(server, { transport });
  const { rows: [{ id }] } = await call.thenUserSpeaks("list_requests");
  await nowAsks(server, ask("tc-1", TRIES), ask("tc-9", SERVERS));

  // A reply to either clears both.
  await expect(call("answer_request", { request: id, text: "Three." })).resolves.toEqual({
    error: "request_changed", hint: readAgain, choices: [expect.objectContaining({ request: SERVERS })] });
  expect(document.querySelector("#voice-action-scrim")).toBeNull();
  expect(server.comments).toEqual([]);

  call.userSpeaks();
  await expect(answerApproved(call, id, "Three.")).resolves.toEqual({ status: "answered" });
  expect(server.comments).toEqual([expect.objectContaining({ reply_to: "tc-1", body: "Three." })]);
});

it("sends nothing when another request on the task is reworded while the user is asked", async () => {
  voiceSettings().permissions.answer = "ask";
  const server = olderTaskBridge(retry(ask("tc-1", TRIES), ask("tc-9", "Which region?")));
  const call = await voiceOn(server);
  const { rows: [{ id }] } = await call.thenUserSpeaks("list_requests");
  const answered = call("answer_request", { request: id, text: "Three." });
  await dialog("#voice-action-scrim");
  await nowAsks(server, ask("tc-1", TRIES), ask("tc-9", SERVERS));
  await press("[data-voice-choice]");
  await expect(answered).resolves.toMatchObject({ error: "request_changed" });
  expect(server.comments).toEqual([]);
});

it("reads out several long requests one by one, and counts only those it gave whole", async () => {
  const questions = ["Which region?", "Which day?", "Who signs it off?"].map((question) => longRequest(question));
  const server = olderTaskBridge(retry(...questions.map((body, index) => ask(`tc-${index + 1}`, body))));
  const call = await voiceOn(server);
  const { rows } = await call.thenUserSpeaks("list_requests");
  const task = await call.thenUserSpeaks("read_task", { task: "#1" });
  expect(task.requests.map(({ request }) => request)).toEqual(questions.slice(0, task.requests.length));
  expect(task.requests.length).toBeLessThan(questions.length);
  expect(task.note).toContain(`${questions.length - task.requests.length} more`);

  await expect(call("answer_request", { request: rows[0].id, text: "Europe." })).resolves.toMatchObject({ error: "request_changed" });
  for (const [index, { id }] of rows.entries()) {
    await expect(call.thenUserSpeaks("read_task", { task: id })).resolves.toMatchObject({ requests: [{ id, request: questions[index] }] });
  }
  await expect(call("answer_request", { request: rows[0].id, text: "Europe." })).resolves.toEqual({ status: "answered" });
});

it("says when it could not read what the task is asking", async () => {
  const waiting = retry(ask("tc-1", TRIES));
  const server = olderTaskBridge(waiting);
  const call = await voiceOn(server);
  await openPage(waiting, { has_more: true, next_cursor: "older" });
  server.failing.add("task-1");
  await expect(call("read_task", { task: "#1" })).resolves.toMatchObject({ status: "looked_up", note: expect.stringMatching(/could not read/iu) });
});

it("counts only the requests there was room for as given", async () => {
  const asks = ["Blue or green?", "North or south?", "Now or later?"].map((body, at) => waitingTask(at + 1, `Choose option ${at + 1}`, [ask(`tc-${at + 1}`, body)]));
  const server = olderTaskBridge(...asks);
  const call = await voiceOn(server, { room: 420 });
  const { total, rows, next_offset: next, note } = await call.thenUserSpeaks("list_requests");
  expect([total, rows.length, next]).toEqual([3, 1, 1]);
  expect(note).toContain("2 more not shown. Ask again with offset 1.");
  const heard = asks.findIndex(({ timeline: [{ body }] }) => body === rows[0].request) + 1;
  const unheard = [1, 2, 3].find((number) => number !== heard);
  await expect(call("answer_request", { request: `#${unheard}`, text: "Yes." })).resolves.toMatchObject({ error: expect.stringMatching(/^request_/u) });
  expect(server.comments).toEqual([]);
  await expect(call("answer_request", { request: `#${heard}`, text: "Yes." })).resolves.toEqual({ status: "answered" });
});

it("reads a task in the room there is, and says how to get the rest", async () => {
  const waiting = waitingTask(1, "Retry uploads", [ask("tc-1", TRIES)]);
  waiting.task.body = "word ".repeat(120);
  const call = await voiceOn(olderTaskBridge(waiting), { room: 480 });
  const answer = await call("read_task", { task: "#1" });
  expect(answer).toMatchObject({ requests: [{ request: TRIES }], body: "", note: expect.stringContaining("Read this task again on its own to get more.") });
});
