// Voice's tools on the app's own requests, over a bridge that answers for tasks
// and reviews. Import it first: it replaces modules the app loads.
import "fake-indexeddb/auto";
import { afterEach, beforeEach, vi } from "vitest";
import { comment, columns, task as wireTask } from "./trackerWireFixture.js";
import { deviceId, useVoiceBridge } from "./voiceBridgeFixture.js";
import { App } from "../src/appState.js";
import { startAlertSync } from "../src/core/alertSync.js";
import { alertsFor } from "../src/core/voiceAgent/alertRequests.js";
import { deviceKey } from "../src/core/deviceKey.js";
import { chatRowKey, taskConversationKey } from "../src/core/inboxConversations.js";
import { writeCached } from "../src/core/localCache.js";
import { dismissAllNotices } from "../src/core/notify.js";
import { taskAddress, writeTaskRecord, writeTasksRecord } from "../src/core/trackerCache.js";
import { mountBuildVoiceTools } from "../src/core/voiceAgent/buildTools.js";
import { createToolDispatch } from "../src/core/voiceAgent/toolDispatch.js";
import { ownRequests, steadyCall } from "./voiceRequest.js";

const world = vi.hoisted(() => ({ feed: {}, settings: null, handler: null, tools: null, chat: null }));

/** Opening a page changes the route, without drawing the page. */
vi.mock("../src/app.js", async () => {
  const state = await import("../src/appState.js");
  return { ...state, go: (route) => { state.App.route = route; return true; } };
});
vi.mock("../src/core/taskFeed.js", async (original) => ({
  ...await original(), subscribeFeed: (listener) => { listener(world.feed); return () => {}; },
}));
vi.mock("../src/core/conversationHost.js", async (original) => ({
  ...await original(), selectedConversationKey: () => world.chat?.key ?? null, selectedChatPlace: () => world.chat?.place ?? null,
  subscribeConversation: () => () => {},
}));
vi.mock("../src/core/voiceAgent/settings.js", async (original) => ({
  ...await original(), readVoiceSettings: async () => world.settings, watchVoiceSettings: () => () => {},
}));
vi.mock("../src/core/voiceAgent/controller.js", () => ({ voiceController: {
  state: () => ({ connection: "live" }),
  setToolCallHandler: (handler, options) => { world.handler = handler; world.tools = options?.tools; },
} }));

const bridge = useVoiceBridge();
export const TRANSPORTS = ["https", "webrtc"];
export const PERMISSIONS = ["ask", "always"];
const project = { key: `${deviceId}:relay`, projectKey: deviceKey(deviceId, "relay"), id: "relay", projectId: "relay",
  name: "Build Relay", deviceId, kind: "project" };
const refusal = (error_code) => Object.assign(new Error(error_code), { error_code });
export const everyTransport = (choices) => TRANSPORTS.flatMap((transport) => choices.map((choice) => [transport, choice]));

export const ask = (id, body, over = {}) => comment({ id, body, author: { kind: "agent", agent_id: "agent-1" },
  mentions_user: true, ask_pending: true, ...over });

export function waitingTask(number, title, asks) {
  const task = wireTask({ id: `task-${number}`, number, title, project_id: "relay", status: "in_progress", has_pending_asks: true });
  return { task, timeline: asks.map((entry) => ({ ...entry, task_id: task.id })) };
}

export const publishedReview = (taskId, number, version = number) => ({
  id: `review-${taskId}`, task_id: taskId, version, mode: "pull_request",
  pull_request: { status: "open", latest_published_snapshot_id: `snapshot-${number}` },
  snapshots: Array.from({ length: number }, (_, index) => ({ id: `snapshot-${index + 1}`, number: index + 1, directories: [] })),
});

/** What `tasks.get` and the task list say of a task's asks once `entry`'s alert ends. */
function endAsk({ task, timeline }, commentId) {
  const entry = timeline.find(({ id }) => id === commentId);
  if (entry) entry.ask_pending = false;
  task.has_pending_asks = timeline.some(({ ask_pending }) => ask_pending);
}

