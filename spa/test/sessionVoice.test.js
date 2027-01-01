import map from "../../fixtures/api/voice/starting-map.json";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as transport from "@build/secure-transport";
// What the real bridge adds to its `session.hello` reply on a peer connection.
// bridge/src/rtc/voice/tests.rs holds the bridge to it.
import serviceContract from "../../fixtures/api/voice/services.json";
import serviceVectors from "../../voice-service/vectors.json";
import offered from "../../fixtures/api/voice/peer-greeting.json";
import { definitions as tools } from "../../fixtures/api/voice/tools.json";
import { createBridgeEpoch } from "../src/core/bridgeEpoch.js";
import * as deviceContexts from "../src/core/deviceContexts.js";
import { notifyUpdate } from "../src/core/notify.js";
import { captureVoiceAuthority } from "../src/core/voiceAgent/authority.js";
import { createBuildVoiceDispatch } from "../src/core/voiceAgent/buildDispatch.js";
import { createVoiceController } from "../src/core/voiceAgent/controller.js";
import { connectVoiceSession } from "../src/core/voiceAgent/session.js";
import { mountSpokenUpdates } from "../src/core/voiceAgent/spokenUpdates.js";
import { VOICE_TOOLS } from "../src/core/voiceAgent/toolDefinitions.js";
import { taskUpdates } from "../src/core/voiceAgent/updateModel.js";
import { spokenUpdateChoices } from "../src/core/voiceAgent/updateRows.js";
import { voiceErrorMessage } from "../src/core/voiceAgent/status.js";
import { createSessionVoice } from "../src/core/voiceAgent/sessionVoice.js";
import { openSession } from "../src/core/session.js";
import { BRIDGE_EPOCH, CHALLENGE, voiceFrame, voicePeer } from "./voicePeerFixture.js";

// The session under test needs no page; the notice does.
vi.mock("../src/core/notify.js", async (original) => ({ ...await original(), notifyUpdate: vi.fn(() => () => {}) }));

const DEVICE = "dev-a";
// These sessions stay sealed from end to end, as with every bridge that offers
// nothing else. peerVoicePlain.test.js has the ones that do not.
const { payload_protocols: _plain, ...sealedChannel } = offered.voice_datachannel;
const greeting = {
  bridge_epoch: BRIDGE_EPOCH, journal_incarnation: "journal-1", ...offered, voice_datachannel: sealedChannel,
  capabilities: ["bridge.epoch", ...offered.capabilities],
};
const sealedPeer = { ...serviceContract.greetings.peer_only, voice_datachannel: sealedChannel };
const silence = new Uint8Array(1920);
const recorded = { get at() { return performance.now(); }, end: 7 };
const silenceDelta = btoa(String.fromCharCode(...silence));

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

function wire() {
  const closing = new Set();
  const sent = [];
  return { sent, send: async (envelope) => { sent.push(envelope); }, onEnvelope: () => () => {},
    onClose: (listener) => { closing.add(listener); return () => closing.delete(listener); },
    close: () => closing.forEach((listener) => listener()),
    peerFrameAt: () => 0, peerPartAt: () => 0, peerIsConnected: () => true };
}

/** A real session on a peer link whose bridge end the test plays. */
async function greeted(said = greeting) {
  const sessionKeyB64 = await transport.generateSessionKey();
  const sessionId = "sess-1";
  const lost = vi.fn();
  const session = await openSession({
    transport, deviceId: DEVICE, onLost: lost,
    rendezvous: { mint: async () => ({ sessionId, sessionKeyB64, deviceId: DEVICE }), signalCarrier: wire },
  });
  const app = wire();
  await session.peer(app);
  const peer = voicePeer({ sessionId, sessionKeyB64 });
  session.carryVoice(peer.link);
  session.acceptGreeting(said);
  return { session, app, peer, lost };
}

function start(session, options = {}) {
  const stop = new AbortController();
  const events = { onAudio: vi.fn(() => true), onCut: vi.fn(() => 0), onEnd: vi.fn() };
  const ready = session.openVoice({ signal: stop.signal, isCurrent: () => true, tools, ...events, ...options });
  ready.catch(() => {});
  return { ready, stop, ...events };
}

