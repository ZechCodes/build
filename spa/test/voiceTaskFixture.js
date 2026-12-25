// Voice's tools on the app's own requests, over a bridge that answers for tasks
// and reviews. Import it first: it replaces modules the app loads.
import "fake-indexeddb/auto";
import { afterEach, beforeEach, vi } from "vitest";
import { comment, columns, task as wireTask } from "./trackerWireFixture.js";
import { deviceId, useVoiceBridge } from "./voiceBridgeFixture.js";
import { App } from "../src/appState.js";
import { deviceKey } from "../src/core/deviceKey.js";
import { writeCached } from "../src/core/localCache.js";
import { taskAddress, writeTaskRecord, writeTasksRecord } from "../src/core/trackerCache.js";
import { mountBuildVoiceTools } from "../src/core/voiceAgent/buildTools.js";
import { ownRequests } from "./voiceRequest.js";

const world = vi.hoisted(() => ({ feed: {}, settings: null, handler: null, tools: null }));

/** Opening a page changes the route, without drawing the page. */
vi.mock("../src/app.js", async () => {
  const state = await import("../src/appState.js");
  return { ...state, go: (route) => { state.App.route = route; return true; } };
});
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

/** The tasks and reviews on the bridge, and what it was asked. */
export function taskBridge(...details) {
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

/** Voice on a bridge whose task list the app holds, and none of the tasks.
 * `room` is how long an answer may be, when others share the reply. */
export async function voiceOn(server, { transport = "https", room } = {}) {
  await bridge.connect({ transport, answer: server.answer });
  await writeTasksRecord(deviceId, "relay", { tasks: [...server.tasks.values()].map(({ task }) => task), columns: columns() });
  unmount = mountBuildVoiceTools({ id: "account", current: () => true });
  await world.tools({ signal: new AbortController().signal });
  let heardAt = -Infinity;
  const call = (name, args = {}) => ownRequests(world.handler)({ name, arguments: args, heardAt, spokenSince: performance.now() },
    { signal: new AbortController().signal, isCurrent: () => true, approved: () => {}, waitForUser: (show) => show(), ...(room && { fit: async (packed) => packed(room) }) });
  /** The user speaks, after everything voice was given so far. */
  call.userSpeaks = () => { heardAt = performance.now(); };
  /** Voice looks something up for the user, who then speaks. */
  call.thenUserSpeaks = async (name, args) => {
    const answer = await call(name, args);
    call.userSpeaks();
    return answer;
  };
  return call;
}

/** What opening the task's page leaves in the cache. */
export const openPage = (detail, window = {}) => writeTaskRecord(deviceId, "relay", detail.task.id, { ...structuredClone(detail), ...window });

export const dialog = (selector) => vi.waitFor(() => {
  const found = document.querySelector(selector);
  if (!found) throw new Error(`${selector} is not on screen`);
  return found;
});
export const press = async (selector) => (await dialog(selector)).click();
export const askedOf = ({ rows }) => rows.map(({ name, request }) => [name, request]);

/** Every setting the user gave voice. */
export const voiceSettings = () => world.settings;