const firstLine = (body) => [...body.split("\n")[0]].slice(0, 200).join("");

/** Goes up over every bridge of a run, whose alerts all reach one cache. */
let revision = 100;

/** The alert a bridge raises for one asking comment. */
const raisedBy = ({ task }, entry) => ({
  kind: "ask", state: "open", title: task.title, text: firstLine(entry.body),
  source: { kind: "task", task_id: task.id, number: task.number, comment_id: entry.id },
  place: { project_id: task.project_id, task_ids: [task.id] },
  raised_by: entry.author, holder: { kind: "user" }, created_at: entry.created_at,
});

/** The alerts of a bridge: one for each asking comment, and any put in by hand.
 * As on the real one, only an answer to the alert ends it. A comment does not. */
function alertsOf(tasks) {
  const alerts = new Map();
  const answers = [];
  const replies = new Map();
  const keep = (alert) => { alerts.set(alert.id, { ...alert, revision: ++revision }); return alerts.get(alert.id); };
  const add = (alert) => keep({ id: `al-${revision}`, kind: "ask", state: "open", holder: { kind: "user" },
    created_at: "2026-12-24T08:00:00Z", ...alert });
  for (const detail of tasks.values()) {
    for (const entry of detail.timeline.filter(({ ask_pending }) => ask_pending)) add(raisedBy(detail, entry));
  }
  function end(alertId, by, { option_ids, text } = {}) {
    const held = alerts.get(alertId);
    const alert = keep({ ...held, state: "answered", resolution: { by, at: "2026-12-24T09:00:00Z", option_ids, text } });
    if (held.source.kind === "task" && tasks.has(held.source.task_id)) endAsk(tasks.get(held.source.task_id), held.source.comment_id);
    return structuredClone(alert);
  }
  const operations = {
    "alerts.list": async () => ({ next_cursor: null, revision,
      alerts: structuredClone([...alerts.values()].filter(({ state }) => state === "open")) }),
    "alerts.answer": async (params) => {
      answers.push(params);
      const { alert_id: alertId, operation_id: operationId, ...answer } = params;
      if (replies.has(operationId)) return structuredClone(replies.get(operationId));
      const held = alerts.get(alertId);
      if (!held) throw refusal("not_found");
      if (held.state !== "open") return { alert: structuredClone(held), applied: false };
      const reply = { alert: end(alertId, { kind: "user" }, answer), applied: true };
      replies.set(operationId, reply);
      return structuredClone(reply);
    },
  };
  /** The alert raised with a comment or message. */
  const raisedWith = (id) => [...alerts.values()].find(({ source }) => [source.comment_id, source.message_id].includes(id));
  return { alerts, answers, add, end, raisedWith, operations };
}

/** The tasks and reviews on a bridge from before alerts, and what it was asked.
 * There a comment on the task is the answer. */
export const olderTaskBridge = (...details) => ({ ...bridgeOf(details, {}), without: ["alerts.v1"] });

/** The same on a bridge that keeps alerts, with those it holds. */
export function taskBridge(...details) {
  const held = alertsOf(new Map(details.map((detail) => [detail.task.id, detail])));
  return { ...held, ...bridgeOf(details, held.operations) };
}