it.each([true, false])("includes opt-in only in a capable sealed, bound Start (capability %s)", async (capable) => {
  const offered = sealedPeer;
  const { session, peer } = await greeted({ ...greeting, ...offered, voice: undefined,
    capabilities: ["bridge.epoch", ...offered.capabilities, ...(capable ? ["voice.debug.v1"] : [])] });
  const { binding, service_id: serviceId } = serviceContract.start.proof;
  const voice = start(session, { selection: { serviceId, binding }, localDebug: true });
  try {
    await vi.waitFor(() => expect(peer.channels).toHaveLength(1));
    peer.channel().open();
    const { attempt } = await peer.waitFor("voice_begin_v1");
    await peer.say({ domain: "voice_challenge_v1", attempt, ...CHALLENGE });
    const proof = await peer.waitFor("voice_proof_v1");
    expect(proof).toMatchObject({ service_id: serviceId, binding });
    if (capable) expect(proof.local_debug).toBe(true);
    else expect(proof).not.toHaveProperty("local_debug");
  } finally {
    voice.stop.abort();
    session.close();
  }
});

/** The bridge admits the session it is asked for. */
async function admit(peer, from = 0) {
  const { attempt } = await peer.waitFor("voice_begin_v1", from);
  await peer.say({ domain: "voice_challenge_v1", attempt, ...CHALLENGE });
  const proof = await peer.waitFor("voice_proof_v1", from);
  await peer.say({ domain: "voice_frame_v1", attempt, frame: JSON.stringify(voiceFrame(0, { kind: "session.created" })) });
  return { attempt, proof };
}

it.each(["stop", "revoke"])("seals a deliberate debug %s before closing the peer session", async (reason) => {
  const offered = sealedPeer;
  const { session, peer } = await greeted({ ...greeting, ...offered, voice: undefined,
    capabilities: ["bridge.epoch", ...offered.capabilities, "voice.debug.v1"] });
  const { binding, service_id: serviceId } = serviceContract.start.proof;
  const voice = start(session, { selection: { serviceId, binding }, localDebug: true, voiceMode: "open" });
  try {
    await vi.waitFor(() => expect(peer.channels).toHaveLength(1));
    peer.channel().open();
    await admit(peer);
    const stream = await voice.ready;
    await vi.waitFor(async () => expect((await peer.heard()).map(({ payload }) => payload.frame && JSON.parse(payload.frame).kind))
      .toContain("build.approvals"));
    const before = (await peer.heard()).length;
    stream.close(reason);
    await peer.waitFor("voice_end_v1", before);
    const ended = (await peer.heard()).slice(before).map(({ payload }) => payload);
    expect(ended.map(({ domain }) => domain)).toEqual(["voice_frame_v1", "voice_end_v1"]);
    expect(JSON.parse(ended[0].frame).kind).toBe(`build.debug.${reason}`);
  } finally {
    voice.stop.abort();
    session.close();
  }
});

async function talking(options) {
  const stood = await greeted();
  const voice = start(stood.session, options);
  await vi.waitFor(() => expect(stood.peer.channels).toHaveLength(1));
  stood.peer.channel().open();
  const admitted = await admit(stood.peer);
  return { ...stood, ...voice, ...admitted, stream: await voice.ready };
}

it("puts the selected service in the sealed peer proof and reports binding refusal", async () => {
  const offered = sealedPeer;
  const { session, peer } = await greeted({ ...greeting, ...offered, voice: undefined,
    capabilities: ["bridge.epoch", ...offered.capabilities] });
  const { binding, service_id: serviceId } = serviceContract.start.proof;
  const voice = start(session, { selection: { serviceId, binding } });
  try {
    await vi.waitFor(() => expect(peer.channels).toHaveLength(1));
    peer.channel().open();
    const { attempt } = await peer.waitFor("voice_begin_v1");
    await peer.say({ domain: "voice_challenge_v1", attempt, ...CHALLENGE });
    expect(await peer.waitFor("voice_proof_v1")).toMatchObject({ service_id: serviceId, binding });
    await peer.say({ domain: "voice_end_v1", attempt, code: "destination_changed" });
    await expect(voice.ready).rejects.toThrow("destination_changed");
    expect(voice.onAudio).not.toHaveBeenCalled();
  } finally { session.close(); }
});

