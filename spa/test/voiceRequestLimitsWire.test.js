// @vitest-environment jsdom
// The app and the bridge's own voice adapter, with a model that goes on calling
// for as long as it is answered (#1968). HTTPS, WebRTC and Desktop all speak the
// voice protocol through `attachVoiceSocket`, so what holds here holds on each.
import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { startBridgeProbe } from "./bridgeFixture.js";
import { DEVICES, madeUpAccount } from "./voiceAccount.js";
import { App } from "../src/appState.js";
import { dismissAllNotices } from "../src/core/notify.js";
import { mountBuildVoiceTools } from "../src/core/voiceAgent/buildTools.js";
import { installVoiceSession, voiceController } from "../src/core/voiceAgent/controller.js";
import { connectVoiceSession } from "../src/core/voiceAgent/session.js";
import { attachVoiceSocket } from "../src/core/voiceAgent/wss.js";

const world = vi.hoisted(() => ({ account: null, settings: null, filed: [], opened: [] }));

vi.mock("../src/app.js", async () => {
  const state = await import("../src/appState.js");
  return { ...state, go: (route) => { world.opened.push(route); state.App.route = route; return true; } };
});
vi.mock("../src/core/taskFeed.js", async (original) => ({
  ...await original(), subscribeFeed: (listener) => { listener(world.account.feed); return () => {}; },
}));
vi.mock("../src/core/trackerCache.js", async (original) => ({
  ...await original(), readTasksRecord: async (_, projectId) => ({ tasks: world.account.tasks[projectId], columns: [] }), readTaskRecord: async () => null,
}));
vi.mock("../src/core/localCache.js", async (original) => ({
  ...await original(), readCached: async ({ kind, deviceId }) => kind === "environments" ? { value: world.account.environments[deviceId] } : null,
}));
vi.mock("../src/core/conversationHost.js", async (original) => ({
  ...await original(), selectedConversationKey: () => null, subscribeConversation: () => () => {},
}));
vi.mock("../src/core/voiceAgent/settings.js", async (original) => ({
  ...await original(), readVoiceSettings: async () => world.settings, watchVoiceSettings: () => () => {},
}));
/** The device that files tasks, and what it was asked to file. */
vi.mock("../src/core/voiceAgent/dataReads.js", async (original) => ({
  ...await original(),
  voiceDeviceCurrent: () => true,
  voiceRpc: (_target, lifetime, commit) => async (_verb, params) => commit(() => {
    const receipt = { receipt_incarnation: "store", task: null };
    if (!lifetime.current() || params.receipt_only) return receipt;
    world.filed.push(params.title);
    return { ...receipt, task: { id: `task-${world.filed.length}`, number: world.filed.length } };
  }),
}));

/** The probe as the socket the app speaks the voice protocol over. */
class ProbeSocket extends EventTarget {
  protocol = "build.voice.v1";
  extensions = "";
  readyState = 1;
  bufferedAmount = 0;

  constructor(probe) { super(); this.probe = probe; }
  send(bytes) { this.probe.send({ frame: JSON.parse(new TextDecoder().decode(bytes)) }); }
  close() { this.readyState = 3; }
  receive(frame) {
    this.dispatchEvent(new MessageEvent("message", { data: Uint8Array.from(new TextEncoder().encode(JSON.stringify(frame))).buffer }));
  }
}

let probe;
let undo = [];
let told;
let heard;
let skipped;
const realNow = performance.now.bind(performance);

beforeEach(() => {
  App.devices = DEVICES;
  App.route = { name: "inbox" };
  skipped = 0;
  told = [];
  vi.spyOn(performance, "now").mockImplementation(() => realNow() + skipped);
  Object.assign(world, { account: madeUpAccount(), filed: [], opened: [],
    settings: { enabled: true, revision: 1, provider: { deviceId: "beast" }, shareAcrossDevices: true,
      permissions: { lookup: "always", create: "always", navigate: "always", answer: "always", message: "always" } } });
});
afterEach(async () => {
  voiceController.stop();
  for (const stop of undo.reverse()) stop();
  undo = [];
  await probe?.stop();
  vi.restoreAllMocks();
  dismissAllNotices();
  document.body.replaceChildren();
});

function openStream({ tools, ...session }) {
  let socket;
  const waiting = [];
  probe = startBridgeProbe("looping_model_wire_probe", { env: { BUILD_VOICE_LOOPING_MODEL: "1" }, onLine: ({ frame, model }) => {
    if (model) told.push(model);
    else if (socket) socket.receive(frame);
    else waiting.push(frame);
    return true;
  } });
  probe.send(tools);
  socket = new ProbeSocket(probe);
  const ready = attachVoiceSocket(socket, { tools, controls: true, announcements: true, ...session });
  waiting.forEach((frame) => socket.receive(frame));
  return ready;
}

