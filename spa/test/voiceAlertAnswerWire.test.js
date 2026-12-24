// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://127.0.0.1:9443/app/"}
// An ask answered by voice, against the bridge itself (#1978). An agent raises
// the asks with its own tools, voice reads them from the app's alert cache and
// answers one, and the bridge says what became of it: that alert ended, the
// agent was given the words once, and no comment was made. A stand-in that only
// recorded comments once hid that voice answered nothing.
import { voiceFeed, voiceOn } from "./voiceTaskFixture.js";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { dispatchChangeEvent } from "../src/core/changeEvents.js";
import { BRIDGE_FIXTURE_TEST_MS, BRIDGE_FIXTURE_WAIT_MS } from "./bridgeFixture.js";
import { startBridgeCalls } from "./sessionBridgeCalls.js";
import { deviceId } from "./voiceBridgeFixture.js";

const SOON = { timeout: 20_000, interval: 50 };
let real;
let ready;
let agent;
let session = 0;

beforeAll(async () => {
  real = startBridgeCalls({ onPush: (from, frame) => { if (from === `voice-${session}`) dispatchChangeEvent(frame, deviceId); } });
  ready = await real.next((line) => line.ready, BRIDGE_FIXTURE_WAIT_MS);
  agent = { entityId: ready.run_id, agentId: ready.agent_id };
}, BRIDGE_FIXTURE_TEST_MS);
afterAll(() => real?.stop());

/** Voice in an app whose every request the real bridge answers. */
async function voiceOnTheBridge() {
  const from = `voice-${++session}`;
  await real.open(from);
  // This session subscribes once it is greeted, as a tab's does.
  await real.call(from, "session.hello", { changes: "subscriptions" });
  return voiceOn({ answer: (method, params) => real.call(from, method, params), tasks: new Map() }, { transport: "webrtc" });
}

const openAlerts = async () => (await real.direct("alerts.list", {})).alerts;
const listed = async (call) => (await call("list_requests")).rows.map(({ request }) => request).sort();
const thread = async () => (await real.direct("thread.page", { entity_id: ready.run_id, agent_id: ready.agent_id, limit: 100 })).items;
const saying = async (words) => (await thread()).filter((item) => JSON.stringify(item.data).includes(words));

async function filedTask(title) {
  const { task } = await real.direct("tasks.create", { project_id: ready.project_id, title });
  return task;
}

beforeEach(() => {
  voiceFeed().projects = voiceFeed().projects.map((project) => ({ ...project, id: ready.project_id, projectId: ready.project_id }));
});

it("ends the one ask answered, on a task and in the agent's own chat, and hands the agent each answer once", async () => {
  const task = await filedTask("Retry uploads");
  const onTask = (body) => real.tool(agent, "comment_task", { task_id: task.id, body, alert: { kind: "ask" } });
  await onTask("Three tries or five?");
  await onTask("How many servers may I delete?");
  await real.tool(agent, "post_thread_message", { status: "Waiting", body: "May I drop the old index?", alert: { kind: "ask" } });
  const call = await voiceOnTheBridge();
  await vi.waitFor(async () => expect(await listed(call)).toEqual(
    ["How many servers may I delete?", "May I drop the old index?", "Three tries or five?"]), SOON);
  const { rows } = await call.thenUserSpeaks("list_requests");
  const idOf = (words) => rows.find(({ request }) => request === words).id;

  await expect(call("answer_request", { request: idOf("Three tries or five?"), text: "Three tries, please." })).resolves.toEqual({ status: "answered" });
  expect((await openAlerts()).map(({ text }) => text).sort()).toEqual(["How many servers may I delete?", "May I drop the old index?"]);
  expect(await listed(call)).toEqual(["How many servers may I delete?", "May I drop the old index?"]);
  await vi.waitFor(async () => expect(await saying("Three tries, please.")).toHaveLength(1), SOON);
  const { timeline } = await real.direct("tasks.get", { task_id: task.id });
  expect(timeline.filter(({ type, author }) => type === "comment" && author.kind === "user")).toEqual([]);

  await expect(call("answer_request", { request: idOf("May I drop the old index?"), text: "Yes, drop the index." })).resolves.toEqual({ status: "answered" });
  await vi.waitFor(async () => expect(await saying("Yes, drop the index.")).toHaveLength(1), SOON);
  expect(await listed(call)).toEqual(["How many servers may I delete?"]);
}, 60_000);

it("says how an ask ended that another device answered first, and gives the agent only that answer", async () => {
  const task = await filedTask("Pick the logo");
  await real.tool(agent, "comment_task", { task_id: task.id, body: "Which colour?", alert: { kind: "ask", options: [{ label: "Blue" }, { label: "Green" }] } });
  const call = await voiceOnTheBridge();
  await vi.waitFor(async () => expect(await listed(call)).toContain("Which colour?"), SOON);
  const { rows } = await call.thenUserSpeaks("list_requests");
  const { id } = rows.find(({ request }) => request === "Which colour?");
  // The other device's answer reaches the bridge, and no push says so here yet.
  session += 1;
  const [{ id: alertId, options: [blue] }] = (await openAlerts()).filter(({ text }) => text === "Which colour?");
  await real.direct("alerts.answer", { alert_id: alertId, option_ids: [blue.id], operation_id: crypto.randomUUID() });
  await expect(call("answer_request", { request: id, text: "Green" })).resolves.toMatchObject({ error: "request_already_ended", standing_answer: expect.stringContaining("Blue") });
  expect(await listed(call)).not.toContain("Which colour?");
  await vi.waitFor(async () => expect(await saying("Blue")).toHaveLength(1), SOON);
  expect(await saying("Answer: Green")).toEqual([]);
}, 60_000);