it("carries the shared v1 tool trace and input boundary through the sealed peer channel", async () => {
  const registry = serviceContract.greetings.peer_only;
  const capabilities = [...new Set([...greeting.capabilities, ...registry.capabilities, "voice.service_options.v1"])];
  const { session, peer, app } = await greeted({ ...greeting, capabilities });
  const { binding, service_id: serviceId } = serviceContract.start.proof;
  const { event: update } = serviceVectors.setups.tool_session[1];
  const scopedTools = update.tools.map(({ name, description, parameters }) => ({ name, description, parameters }));
  const trace = serviceVectors.vectors.find(({ name }) => name === "reverse_results").steps;
  const onVoiceTurn = vi.fn();
  const onToolCall = vi.fn(() => ({ error: "declined" }));
  const voice = start(session, { tools: scopedTools, selection: { serviceId, binding, adapter: "build" }, onVoiceTurn, onToolCall });
  try {
    peer.channel().open();
    const { attempt } = await peer.waitFor("voice_begin_v1");
    await peer.say({ domain: "voice_challenge_v1", attempt, ...CHALLENGE });
    expect(await peer.waitFor("voice_proof_v1")).toMatchObject({ service_id: serviceId, binding, tools: scopedTools });
    const say = (seq, frame) => peer.say({ domain: "voice_frame_v1", attempt, frame: JSON.stringify(voiceFrame(seq, frame)) });
    await say(0, { kind: "session.created", features: update.features });
    await voice.ready;
    await say(1, { kind: "build.turn", turn: trace[2].event.turn, input_at: 960, input_closed: false, continues: false });
    const { name, arguments: args, call_id } = trace[4].event;
    await say(2, { kind: trace[4].event.type, response_id: "v1-1", call_id, name, arguments: args, remaining_ms: 12000 });
    await vi.waitFor(() => expect(onToolCall).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: call_id })));
    expect(onVoiceTurn).toHaveBeenCalledExactlyOnceWith({ turn: 1, inputAt: 960, inputClosed: false, continues: false });
    await vi.waitFor(async () => expect((await peer.heard()).filter(({ payload }) => payload.domain === "voice_frame_v1")
      .map(({ payload }) => JSON.parse(payload.frame))).toContainEqual(expect.objectContaining({
      kind: trace[5].event.type, item: trace[5].event.item,
    })));
    expect(app.sent).toEqual([]);
  } finally { session.close(); }
});

it("selects Build speech by binding on a peer without service options", async () => {
  const registry = serviceContract.greetings.peer_only;
  const { session, peer } = await greeted({ ...greeting,
    capabilities: [...new Set([...greeting.capabilities, ...registry.capabilities])]
      .filter((capability) => capability !== "voice.service_options.v1") });
  const { binding, service_id: serviceId } = serviceContract.start.proof;
  const voice = start(session, { selection: { serviceId, binding, adapter: "build" }, startingMap: map });
  try {
    peer.channel().open();
    const { proof } = await admit(peer);
    expect(proof).toMatchObject({ service_id: serviceId, binding });
    expect(proof).not.toHaveProperty("tools");
    expect(proof).not.toHaveProperty("adapter");
    const stream = await voice.ready;
    expect(stream.announce("Task 7 is finished.")).toBe(false);
    expect(stream.endTurn("call_0")).toBe(false);
    stream.setInputGate(true);
    await vi.waitFor(async () => expect((await spokenFrames(peer)).map(({ kind }) => kind))
      .toEqual(["build.clock", "build.input_gate"]));
  } finally { session.close(); }
});