/** Voice, live and listening. */
async function voice() {
  const ended = vi.fn();
  undo.push(installVoiceSession((options) => connectVoiceSession({ ...options,
    onFailure: (error) => { ended(error); options.onFailure(error); },
    authority: { current: () => true, open: openStream },
    startAudio: ({ onHeard }) => {
      heard = onHeard;
      return { ready: Promise.resolve(), setCapture() {}, play: () => true, cut() {}, heardPrefix: () => 0, stop() {} };
    } })), mountBuildVoiceTools({ id: "account", current: () => true }));
  voiceController.configure({ enabled: true, providerDeviceId: "beast" });
  await voiceController.start();
  expect(voiceController.state()).toMatchObject({ connection: "live", mic: "ready" });
  return { ended, session: voiceController.state() };
}

/** The user says something, and the model answers it with these calls, over and over. */
function ask(name, ...args) {
  skipped += 3_000;
  for (let spent = 0; spent < 1_000; spent += 40) { skipped += 40; heard(); }
  skipped += 700;
  told = [];
  probe.send({ ask: { name, arguments: args } });
}

const answers = () => told.filter(({ item }) => item?.type === "function_call_output").map(({ item }) => JSON.parse(item.output));
const spoken = () => told.filter(({ item }) => item?.type === "message").map(({ item }) => item.content[0].text);
const notices = () => [...document.querySelectorAll("#notices .notice.error .notice-summary")].map(({ textContent }) => textContent);
const quiet = () => new Promise((done) => { setTimeout(done, 400); });

/** The model was cut off, spoke the line, was cut off again and made no more calls. */
async function stopped(line) {
  await vi.waitFor(() => expect(notices()).toEqual([line]), { timeout: 10_000 });
  await vi.waitFor(() => expect(told.filter(({ type }) => type === "conversation.item.truncate")).toHaveLength(2), { timeout: 5_000 });
  const events = told.length;
  await quiet();
  expect(told).toHaveLength(events);
  expect(spoken()).toEqual([expect.stringContaining(`${line}.`)]);
}

const harbor = { kind: "project", name: "Harbor Site", device: "The Beast" };

/** The same session, with the microphone as it was, does the next thing asked. */
async function takesTheNextRequest({ ended, session }) {
  expect(ended).not.toHaveBeenCalled();
  expect(voiceController.state()).toEqual(session);
  world.opened = [];
  ask("navigate", harbor);
  await vi.waitFor(() => expect(world.opened.length).toBeGreaterThan(0), { timeout: 5_000 });
  expect(world.opened[0]).toMatchObject({ name: "project", projectId: "harbor" });
}

it("ends a turn that repeats a refused call without end", async () => {
  const live = await voice();
  ask("navigate", { ...harbor, planet: "Mars" }, { ...harbor, city: "Harbor" });
  await stopped("Voice stopped without changing anything");
  expect(answers()).toEqual([
    { error: "invalid_arguments", hint: expect.stringMatching(/planet is not accepted/u) },
    { error: "invalid_arguments", hint: expect.stringMatching(/city is not accepted/u) },
  ]);
  await takesTheNextRequest(live);
});

it("files one task for a call that repeats the same title without end", async () => {
  const live = await voice();
  ask("create_task", { title: "Paint the pier", project: "Harbor Site" }, { title: "paint  the pier ", project: "harbor site" });
  await stopped("Voice stopped after filing 1 task");
  expect(world.filed).toEqual(["Paint the pier"]);
  const [first, ...repeats] = answers();
  expect(first).toMatchObject({ status: "filed", number: 1, note: expect.stringMatching(/no description/u) });
  expect(repeats).toEqual([1, 2].map(() => expect.objectContaining({ status: "already_done", first_result: first })));
  await takesTheNextRequest(live);
});

it("files ten tasks for a call that goes on with slightly different titles", async () => {
  const live = await voice();
  const titles = Array.from({ length: 40 }, (_, at) => `Paint the pier, part ${at + 1}`);
  ask("create_task", ...titles.map((title) => ({ title, project: "Harbor Site" })));
  await stopped("Voice stopped after filing 10 tasks");
  expect(world.filed).toEqual(titles.slice(0, 10));
  await takesTheNextRequest(live);
});

it("ends a turn that opens pages without end", async () => {
  const live = await voice();
  ask("navigate", harbor, { kind: "project", name: "Lantern Notes" });
  await stopped("Voice stopped after opening 30 pages");
  expect(world.opened).toHaveLength(30);
  await takesTheNextRequest(live);
});
