// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://127.0.0.1:9443/app/"}
// An answer goes only to a request voice gave the user before they last spoke.
// Otherwise "Three." could land on a question that replaced the one they heard,
// or on one shown on screen that nobody read out (#1950).
import { ask, askedOf, dialog, everyTransport, openPage, PERMISSIONS, press, taskBridge,
  voiceOn, voiceSettings, waitingTask } from "./voiceTaskFixture.js";
import { expect, it } from "vitest";
import { columns } from "./trackerWireFixture.js";
import { deviceId } from "./voiceBridgeFixture.js";
import { writeTasksRecord } from "../src/core/trackerCache.js";

const TRIES = "Three tries or five?";
const SERVERS = "How many servers may I delete?";
const retry = (...asks) => waitingTask(1, "Retry uploads", asks);
const readAgain = expect.stringMatching(/read/iu);

/** The task's request is settled elsewhere, the agent asks another, and the task list syncs. */
async function replaceRequest(server) {
  const next = retry(ask("tc-1", TRIES, { ask_pending: false }), ask("tc-9", SERVERS));
  next.task.updated_at = "2026-08-21T12:00:00Z";
  server.tasks.set("task-1", next);
  await writeTasksRecord(deviceId, "relay", { tasks: [next.task], columns: columns() });
}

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
  const server = taskBridge(retry(ask("tc-1", TRIES)));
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
  const server = taskBridge(asked);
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
  const server = taskBridge(retry(ask("tc-1", TRIES)));
  const call = await voiceOn(server);
  await call.thenUserSpeaks("read_task", { task: "#1" });
  await expect(call("answer_request", { request: "#1", text: "Three." })).resolves.toEqual({ status: "answered" });
});

it("doesn't count a request that was reworded after the user heard it", async () => {
  const server = taskBridge(retry(ask("tc-1", TRIES)));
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
  const server = taskBridge(retry(ask("tc-1", TRIES)));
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
  const server = taskBridge(retry(ask("tc-1", TRIES)));
  const call = await voiceOn(server);
  const listed = call("list_requests");
  await press("#voice-action-scrim [data-voice-cancel]");
  await expect(listed).resolves.toEqual({ error: "declined" });
  call.userSpeaks();
  await expect(call("answer_request", { request: "#1", text: "Three." })).resolves.toMatchObject({ error: "request_changed" });
});

it("remembers what the user heard after they open another page", async () => {
  const server = taskBridge(retry(ask("tc-1", TRIES)));
  const call = await voiceOn(server);
  const { rows: [{ id }] } = await call.thenUserSpeaks("list_requests");
  await expect(call("navigate", { name: "Build Relay", kind: "project" })).resolves.toEqual({ status: "opened" });
  await expect(call("answer_request", { request: id, text: "Three." })).resolves.toEqual({ status: "answered" });
  await expect(call("answer_request", { request: "#1", text: "Three." })).resolves.toEqual({ status: "answered" });
});

it("never suggests another name for a request that is gone", async () => {
  const server = taskBridge(retry(ask("tc-1", TRIES)));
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
  const server = taskBridge(...manyWaiting());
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
  const server = taskBridge(...manyWaiting());
  const call = await voiceOn(server);
  const pages = await everyPage(call, () => writeTasksRecord(deviceId, "relay",
    { tasks: [...server.tasks.values()].reverse().map(({ task }) => task).slice(0, WAITING - 1), columns: columns() }));
  expect(numbersOn(pages)).toEqual(everyNumber);
});

it("reads the requests afresh when the list is asked for again", async () => {
  const server = taskBridge(retry(ask("tc-1", TRIES)));
  const call = await voiceOn(server);
  await call("list_requests");
  await replaceRequest(server);
  await expect(call("list_requests")).resolves.toMatchObject({ rows: [{ request: SERVERS }] });
});

it("reads the requests afresh once the settings change what voice may see", async () => {
  const server = taskBridge(...manyWaiting());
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
  const call = await voiceOn(taskBridge(retry(...many)));
  const pages = await everyPage(call);
  expect(new Set(pages.flatMap(askedOf).map(([, request]) => request)).size).toBe(108);
  expect(pages.length).toBeGreaterThan(1);
});
