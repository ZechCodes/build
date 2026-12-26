// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://127.0.0.1:9443/app/"}
// A message sent by voice, through the app's own send path, to a bridge whose
// greeting is the real one. That bridge never offers `thread.post` as a write
// it confirms in two steps, so voice must not wait for it (#1945).
import "fake-indexeddb/auto";
import { expect, it, vi } from "vitest";
import { deviceId, useVoiceBridge } from "./voiceBridgeFixture.js";
import { setContextOffline } from "../src/core/deviceContexts.js";
import { ACTION_TOOL_PLANS } from "../src/core/voiceAgent/actionTools.js";
import { createBuildVoiceDispatch } from "../src/core/voiceAgent/buildDispatch.js";
import { createVoicePolicy } from "../src/core/voiceAgent/policy.js";
import { ownRequests, steadyCall } from "./voiceRequest.js";
import { slowly, timedTools } from "./voiceTimedTools.js";

const bridge = useVoiceBridge();
const TRANSPORTS = ["https", "webrtc"];
const text = "Run the whole suite again, but don't push.";
const row = {
  qualified: "Relay fixer · Build Relay · Studio",
  target: { kind: "agent", deviceId, projectId: "relay", entityId: "run-7", agentId: "agent-1",
    conversationId: "conversation-3", threadId: "thread-3", threadGeneration: 1 },
};
const place = { agent: "Relay fixer", project: "Build Relay", device: "Studio" };
/** What the model hears of a message that went, or may have gone, to that chat. */
const sent = (status) => ({ status, sent_to: place });
const lostReply = () => Object.assign(new Error("Could not reach the HTTPS bridge."), { error_code: "network", uncertain: true });
const refusal = (error_code) => Object.assign(new Error(error_code), { error_code });

/** What a bridge keeps of the messages it took, by operation. */
function threadLog() {
  const taken = new Map();
  const receipt = (operationId) => ({ operation_id: operationId, entity_id: "run-7", agent_id: "agent-1",
    conversation_id: "conversation-3", choice_revision: 0, message_start_sequence: 9, posted_sequence: 9 });
  return {
    taken,
    accept: (params) => {
      taken.set(params.operation_id, params.body);
      return { ...receipt(params.operation_id), operation_status: "queued" };
    },
    status(params, status = "queued", extra = {}) {
      if (!taken.has(params.operation_id)) throw refusal("not_found");
      return { ...receipt(params.operation_id), status, ...extra };
    },
  };
}

async function voiceOn(transport, { post, lookup, permission = "ask", preview = vi.fn(async () => true), without = [] }) {
  const posts = [];
  const { context } = await bridge.connect({ transport, without, answer: async (method, params) => {
    if (method === "thread.post") { posts.push({ ...params }); return post(params, posts.length); }
    if (method === "thread.operation") return lookup(params);
    throw refusal("unavailable");
  } });
  const settings = { enabled: true, revision: 1, permissions: { message: permission } };
  const { agent: name, ...where } = place;
  const directory = { addressee: () => ({ row }), currentRow: async () => row, describe: () => ({ name, ...where }) };
  const report = vi.fn();
  const takenBack = vi.fn();
  const reportLate = Object.assign(vi.fn(() => takenBack), { takenBack });
  const run = createBuildVoiceDispatch({
    policy: (isCurrent) => createVoicePolicy({ isCurrent, read: () => settings }),
    prepare: (name, args, _, lifetime) => ACTION_TOOL_PLANS[name](args, directory, lifetime, {}),
    preview, report, reportLate, revision: () => 1,
  });
  const life = steadyCall();
  const send = () => ownRequests(run)({ name: "send_instruction", arguments: { agent: "Relay fixer", text } }, life);
  return { context, posts, preview, report, reportLate, run, send };
}

/** A confirmation that stays open until the test answers it. */
function openQuestion() {
  const opened = Promise.withResolvers();
  const answered = Promise.withResolvers();
  return { preview: vi.fn(() => { opened.resolve(); return answered.promise; }), opened: opened.promise, continue: () => answered.resolve(true) };
}

it.each(TRANSPORTS.flatMap((transport) => ["ask", "always"].map((permission) => [transport, permission])))(
  "sends one message to the chosen chat over %s with %s permission", async (transport, permission) => {
    const log = threadLog();
    const { posts, preview, send } = await voiceOn(transport, { post: log.accept, permission });

    await expect(send()).resolves.toEqual(sent("queued"));

    expect(preview).toHaveBeenCalledTimes(permission === "ask" ? 1 : 0);
    expect(posts).toEqual([expect.objectContaining({ body: text, agent_id: "agent-1", conversation_id: "conversation-3", thread_id: "thread-3" })]);
  });

it("sends a second message only when it is asked for again, as a message of its own", async () => {
  const log = threadLog();
  const { posts, send } = await voiceOn("https", { post: log.accept });
  await send();
  await send();
  expect(new Set(posts.map(({ operation_id }) => operation_id)).size).toBe(2);
});