describe("what a peer session offers", () => {
  it("takes the bridge's own greeting for voice, and makes no channel for it", async () => {
    const { session, peer } = await greeted();
    expect(session.voiceSupport()).toEqual({ ...offered.voice, tools: true, announcements: true, context: true, notices: true, clock: true, approvals: true, buildOptions: true });
    expect(session.voiceSupport()).toBe(session.voiceSupport());
    expect(peer.link.voiceChannel).not.toHaveBeenCalled();
  });

  it.each([
    ["an older bridge", { voice_datachannel: undefined }],
    ["one that offers voice over HTTPS only", { voice_datachannel: undefined, voice_websocket: offered.voice_datachannel }],
    ["another version of the channel", { voice_datachannel: { ...offered.voice_datachannel, version: 2 } }],
    ["another protocol", { voice_datachannel: { version: 1, protocol: "build.voice.v2" } }],
    ["no voice capability", { capabilities: ["bridge.epoch"] }],
    ["no model", { voice: undefined }],
  ])("offers nothing for %s", async (_name, changes) => {
    const { session, peer, lost } = await greeted({ ...greeting, ...changes });
    expect(session.voiceSupport()).toBeNull();
    await expect(session.openVoice({})).rejects.toMatchObject({ code: "voice_unavailable" });
    expect(peer.link.voiceChannel).not.toHaveBeenCalled();
    expect(lost).not.toHaveBeenCalled();
  });

  it("offers nothing while only the relay reaches the bridge", async () => {
    const voice = createSessionVoice({ codec: {}, deviceId: DEVICE, sessionId: "s", bridgeEpoch: createBridgeEpoch() });
    voice.greeted(greeting);
    expect(voice.voiceSupport()).toBeNull();
    await expect(voice.openVoice({})).rejects.toMatchObject({ code: "voice_unavailable" });
  });
});

