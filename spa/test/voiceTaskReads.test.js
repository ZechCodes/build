// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://127.0.0.1:9443/app/"}
// Voice reading, answering and reviewing tasks through the app's own requests,
// to a bridge whose greeting is the real one. HTTPS carries a task read only in
// its plain form, so a task nobody had opened could not be read at all (#1950).
import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { comment, columns, task as wireTask } from "./trackerWireFixture.js";
import { deviceId, useVoiceBridge } from "./voiceBridgeFixture.js";
import { App } from "../src/appState.js";
import { deviceKey } from "../src/core/deviceKey.js";
import { writeCached } from "../src/core/localCache.js";
import { taskAddress, writeTaskRecord, writeTasksRecord } from "../src/core/trackerCache.js";
import { mountBuildVoiceTools } from "../src/core/voiceAgent/buildTools.js";

const world = vi.hoisted(() => ({ feed: {}, settings: null, handler: null, tools: null }));

vi.mock("../src/core/taskFeed.js", async (original) => ({
  ...await original(), subscribeFeed: (listener) => { listener(world.feed); return () => {}; },
}));
vi.mock("../src/core/conversationHost.js", async (original) => ({
  ...await original(), selectedConversationKey: () => null, subscribeConversation: () => () => {},
}));
vi.mock("../src/core/voiceAgent/settings.js", async (original) => ({
  ...await original(), readVoiceSettings: async () => world.settings, watchVoiceSettings: () => () => {},
}));
vi.mock("../src/core/voiceAgent/controller.js", () => ({ voiceController: {
  state: () => ({ connection: "live" }),
  setToolCallHandler: (handler, options) => { world.handler = handler; world.tools = options?.tools; },
} }));

const bridge = useVoiceBridge();
const TRANSPORTS = ["https", "webrtc"];
const PERMISSIONS = ["ask", "always"];
const project = { key: `${deviceId}:relay`, projectKey: deviceKey(deviceId, "relay"), id: "relay", projectId: "relay",
  name: "Build Relay", deviceId, kind: "project" };
const refusal = (error_code) => Object.assign(new Error(error_code), { error_code });
const everyTransport = (choices) => TRANSPORTS.flatMap((transport) => choices.map((choice) => [transport, choice]));

const ask = (id, body, over = {}) => comment({ id, body, author: { kind: "agent", agent_id: "agent-1" },
  mentions_user: true, ask_pending: true, ...over });

function waitingTask(number, title, asks) {
  const task = wireTask({ id: `task-${number}`, number, title, project_id: "relay", status: "in_progress", has_pending_asks: true });
  return { task, timeline: asks.map((entry) => ({ ...entry, task_id: task.id })) };
}

const publishedReview = (taskId, number, version = number) => ({
  id: `review-${taskId}`, task_id: taskId, version, mode: "pull_request",
  pull_request: { status: "open", latest_published_snapshot_id: `snapshot-${number}` },
  snapshots: Array.from({ length: number }, (_, index) => ({ id: `snapshot-${index + 1}`, number: index + 1, directories: [] })),
});

/** The tasks and reviews on the bridge, and what it was asked. */
function taskBridge(...details) {
  const tasks = new Map(details.map((detail) => [detail.task.id, detail]));
  const reviews = new Map();
  const comments = [];
  const reads = [];
  const failing = new Set();
  const operations = {
    "tasks.get": async (params) => {
      reads.push(params);
      if (failing.has(params.task_id)) throw refusal("unavailable");
      return structuredClone(tasks.get(params.task_id));
    },
    "tasks.comment": async (params) => {
      comments.push(params);
      return { comment: comment({ id: "tc-reply", task_id: params.task_id, body: params.body, reply_to: params.reply_to }) };
    },
    "tasks.review.get": async ({ task_id }) => {
      if (failing.has(`review of ${task_id}`)) throw refusal("unavailable");
      return { review: structuredClone(reviews.get(task_id) ?? null) };
    },
  };
  const answer = async (method, params) => {
    if (!Object.hasOwn(operations, method)) throw refusal("unavailable");
    return operations[method](params);
  };
  return { answer, tasks, reviews, comments, reads, failing, operations };
}

let unmount;
beforeEach(() => {
  App.route = { name: "inbox" };
  world.feed = { devices: { [deviceId]: { listKnowledge: { projects: { present: true }, workspaces: { present: true } }, resolutionReady: true } },
    items: [], runs: [], workspaces: [], projects: [project] };
  world.settings = { enabled: true, revision: 1, provider: { deviceId }, shareAcrossDevices: false,
    permissions: { lookup: "always", navigate: "always", answer: "always", verdict: "always" } };
});
afterEach(() => {
  unmount?.();
  document.body.replaceChildren();
});