function bridgeOf(details, served) {
  const tasks = new Map(details.map((detail) => [detail.task.id, detail]));
  const reviews = new Map();
  const comments = [];
  const reads = [];
  const failing = new Set();
  const operations = {
    ...served,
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
let stopAlerts;
beforeEach(() => {
  App.route = { name: "inbox" };
  world.chat = null;
  world.feed = { devices: { [deviceId]: { listKnowledge: { projects: { present: true }, workspaces: { present: true } }, resolutionReady: true } },
    items: [], runs: [], workspaces: [], projects: [project] };
  world.settings = { enabled: true, revision: 1, provider: { deviceId }, shareAcrossDevices: false,
    permissions: { lookup: "always", navigate: "always", answer: "always", verdict: "always" } };
});
afterEach(() => {
  unmount?.();
  stopAlerts?.();
  // A notice left up would go away on its own timer, after the page is gone.
  dismissAllNotices();
  document.body.replaceChildren();
});

/** The app has the alerts its bridge listed, as it does moments after connecting. */
const alertsCached = ({ alerts }) => vi.waitFor(async () => {
  const open = [...alerts.values()].filter(({ state, kind, holder }) => state === "open" && kind === "ask" && holder.kind === "user");
  const { asks, everywhere } = await alertsFor([deviceId]);
  if (!everywhere || asks.length !== open.length) throw new Error("the alerts are not cached yet");
}, { timeout: 5000 });

/** Voice on a bridge whose task list the app holds. The app has the tasks
 * themselves only where alerts are kept, and not with `saved: false`.
 * `room` is how long an answer may be, when others share the reply. */
export async function voiceOn(server, { transport = "https", saved = Boolean(server.alerts), room } = {}) {
  stopAlerts = startAlertSync();
  await bridge.connect({ transport, answer: server.answer, without: server.without });
  if (server.alerts) await alertsCached(server);
  await writeTasksRecord(deviceId, "relay", { tasks: [...server.tasks.values()].map(({ task }) => task), columns: columns() });
  if (saved) await Promise.all([...server.tasks.values()].map((detail) => openPage(detail)));
  unmount = mountBuildVoiceTools({ id: "account", current: () => true });
  await world.tools({ signal: new AbortController().signal });
  let heardAt = -Infinity;
  const call = (name, args = {}, controls = room && { fit: async (packed) => packed(room) }, heard = {}) =>
    ownRequests(world.handler)({ name, arguments: args, heardAt, spokenSince: performance.now(), ...heard }, steadyCall(controls));
  /** The user speaks, after everything voice was given so far. */
  call.userSpeaks = () => { heardAt = performance.now(); };
  call.heard = () => ({ heardAt });
  call.handler = world.handler;
  /** Voice looks something up for the user, who then speaks. */
  call.thenUserSpeaks = async (name, args) => {
    const answer = await call(name, args);
    call.userSpeaks();
    return answer;
  };
  const tools = createToolDispatch({ handler: ownRequests(world.handler), signal: new AbortController().signal,
    isLive: () => true, isHeld: () => false, isRegistered: () => true });
  let replies = 0;
  /** Makes calls of one reply of the model's, whose answers share its room. */
  call.reply = () => {
    const responseId = `resp_${replies += 1}`;
    let made = 0;
    return (name, args = {}) => tools.dispatch({ id: `${responseId}-${made += 1}`, responseId, name, arguments: args,
      heardAt, spokenSince: performance.now() });
  };
  call.together = (...calls) => {
    const reply = call.reply();
    return Promise.all(calls.map(([name, args]) => reply(name, args)));
  };
  return call;
}

/** What opening the task's page leaves in the cache. */
export const openPage = (detail, window = {}) => writeTaskRecord(deviceId, "relay", detail.task.id, { ...structuredClone(detail), ...window });

export const dialog = (selector) => vi.waitFor(() => {
  const found = document.querySelector(selector);
  if (!found) throw new Error(`${selector} is not on screen`);
  return found;
}, { timeout: 5_000 });
export const press = async (selector) => (await dialog(selector)).click();
export const askedOf = ({ rows }) => rows.map(({ name, request }) => [name, request]);

/** The lists the app's pages and voice share. */
export const voiceFeed = () => world.feed;

/** The chat the user opened: an agent's by its ID, or a task's. */
export const openAgentChat = (agentId, on = deviceId) => {
  world.chat = { key: chatRowKey(deviceKey(on, "relay"), agentId), place: { kind: "agent", deviceId: on, agentId } };
};
export const openTaskChat = ({ task }, on = deviceId) => {
  world.chat = { key: taskConversationKey({ projectKey: deviceKey(on, "relay"), taskId: task.id }), place: { kind: "task", deviceId: on, taskId: task.id } };
};

/** Every setting the user gave voice. */
export const voiceSettings = () => world.settings;
