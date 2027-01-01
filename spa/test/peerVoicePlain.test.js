// A voice session whose messages travel under DTLS alone. What decides who may
// talk stays sealed, and a message in the wrong form ends the channel.

import { expect, it, describe, vi } from "vitest";
import * as transport from "@build/secure-transport";
import offered from "../../fixtures/api/voice/peer-greeting.json";
import { createSessionVoice } from "../src/core/voiceAgent/sessionVoice.js";
import { BRIDGE_EPOCH, CHALLENGE, voiceFrame, voicePeer } from "./voicePeerFixture.js";

const PLAIN = "dtls-json-v1";
const DEVICE = "dev-a";
const sessionId = "sess-1";
const silence = new Uint8Array(1920);
const delta = btoa(String.fromCharCode(...silence));
const greetingWith = (voice_datachannel) => ({ bridge_epoch: BRIDGE_EPOCH, ...offered, voice_datachannel });

async function greeted(descriptor = offered.voice_datachannel) {
  const sessionKeyB64 = await transport.generateSessionKey();
  const peer = voicePeer({ sessionId, sessionKeyB64 });
  const codec = {
    seal: (payload) => transport.encryptFrame({ sessionKeyB64, outerFields: { session_id: sessionId, route_to: `device:${DEVICE}` },
      frameFields: { frame_type: "data", sender: "client", payload } }),
    open: async (envelope) => (await transport.decryptEnvelope({ sessionKeyB64, envelope })).payload,
  };
  const voice = createSessionVoice({ codec, deviceId: DEVICE, sessionId, bridgeEpoch: { current: () => ({ bridge_epoch: BRIDGE_EPOCH }) } });
  voice.carry(peer.link);
  voice.greeted(greetingWith(descriptor));
  return { voice, peer };
}

function start(voice) {
  const stop = new AbortController();
  const events = { onAudio: vi.fn(() => true), onCut: vi.fn(() => 0), onEnd: vi.fn() };
  const ready = voice.openVoice({ signal: stop.signal, isCurrent: () => true, ...events });
  ready.catch(() => {});
  return { ready, stop, ...events };
}

/** Up to the proof, which the bridge has yet to answer. */
async function proven(stood, from = 0) {
  const started = start(stood.voice);
  const channel = stood.peer.channel();
  if (channel.readyState === "connecting") channel.open();
  const { attempt } = await stood.peer.waitFor("voice_begin_v1", from);
  await stood.peer.say({ domain: "voice_challenge_v1", attempt, ...CHALLENGE });
  const proof = await stood.peer.waitFor("voice_proof_v1", from);
  return { ...stood, ...started, channel, attempt, proof };
}

const accept = ({ peer, attempt }, payload_protocol = PLAIN) =>
  peer.say({ domain: "voice_accepted_v1", attempt, payload_protocol });
const say = ({ peer, attempt }, seq, body) =>
  peer.say({ domain: "voice_frame_v1", attempt, frame: JSON.stringify(voiceFrame(seq, body)) });
const audio = (seq, block = 0) => [seq, { kind: "response.output_audio.delta", block, turn: 1, start: block * 960, delta }];

async function talking(stood, from = 0) {
  const session = await proven(stood ?? await greeted(), from);
  await accept(session);
  await say(session, 0, { kind: "session.created" });
  return { ...session, stream: await session.ready };
}

const closes = ({ channel }) => vi.waitFor(() => expect(channel.readyState).toBe("closed"));