describe("a voice session on a peer", () => {
  it("carries ignored speech and the answer to it", async () => {
    const onIgnored = vi.fn();
    const onSpeechResumed = vi.fn();
    const onSpeechMissed = vi.fn();
    const { peer, attempt, stream } = await talking({ onIgnored, onSpeechResumed, onSpeechMissed });
    const say = (seq, body) => peer.say({ domain: "voice_frame_v1", attempt, frame: JSON.stringify(voiceFrame(seq, body)) });
    await say(1, { kind: "build.speech_ignored", id: 1, spoken: true });
    await vi.waitFor(() => expect(onIgnored).toHaveBeenCalledExactlyOnceWith({ id: 1, spoken: true }));
    expect(stream.answer(1)).toBe(true);
    await vi.waitFor(async () => expect((await peer.heard()).filter(({ payload }) => payload.domain === "voice_frame_v1")
      .map(({ payload }) => JSON.parse(payload.frame))).toMatchObject([
      { v: 1, seq: 0, kind: "build.clock", id: 0 }, { v: 1, seq: 1, kind: "build.notices" },
      { v: 1, seq: 2, kind: "build.approvals", waiting: [] }, { v: 1, seq: 3, kind: "build.answer", id: 1 }]));
    await say(2, { kind: "build.speech_resumed" });
    await vi.waitFor(() => expect(onSpeechResumed).toHaveBeenCalledOnce());
    await say(3, { kind: "build.speech_missed" });
    await vi.waitFor(() => expect(onSpeechMissed).toHaveBeenCalledOnce());
  });

  it("answers the bridge's challenge with all it is bound to, then speaks the shared protocol", async () => {
    const { peer, attempt, proof, stream, onAudio } = await talking();
    expect(proof).toEqual({ domain: "voice_proof_v1", role: "voice", device_id: DEVICE, session_id: "sess-1",
      attempt, ...CHALLENGE, tools });
    expect(attempt).toMatch(/^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]$/u);

    stream.setInputGate(true);
    expect(stream.sendAudio(silence, undefined, recorded)).toBe(true);
    await peer.say({ domain: "voice_frame_v1", attempt, frame: JSON.stringify(voiceFrame(1, {
      kind: "response.output_audio.delta", block: 0, turn: 1, start: 0, delta: silenceDelta })) });
    await vi.waitFor(() => expect(onAudio).toHaveBeenCalledWith(silence, 0, { turn: 1, start: 0 }));
    await vi.waitFor(async () => expect((await peer.heard()).filter(({ payload }) => payload.domain === "voice_frame_v1")
      .map(({ payload }) => JSON.parse(payload.frame))).toMatchObject([
      { v: 1, seq: 0, kind: "build.clock", id: 0 },
      { v: 1, seq: 1, kind: "build.notices" },
      { v: 1, seq: 2, kind: "build.approvals", waiting: [] },
      { v: 1, seq: 3, kind: "build.input_gate", open: true },
      { v: 1, seq: 4, kind: "input_audio_buffer.append", start: 0, audio: silenceDelta, at: expect.any(Number) },
    ]));
    for (const { route, sender, frame_type } of await peer.heard()) {
      expect({ route, sender, frame_type }).toEqual({ route: `device:${DEVICE}`, sender: "client", frame_type: "data" });
    }
  });

  it("carries audio on the voice channel alone, and only sealed", async () => {
    const { peer, app, stream } = await talking();
    stream.setInputGate(true);
    stream.sendAudio(silence, undefined, recorded);
    await vi.waitFor(async () => expect((await peer.heard()).length).toBe(7));
    expect(peer.channel().sent.join()).not.toMatch(/input_audio|voice_|AAAAAAAAAAAAAAAA/u);
    expect(app.sent).toEqual([]);
  });

  it("answers the bridge's pings", async () => {
    const { peer, attempt } = await talking();
    await peer.say({ domain: "voice_ping_v1", attempt });
    expect(await peer.waitFor("voice_pong_v1")).toEqual({ domain: "voice_pong_v1", attempt });
  });

  it("leaves out tools the bridge did not offer", async () => {
    const { session, peer } = await greeted({ ...greeting, capabilities: ["bridge.epoch", "voice.duplex.v1"] });
    const { ready } = start(session);
    peer.channel().open();
    expect((await admit(peer)).proof).not.toHaveProperty("tools");
    await ready;
  });

  it("holds one session at a time, and the next proves itself afresh on the same channel", async () => {
    const { session, peer, stop, attempt } = await talking();
    await expect(session.openVoice({ isCurrent: () => true })).rejects.toMatchObject({ code: "busy" });
    stop.abort();
    expect(await peer.waitFor("voice_end_v1")).toEqual({ domain: "voice_end_v1", attempt });
    const from = (await peer.heard()).length;
    const next = start(session);
    const second = await admit(peer, from);
    await next.ready;
    expect(second.attempt).not.toBe(attempt);
    expect(peer.link.voiceChannel).toHaveBeenCalledOnce();
  });

  it("says the bridge is busy, and can ask again", async () => {
    const { session, peer } = await greeted();
    const { ready, onEnd } = start(session);
    peer.channel().open();
    const { attempt } = await peer.waitFor("voice_begin_v1");
    await peer.say({ domain: "voice_challenge_v1", attempt, ...CHALLENGE });
    await peer.waitFor("voice_proof_v1");
    await peer.say({ domain: "voice_end_v1", attempt, code: "busy" });
    await expect(ready).rejects.toThrow(/^busy$/u);
    expect(onEnd).not.toHaveBeenCalled();
    const from = (await peer.heard()).length;
    const again = start(session);
    await admit(peer, from);
    await again.ready;
  });

  it("starts again on the same channel after the network stalled mid-speech", async () => {
    const { session, peer, attempt, stream, onAudio, onEnd } = await talking();
    stream.setInputGate(true);
    peer.channel().bufferedAmount = 64 * 1024;
    vi.useFakeTimers();
    stream.sendAudio(silence, undefined, recorded);
    await vi.advanceTimersByTimeAsync(8000);
    vi.useRealTimers();
    expect(onEnd).toHaveBeenCalledExactlyOnceWith("slow_peer");
    await peer.waitFor("voice_end_v1");

    // The network is back: what the bridge had waiting arrives all at once.
    peer.channel().bufferedAmount = 0;
    const from = (await peer.heard()).length;
    for (let block = 0; block < 18; block += 1) {
      await peer.say({ domain: "voice_frame_v1", attempt, frame: JSON.stringify(voiceFrame(block + 1, {
        kind: "response.output_audio.delta", block, turn: 1, start: block * 960, delta: silenceDelta })) });
    }
    await peer.say({ domain: "voice_ping_v1", attempt });
    await peer.say({ domain: "voice_end_v1", attempt });
    const next = start(session);
    const second = await admit(peer, from);
    const again = await next.ready;
    again.setInputGate(true);
    expect(again.sendAudio(silence, undefined, recorded)).toBe(true);
    await peer.say({ domain: "voice_frame_v1", attempt: second.attempt, frame: JSON.stringify(voiceFrame(1, {
      kind: "response.output_audio.delta", block: 0, turn: 1, start: 0, delta: silenceDelta })) });
    await vi.waitFor(() => expect(next.onAudio).toHaveBeenCalledOnce());
    expect(onAudio).not.toHaveBeenCalled();
    expect(next.onEnd).not.toHaveBeenCalled();
    expect(peer.link.voiceChannel).toHaveBeenCalledOnce();
  });

  it("does not prove itself to another bridge process", async () => {
    const { session, peer } = await greeted();
    const { ready } = start(session);
    peer.channel().open();
    const { attempt } = await peer.waitFor("voice_begin_v1");
    await peer.say({ domain: "voice_challenge_v1", attempt, ...CHALLENGE, bridge_epoch: "another" });
    await expect(ready).rejects.toThrow("scope_ended");
    await peer.waitFor("voice_end_v1");
    expect((await peer.heard()).map(({ payload }) => payload.domain)).toEqual(["voice_begin_v1", "voice_end_v1"]);
  });

  it("ignores an earlier session's challenge, frames and end", async () => {
    const { session, peer } = await greeted();
    const { ready } = start(session);
    peer.channel().open();
    await peer.waitFor("voice_begin_v1");
    const old = "O".repeat(42) + "A";
    await peer.say({ domain: "voice_challenge_v1", attempt: old, ...CHALLENGE });
    await peer.say({ domain: "voice_frame_v1", attempt: old, frame: "{}" });
    await peer.say({ domain: "voice_end_v1", attempt: old, code: "busy" });
    await admit(peer);
    await ready;
  });

  it("gives up on a channel or a challenge that never comes", async () => {
    const { session } = await greeted();
    vi.useFakeTimers();
    const { ready } = start(session);
    await vi.advanceTimersByTimeAsync(5000);
    await expect(ready).rejects.toThrow("connection_lost");
  });
});