/** Voice on a bridge whose task list the app holds, and none of the tasks. */
async function voiceOn(server, { transport = "https" } = {}) {
  await bridge.connect({ transport, answer: server.answer });
  await writeTasksRecord(deviceId, "relay", { tasks: [...server.tasks.values()].map(({ task }) => task), columns: columns() });
  unmount = mountBuildVoiceTools({ id: "account", current: () => true });
  await world.tools({ signal: new AbortController().signal });
  return (name, args = {}) => world.handler({ name, arguments: args },
    { signal: new AbortController().signal, isCurrent: () => true, approved: () => {}, waitForUser: (show) => show() });
}

/** What opening the task's page leaves in the cache. */
const openPage = (detail, window = {}) => writeTaskRecord(deviceId, "relay", detail.task.id, { ...structuredClone(detail), ...window });

const dialog = (selector) => vi.waitFor(() => {
  const found = document.querySelector(selector);
  if (!found) throw new Error(`${selector} is not on screen`);
  return found;
});
const press = async (selector) => (await dialog(selector)).click();
const askedOf = ({ rows }) => rows.map(({ name, request }) => [name, request]);

it.each(everyTransport(["never opened", "opened"]))("reads a task over %s that was %s", async (transport, before) => {
  const detail = waitingTask(7, "Retry uploads", [ask("tc-1", "Three tries or five?")]);
  const server = taskBridge(detail);
  const call = await voiceOn(server, { transport });
  if (before === "opened") await openPage(detail);

  await expect(call("read_task", { task: "retry uploads" })).resolves.toMatchObject({
    status: "looked_up", number: 7, title: "Retry uploads", comments: [{ role: "other", text: "Three tries or five?" }],
  });
  expect(server.reads).toEqual(before === "opened" ? [] : [{ task_id: "task-7" }]);
});

it.each(everyTransport(PERMISSIONS))("answers a request over %s with %s permission, on a task never opened", async (transport, permission) => {
  world.settings.permissions.answer = permission;
  const server = taskBridge(waitingTask(7, "Retry uploads", [ask("tc-1", "Three tries or five?")]));
  const call = await voiceOn(server, { transport });

  const answered = call("answer_request", { request: "retry uploads", text: "Three." });
  if (permission === "ask") {
    expect((await dialog("#voice-action-scrim")).textContent).toContain("Three tries or five?");
    expect(server.comments).toEqual([]);
    await press("[data-voice-choice]");
  }
  await expect(answered).resolves.toEqual({ status: "answered" });
  expect(server.comments).toEqual([expect.objectContaining({ task_id: "task-7", reply_to: "tc-1", body: "Three." })]);
});

it.each(TRANSPORTS)("asks the user to confirm a verdict over %s on a task never opened", async (transport) => {
  const server = taskBridge(waitingTask(7, "Retry uploads", []));
  server.reviews.set("task-7", publishedReview("task-7", 2));
  const call = await voiceOn(server, { transport });

  const verdict = call("submit_verdict", { task: "retry uploads", revision: 2, verdict: "approve" });
  expect((await dialog("#confirm-scrim")).textContent).toContain("revision 2");
  await press("#confirm-scrim [data-confirm-cancel]");
  await expect(verdict).resolves.toEqual({ error: "declined" });
});

it.each(TRANSPORTS)("lists every request over %s, whether or not its task was opened", async (transport) => {
  const opened = waitingTask(1, "Pick the logo", [ask("tc-1", "Blue or green?")]);
  const unopened = waitingTask(2, "Delete snapshots", [ask("tc-2", "All of them?"), ask("tc-3", "Tonight?")]);
  const quiet = waitingTask(3, "Sort the shelf", []);
  quiet.task.has_pending_asks = false;
  const server = taskBridge(opened, unopened, quiet);
  const call = await voiceOn(server, { transport });
  await openPage(opened);

  const answer = await call("list_requests");
  expect(askedOf(answer)).toEqual(expect.arrayContaining([
    ["Pick the logo", "Blue or green?"], ["Delete snapshots", "All of them?"], ["Delete snapshots", "Tonight?"]]));
  expect(answer.rows).toHaveLength(3);
  expect(answer).toMatchObject({ status: "looked_up", total: 3 });
  expect(answer.note).toBeUndefined();
  expect(server.reads).toEqual([{ task_id: "task-2" }]);
});