it.each(TRANSPORTS)("finds a message whose reply was lost over %s, and doesn't send it again", async (transport) => {
  const log = threadLog();
  const { posts, send } = await voiceOn(transport, {
    post: (params) => { log.accept(params); throw lostReply(); },
    lookup: (params) => log.status(params, "delivered"),
  });
  await expect(send()).resolves.toEqual(sent("delivered"));
  expect(posts).toHaveLength(1);
});

it.each(TRANSPORTS)("sends a message that never arrived over %s once more, as the same message", async (transport) => {
  const log = threadLog();
  const { posts, send } = await voiceOn(transport, {
    post: (params, attempt) => { if (attempt === 1) throw lostReply(); return log.accept(params); },
    lookup: log.status,
  });
  await expect(send()).resolves.toEqual(sent("queued"));
  expect(posts).toHaveLength(2);
  expect(log.taken.size).toBe(1);
  expect(posts[1].operation_id).toBe(posts[0].operation_id);
});

it.each([
  ["the connection never comes back", () => { throw lostReply(); }],
  ["the bridge can't tell whether the agent got it", (params, log) => log.status(params, "uncertain")],
  ["the bridge kept an error with it", (params, log) => log.status(params, "claimed", { operation_error: "agent stopped" })],
])("says the outcome is unknown when %s", async (_, lookup) => {
  const log = threadLog();
  const { posts, report, send } = await voiceOn("https", {
    post: (params) => { log.accept(params); throw lostReply(); }, lookup: (params) => lookup(params, log),
  });
  await expect(send()).resolves.toEqual(sent("unknown"));
  expect(posts).toHaveLength(1);
  expect(report).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ target: row.qualified }), sent("unknown"));
});

const mayHaveGone = { status: "unknown", hint: expect.stringMatching(/may have.*check/isu) };
const ofTheChat = expect.objectContaining({ target: row.qualified });
const instruction = ["send_instruction", { agent: "Relay fixer", text }];

it.each(TRANSPORTS.flatMap((transport) => ["timeUp", "replaced"].map((cutShort) => [transport, cutShort])))(
  "says a message sent over %s may have gone when its reply comes after %s", async (transport, cutShort) => {
    const log = threadLog();
    const slow = slowly(log.accept);
    const { posts, report, reportLate, run } = await voiceOn(transport, { post: slow.answer, permission: "always" });
    const tools = timedTools(run);
    const answer = tools.call(...instruction);
    await slow.asked;
    expect(reportLate).not.toHaveBeenCalled();
    tools[cutShort]();

    await expect(answer).resolves.toEqual(mayHaveGone);
    expect(reportLate).toHaveBeenCalledExactlyOnceWith(ofTheChat);
    expect(report).not.toHaveBeenCalled();

    slow.release();
    await vi.waitFor(() => expect(report).toHaveBeenCalledExactlyOnceWith(ofTheChat, sent("queued")));
    expect(reportLate.takenBack).toHaveBeenCalledOnce();
    expect(posts).toHaveLength(1);
  });

it.each(["timeUp", "hold"])("says on the page that a message was refused, when the bridge says so after %s", async (cutShort) => {
  const slow = slowly(async () => ({}));
  const { report, reportLate, run } = await voiceOn("https", { post: slow.answer, permission: "always" });
  const tools = timedTools(run);
  const answer = tools.call(...instruction);
  await slow.asked;
  tools[cutShort]();
  await expect(answer).resolves.toEqual(mayHaveGone);
  slow.release({ lost: refusal("conflict") });
  await vi.waitFor(() => expect(report).toHaveBeenCalledExactlyOnceWith(ofTheChat, { error: "message_not_sent" }));
  expect(reportLate.takenBack).toHaveBeenCalledTimes(cutShort === "timeUp" ? 1 : 0);
});

it("leaves up what it said of a late message when nobody can tell whether it went", async () => {
  const log = threadLog();
  const slow = slowly(log.accept);
  const { report, reportLate, run } = await voiceOn("https", { post: slow.answer, permission: "always", lookup: (params) => log.status(params, "uncertain") });
  const tools = timedTools(run);
  const answer = tools.call(...instruction);
  await slow.asked;
  tools.timeUp();
  await expect(answer).resolves.toEqual(mayHaveGone);
  slow.release({ lost: lostReply() });
  await new Promise((resolve) => { setTimeout(resolve, 100); });
  expect(report).not.toHaveBeenCalled();
  expect(reportLate).toHaveBeenCalledOnce();
  expect(reportLate.takenBack).not.toHaveBeenCalled();
});