/** What the browser has sent in the shared voice protocol. */
const spokenFrames = async (peer) => (await peer.heard())
  .filter(({ payload }) => payload.domain === "voice_frame_v1").map(({ payload }) => JSON.parse(payload.frame));

const asksFor = (text) => ({ kind: "conversation.item.create",
  item: { type: "message", role: "user", content: [{ type: "input_text", text }] } });

const without = (capability) => ({ ...greeting, capabilities: greeting.capabilities.filter((name) => name !== capability) });

describe("what a peer is told first", () => {
  it.each([["everything it offers", greeting, ["build.clock", "build.notices", "build.approvals", "build.context", "build.input_gate"]],
    ["no starting map if it did not offer it", without("voice.context.v1"), ["build.clock", "build.notices", "build.approvals", "build.input_gate"]],
    ["nothing of notices if it did not offer them", without("voice.notices.v1"), ["build.clock", "build.approvals", "build.context", "build.input_gate"]],
    ["nothing of its clock if it did not ask for it", without("voice.clock.v1"), ["build.notices", "build.approvals", "build.context", "build.input_gate"]],
    ["nothing of approvals if it did not offer them", without("voice.approvals.v1"), ["build.clock", "build.notices", "build.context", "build.input_gate"]],
  ])("is %s", async (_name, said, kinds) => {
    const { session, peer } = await greeted(said);
    const { ready } = start(session, { startingMap: map });
    peer.channel().open();
    await admit(peer);
    (await ready).setInputGate(true);
    await vi.waitFor(async () => expect((await spokenFrames(peer)).map(({ kind }) => kind)).toEqual(kinds));
  });
});