/** Saved copies holding only one of a task's two requests. */
const INCOMPLETE_COPIES = {
  "stops at the page's first comments": { has_more: true, next_cursor: "older" },
  "is older than the task list": { task: { updated_at: "2026-08-21T11:00:00Z" } },
  "sync marked as out of date": { stale: true },
};
it.each(Object.keys(INCOMPLETE_COPIES))("lists every request of a task whose saved copy %s", async (kind) => {
  const waiting = waitingTask(1, "Pick the logo", [ask("tc-1", "Blue or green?"), ask("tc-2", "Which font?")]);
  waiting.task.updated_at = "2026-08-21T12:00:00Z";
  const call = await voiceOn(taskBridge(waiting));
  const { task, ...window } = INCOMPLETE_COPIES[kind];
  await writeCached(taskAddress(deviceId, "relay", "task-1"),
    { ...window, task: { ...waiting.task, ...task }, timeline: waiting.timeline.slice(1) });

  const answer = await call("list_requests");
  expect(askedOf(answer).map(([, request]) => request)).toEqual(["Blue or green?", "Which font?"]);
  expect(answer.note).toBeUndefined();
});

it("leaves out a task that is no longer waiting", async () => {
  const done = waitingTask(1, "Pick the logo", [ask("tc-1", "Blue or green?")]);
  const server = taskBridge(done);
  const call = await voiceOn(server);
  server.tasks.set("task-1", { task: { ...done.task, has_pending_asks: false }, timeline: [ask("tc-1", "Blue or green?", { ask_pending: false })] });
  await expect(call("list_requests")).resolves.toEqual({ status: "looked_up", total: 0, rows: [] });
});

it("names a waiting task it could not read, and says its request is missing", async () => {
  const server = taskBridge(waitingTask(1, "Pick the logo", [ask("tc-1", "Blue or green?")]),
    waitingTask(2, "Delete snapshots", [ask("tc-2", "All of them?")]));
  server.failing.add("task-2");
  const call = await voiceOn(server);

  const answer = await call("list_requests");
  expect(answer.note).toMatch(/could not read/iu);
  expect(answer.rows).toEqual([expect.objectContaining({ name: "Pick the logo", request: "Blue or green?" }),
    expect.objectContaining({ name: "Delete snapshots", waiting_on_user: true })]);
});

it.each(TRANSPORTS)("doesn't wait on a task that is never answered over %s", async (transport) => {
  const opened = waitingTask(1, "Pick the logo", [ask("tc-1", "Blue or green?")]);
  const server = taskBridge(opened, waitingTask(2, "Delete snapshots", [ask("tc-2", "All of them?")]));
  const asked = Promise.withResolvers();
  server.operations["tasks.get"] = () => { asked.resolve(); return new Promise(() => {}); };
  const call = await voiceOn(server, { transport });
  await openPage(opened);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const answered = call("list_requests");
    await asked.promise;
    // Voice gives up on the whole request after 12 seconds.
    await vi.advanceTimersByTimeAsync(8_000);
    await expect(answered).resolves.toMatchObject({ note: expect.stringMatching(/could not read/iu),
      rows: [{ name: "Pick the logo", request: "Blue or green?" }, { name: "Delete snapshots", waiting_on_user: true }] });
  } finally {
    vi.useRealTimers();
  }
});

it("answers a listed request by its ID, and says so when it can't be read again", async () => {
  const asked = waitingTask(1, "Pick the logo", [ask("tc-1", "Blue or green?"), ask("tc-2", "Which font?")]);
  const server = taskBridge(asked);
  const call = await voiceOn(server);
  const { rows } = await call("list_requests");
  const { id } = rows.find(({ request }) => request === "Which font?");
  await openPage({ ...asked, timeline: [] }, { has_more: true, next_cursor: "older" });
  server.failing.add("task-1");
  await expect(call("open_request", { request: id })).resolves.toEqual({ error: "request_not_read", hint: expect.stringMatching(/could not read/iu) });
  server.failing.clear();
  await expect(call("answer_request", { request: id, text: "Serif." })).resolves.toEqual({ status: "answered" });
  expect(server.comments).toEqual([expect.objectContaining({ task_id: "task-1", reply_to: "tc-2" })]);
});

it("says it could not read a task, rather than that anything changed", async () => {
  const server = taskBridge(waitingTask(1, "Pick the logo", [ask("tc-1", "Blue or green?")]));
  server.failing.add("task-1");
  server.reviews.set("task-1", publishedReview("task-1", 1));
  const call = await voiceOn(server);
  const could = expect.stringMatching(/could not read/iu);

  await expect(call("read_task", { task: "#1" })).resolves.toEqual({ error: "task_not_read", hint: could });
  await expect(call("answer_request", { request: "#1", text: "Blue." })).resolves.toMatchObject({ error: "request_not_read", hint: could });
  await expect(call("submit_verdict", { task: "#1", revision: 1, verdict: "approve" })).resolves.toEqual({ error: "review_not_read", hint: could });
  expect(server.comments).toEqual([]);
});

