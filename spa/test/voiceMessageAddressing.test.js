// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://127.0.0.1:9443/app/"}
// Whom a spoken message reaches when every agent has the same name: from the
// words the model sends, through the app's own directory and send path, to what
// a bridge with the real greeting is asked to post (#1941, #1945).
import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { deviceId, useVoiceBridge } from "./voiceBridgeFixture.js";
import { feedOf } from "./voiceAccount.js";
import { App } from "../src/appState.js";
import { everyAgentRow } from "../src/core/inboxConversations.js";
import { DEVICES_ADDRESS, writeCached } from "../src/core/localCache.js";
import { dismissAllNotices } from "../src/core/notify.js";
import { mountBuildVoiceTools } from "../src/core/voiceAgent/buildTools.js";
import { readCachedDevices } from "../src/devices.js";
import { ownRequests, steadyCall } from "./voiceRequest.js";

const PROJECTS = ["Harbor Site", "Lantern Notes", "Relay Tools"];
const TRANSPORTS = ["https", "webrtc"];
const text = "Run the whole suite again.";
const world = vi.hoisted(() => ({ feed: null, selected: null, handler: null, options: null, message: "always" }));

vi.mock("../src/core/taskFeed.js", async (original) => ({
  ...await original(), subscribeFeed: (listener) => { listener(world.feed); return () => {}; },
}));
vi.mock("../src/core/conversationHost.js", async (original) => ({
  ...await original(), selectedConversationKey: () => world.selected, subscribeConversation: () => () => {},
}));
vi.mock("../src/core/voiceAgent/settings.js", async (original) => ({
  ...await original(), watchVoiceSettings: () => () => {},
  readVoiceSettings: async () => ({ enabled: true, revision: 1, provider: { deviceId }, shareAcrossDevices: false,
    permissions: { lookup: "always", message: world.message } }),
}));
vi.mock("../src/core/voiceAgent/controller.js", () => ({ voiceController: {
  state: () => ({ connection: "live" }),
  setToolCallHandler: (handler, options) => Object.assign(world, { handler, options }),
} }));

const bridge = useVoiceBridge();
let unmount;

beforeEach(async () => {
  App.devices[0].name = "Studio";
  // The app takes its devices from the cache, and may reread them at any time.
  await writeCached(DEVICES_ADDRESS, App.devices);
  await readCachedDevices();
  App.route = { name: "inbox" };
  world.feed = feedOf(deviceId, PROJECTS);
  world.selected = null;
  world.message = "always";
});
afterEach(() => { unmount(); dismissAllNotices(); document.body.replaceChildren(); });

const agentIn = (project) => everyAgentRow(world.feed).find((row) => row.project === project);

/** The bridge's receipt, naming the agent run it holds for the addressed agent. */
function receiptFor({ operation_id, agent_id, conversation_id }) {
  const { entityId } = everyAgentRow(world.feed).find((row) => row.agentId === agent_id);
  return { operation_id, operation_status: "queued", entity_id: entityId, agent_id, conversation_id,
    choice_revision: 0, message_start_sequence: 9, posted_sequence: 9 };
}

/** Voice on a real bridge's greeting, and every message that bridge is sent. */
async function voiceOn(transport) {
  const posts = [];
  await bridge.connect({ transport, answer: async (method, params) => {
    if (method !== "thread.post") throw Object.assign(new Error("not served here"), { error_code: "unavailable" });
    posts.push(params);
    return receiptFor(params);
  } });
  unmount = mountBuildVoiceTools({ id: "account", current: () => true });
  await world.options.tools({ signal: new AbortController().signal });
  const call = (name, args) => ownRequests(world.handler)({ name, arguments: args, spokenSince: performance.now() },
    steadyCall());
  return { call, posts };
}

const sentTo = (project) => ({ status: "queued", sent_to: { agent: `${project} Builder`, project, device: "Studio" } });
const postedTo = (project) => {
  const { agentId, conversationId, threadId } = agentIn(project);
  return [expect.objectContaining({ body: text, agent_id: agentId, conversation_id: conversationId, thread_id: threadId })];
};
const cases = TRANSPORTS.flatMap((transport) => PROJECTS.map((project) => [project, transport]));

it.each(cases)("sends to \"this agent\" in %s over %s when its chat is open", async (project, transport) => {
  world.selected = agentIn(project).key;
  const { call, posts } = await voiceOn(transport);
  await expect(call("send_instruction", { agent: "this agent", text })).resolves.toEqual(sentTo(project));
  expect(posts).toEqual(postedTo(project));
});

it.each(cases)("sends to the ID of the agent in %s over %s, whichever chat is open", async (project, transport) => {
  world.selected = agentIn(PROJECTS.find((other) => other !== project)).key;
  const { call, posts } = await voiceOn(transport);
  const { choices } = await call("send_instruction", { agent: "Project agent", text });
  expect(choices).toHaveLength(PROJECTS.length);
  expect(posts).toEqual([]);
  const { id } = choices.find((choice) => choice.project === project);
  await expect(call("send_instruction", { agent: id, text })).resolves.toEqual(sentTo(project));
  expect(posts).toEqual(postedTo(project));
});

it("names the agent, project and device on the card for a name said with its place", async () => {
  world.message = "ask";
  const { call, posts } = await voiceOn("https");
  const sent = call("send_instruction", { agent: "the project agent in Relay Tools on Studio", text });
  const card = await vi.waitFor(() => document.querySelector("#voice-action-scrim") ?? Promise.reject(new Error("nothing is asked")));
  expect(card.querySelector("h3").textContent).toContain("Relay Tools Builder");
  expect(card.querySelector(".sub").textContent).toBe("Relay Tools · Studio");
  expect(card.querySelector("[data-harness-icon=project]")).not.toBeNull();
  expect(card.querySelector(".voice-action-text").textContent).toBe(text);
  expect(card.querySelector("[data-voice-choice]").textContent).toBe("Send message");
  expect(posts).toEqual([]);
  card.querySelector("[data-voice-choice]").click();
  await expect(sent).resolves.toEqual(sentTo("Relay Tools"));
  expect(posts).toEqual(postedTo("Relay Tools"));
});

it.each(["Build Bot", "the Build agent", "Build's project agent"])("addresses just Build by %s", async agent => {
  world.feed = feedOf(deviceId, ["Build", "Garden"]);
  const { call, posts } = await voiceOn("https");
  await expect(call("send_instruction", { agent, text })).resolves.toEqual(sentTo("Build"));
  expect(posts).toEqual(postedTo("Build"));
});

it("keeps projects distinct beyond the chosen-name limit", async () => {
  const prefix = "The same long project title";
  const project = prefix + " West";
  world.feed = feedOf(deviceId, [prefix + " East", project]);
  const { call, posts } = await voiceOn("https");
  await expect(call("send_instruction", { agent: project + " Builder", text })).resolves.toEqual(sentTo(project));
  expect(posts).toEqual(postedTo(project));
});