describe("spoken updates on a peer", () => {
  const FINISHED = "Read this sentence aloud exactly as written: Task 7 is finished.";
  const createTask = { name: "create_task", arguments: { title: "Nobody asked for this" } };
  const running = [];
  afterEach(() => { for (const stop of running.splice(0)) stop(); });

  it("asks the bridge to say one", async () => {
    const { stream, peer } = await talking();
    expect(stream.announce("Task 7 is finished.")).toBe(true);
    await vi.waitFor(async () => expect((await spokenFrames(peer)).at(-1)).toMatchObject(asksFor("Task 7 is finished.")));
  });

  it("sends nothing to a bridge that did not offer them", async () => {
    const { session, peer } = await greeted(without("voice.announcements.v1"));
    const { ready } = start(session);
    peer.channel().open();
    await admit(peer);
    const stream = await ready;
    expect(session.voiceSupport()).not.toHaveProperty("announcements");
    expect(stream.announce("Task 7 is finished.")).toBe(false);
    stream.setInputGate(true);
    await vi.waitFor(async () => expect((await spokenFrames(peer)).map(({ kind }) => kind)).toEqual(["build.clock", "build.notices", "build.approvals", "build.input_gate"]));
  });

  /** Voice as the app runs it, with `create_task` set to Always and a finished
   * task arriving after Start. Only the microphone and the task list are fakes. */
  async function withAnUpdateSpoken() {
    const { session, peer } = await greeted();
    const effect = vi.fn(() => ({ status: "filed" }));
    const preview = vi.fn(async () => false);
    const policy = { check: async () => ({ choice: "always", revision: 1, settings: {} }),
      dispatch: async (_name, run) => ({ status: "ran", value: await run({ revision: 1 }) }) };
    let microphone;
    const voice = createVoiceController({ connect: (options) => connectVoiceSession({ ...options,
      authority: { current: () => true, open: (opening) => session.openVoice({ ...opening, deviceId: DEVICE }) },
      startAudio: (audio) => {
        microphone = audio;
        return { ready: Promise.resolve(), openingDelay: () => 0, setCapture() {}, chime() {}, stop() {}, cut() {}, heardPrefix: () => 0, play: () => true };
      } }) });
    voice.setToolCallHandler(createBuildVoiceDispatch({ policy: () => policy, preview, report: vi.fn(), revision: () => 1,
      prepare: async () => ({ title: "Create a task", execute: (commit) => commit(effect) }) }), { tools: VOICE_TOOLS });
    voice.configure({ enabled: true, providerDeviceId: DEVICE });
    let ledger;
    running.push(mountSpokenUpdates({ voice, choices: () => spokenUpdateChoices({}),
      follow: (following) => { ledger = following; ledger.record("build", []); return () => {}; } }), () => voice.stop());
    void voice.start();
    await vi.waitFor(() => expect(peer.channels).toHaveLength(1));
    peer.channel().open();
    const { attempt } = await admit(peer);
    await vi.waitFor(() => expect(voice.state().connection).toBe("live"));
    ledger.record("build", taskUpdates({ deviceId: DEVICE, id: "build" }, [{ id: "task-7", number: 7, watched: true,
      unread_count: 1, status: "done", state: "closed", done_at: new Date(Date.now() + 1000).toISOString() }]));
    await vi.waitFor(async () => expect(await spokenFrames(peer)).toContainEqual(expect.objectContaining(asksFor(FINISHED))),
      { timeout: 6000 });

    let made = 0;
    /** The model calls `create_task`; what the app tells it back. */
    const called = async (marks = {}) => {
      made += 1;
      const call_id = `call_${made}`;
      await peer.say({ domain: "voice_frame_v1", attempt, frame: JSON.stringify(voiceFrame(made, {
        kind: "response.function_call_arguments.done", response_id: `resp_${made}`, call_id, remaining_ms: 12_000,
        ...createTask, ...marks })) });
      return vi.waitFor(async () => {
        const answer = (await spokenFrames(peer)).find(({ item }) => item?.call_id === call_id);
        expect(answer).toBeDefined();
        return JSON.parse(answer.item.output);
      });
    };
    return { called, effect, preview, hears: () => microphone.onHeard() };
  }

  it("speaks a finished task, and lets no tool change anything until the user speaks", async () => {
    const { called, effect, preview, hears } = await withAnUpdateSpoken();
    expect(notifyUpdate).toHaveBeenCalledOnce();
    expect(await called({ unprompted: true })).toEqual({ error: "user_must_ask" });
    expect(preview).not.toHaveBeenCalled();
    // A call the bridge no longer marks still needs the screen, even on Always.
    expect(await called()).toEqual({ error: "declined" });
    expect(preview).toHaveBeenCalledOnce();
    expect(effect).not.toHaveBeenCalled();

    hears();
    expect(await called()).toEqual({ status: "filed" });
    expect(preview).toHaveBeenCalledOnce();
    expect(effect).toHaveBeenCalledOnce();
  }, 15_000);
});