it("says it could not read a review, or that there is none", async () => {
  const server = taskBridge(waitingTask(1, "Pick the logo", []));
  const call = await voiceOn(server);
  const verdict = { task: "#1", revision: 1, verdict: "approve" };
  await expect(call("submit_verdict", verdict)).resolves.toMatchObject({ error: "review_not_open" });
  await expect(call("read_review", { task: "#1" })).resolves.toMatchObject({ error: "no_review" });
  server.failing.add("review of task-1");
  await expect(call("submit_verdict", verdict)).resolves.toMatchObject({ error: "review_not_read" });
  await expect(call("read_review", { task: "#1" })).resolves.toMatchObject({ error: "review_not_read" });
  await expect(call("navigate", { kind: "review", name: "#1", revision: 1 })).resolves.toMatchObject({ error: "review_not_read" });
});

it("sends no reply when the request changes, or can't be read, after the user approves", async () => {
  world.settings.permissions.answer = "ask";
  const asked = waitingTask(1, "Pick the logo", [ask("tc-1", "Blue or green?")]);
  const server = taskBridge(asked);
  const call = await voiceOn(server);
  const answerWhile = async (change) => {
    const answered = call("answer_request", { request: "#1", text: "Blue." });
    await dialog("#voice-action-scrim");
    change();
    await press("[data-voice-choice]");
    return answered;
  };
  await expect(answerWhile(() => server.failing.add("task-1"))).resolves.toMatchObject({ error: "request_not_read" });
  server.failing.clear();
  await expect(answerWhile(() => server.tasks.set("task-1", waitingTask(1, "Pick the logo", [ask("tc-1", "Red or black?")]))))
    .resolves.toMatchObject({ error: "request_changed" });
  expect(server.comments).toEqual([]);
});

it("submits no verdict on a revision other than the one the user heard", async () => {
  const server = taskBridge(waitingTask(1, "Pick the logo", []));
  server.reviews.set("task-1", publishedReview("task-1", 2));
  const call = await voiceOn(server);
  await expect(call("submit_verdict", { task: "#1", revision: 1, verdict: "approve" }))
    .resolves.toEqual({ error: "not_the_latest_revision", hint: expect.stringContaining("revision 2") });
  expect(document.querySelector("#confirm-scrim")).toBeNull();

  const verdict = call("submit_verdict", { task: "#1", revision: 2, verdict: "approve" });
  await dialog("#confirm-scrim");
  server.reviews.set("task-1", publishedReview("task-1", 3));
  await press("#confirm-scrim [data-confirm-ok]");
  await expect(verdict).resolves.toMatchObject({ error: "review_changed" });
});

it("submits no verdict when another review replaces the one the user approved", async () => {
  const server = taskBridge(waitingTask(1, "Pick the logo", []));
  const review = publishedReview("task-1", 1);
  server.reviews.set("task-1", review);
  const call = await voiceOn(server);
  const verdict = call("submit_verdict", { task: "#1", revision: 1, verdict: "approve" });
  await dialog("#confirm-scrim");
  server.reviews.set("task-1", { ...review, version: 2, pull_request: { status: "open", latest_published_snapshot_id: "snapshot-other" },
    snapshots: [{ id: "snapshot-other", number: 1, directories: [] }] });
  await press("#confirm-scrim [data-confirm-ok]");
  await expect(verdict).resolves.toMatchObject({ error: "review_changed" });
});

it("still asks the user when the request can't be read a second time, and checks it before replying", async () => {
  world.settings.permissions.answer = "ask";
  const asked = waitingTask(1, "Pick the logo", [ask("tc-1", "Blue or green?")]);
  const server = taskBridge(asked);
  const call = await voiceOn(server);
  const readTask = server.operations["tasks.get"];
  // The task changes, and can't be read again, just after voice has read it.
  server.operations["tasks.get"] = async (params) => {
    const answer = await readTask(params);
    server.failing.add("task-1");
    await writeTasksRecord(deviceId, "relay", { tasks: [{ ...asked.task, updated_at: "2026-08-21T12:00:00Z" }], columns: columns() });
    return answer;
  };
  const answered = call("answer_request", { request: "#1", text: "Blue." });
  await dialog("#voice-action-scrim");
  await press("[data-voice-choice]");
  await expect(answered).resolves.toMatchObject({ error: "request_not_read" });
  expect(server.comments).toEqual([]);
});