it.each(TRANSPORTS)("says a message waiting its turn over %s ran out of time, and never sends it", async (transport) => {
  const log = threadLog();
  const slow = slowly(log.accept);
  const { context, posts, reportLate, run, send } = await voiceOn(transport, { post: slow.answer, permission: "always" });
  const chat = context.chatRepository.controller({ ...row.target, threadGenerationRevision: 1 });
  const queued = vi.spyOn(chat, "sendInOrder");
  const first = send();
  await slow.asked;
  const tools = timedTools(run);
  const answer = tools.call(...instruction);
  await vi.waitFor(() => expect(queued).toHaveBeenCalledTimes(2));
  tools.timeUp();
  await expect(answer).resolves.toEqual({ error: "expired" });
  slow.release();
  await expect(first).resolves.toEqual(sent("queued"));
  await Promise.allSettled(queued.mock.results.map(({ value }) => value));
  expect(posts).toHaveLength(1);
  expect(reportLate).not.toHaveBeenCalled();
});

it.each(TRANSPORTS.flatMap((transport) => ["conflict", "invalid_params", "unavailable", "not_found"].map((code) => [code, transport])))(
  "says a message the bridge refused at once with %s over %s was not sent", async (code, transport) => {
    const { posts, report, send } = await voiceOn(transport, { post: () => { throw refusal(code); } });
    await expect(send()).resolves.toEqual({ error: "message_not_sent" });
    expect(posts).toHaveLength(1);
    expect(report).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ target: row.qualified }), { error: "message_not_sent" });
  });

it.each(TRANSPORTS)("says the outcome is unknown when the chat is cleared while the bridge takes the message over %s", async (transport) => {
  const log = threadLog();
  const { context, posts, send } = await voiceOn(transport, { post: (params) => {
    context.chatRepository.observeThreadGeneration("conversation-3", "thread-4", 2);
    return log.accept(params);
  } });
  await expect(send()).resolves.toEqual(sent("unknown"));
  expect(posts).toHaveLength(1);
  expect(log.taken.size).toBe(1);
});

it("says a message the bridge refused on its second try was not sent", async () => {
  const { send } = await voiceOn("https", {
    post: (_, attempt) => { throw attempt === 1 ? lostReply() : refusal("conflict"); },
    lookup: () => { throw refusal("not_found"); },
  });
  await expect(send()).resolves.toEqual({ error: "message_not_sent" });
});

it.each([
  ["starts a new thread", { error: "failed" }, ({ chatRepository }) =>
    chatRepository.observeThreadGeneration("conversation-3", "thread-4", 2)],
  ["changes its model", { error: "agent_destination_changed" }, ({ chatRepository }) =>
    chatRepository.controller({ ...row.target, threadGenerationRevision: 1 }).absorbAgent({ id: "agent-1", choice_revision: 3, model: "other" })],
  ["loses its device", { error: "agent_destination_changed" }, () => setContextOffline(deviceId)],
])("sends nothing when the chat %s while Build is asking", async (_, outcome, change) => {
  const question = openQuestion();
  const { context, posts, send } = await voiceOn("https", { post: threadLog().accept, preview: question.preview });
  const sending = send();
  await question.opened;
  change(context);
  question.continue();
  await expect(sending).resolves.toEqual(outcome);
  expect(posts).toEqual([]);
});

it.each(TRANSPORTS)("drops a waiting message over %s when the agent's model changes before its turn", async (transport) => {
  const log = threadLog();
  const firstPosted = Promise.withResolvers();
  const firstReply = Promise.withResolvers();
  const { context, posts, send } = await voiceOn(transport, {
    post: async (params, attempt) => {
      if (attempt === 1) { firstPosted.resolve(); await firstReply.promise; }
      return log.accept(params);
    },
  });
  const chat = context.chatRepository.controller({ ...row.target, threadGenerationRevision: 1 });
  const queued = vi.spyOn(chat, "sendInOrder");
  const first = send();
  await firstPosted.promise;
  const waiting = send();
  await vi.waitFor(() => expect(queued).toHaveBeenCalledTimes(2));
  chat.absorbAgent({ id: "agent-1", choice_revision: 3, model: "other" });
  firstReply.resolve();
  await expect(first).resolves.toEqual(sent("queued"));
  await expect(waiting).resolves.toEqual({ error: "stale" });
  expect(posts).toHaveLength(1);
});

it.each(TRANSPORTS)("refuses over %s before asking when the bridge can't look a message up again", async (transport) => {
  const { posts, preview, send } = await voiceOn(transport, { post: threadLog().accept, without: ["threads.postOperations"] });
  await expect(send()).resolves.toEqual({ error: "agent_cannot_receive_voice_instruction" });
  expect(preview).not.toHaveBeenCalled();
  expect(posts).toEqual([]);
});

it("refuses before asking when the device is away", async () => {
  const { posts, preview, send } = await voiceOn("https", { post: threadLog().accept });
  setContextOffline(deviceId);
  await expect(send()).resolves.toEqual({ error: "agent_cannot_receive_voice_instruction" });
  expect(preview).not.toHaveBeenCalled();
  expect(posts).toEqual([]);
});