describe("what ends voice, and nothing else", () => {
  const ended = async ({ session, onEnd, app, lost }, code) => {
    await vi.waitFor(() => expect(onEnd).toHaveBeenCalledExactlyOnceWith(code));
    expect(lost).not.toHaveBeenCalled();
    void session.rawCall("ping").catch(() => {});
    await vi.waitFor(() => expect(app.sent.length).toBeGreaterThan(0));
  };

  it("the channel closing", async () => {
    const stood = await talking();
    stood.peer.channel().close();
    await ended(stood, "connection_lost");
    expect(stood.session.voiceSupport()).toBeNull();
  });

  it.each([
    ["sealed under another key", async (peer) => peer.seal({}, { key: await transport.generateSessionKey() })],
    ["for another session", (peer) => peer.seal({}, { session: "sess-2" })],
    ["from the client's side of the wire", (peer) => peer.seal({}, { sender: "client" })],
    ["that is not sealed at all", async () => JSON.stringify({ domain: "voice_end_v1" })],
    ["too large", async () => "x".repeat(64 * 1024 + 1)],
  ])("a message %s", async (_name, message) => {
    const stood = await talking();
    stood.peer.channel().receive(await message(stood.peer));
    await ended(stood, "connection_lost");
    expect(stood.peer.channel().readyState).toBe("closed");
  });

  it("an ICE restart, until the path is back and someone starts it again", async () => {
    const stood = await talking();
    stood.peer.recover(true);
    await ended(stood, "scope_ended");
    expect(stood.session.voiceSupport()).toBeNull();
    stood.peer.recover(false);
    expect(stood.session.voiceSupport()).toEqual({ ...offered.voice, tools: true, announcements: true, context: true, notices: true, clock: true, approvals: true, buildOptions: true });
    const from = (await stood.peer.heard()).length;
    const next = start(stood.session);
    await admit(stood.peer, from);
    await next.ready;
  });

  it("the bridge greeting again without it", async () => {
    const stood = await talking();
    stood.session.acceptGreeting({ ...greeting, bridge_epoch: "another", voice_datachannel: undefined });
    await ended(stood, "scope_ended");
    expect(stood.session.voiceSupport()).toBeNull();
  });

  it("the session closing", async () => {
    const { session, onEnd } = await talking();
    session.close();
    expect(onEnd).toHaveBeenCalledExactlyOnceWith("scope_ended");
    expect(session.voiceSupport()).toBeNull();
  });

  it("a path too slow for speech", async () => {
    const stood = await talking();
    stood.stream.setInputGate(true);
    stood.peer.channel().bufferedAmount = 64 * 1024;
    vi.useFakeTimers();
    stood.stream.sendAudio(silence, undefined, recorded);
    await vi.advanceTimersByTimeAsync(8000);
    expect(stood.onEnd).toHaveBeenCalledExactlyOnceWith("slow_peer");
  });
});

describe("what Start says when voice was offered and cannot be had", () => {
  const destination = { transportKey: "webrtc", hostname: undefined, model: offered.voice.model };
  const startOn = (session) => {
    vi.spyOn(deviceContexts, "contextFor").mockReturnValue({ deviceId: DEVICE, session, accountActive: () => true });
    return captureVoiceAuthority(DEVICE, destination);
  };

  it.each([
    ["its channel closed", ({ peer }) => peer.channel().close()],
    ["the peer is finding a new path", ({ peer }) => peer.recover(true)],
  ])("asks for a reconnection when %s", async (_name, lose) => {
    const stood = await talking();
    lose(stood);
    expect(() => startOn(stood.session)).toThrow(/^voice_reconnect$/u);
    await expect(stood.session.openVoice({})).rejects.toThrow(/^voice_reconnect$/u);
    expect(voiceErrorMessage("voice_reconnect")).toMatch(/reconnects.*[Rr]eload/u);
  });

  it("still names what is missing when the bridge never offered it", async () => {
    const { session } = await greeted({ ...greeting, voice_datachannel: undefined });
    vi.spyOn(deviceContexts, "captureDeviceGreeting").mockReturnValue({ current: () => true });
    expect(() => startOn(session)).toThrow(/^voice_unavailable$/u);
  });
});
