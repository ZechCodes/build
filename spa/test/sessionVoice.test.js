import { afterEach, describe, expect, it, vi } from "vitest";
import * as transport from "@build/secure-transport";
// What the real bridge adds to its `session.hello` reply on a peer connection.
// bridge/src/rtc/voice/tests.rs holds the bridge to it.
import offered from "../../fixtures/api/voice/peer-greeting.json";
import { definitions as tools } from "../../fixtures/api/voice/tools.json";
import { createBridgeEpoch } from "../src/core/bridgeEpoch.js";
import { createSessionVoice } from "../src/core/voiceAgent/sessionVoice.js";
import { openSession } from "../src/core/session.js";
import { BRIDGE_EPOCH, CHALLENGE, voiceFrame, voicePeer } from "./voicePeerFixture.js";

const DEVICE = "dev-a";
const greeting = {
  bridge_epoch: BRIDGE_EPOCH, journal_incarnation: "journal-1", ...offered,
  capabilities: ["bridge.epoch", ...offered.capabilities],
};
const silence = new Uint8Array(1920);
const silenceDelta = btoa(String.fromCharCode(...silence));

afterEach(() => vi.useRealTimers());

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

/** The bridge admits the session it is asked for. */
async function admit(peer, from = 0) {
  const { attempt } = await peer.waitFor("voice_begin_v1", from);
  await peer.say({ domain: "voice_challenge_v1", attempt, ...CHALLENGE });
  const proof = await peer.waitFor("voice_proof_v1", from);
  await peer.say({ domain: "voice_frame_v1", attempt, frame: JSON.stringify(voiceFrame(0, { kind: "session.created" })) });
  return { attempt, proof };
}

async function talking() {
  const stood = await greeted();
  const voice = start(stood.session);
  await vi.waitFor(() => expect(stood.peer.channels).toHaveLength(1));
  stood.peer.channel().open();
  const admitted = await admit(stood.peer);
  return { ...stood, ...voice, ...admitted, stream: await voice.ready };
}

describe("what a peer session offers", () => {
  it("takes the bridge's own greeting for voice, and makes no channel for it", async () => {
    const { session, peer } = await greeted();
    expect(session.voiceSupport()).toEqual({ ...offered.voice, tools: true });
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
  it("answers the bridge's challenge with all it is bound to, then speaks the shared protocol", async () => {
    const { peer, attempt, proof, stream, onAudio } = await talking();
    expect(proof).toEqual({ domain: "voice_proof_v1", role: "voice", device_id: DEVICE, session_id: "sess-1",
      attempt, ...CHALLENGE, tools });
    expect(attempt).toMatch(/^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]$/u);

    stream.setInputGate(true);
    expect(stream.sendAudio(silence)).toBe(true);
    await peer.say({ domain: "voice_frame_v1", attempt, frame: JSON.stringify(voiceFrame(1, {
      kind: "response.output_audio.delta", block: 0, turn: 1, start: 0, delta: silenceDelta })) });
    await vi.waitFor(() => expect(onAudio).toHaveBeenCalledWith(silence, 0, { turn: 1, start: 0 }));
    await vi.waitFor(async () => expect((await peer.heard()).filter(({ payload }) => payload.domain === "voice_frame_v1")
      .map(({ payload }) => JSON.parse(payload.frame))).toMatchObject([
      { v: 1, seq: 0, kind: "build.input_gate", open: true },
      { v: 1, seq: 1, kind: "input_audio_buffer.append", start: 0, audio: silenceDelta },
    ]));
    for (const { route, sender, frame_type } of await peer.heard()) {
      expect({ route, sender, frame_type }).toEqual({ route: `device:${DEVICE}`, sender: "client", frame_type: "data" });
    }
  });

  it("carries audio on the voice channel alone, and only sealed", async () => {
    const { peer, app, stream } = await talking();
    stream.setInputGate(true);
    stream.sendAudio(silence);
    await vi.waitFor(async () => expect((await peer.heard()).length).toBe(4));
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
    expect(stood.session.voiceSupport()).toEqual({ ...offered.voice, tools: true });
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
    stood.stream.sendAudio(silence);
    await vi.advanceTimersByTimeAsync(1000);
    expect(stood.onEnd).toHaveBeenCalledExactlyOnceWith("slow_peer");
  });
});
