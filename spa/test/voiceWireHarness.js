// The app and the bridge's own voice adapter, with a made-up model behind it.
// HTTPS, WebRTC and Desktop all speak the voice protocol through
// `attachVoiceSocket`, so what holds here holds on each. A suite imports this
// before anything of the app, so that the app gets the mocks below.
import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { startBridgeProbe } from "./bridgeFixture.js";
import { DEVICES, madeUpAccount } from "./voiceAccount.js";
import { App } from "../src/appState.js";
import { dismissAllNotices } from "../src/core/notify.js";
import { mountBuildVoiceTools } from "../src/core/voiceAgent/buildTools.js";
import { installVoiceSession, voiceController } from "../src/core/voiceAgent/controller.js";
import { connectVoiceSession } from "../src/core/voiceAgent/session.js";
import { attachVoiceSocket } from "../src/core/voiceAgent/wss.js";

const world = vi.hoisted(() => ({ account: null, settings: null, filed: [], opened: [] }));
export { world };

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
let model;
/** What the model was told since it was last asked. */
let told;
let heard;
let microphone;
let skipped;
const realNow = performance.now.bind(performance);

/** Has the suite talk to one of the models in bridge/src/voice, a test named
 * `probe` that does nothing unless `env` is set. With a `clock`, the page says
 * when it recorded its sound. */
export const withModel = (probeName, env, { clock = false } = {}) => { model = { probeName, env, clock }; };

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
  probe = startBridgeProbe(model.probeName, { env: { [model.env]: "1" }, onLine: ({ frame, model: event }) => {
    if (event) told.push(event);
    else if (socket) socket.receive(frame);
    else waiting.push(frame);
    return true;
  } });
  probe.send(tools);
  socket = new ProbeSocket(probe);
  const ready = attachVoiceSocket(socket, { tools, controls: true, announcements: true, notices: true, clock: model.clock, ...session });
  waiting.forEach((frame) => socket.receive(frame));
  return ready;
}

/** Voice, live and listening. */
export async function voice() {
  const ended = vi.fn();
  undo.push(installVoiceSession((options) => connectVoiceSession({ ...options,
    onFailure: (error) => { ended(error); options.onFailure(error); },
    authority: { current: () => true, open: openStream },
    startAudio: ({ onHeard, onCapture }) => {
      heard = onHeard;
      microphone = onCapture;
      return { ready: Promise.resolve(), openingDelay: () => 0.4, setCapture() {}, chime() {}, play: () => true, cut() {}, heardPrefix: () => 0, stop() {} };
    } })), mountBuildVoiceTools({ id: "account", current: () => true }));
  voiceController.configure({ enabled: true, providerDeviceId: "beast" });
  await voiceController.start();
  expect(voiceController.state()).toMatchObject({ connection: "live", mic: "ready" });
  return { ended, session: voiceController.state() };
}

/** The microphone's sound as it comes in. The page is told of `speech` in it. */
export function sound() {
  const began = performance.now();
  let blocks = 0;
  let sent = 0;
  const passes = async () => {
    blocks += 1;
    await new Promise((done) => { setTimeout(done, began + blocks * 40 - performance.now()); });
    return { at: began + blocks * 40, end: blocks * 0.04 };
  };
  return {
    /** How much the page sent. */
    sent: () => sent,
    async records(count, { speech = false, missed } = {}) {
      for (let block = 0; block < count; block += 1) {
        const recorded = { ...await passes(), ...(!block && { missed }) };
        if (speech) heard();
        microphone(new Uint8Array(1920), () => true, recorded);
        sent += 1;
      }
    },
    async loses(count) { for (let block = 0; block < count; block += 1) await passes(); },
  };
}

/** The user says something, and the model does this about it. */
export function ask(request) {
  skipped += 3_000;
  for (let spent = 0; spent < 1_000; spent += 40) { skipped += 40; heard(); }
  skipped += 700;
  told = [];
  probe.send({ ask: request });
}
/** The model does this, whatever the user said. */
export const alsoAsk = (request) => probe.send({ ask: request });

export const toldModel = () => told;
export const answers = () => told.filter(({ item }) => item?.type === "function_call_output").map(({ item }) => JSON.parse(item.output));
export const spoken = () => told.filter(({ item }) => item?.type === "message").map(({ item }) => item.content[0].text);
export const notices = () => [...document.querySelectorAll("#notices .notice.error .notice-summary")].map(({ textContent }) => textContent);

export const harbor = { kind: "project", name: "Harbor Site", device: "The Beast" };

/** The same session, with the microphone as it was, does the next thing asked. */
export async function takesTheNextRequest({ ended, session }, request) {
  expect(ended).not.toHaveBeenCalled();
  expect(voiceController.state()).toEqual(session);
  world.opened = [];
  ask(request);
  await vi.waitFor(() => expect(world.opened.length).toBeGreaterThan(0), { timeout: 5_000 });
  expect(world.opened[0]).toMatchObject({ name: "project", projectId: "harbor" });
}