describe("a bridge that offers voice under DTLS alone", () => {
  it("is asked for it in the sealed proof, and only speech is written plain", async () => {
    const session = await talking();
    expect(session.proof.payload_protocol).toBe(PLAIN);
    session.stream.setInputGate(true);
    expect(session.stream.sendAudio(silence, undefined, { at: performance.now(), end: 7 })).toBe(true);
    await say(session, ...audio(1));
    await vi.waitFor(() => expect(session.onAudio).toHaveBeenCalledWith(silence, 0, { turn: 1, start: 0 }));
    await vi.waitFor(async () => expect((await session.peer.heard()).length).toBeGreaterThan(6));

    const heard = await session.peer.heard();
    expect(heard.slice(0, 2).map(({ plain, sender }) => ({ plain, sender }))).toEqual([{ sender: "client" }, { sender: "client" }]);
    expect(heard.slice(2).every(({ plain, payload }) => plain && payload.domain === "voice_frame_v1")).toBe(true);
    const [begin, proof] = session.channel.sent;
    expect(begin + proof).not.toMatch(/voice_|payload_protocol/u);
    const frames = session.channel.sent.slice(2).map((text) => JSON.parse(text));
    expect(frames.map(({ seq }) => seq)).toEqual(frames.map((_frame, index) => index + 1));
    expect(new Set(frames.map(({ binding_id }) => binding_id))).toEqual(new Set([CHALLENGE.challenge]));
  });

  it("proves the next session under seal, whoever ended the last", async () => {
    const stood = await greeted();
    const first = await talking(stood);
    first.stop.abort();
    await stood.peer.waitFor("voice_end_v1");
    await say(first, ...audio(1));
    await stood.peer.say({ domain: "voice_end_v1", attempt: first.attempt });

    let from = (await stood.peer.heard()).length;
    const second = await talking(stood, from);
    await stood.peer.say({ domain: "voice_end_v1", attempt: second.attempt, code: "destination_changed" });
    await vi.waitFor(() => expect(second.onEnd).toHaveBeenCalledExactlyOnceWith("destination_changed"));
    expect(await stood.peer.waitFor("voice_end_v1", from)).toEqual({ domain: "voice_end_v1", attempt: second.attempt });

    from = (await stood.peer.heard()).length;
    const third = await talking(stood, from);
    expect((await stood.peer.heard())[from].plain).toBeUndefined();
    await say(third, ...audio(1));
    await vi.waitFor(() => expect(third.onAudio).toHaveBeenCalledOnce());
    expect(stood.peer.link.voiceChannel).toHaveBeenCalledOnce();
  });

  it("may be stopped between the proof and its answer", async () => {
    const stood = await greeted();
    const first = await proven(stood);
    first.stop.abort();
    await stood.peer.waitFor("voice_end_v1");
    expect((await stood.peer.heard()).at(-1).plain).toBe(true);
    await accept(first);
    await stood.peer.say({ domain: "voice_end_v1", attempt: first.attempt });
    const second = await talking(stood, (await stood.peer.heard()).length);
    expect(second.attempt).not.toBe(first.attempt);
  });

  it("refuses a proof under seal, and may be asked again", async () => {
    const stood = await greeted();
    const first = await proven(stood);
    await stood.peer.say({ domain: "voice_end_v1", attempt: first.attempt, code: "busy" });
    await expect(first.ready).rejects.toThrow(/^busy$/u);
    await stood.peer.waitFor("voice_end_v1");
    const ends = (await stood.peer.heard()).filter(({ payload }) => payload.domain === "voice_end_v1");
    expect(ends).toHaveLength(1);
    await talking(stood, (await stood.peer.heard()).length);
  });
});

describe("what ends the channel rather than being read another way", () => {
  it.each([
    ["sealed speech in place of an answer", (session) => say(session, 0, { kind: "session.created" })],
    ["an acceptance of another form", (session) => accept(session, "secretbox-v1")],
    ["an acceptance of another attempt", (session) => accept({ ...session, attempt: `${"O".repeat(42)}A` })],
    ["plain speech before the acceptance", ({ channel, attempt }) => channel.receive(JSON.stringify({
      protocol: PLAIN, binding_id: CHALLENGE.challenge, seq: 1, frame_type: "data",
      payload: { domain: "voice_frame_v1", attempt, frame: JSON.stringify(voiceFrame(0, { kind: "session.created" })) } }))],
  ])("%s", async (_name, answer) => {
    const session = await proven(await greeted());
    await answer(session);
    await closes(session);
    await expect(session.ready).rejects.toThrow();
  });

  const frame = (changes) => ({ peer, attempt }) => peer.write({ domain: "voice_ping_v1", attempt })
    .then((text) => JSON.stringify({ ...JSON.parse(text), ...changes }));
  it.each([
    ["sealed speech after the acceptance", ({ peer, attempt }) => peer.seal({ domain: "voice_ping_v1", attempt })],
    ["a repeated frame", frame({ seq: 1 })],
    ["a skipped frame", frame({ seq: 3 })],
    ["a frame of another session", frame({ binding_id: `${"D".repeat(42)}A` })],
    ["a frame of another protocol", frame({ protocol: "dtls-json-v2" })],
    ["a close frame", frame({ frame_type: "close" })],
  ])("%s", async (_name, next) => {
    const session = await talking();
    session.channel.receive(await next(session));
    await closes(session);
    expect(session.onEnd).toHaveBeenCalledExactlyOnceWith("connection_lost");
  });
});

it.each([
  ["nothing else", undefined],
  ["a form this app does not know", ["dtls-json-v2"]],
  ["something that is no list", PLAIN],
])("stays sealed with a bridge that offers %s", async (_name, payload_protocols) => {
  const stood = await greeted({ version: 1, protocol: "build.voice.v1", payload_protocols });
  const session = await proven(stood);
  expect(session.proof).not.toHaveProperty("payload_protocol");
  await say(session, 0, { kind: "session.created" });
  (await session.ready).setInputGate(true);
  await vi.waitFor(async () => expect((await stood.peer.heard()).length).toBeGreaterThan(4));
  expect((await stood.peer.heard()).some(({ plain }) => plain)).toBe(false);
});
