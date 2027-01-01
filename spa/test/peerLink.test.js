// The upgrade, whole job in one call: ICE servers, the two negotiated channels,
// the offer and the trickle both ways, settled once both channels are open.
// A failure anywhere leaves the caller on the relay, with no retry loop.

import { afterEach, beforeEach, describe, it, expect, onTestFinished, vi } from "vitest";
import { openPeerLink } from "../src/core/peerLink.js";
import { clearConnectionDiagnosticHistory, connectionDiagnosticHistory, connectionDiagnosticReport } from "../src/core/connectionDiagnostics.js";
import { diagnosticsJson } from "../src/core/connectionDiagnosticsModel.js";
import { createSessionRpc } from "../src/core/sessionRpc.js";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

// Diagnostic entries carry `at: Date.now()`, and the leak checks below look for
// candidate port 5000 anywhere in the serialized history. Every real clock
// reading from 1791500000000 to 1791500099999 contains "5000" (#428), so the
// tests that make that check pin the clock to an instant whose digits stay clear
// of it for the minute or so of fake time they advance.
const DIAGNOSTIC_CLOCK = 1791511111111;

class FakeEventTarget {
  constructor() {
    this.listeners = {};
  }
  addEventListener(type, fn) {
    (this.listeners[type] ||= []).push(fn);
  }
  removeEventListener(type, fn) {
    this.listeners[type] = (this.listeners[type] || []).filter((listener) => listener !== fn);
  }
  listenerCount(type) {
    return (this.listeners[type] || []).length;
  }
  emit(type, event = {}) {
    (this.listeners[type] || []).forEach((fn) => fn(event));
  }
}

class FakeChannel extends FakeEventTarget {
  constructor(label, init) {
    super();
    this.label = label;
    this.init = init;
    this.id = init.id;
    this.readyState = "connecting";
    this.sent = [];
    this.bufferedAmount = 0;
  }
  open() {
    this.readyState = "open";
    this.emit("open");
  }
  send(text) {
    this.sent.push(text);
  }
  close() {
    this.readyState = "closed";
    this.emit("close");
  }
}

class FakePeerConnection extends FakeEventTarget {
  constructor(config) {
    super();
    this.config = config;
    this.channels = new Map();
    this.localDescriptions = [];
    this.remoteDescriptions = [];
    this.remoteCandidates = [];
    this.connectionState = "new";
    this.iceGatheringState = "complete";
    this.closed = false;
    this.autoConnect = true;
    this.localCandidateType = "host";
    this.remoteCandidateType = "host";
    FakePeerConnection.instances.push(this);
  }
  createDataChannel(label, init) {
    const channel = new FakeChannel(label, init);
    this.channels.set(label, channel);
    return channel;
  }
  /** The stats a browser answers with once a pair has won. A case can say
   *  which pair that is; the default is a direct one. */
  async getStats() {
    return new Map(
      [
        { id: "pair-1", type: "candidate-pair", state: "succeeded", nominated: true, localCandidateId: "l", remoteCandidateId: "r" },
        { id: "l", type: "local-candidate", candidateType: this.localCandidateType },
        { id: "r", type: "remote-candidate", candidateType: this.remoteCandidateType },
      ].map((entry) => [entry.id, entry]),
    );
  }
  async createOffer(options = {}) {
    return { type: "offer", sdp: `v=0 offer ${this.localDescriptions.length}${options.iceRestart ? " restart" : ""}` };
  }
  async setLocalDescription(description) {
    this.localDescriptions.push(description);
  }
  async setRemoteDescription(description) {
    this.remoteDescriptions.push(description);
    if (this.autoConnect && [...this.channels.values()].every(({ readyState }) => readyState === "open")) {
      this.connectionState = "connected";
      this.emit("connectionstatechange");
    }
  }
  setConfiguration(config) {
    this.config = config;
  }
  async addIceCandidate(candidate) {
    this.remoteCandidates.push(candidate);
  }
  close() {
    this.closed = true;
    this.connectionState = "closed";
    for (const channel of this.channels.values()) if (channel.readyState !== "closed") channel.close();
  }
  fail() {
    this.connectionState = "failed";
    this.emit("connectionstatechange");
  }
  gather(candidate) {
    this.emit("icecandidate", { candidate });
  }
}
FakePeerConnection.instances = [];

const SERVERS = [{ urls: ["stun:stun.cloudflare.com:3478"] }];

function stand({ signalImpl, servers = SERVERS, ...rest } = {}) {
  FakePeerConnection.instances.length = 0;
  const signalled = [];
  const candidateSinks = [];
  const respond =
    signalImpl || (async (method) => (method === "rtc.offer" ? { sdp: "v=0 answer" } : {}));
  const signal = (method, params) => {
    signalled.push([method, params]);
    return respond(method, params);
  };
  const fetchIceServers = vi.fn(async () => servers);
  const link = openPeerLink({
    signal,
    fetchIceServers,
    RTCPeerConnectionImpl: FakePeerConnection,
    onPush: (deliver) => {
      candidateSinks.push(deliver);
      return () => candidateSinks.splice(candidateSinks.indexOf(deliver), 1);
    },
    ...rest,
  });
  link.catch(() => {});
  return { link, signalled, fetchIceServers, candidateSinks, peer: () => FakePeerConnection.instances.at(-1) };
}

async function upgrade(options) {
  const stood = stand(options);
  await tick();
  const peer = stood.peer();
  peer.channels.get("app").open();
  peer.channels.get("term").open();
  peer.connectionState = "connected";
  peer.emit("connectionstatechange");
  return { ...stood, peer, resolved: await stood.link };
}

/** A pair in a stats report, and the two candidates it is made of. */
const pairEntries = (id, { localType, remoteType, state = "succeeded", nominated = false }) => [
  { id, type: "candidate-pair", state, nominated, localCandidateId: `${id}-l`, remoteCandidateId: `${id}-r` },
  { id: `${id}-l`, type: "local-candidate", candidateType: localType },
  { id: `${id}-r`, type: "remote-candidate", candidateType: remoteType },
];

/** A session that landed on TURN, over a check list the case chooses. The
 *  interesting one is the maintainer's: a direct pair that ALSO succeeded,
 *  which the relay pair merely beat to nomination. */
const asReport = (entries) => new Map(entries.map((entry) => [entry.id, entry]));

async function landed({ report, path, ...options }) {
  const stood = stand(options);
  await vi.advanceTimersByTimeAsync(0);
  const peer = stood.peer();
  peer.getStats = report;
  peer.channels.get("app").open();
  peer.channels.get("term").open();
  peer.connectionState = "connected";
  peer.emit("connectionstatechange");
  await vi.advanceTimersByTimeAsync(0);
  const resolved = await stood.link;
  expect(resolved.transportPath()).toBe(path);
  return { ...stood, peer, resolved };
}

/** A session that landed on TURN, over a check list the case chooses. The
 *  interesting one is the maintainer's: a direct pair that ALSO succeeded,
 *  which the relay pair merely beat to nomination. */
const landedOnRelay = ({ alsoDirect = "succeeded", ...options } = {}) =>
  landed({
    ...options,
    path: "turn",
    report: async () =>
      asReport([
        ...pairEntries("relayed", { localType: "relay", remoteType: "host", nominated: true }),
        ...(alsoDirect ? pairEntries("direct", { localType: "host", remoteType: "host", state: alsoDirect }) : []),
      ]),
  });

const landedDirect = () =>
  landed({
    path: "direct",
    report: async () => asReport(pairEntries("direct", { localType: "host", remoteType: "host", nominated: true })),
  });

const offers = (signalled) => signalled.filter(([method]) => method === "rtc.offer").length;
const hostSweepDiagnostic = (generation, { candidateReason = "mdns-pending", eligible = true, status = "started", candidates = { mdns_pending: 1 },
  eligible_unresolved = eligible && status !== "skipped" ? 1 : 0, ...sweep } = {}) => ({
  type: "rtc.diagnostics", event: "host-sweep", reason: candidateReason, candidates,
  sweep: { generation, status, eligible, eligible_unresolved, addresses_sent: 0, reason: null, prflx_followed: false, ...sweep },
});
const bridgeGenerationDiagnostic = (generation) => ({ type: "rtc.diagnostics", event: "generation", generation, reason: "no-host-candidates", candidates: {} });

/** What the connection recorded under one event, in order — point 3's half of
 *  #31: the diagnostics say which pair type a session landed on and whether it
 *  was ever re-nominated. */
const diagnosticsOf = (event) =>
  connectionDiagnosticHistory().filter((entry) => entry.event === event).map((entry) => entry.state);

/** The real session filter between the bridge's pushes and a peer link: one
 *  encrypted session that has not greeted its bridge yet. Its bridge answers
 *  every offer; `receive` delivers whatever else that bridge sends. */
function ungreetedSession() {
  let deliver;
  const wire = {
    onEnvelope: (listener) => { deliver = listener; },
    onClose: () => {},
    send: async ({ payload }) => {
      if (payload.method === "rtc.offer") {
        deliver({ payload: { id: payload.id, ok: true, bridge_epoch: "boot-A", result: { sdp: "v=0 answer" } } });
      }
    },
  };
  const rpc = createSessionRpc({
    sessionId: "ungreeted", sessionKeyB64: "test-key", deviceId: "test-device",
    transport: { encryptFrame: async ({ frameFields }) => frameFields, decryptEnvelope: async ({ envelope }) => envelope },
  });
  rpc.rideOn(wire);
  return { rpc, receive: (payload) => deliver({ payload: { bridge_epoch: "boot-A", ...payload } }) };
}

describe("openPeerLink", () => {
  it("adds relay-only bridge trickle through the encrypted session before any greeting", async () => {
    clearConnectionDiagnosticHistory();
    const { rpc, receive } = ungreetedSession();
    const stood = stand({ signalImpl: (method, params) => rpc.call(method, params), onPush: rpc.onPush });
    let resolved;
    try {
      await tick();
      const peer = stood.peer();
      peer.localCandidateType = "relay";
      peer.remoteCandidateType = "relay";
      const candidate = { candidate: "candidate:1 1 udp 1 203.0.113.1 5000 typ relay", sdpMid: "0", sdpMLineIndex: 0 };
      await receive({ type: "rtc.ice", candidate });
      await tick();
      expect(rpc.bridgeEpoch.current()).toBeNull();
      expect(peer.remoteDescriptions).toEqual([{ type: "answer", sdp: "v=0 answer" }]);
      expect(peer.remoteCandidates).toEqual([candidate]);
      expect(connectionDiagnosticHistory().filter(({ event }) => event === "remote-candidate"))
        .toMatchObject([{ type: "relay", outcome: "accepted", generation: 0 }]);
      peer.channels.get("app").open();
      peer.channels.get("term").open();
      peer.connectionState = "connected";
      peer.emit("connectionstatechange");
      resolved = await stood.link;
    } finally {
      resolved?.close();
      stood.peer()?.channels.get("app").close();
      await stood.link.catch(() => {});
      rpc.close();
    }
  });

  it("records answer receipt and successful application without SDP or credentials", async () => {
    clearConnectionDiagnosticHistory();
    const { resolved } = await upgrade();
    expect(diagnosticsOf("answer")).toEqual(["received", "applied"]);
    expect(JSON.stringify(connectionDiagnosticHistory())).not.toContain("v=0 answer");
    resolved.close();
  });

  it("records answer application failure and preserves the original rejection", async () => {
    clearConnectionDiagnosticHistory();
    const error = new DOMException("private.local 203.0.113.1 secret", "OperationError");
    const stood = stand({ signalImpl: async () => {
      FakePeerConnection.instances.at(-1).setRemoteDescription = async () => { throw error; };
      return { sdp: "private answer" };
    } });
    await expect(stood.link).rejects.toBe(error);
    expect(diagnosticsOf("answer")).toEqual(["received", "error"]);
    expect(connectionDiagnosticHistory().find(({ event, state }) => event === "answer" && state === "error"))
      .toMatchObject({ error: "OperationError", generation: 0 });
    expect(JSON.stringify(connectionDiagnosticHistory())).not.toMatch(/private|203\.0\.113\.1|secret/);
  });

  it("records safe remote candidate acceptance, rejection and unexpected error", async () => {
    clearConnectionDiagnosticHistory();
    const { peer, resolved, candidateSinks } = await upgrade();
    const receive = (candidate) => candidateSinks[0]({ type: "rtc.ice", candidate: { candidate } });
    receive("candidate:1 1 udp 1 203.0.113.1 5000 typ relay");
    await tick();
    peer.addIceCandidate = () => { throw new DOMException("private.local credential", "OperationError"); };
    receive("candidate:2 1 udp 1 2001:db8::1 5000 typ srflx");
    await tick();
    peer.addIceCandidate = async () => { throw new Error("private.local credential"); };
    receive("candidate:3 1 udp 1 private.local 5000 typ host");
    await tick();
    expect(connectionDiagnosticHistory().filter(({ event }) => event === "remote-candidate"))
      .toMatchObject([
        { type: "relay", family: "ipv4", outcome: "accepted", generation: 0 },
        { type: "srflx", family: "ipv6", outcome: "rejected", generation: 0, error: "OperationError" },
        { type: "host", family: "mdns", outcome: "error", generation: 0, error: "unknown" },
      ]);
    expect(JSON.stringify(connectionDiagnosticHistory())).not.toMatch(/private|203\.0\.113\.1|2001:db8|credential/);
    resolved.close();
  });

  it("records gathering transitions and each local candidate's safe type and family", async () => {
    clearConnectionDiagnosticHistory();
    const { peer, resolved } = await upgrade();
    peer.iceGatheringState = "gathering";
    peer.emit("icegatheringstatechange");
    peer.gather({ candidate: "candidate:1 1 udp 1 203.0.113.1 5000 typ srflx" });
    peer.iceGatheringState = "complete";
    peer.emit("icegatheringstatechange");
    expect(diagnosticsOf("gathering-state")).toEqual(["gathering", "complete"]);
    expect(connectionDiagnosticHistory().find(({ event }) => event === "local-candidate"))
      .toMatchObject({ type: "srflx", family: "ipv4", generation: 0 });
    resolved.close();
    expect(peer.listenerCount("icegatheringstatechange")).toBe(0);
  });

  it("closes a cancelled wake candidate even while its channels are still opening", async () => {
    const controller = new AbortController();
    const { link, peer, candidateSinks } = stand({ openingSignal: controller.signal });
    await tick();
    controller.abort();
    expect(peer().closed).toBe(true);
    await expect(link).rejects.toThrow();
    expect(candidateSinks).toHaveLength(0);
  });

  it("omits the optional client hint before its capability is known", async () => {
    const { resolved, signalled } = await upgrade({ clientId: () => null });
    expect(signalled.find(([method]) => method === "rtc.offer")[1]).not.toHaveProperty("client_id");
    resolved.close();
  });

  it("reads the client hint again for a restart after the greeting establishes support", async () => {
    let hint = null;
    const { resolved, peer, signalled } = await upgrade({ clientId: () => hint, confirmCarried: async () => true });
    const clientId = "773d4f16-a915-43cb-a067-c31bf8dfe1aa";
    hint = clientId;
    peer.fail();
    for (let index = 0; index < 6; index += 1) await tick();
    const offers = signalled.filter(([method]) => method === "rtc.offer");
    expect(offers).toHaveLength(2);
    expect(offers[0][1]).not.toHaveProperty("client_id");
    expect(offers[1][1]).toHaveProperty("client_id", clientId);
    expect(JSON.stringify(connectionDiagnosticHistory())).not.toContain(clientId);
    resolved.close();
  });
  it("offers two negotiated channels with the ICE servers it fetched, and settles when both open", async () => {
    const { peer, signalled, resolved, fetchIceServers } = await upgrade();
    expect(fetchIceServers).toHaveBeenCalledTimes(1);
    expect(peer.config.iceServers).toEqual(SERVERS);
    expect(peer.channels.get("app").init).toMatchObject({ negotiated: true, id: 0, ordered: true });
    expect(peer.channels.get("term").init).toMatchObject({ negotiated: true, id: 1, ordered: true });
    expect(signalled[0]).toEqual(["rtc.offer", { sdp: "v=0 offer 0", ice_servers: SERVERS }]);
    expect(peer.remoteDescriptions).toEqual([{ type: "answer", sdp: "v=0 answer" }]);
    expect(resolved.app.send).toBeTypeOf("function");
    expect(resolved.term.send).toBeTypeOf("function");
  });

  it("trickles its own candidates over the relay and feeds the bridge's to the peer", async () => {
    const { peer, signalled, candidateSinks } = await upgrade();
    peer.gather({ candidate: "candidate:1 1 udp", toJSON: () => ({ candidate: "candidate:1 1 udp" }) });
    peer.gather(null); // end of gathering says nothing
    await tick();
    expect(signalled.filter(([method]) => method === "rtc.ice")).toEqual([
      ["rtc.ice", { candidate: { candidate: "candidate:1 1 udp" } }],
    ]);
    // The bridge's push, verbatim: it names the one BUNDLE section its
    // candidate belongs to (bridge/src/rtc.rs, `placed_in_bundle`), so what
    // reaches `addIceCandidate` is what arrived — the SPA normalises nothing.
    const fromTheBridge = { candidate: "candidate:2 1 udp", sdpMid: "0", sdpMLineIndex: 0 };
    candidateSinks[0]({ type: "rtc.ice", candidate: fromTheBridge });
    await tick();
    expect(peer.remoteCandidates).toEqual([fromTheBridge]);
  });

  it("finishes initial signaling after late host gathering and its candidate reply without delaying the ready link", async () => {
    let answerCandidate;
    const stood = stand({ signalImpl: async (method) => {
      if (method === "rtc.offer") {
        FakePeerConnection.instances.at(-1).iceGatheringState = "gathering";
        return { sdp: "v=0 answer" };
      }
      if (method === "rtc.ice") return new Promise((resolve) => { answerCandidate = resolve; });
      return {};
    } });
    await tick();
    const peer = stood.peer();
    peer.iceGatheringState = "gathering";
    peer.channels.get("app").open();
    peer.channels.get("term").open();
    peer.connectionState = "connected";
    peer.emit("connectionstatechange");
    const resolved = await stood.link;
    try {
      expect(peer.iceGatheringState).toBe("gathering");
      expect(resolved.whenInitialSignalingComplete).toBeTypeOf("function");
      let finished = false;
      const completion = resolved.whenInitialSignalingComplete().then(() => { finished = true; });
      const candidate = {
        candidate: "candidate:1 1 udp 1 12345678-1234-4234-8234-123456789abc.local 5000 typ host",
        sdpMid: "0", sdpMLineIndex: 0,
      };
      peer.gather({ type: "host", ...candidate, toJSON: () => candidate });
      await tick();
      expect(stood.signalled.filter(([method]) => method === "rtc.ice")).toEqual([["rtc.ice", { candidate }]]);
      peer.iceGatheringState = "complete";
      peer.gather(null);
      peer.emit("icegatheringstatechange");
      await tick();
      expect(finished).toBe(false);

      answerCandidate({});
      await completion;
      expect(finished).toBe(true);
    } finally {
      resolved.close();
    }
  });

  it("keeps initial signaling through held relay candidate replies when gathering ends before the channels open", async () => {
    let answerCandidate;
    const stood = stand({ signalImpl: async (method, params) => {
      if (method === "rtc.offer") {
        FakePeerConnection.instances.at(-1).iceGatheringState = "gathering";
        return { sdp: "v=0 answer" };
      }
      if (method === "rtc.ice" && params.candidate.type === "relay") return new Promise((resolve) => { answerCandidate = resolve; });
      return {};
    } });
    await tick();
    const peer = stood.peer();
    peer.gather({ type: "host", candidate: "candidate:0 1 udp 1 host.local 5000 typ host" });
    await tick();
    peer.gather({ type: "relay", candidate: "candidate:1 1 udp 1 203.0.113.1 5000 typ relay" });
    peer.iceGatheringState = "complete";
    peer.emit("icegatheringstatechange");
    peer.gather(null);
    await tick();
    peer.channels.get("app").open();
    peer.channels.get("term").open();
    peer.connectionState = "connected";
    peer.emit("connectionstatechange");
    const link = await stood.link;
    try {
      let settled = false;
      const complete = link.whenInitialSignalingComplete();
      void complete.then(() => { settled = true; });
      await tick();
      expect(answerCandidate).toBeTypeOf("function");
      expect(settled).toBe(false);
      answerCandidate({});
      await complete;
      expect(settled).toBe(true);
    } finally { link.close(); }
  });

  it("reports native host gathering separately from successful candidate signaling without copying candidate contents", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: DIAGNOSTIC_CLOCK });
    onTestFinished(() => vi.useRealTimers());
    clearConnectionDiagnosticHistory();
    let answerCandidate;
    const stood = stand({ signalImpl: async (method) => {
      if (method === "rtc.offer") {
        FakePeerConnection.instances.at(-1).iceGatheringState = "gathering";
        return { sdp: "v=0 answer" };
      }
      if (method === "rtc.ice") return new Promise((resolve) => { answerCandidate = resolve; });
      return {};
    } });
    await tick();
    const peer = stood.peer();
    peer.iceGatheringState = "gathering";
    peer.channels.get("app").open();
    peer.channels.get("term").open();
    peer.connectionState = "connected";
    peer.emit("connectionstatechange");
    const resolved = await stood.link;
    try {
      peer.gather({ type: "host", candidate: "candidate:1 1 udp 1 private-name.local 5000 typ host ufrag private-token" });
      await tick();
      peer.iceGatheringState = "complete";
      peer.gather(null);
      peer.emit("icegatheringstatechange");
      await tick();
      const gathered = connectionDiagnosticHistory().filter(({ event }) => event === "local-candidates").at(-1);
      expect(gathered).toMatchObject({ generation: 0, gathered: { host: 1 }, delivered: { host: 0 } });

      answerCandidate({});
      await tick();
      const delivered = connectionDiagnosticHistory().filter(({ event }) => event === "local-candidates").at(-1);
      expect(delivered).toMatchObject({ generation: 0, gathered: { host: 1 }, delivered: { host: 1 } });
      expect(JSON.stringify([gathered, delivered])).not.toMatch(/private-name|5000|private-token/);
    } finally {
      resolved.close();
    }
  });

  it("bounds initial signaling and removes gathering listeners while the ready connection keeps carrying", async () => {
    vi.useFakeTimers();
    const stood = stand({ openTimeoutMs: 100, signalImpl: async (method) => {
      if (method !== "rtc.offer") return {};
      FakePeerConnection.instances.at(-1).iceGatheringState = "gathering";
      return { sdp: "v=0 answer" };
    } });
    await vi.advanceTimersByTimeAsync(0);
    const peer = stood.peer();
    peer.iceGatheringState = "gathering";
    peer.channels.get("app").open();
    peer.channels.get("term").open();
    peer.connectionState = "connected";
    peer.emit("connectionstatechange");
    const resolved = await stood.link;
    try {
      expect(resolved.whenInitialSignalingComplete).toBeTypeOf("function");
      let finished = false;
      const completion = resolved.whenInitialSignalingComplete().then(() => { finished = true; });
      await vi.advanceTimersByTimeAsync(99);
      expect(finished).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await completion;
      expect(peer.listenerCount("icegatheringstatechange")).toBe(1); // the persistent diagnostic observer remains
      expect(peer.closed).toBe(false);
    } finally {
      resolved.close();
      vi.useRealTimers();
    }
  });

  it("settles initial signaling and removes its gathering listeners when the link closes", async () => {
    const stood = stand({ signalImpl: async (method) => {
      if (method !== "rtc.offer") return {};
      FakePeerConnection.instances.at(-1).iceGatheringState = "gathering";
      return { sdp: "v=0 answer" };
    } });
    await tick();
    const peer = stood.peer();
    peer.iceGatheringState = "gathering";
    peer.channels.get("app").open();
    peer.channels.get("term").open();
    peer.connectionState = "connected";
    peer.emit("connectionstatechange");
    const resolved = await stood.link;
    try {
      expect(resolved.whenInitialSignalingComplete).toBeTypeOf("function");
      const completion = resolved.whenInitialSignalingComplete();
      resolved.close();
      await completion;
      expect(peer.listenerCount("icegatheringstatechange")).toBe(0);
    } finally {
      resolved.close();
    }
  });

  // #31: a relay pair should not win the race on the same network. ICE nominates
  // the first pair that connects and never re-nominates, and the browser is the
  // offerer — so the browser is the controlling agent and this check list is
  // where the race is lost. The only lever a browser has is WHEN a candidate
  // enters a check list, at both doors.
  it("holds relay candidates behind the direct ones, in both directions, while the race is on", async () => {
    vi.useFakeTimers();
    try {
      const { peer: peerOf, signalled, candidateSinks } = stand();
      await vi.advanceTimersByTimeAsync(0);
      const peer = peerOf();
      const rtcIce = () => signalled.filter(([method]) => method === "rtc.ice").map(([, params]) => params.candidate.candidate);

      const host = "candidate:1 1 udp 1 10.0.0.2 5000 typ host";
      const relay = "candidate:2 1 udp 1 203.0.113.9 3478 typ relay raddr 0.0.0.0 rport 0";
      // Gathering order as an agent actually produces it: host first, then the
      // TURN allocation. Nothing is held before a direct candidate has gone
      // through, so a browser with only relay candidates never waits.
      peer.gather({ type: "host", candidate: host, toJSON: () => ({ candidate: host }) });
      peer.gather({ type: "relay", candidate: relay, toJSON: () => ({ candidate: relay }) });
      candidateSinks[0]({ type: "rtc.ice", candidate: { candidate: host, sdpMid: "0" } });
      candidateSinks[0]({ type: "rtc.ice", candidate: { candidate: relay, sdpMid: "0" } });
      await vi.advanceTimersByTimeAsync(0);

      // The direct candidate is on the wire and in the check list; the relay one
      // is in neither, though it was gathered and received before the window ran.
      expect(rtcIce()).toEqual([host]);
      expect(peer.remoteCandidates.map((one) => one.candidate)).toEqual([host]);

      // Nothing is dropped: TURN is what makes a symmetric NAT reachable at all,
      // and a browser that withheld it would turn a billed connection into none.
      await vi.advanceTimersByTimeAsync(1500);

      expect(rtcIce()).toEqual([host, relay]);
      expect(peer.remoteCandidates.map((one) => one.candidate)).toEqual([host, relay]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops holding once something is carrying: a late relay candidate is not delayed", async () => {
    vi.useFakeTimers();
    try {
      const stood = stand();
      await vi.advanceTimersByTimeAsync(0);
      const peer = stood.peer();
      peer.channels.get("app").open();
      peer.channels.get("term").open();
      peer.connectionState = "connected";
      peer.emit("connectionstatechange");
      await vi.advanceTimersByTimeAsync(0);
      await stood.link;

      const relay = "candidate:9 1 udp 1 203.0.113.9 3478 typ relay";
      peer.gather({ type: "relay", candidate: relay, toJSON: () => ({ candidate: relay }) });
      await vi.advanceTimersByTimeAsync(0);

      // The race is decided; delaying a relay candidate now buys nothing, and a
      // session that later needs TURN to survive a restart wants all of them.
      expect(stood.signalled.filter(([method]) => method === "rtc.ice")).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  // Which way the connection ended up carrying is the one thing about it the
  // reader cannot see, and the bridge writes the same classification on its
  // own side, so the two ends can be read against each other.
  it("says which path it is carrying on when it lands, and again after a restart", async () => {
    const { peer, resolved, signalled } = await upgrade();
    expect(resolved.transportPath()).toBe("direct");

    // The restart lands on a relayed pair, which is the case this is for: a
    // path that was direct is not the path the restart found.
    peer.localCandidateType = "relay";
    peer.fail();
    await tick();
    peer.channels.get("app").open();
    peer.channels.get("term").open();
    peer.connectionState = "connected";
    peer.emit("connectionstatechange");
    await tick();
    await tick();

    expect(signalled.filter(([method]) => method === "rtc.offer").length).toBeGreaterThan(1);
    expect(resolved.transportPath()).toBe("turn");
  });

  it("says nothing about a path it could not read", async () => {
    const { peer, resolved } = await upgrade();
    peer.getStats = async () => new Map();
    expect(resolved.transportPath(), "the sample it took when it landed still stands").toBe("direct");
  });

  it("rejects when the ICE servers cannot be minted, and never builds a peer", async () => {
    FakePeerConnection.instances.length = 0;
    const failing = openPeerLink({
      signal: async () => ({}),
      fetchIceServers: async () => {
        throw new Error("could not mint ICE servers");
      },
      RTCPeerConnectionImpl: FakePeerConnection,
      onPush: () => () => {},
    });
    await expect(failing).rejects.toThrow("could not mint ICE servers");
    expect(FakePeerConnection.instances).toEqual([]);
  });

  it("rejects a refused offer, drops the peer and tells the bridge to drop its own", async () => {
    const { link, signalled } = stand({
      signalImpl: async (method) => {
        if (method === "rtc.offer") throw new Error("unknown method: rtc.offer");
        return {};
      },
    });
    await expect(link).rejects.toThrow("rtc.offer");
    await tick();
    expect(FakePeerConnection.instances.at(-1).closed).toBe(true);
    expect(signalled.map(([method]) => method)).toContain("rtc.close");
  });

  // The two ways this deadline ends are two of rule 3's seven reasons, and the
  // device strip shows whichever it was. Which failure it was is said HERE,
  // where the failure is, so the error carries it rather than being guessed at
  // from a message: a reason the caller cannot read is a machine reported as
  // "it failed" when it never opened in time.
  // On the test's own clock, because the deadline is the thing under test: on
  // the real one the negotiation races a ten-millisecond timer, and a machine
  // busy enough to lose that race fails this for a reason the peer link has
  // nothing to do with — while never reaching the peer it is asked about.
  it("rejects when the channels never open, and blames the deadline", async () => {
    vi.useFakeTimers();
    try {
      const { link } = stand({ openTimeoutMs: 10 });
      // Far enough to have built the peer and be waiting on its channels, and
      // not so far as to have reached the deadline.
      await vi.advanceTimersByTimeAsync(1);
      expect(FakePeerConnection.instances.at(-1).closed).toBe(false);

      await vi.advanceTimersByTimeAsync(10);
      const refused = await link.catch((error) => error);
      expect(refused.message).toMatch(/open/);
      expect(refused.blockedReason).toBe("timeout");
      expect(FakePeerConnection.instances.at(-1).closed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects when the connection fails before the channels open, and blames the connection", async () => {
    const { link, peer } = stand();
    await tick();
    peer().fail();
    const refused = await link.catch((error) => error);
    expect(refused.message).toMatch(/failed/);
    expect(refused.blockedReason).toBe("failed");
  });

  it("restarts ICE with fresh credentials when a live connection fails", async () => {
    const { peer, signalled, fetchIceServers } = await upgrade();
    peer.fail();
    await tick();
    await tick();
    expect(fetchIceServers).toHaveBeenCalledTimes(2);
    const offers = signalled.filter(([method]) => method === "rtc.offer");
    expect(offers).toHaveLength(2);
    expect(offers[1][1].sdp).toContain("restart");
    expect(peer.closed).toBe(false); // the same channels keep carrying
  });

  it("keeps recovery signaling for late host gathering after the restored app is ready", async () => {
    let offers = 0;
    let answerCandidate;
    const onConnected = vi.fn();
    const { peer, resolved } = await upgrade({
      onConnected, confirmCarried: async () => true,
      signalImpl: async (method) => {
        if (method === "rtc.offer") {
          offers += 1;
          if (offers > 1) FakePeerConnection.instances.at(-1).iceGatheringState = "gathering";
          return { sdp: "v=0 answer" };
        }
        if (method === "rtc.ice") return new Promise((resolve) => { answerCandidate = resolve; });
        return {};
      },
    });
    const restored = vi.fn();
    resolved.onRestored(restored);
    peer.fail();
    for (let index = 0; index < 4; index += 1) await tick();
    expect(restored).toHaveBeenCalledOnce();
    expect(resolved.recovery.snapshot().recovering).toBe(false);
    const complete = onConnected.mock.calls.at(-1)[0];
    expect(complete).toBeInstanceOf(Promise);
    let settled = false;
    void complete.then(() => { settled = true; });
    peer.gather({ type: "host", candidate: "candidate:1 1 udp 1 late.local 5000 typ host" });
    peer.iceGatheringState = "complete";
    peer.emit("icegatheringstatechange");
    await tick();
    expect(settled).toBe(false);
    answerCandidate({});
    await complete;
    expect(settled).toBe(true);
    expect(peer.listenerCount("icegatheringstatechange")).toBe(1); // the persistent diagnostic observer remains
    expect(peer.closed).toBe(false);
    resolved.close();
  });

  it("bounds recovery gathering cleanup without delaying restoration or closing the carried path", async () => {
    let offers = 0;
    const connected = vi.fn();
    const { peer, resolved } = await upgrade({
      openTimeoutMs: 100, onConnected: connected, confirmCarried: async () => true,
      signalImpl: async (method) => {
        if (method === "rtc.offer") {
          offers += 1;
          if (offers > 1) FakePeerConnection.instances.at(-1).iceGatheringState = "gathering";
          return { sdp: "v=0 answer" };
        }
        return {};
      },
    });
    vi.useFakeTimers();
    try {
      const restored = vi.fn();
      resolved.onRestored(restored);
      peer.fail();
      await vi.advanceTimersByTimeAsync(0);
      expect(restored).toHaveBeenCalledOnce();
      const complete = connected.mock.calls.at(-1)[0];
      let settled = false;
      void complete.then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(99);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await complete;
      expect(settled).toBe(true);
      expect(peer.listenerCount("icegatheringstatechange")).toBe(1); // the persistent diagnostic observer remains
      expect(peer.closed).toBe(false);
    } finally {
      resolved.close();
      vi.useRealTimers();
    }
  });

  it("settles recovery gathering cleanup when the carried link closes", async () => {
    let offers = 0;
    const connected = vi.fn();
    const { peer, resolved } = await upgrade({
      onConnected: connected, confirmCarried: async () => true,
      signalImpl: async (method) => {
        if (method === "rtc.offer") {
          offers += 1;
          if (offers > 1) FakePeerConnection.instances.at(-1).iceGatheringState = "gathering";
          return { sdp: "v=0 answer" };
        }
        return {};
      },
    });
    peer.fail();
    for (let index = 0; index < 4; index += 1) await tick();
    const complete = connected.mock.calls.at(-1)[0];
    resolved.close();
    await complete;
    expect(peer.listenerCount("icegatheringstatechange")).toBe(0);
  });

  it("publishes bounded recovery epochs around an in-place ICE restart", async () => {
    const { peer, resolved } = await upgrade();
    const states = [];
    const unsubscribe = resolved.recovery.subscribe((state) => states.push(state));

    peer.fail();
    await tick();
    await tick();

    expect(states).toEqual([
      { epoch: 1, recovering: true },
      { epoch: 2, recovering: false },
    ]);
    expect(resolved.recovery.snapshot()).toEqual({ epoch: 2, recovering: false });
    unsubscribe();
  });

  it("does not report a restart restored while stale channels are open but the peer is not connected", async () => {
    const restored = [];
    const { peer } = await upgrade({ onConnected: () => restored.push("up") });
    peer.autoConnect = false;
    peer.fail();
    await tick();
    await tick();
    expect(restored).toEqual([]);

    peer.connectionState = "connected";
    peer.emit("connectionstatechange");
    await tick();
    expect(restored).toEqual(["up"]);
  });

  it("cancels a pending restart and its deadline when the link closes", async () => {
    vi.useFakeTimers();
    try {
      let offers = 0;
      let finishRestart;
      const stood = stand({
        signalImpl: async (method) => {
          if (method !== "rtc.offer") return {};
          offers += 1;
          if (offers === 1) return { sdp: "v=0 answer" };
          return new Promise((resolve) => { finishRestart = resolve; });
        },
      });
      await vi.advanceTimersByTimeAsync(0);
      const peer = stood.peer();
      peer.channels.get("app").open();
      peer.channels.get("term").open();
      peer.connectionState = "connected";
      peer.emit("connectionstatechange");
      const link = await stood.link;
      peer.fail();
      await vi.advanceTimersByTimeAsync(0);
      link.close();
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);
      finishRestart({ sdp: "v=0 late answer" });
      await vi.advanceTimersByTimeAsync(0);
      expect(peer.remoteDescriptions).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("closes the link when the restart itself fails, so the session falls back", async () => {
    let offers = 0;
    const stood = stand({
      signalImpl: async (method) => {
        if (method !== "rtc.offer") return {};
        offers += 1;
        if (offers > 1) throw new Error("the bridge is gone");
        return { sdp: "v=0 answer" };
      },
    });
    await tick();
    const peer = stood.peer();
    peer.channels.get("app").open();
    peer.channels.get("term").open();
    peer.connectionState = "connected";
    peer.emit("connectionstatechange");
    const { app, term } = await stood.link;
    const lost = [];
    app.onClose(() => lost.push("app"));
    term.onClose(() => lost.push("term"));
    peer.fail();
    await tick();
    await tick();
    expect(peer.closed).toBe(true);
    expect(lost.sort()).toEqual(["app", "term"]);
  });

  // #123: after a bridge restart the ICE restart reaches the NEW process, which
  // answers the offer; ICE and DTLS connect and the channels still read `open`
  // from the dead process's association. A restart is not trusted until the
  // caller confirms the session is carried over it.
  it("closes the link when a restart connects but nothing is carried over it", async () => {
    clearConnectionDiagnosticHistory();
    const restored = [];
    const { peer, resolved } = await upgrade({
      onConnected: () => restored.push("up"),
      confirmCarried: async () => false,
    });
    const lost = [];
    resolved.app.onClose(() => lost.push("app"));
    resolved.term.onClose(() => lost.push("term"));
    peer.fail();
    await vi.waitFor(() => expect(peer.closed).toBe(true));
    expect(lost.sort()).toEqual(["app", "term"]);
    expect(restored).toEqual([]);
    const history = connectionDiagnosticHistory();
    expect(history.find((entry) => entry.event === "restart-failed")?.reason).toBe("not-carried");
    expect(history.filter((entry) => entry.event === "connected").map((entry) => entry.phase)).toEqual(["initial"]);
  });

  it("holds the restart as recovering until the carry is confirmed, then keeps the link", async () => {
    let confirm;
    const restored = [];
    const { peer, resolved } = await upgrade({
      onConnected: () => restored.push("up"),
      confirmCarried: () => new Promise((resolve) => { confirm = resolve; }),
    });
    peer.fail();
    await vi.waitFor(() => expect(confirm).toBeTypeOf("function"));
    // The path probe stands down while this is true; the verdict is this one's.
    expect(resolved.recovery.snapshot().recovering).toBe(true);
    // And the ring says the machine is being reconnected to.
    expect(resolved.restoring()).toBe(true);
    expect(restored).toEqual([]);
    confirm(true);
    await vi.waitFor(() => expect(restored).toEqual(["up"]));
    expect(resolved.recovery.snapshot().recovering).toBe(false);
    expect(resolved.restoring()).toBe(false);
    expect(peer.closed).toBe(false);
  });

  // #130: the failure watcher is latched while the carry check runs, so a path
  // failing again inside it raises no second restart. The link must not then
  // report the restart landed on a failed path.
  it("closes the link when the path fails again while the carry is checked", async () => {
    clearConnectionDiagnosticHistory();
    let confirm;
    const restored = [];
    const { peer, resolved } = await upgrade({
      onConnected: () => restored.push("up"),
      confirmCarried: () => new Promise((resolve) => { confirm = resolve; }),
    });
    resolved.onRestored(() => restored.push("restored"));
    peer.fail();
    await vi.waitFor(() => expect(confirm).toBeTypeOf("function"));
    peer.fail(); // heard by the latched watcher, which starts nothing
    confirm(true);
    await vi.waitFor(() => expect(peer.closed).toBe(true));
    expect(restored).toEqual([]);
    expect(resolved.restoring()).toBe(false);
    const history = connectionDiagnosticHistory();
    expect(history.find((entry) => entry.event === "restart-failed")?.reason).toBe("failed");
    expect(history.filter((entry) => entry.event === "connected").map((entry) => entry.phase)).toEqual(["initial"]);
  });

  // #123: the restart can land on a NEW bridge process that answers it and
  // carries — and holds nothing of this session: no greeting, so no
  // subscriptions and no pushes. Whoever owns the session greets it again.
  it("says a failed path was restored, once the restart carries", async () => {
    const restored = [];
    const { peer, resolved } = await upgrade({ confirmCarried: async () => true });
    resolved.onRestored(() => restored.push("restored"));
    peer.fail();
    await vi.waitFor(() => expect(restored).toEqual(["restored"]));
    expect(peer.closed).toBe(false);
  });

  it("says nothing was restored when the restart carries nothing", async () => {
    const restored = [];
    const { peer, resolved } = await upgrade({ confirmCarried: async () => false });
    resolved.onRestored(() => restored.push("restored"));
    peer.fail();
    await vi.waitFor(() => expect(peer.closed).toBe(true));
    expect(restored).toEqual([]);
  });

  it("closing the link takes both carriers and the peer connection with it", async () => {
    const { peer, resolved, signalled } = await upgrade();
    const lost = [];
    resolved.app.onClose(() => lost.push("app"));
    resolved.term.onClose(() => lost.push("term"));
    resolved.close();
    await tick();
    expect(peer.closed).toBe(true);
    expect(lost.sort()).toEqual(["app", "term"]);
    expect(signalled.map(([method]) => method)).toContain("rtc.close");
  });

  // Rule 4: the rendezvous is closed once both channels are open and reopened
  // when the connection reports `failed`. peerLink says when; what the caller
  // does about it is the caller's.
  it("says when it is connected: once the channels open, and after every restart", async () => {
    const connected = [];
    const { peer } = await upgrade({ onConnected: () => connected.push("up") });
    expect(connected).toEqual([]); // initial relay handoff belongs to the acknowledged app greeting

    peer.fail();
    await tick();
    await tick();
    expect(connected).toEqual(["up"]);
  });

  it("waits for the caller to reopen the rendezvous before it offers a restart", async () => {
    const order = [];
    const { peer, signalled } = await upgrade({
      onFailed: async () => {
        await tick();
        order.push("reopened");
      },
      onConnected: () => order.push("connected"),
    });
    order.length = 0;

    peer.fail();
    await tick();
    await tick();
    await tick();

    expect(order).toEqual(["reopened", "connected"]);
    expect(signalled.filter(([method]) => method === "rtc.offer")).toHaveLength(2);
  });

  it("closes the link when the caller cannot reopen the rendezvous", async () => {
    const { peer, resolved } = await upgrade({
      onFailed: async () => {
        throw new Error("the relay is unreachable");
      },
    });
    const lost = [];
    resolved.app.onClose(() => lost.push("app"));

    peer.fail();
    await tick();
    await tick();

    expect(peer.closed).toBe(true);
    expect(lost).toEqual(["app"]);
  });

  it("takes the bridge's candidates off the push stream and leaves everything else alone", async () => {
    const { peer, candidateSinks } = await upgrade();

    candidateSinks[0]({ type: "entity.changed", id: "run-7" });
    await tick();
    expect(peer.remoteCandidates).toEqual([]);
  });

  it("leaves nothing waiting on the connection it settled", async () => {
    vi.useFakeTimers();
    try {
      const stood = stand();
      await vi.advanceTimersByTimeAsync(0);
      const peer = stood.peer();
      peer.channels.get("app").open();
      peer.channels.get("term").open();
      peer.connectionState = "connected";
      peer.emit("connectionstatechange");
      await stood.link;

      expect(vi.getTimerCount()).toBe(0); // the open deadline is not still ticking
      expect(peer.listenerCount("connectionstatechange")).toBe(2); // restart watcher and diagnostic observer
      for (const channel of peer.channels.values()) expect(channel.listenerCount("open")).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

// #31 point 2: ICE never re-nominates, so a session that lost the race on a
// network where a direct pair also works is billed for TURN for its whole life.
// The only lever after nomination is an ICE restart, which re-runs the race — and
// it is worth the disturbance only where the browser has already PROVED a direct
// pair carries.
describe("a session that landed on a relayed pair", () => {
  it("reports browser-no-host-candidates and keeps TURN when native gathering finishes without a local host", async () => {
    vi.setSystemTime(DIAGNOSTIC_CLOCK);
    const { peer, resolved, candidateSinks, signalled } = await landedOnRelay({ alsoDirect: null });
    peer.gather({ type: "relay", candidate: "candidate:1 1 udp 1 203.0.113.1 5000 typ relay" });
    peer.iceGatheringState = "complete";
    peer.emit("icegatheringstatechange");
    peer.gather(null);
    candidateSinks[0]({ type: "rtc.diagnostics", event: "mdns-resolved", reason: "direct-checks-succeeded", candidates: { mdns_resolved: 1 }, hostname: "private.local" });
    await vi.advanceTimersByTimeAsync(0);
    expect(connectionDiagnosticHistory().filter((entry) => entry.event === "local-candidates").at(-1))
      .toMatchObject({ reason: "browser-no-host-candidates", gathered: { host: 0 } });
    await vi.advanceTimersByTimeAsync(60000);
    expect(offers(signalled)).toBe(1);
    expect(resolved.transportPath()).toBe("turn");
    expect(peer.closed).toBe(false);
    expect(JSON.stringify(connectionDiagnosticHistory())).not.toMatch(/private.local|203\.0\.113\.1|5000/);
    resolved.close();
  });

  it("does not report absent browser hosts when the local offer already contains a host candidate", async () => {
    vi.setSystemTime(DIAGNOSTIC_CLOCK);
    const { peer, resolved, candidateSinks, signalled } = await landedOnRelay({
      alsoDirect: null,
      signalImpl: async (method) => {
        if (method === "rtc.offer") {
          const peer = FakePeerConnection.instances.at(-1);
          peer.localDescription = { type: "offer", sdp: "v=0\na=candidate:1 1 udp 1 preexisting.local 5000 typ host\n" };
          return { sdp: "v=0 answer" };
        }
        return {};
      },
    });
    peer.iceGatheringState = "complete";
    peer.emit("icegatheringstatechange");
    peer.gather(null);
    candidateSinks[0]({ type: "rtc.diagnostics", event: "mdns-resolved", reason: "direct-checks-succeeded", candidates: { mdns_resolved: 1 } });
    await vi.advanceTimersByTimeAsync(0);
    expect(connectionDiagnosticHistory().filter((entry) => entry.event === "local-candidates"))
      .not.toContainEqual(expect.objectContaining({ reason: "browser-no-host-candidates" }));
    await vi.advanceTimersByTimeAsync(20000);
    expect(offers(signalled)).toBe(2);
    expect(JSON.stringify(connectionDiagnosticHistory())).not.toMatch(/preexisting.local|5000/);
    resolved.close();
  });
  beforeEach(() => {
    vi.useFakeTimers();
    clearConnectionDiagnosticHistory();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("upgrades when direct checks succeed after the first 20-second sample", async () => {
    const { peer, resolved, signalled } = await landedOnRelay({ alsoDirect: null });
    await vi.advanceTimersByTimeAsync(20000);
    expect(offers(signalled)).toBe(1);
    expect(diagnosticsOf("direct-pair")).toEqual(["none-to-try"]);

    let asked = 0;
    peer.getStats = async () => asReport([
      ...pairEntries("direct", { localType: "host", remoteType: "host", nominated: ++asked > 1 }),
      ...(asked === 1 ? pairEntries("relayed", { localType: "relay", remoteType: "host", nominated: true }) : []),
    ]);
    await vi.advanceTimersByTimeAsync(5000);

    expect(offers(signalled)).toBe(2);
    expect(resolved.transportPath()).toBe("direct");
    expect(diagnosticsOf("direct-pair")).toEqual(["none-to-try", "trying", "renominated"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("watches a recovery that changes an initially direct session to TURN", async () => {
    const { peer, resolved, signalled } = await landedDirect();
    peer.getStats = async () => asReport([
      ...pairEntries("relayed", { localType: "relay", remoteType: "host", nominated: true }),
      ...pairEntries("direct", { localType: "host", remoteType: "host" }),
    ]);
    peer.fail();
    await vi.advanceTimersByTimeAsync(0);
    expect(resolved.transportPath()).toBe("turn");
    expect(offers(signalled)).toBe(2);

    await vi.advanceTimersByTimeAsync(20000);
    expect(offers(signalled)).toBe(3);
    expect(diagnosticsOf("direct-pair")).toContain("trying");
  });

  it.each(["neighbor-pressure", "neighbor-snapshot-unavailable"])("upgrades a recovered TURN path after 20 seconds even when its sweep reports %s", async (reason) => {
    const { peer, resolved, signalled, candidateSinks } = await landedDirect();
    const app = resolved.app;
    const term = resolved.term;
    candidateSinks[0](bridgeGenerationDiagnostic(1));
    const relayWithFailedHost = asReport([
      ...pairEntries("relayed", { localType: "relay", remoteType: "host", nominated: true }),
      ...pairEntries("failed-host", { localType: "host", remoteType: "host", state: "failed" }),
    ]);
    peer.getStats = async () => offers(signalled) < 3 ? relayWithFailedHost
      : asReport(pairEntries("fresh-direct", { localType: "host", remoteType: "prflx", nominated: true }));
    peer.iceConnectionState = "failed";
    peer.emit("iceconnectionstatechange");
    peer.fail();
    await vi.advanceTimersByTimeAsync(0);
    expect(offers(signalled)).toBe(2);
    expect(resolved.transportPath()).toBe("turn");
    const reconnectedAt = connectionDiagnosticHistory().find((entry) => entry.event === "connected" && entry.phase === "restart").at;

    // Match the export: the bridge marker repeats 1, and the active sweep has
    // cumulative counters and an already-followed PRFLX. Browser eligibility
    // uses eligible unresolved ports, not the historical probe counters.
    candidateSinks[0](bridgeGenerationDiagnostic(1));
    candidateSinks[0](hostSweepDiagnostic(1, {
      status: "progress", candidateReason: "mdns-unresolved", candidates: { mdns_unresolved: 1 },
      reason, addresses_sent: 80, addresses_attempted: 86, prflx_followed: true,
      destinations_scouted: 651, neighbors_pending_peak: 256,
    }));
    await vi.advanceTimersByTimeAsync(12690);
    expect(diagnosticsOf("direct-pair")).toEqual([]);
    await vi.advanceTimersByTimeAsync(7309);
    expect(offers(signalled)).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(offers(signalled)).toBe(3);
    expect(resolved.transportPath()).toBe("direct");
    const carrying = connectionDiagnosticHistory().filter((entry) => entry.event === "carrying");
    expect(carrying.map(({ path }) => path)).toEqual(["direct", "turn", "direct"]);
    expect(carrying.at(-1).at - reconnectedAt).toBe(20000);
    expect(connectionDiagnosticHistory().find((entry) => entry.event === "direct-pair"))
      .toMatchObject({ state: "trying", reason: "conntrack-sweep" });
    const exported = JSON.parse(diagnosticsJson(connectionDiagnosticReport()));
    expect(exported.events.filter((entry) => entry.event === "direct-pair")).toMatchObject([
      { at: reconnectedAt + 20000, state: "trying", reason: "conntrack-sweep" },
      { at: reconnectedAt + 20000, state: "renominated", path: "direct" },
    ]);
    expect(peer.localDescriptions.slice(1).every(({ sdp }) => sdp.includes("restart"))).toBe(true);
    expect(resolved.app).toBe(app);
    expect(resolved.term).toBe(term);
    expect(FakePeerConnection.instances).toEqual([peer]);
    expect(peer.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(60000);
    expect(offers(signalled)).toBe(3);
    resolved.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects stale recovery sweep evidence at 20 and 25 seconds, then upgrades with fresh evidence at 35 seconds", async () => {
    const { peer, resolved, signalled, candidateSinks } = await landedDirect();
    candidateSinks[0](bridgeGenerationDiagnostic(1));
    candidateSinks[0](hostSweepDiagnostic(1));
    const relayWithFailedHost = asReport([
      ...pairEntries("relayed", { localType: "relay", remoteType: "host", nominated: true }),
      ...pairEntries("failed-host", { localType: "host", remoteType: "host", state: "failed" }),
    ]);
    peer.getStats = async () => offers(signalled) < 3 ? relayWithFailedHost
      : asReport(pairEntries("fresh-direct", { localType: "host", remoteType: "prflx", nominated: true }));
    peer.fail();
    await vi.advanceTimersByTimeAsync(0);
    const reconnectedAt = connectionDiagnosticHistory().find((entry) => entry.event === "connected" && entry.phase === "restart").at;
    candidateSinks[0](bridgeGenerationDiagnostic(2));
    candidateSinks[0](hostSweepDiagnostic(1));
    await vi.advanceTimersByTimeAsync(20000);
    expect(offers(signalled)).toBe(2);
    expect(resolved.transportPath()).toBe("turn");
    candidateSinks[0]({ ...hostSweepDiagnostic(2), generation: 1 });
    await vi.advanceTimersByTimeAsync(5000);
    expect(offers(signalled)).toBe(2);
    expect(diagnosticsOf("direct-pair")).toEqual(["none-to-try"]);

    candidateSinks[0]({ ...hostSweepDiagnostic(2), generation: 2 });
    await vi.advanceTimersByTimeAsync(9999);
    expect(offers(signalled)).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(offers(signalled)).toBe(3);
    expect(resolved.transportPath()).toBe("direct");
    expect(connectionDiagnosticHistory().filter((entry) => entry.event === "carrying").at(-1).at - reconnectedAt).toBe(35000);
    expect(diagnosticsOf("direct-pair")).toEqual(["none-to-try", "trying", "renominated"]);
    resolved.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rechecks ICE for mDNS resolved after TURN nomination even when old direct checks never succeeded", async () => {
    const { resolved, signalled, candidateSinks } = await landedOnRelay({ alsoDirect: null });
    candidateSinks[0]({ type: "rtc.diagnostics", event: "mdns-resolved", reason: "direct-checks-no-success", candidates: { mdns_resolved: 1 } });
    await vi.advanceTimersByTimeAsync(20000);
    expect(offers(signalled)).toBe(2);
    expect(connectionDiagnosticHistory().find((entry) => entry.event === "direct-pair"))
      .toMatchObject({ state: "trying", reason: "mdns-resolved" });
    await vi.advanceTimersByTimeAsync(60000);
    expect(offers(signalled)).toBe(2);
    expect(resolved.transportPath()).toBe("turn");
  });

  it("tries once more for direct on an address the bridge resolved before the page greeted it", async () => {
    const { rpc, receive } = ungreetedSession();
    const reports = [
      bridgeGenerationDiagnostic(1),
      { type: "rtc.diagnostics", event: "mdns-resolved", reason: "direct-checks-no-success", candidates: { mdns_resolved: 1 } },
    ];
    const { resolved, signalled } = await landedOnRelay({
      alsoDirect: "failed",
      onPush: rpc.onPush,
      signalImpl: async (method, params) => {
        const answer = await rpc.call(method, params);
        // Sent once, as soon as the bridge has the offer and our candidate.
        reports.splice(0).forEach(receive);
        return answer;
      },
    });
    expect(rpc.bridgeEpoch.current()).toBeNull();
    rpc.bridgeEpoch.acceptGreeting({ bridge_epoch: "boot-A", journal_incarnation: "journal-A", capabilities: ["bridge.epoch"] });
    await vi.advanceTimersByTimeAsync(20000);
    expect(offers(signalled)).toBe(2);
    expect(connectionDiagnosticHistory().find((entry) => entry.event === "direct-pair"))
      .toMatchObject({ state: "trying", reason: "mdns-resolved" });
    await vi.advanceTimersByTimeAsync(60000);
    expect(offers(signalled)).toBe(2);
    resolved.close();
    rpc.close();
  });

  it.each(["failed", "in-progress", null])("uses one fresh restart for eligible unresolved sweep evidence with old browser host pairs %s", async (alsoDirect) => {
    const { peer, resolved, signalled, candidateSinks } = await landedOnRelay({ alsoDirect });
    candidateSinks[0](bridgeGenerationDiagnostic(1));
    candidateSinks[0](hostSweepDiagnostic(1));
    await vi.advanceTimersByTimeAsync(20000);
    expect(offers(signalled)).toBe(2);
    expect(peer.localDescriptions.at(-1).sdp).toContain("restart");
    expect(connectionDiagnosticHistory().find((entry) => entry.event === "direct-pair"))
      .toMatchObject({ state: "trying", reason: "conntrack-sweep" });
    candidateSinks[0](bridgeGenerationDiagnostic(2));
    candidateSinks[0](hostSweepDiagnostic(2));
    await vi.advanceTimersByTimeAsync(60000);
    expect(offers(signalled)).toBe(2);
    resolved.close();
  });

  it.each([
    { eligible: false, status: "skipped", reason: "no-host-socket" },
    { eligible: false, status: "skipped", reason: "subnet-too-large" },
    { eligible: true, status: "skipped", reason: "packet-limit" },
    { candidates: {}, candidateReason: "no-host-candidates" },
    { candidates: { mdns_resolved: 1 }, candidateReason: "direct-checks-no-success" },
    { eligible: false, status: "stopped", reason: "resolved" },
    { eligible: false, status: "stopped", reason: "direct-selected" },
  ])("does not restart without eligible unresolved sweep evidence: %j", async (detail) => {
    const { resolved, signalled, candidateSinks } = await landedOnRelay({ alsoDirect: "failed" });
    candidateSinks[0](bridgeGenerationDiagnostic(1));
    candidateSinks[0](hostSweepDiagnostic(1, detail));
    await vi.advanceTimersByTimeAsync(60000);
    expect(offers(signalled)).toBe(1);
    resolved.close();
  });

  it.each(["nat-evidence-missing", "nat-address-mismatch"])("keeps the same TURN carriers and optional restart budget when %s clears sweep eligibility", async (reason) => {
    const { peer, resolved, signalled, candidateSinks } = await landedOnRelay({ alsoDirect: "failed" });
    const app = resolved.app;
    const term = resolved.term;
    const appChannel = peer.channels.get("app");
    const termChannel = peer.channels.get("term");
    const closed = vi.fn();
    app.onClose(closed);
    term.onClose(closed);
    const envelope = { nonce: "AQID", ciphertext: "BAUG" };
    await app.send(envelope);
    candidateSinks[0](bridgeGenerationDiagnostic(1));
    candidateSinks[0](hostSweepDiagnostic(1, { addresses_sent: 3, scout_datagrams_sent: 12 }));
    candidateSinks[0](hostSweepDiagnostic(1, {
      status: "skipped", reason, eligible: false, eligible_unresolved: 0,
      addresses_sent: 0, addresses_attempted: 0, scout_datagrams_sent: 0, scout_attempted: 0,
    }));

    await vi.advanceTimersByTimeAsync(20000);
    expect(offers(signalled)).toBe(1);
    expect(peer.localDescriptions.filter(({ sdp }) => sdp.includes("restart"))).toEqual([]);
    expect(FakePeerConnection.instances).toEqual([peer]);
    expect(peer.connectionState).toBe("connected");
    expect(peer.closed).toBe(false);
    expect(resolved.transportPath()).toBe("turn");
    expect(resolved.app).toBe(app);
    expect(resolved.term).toBe(term);
    expect(peer.channels.get("app")).toBe(appChannel);
    expect(peer.channels.get("term")).toBe(termChannel);
    expect(appChannel.readyState).toBe("open");
    expect(termChannel.readyState).toBe("open");
    expect(app.peerIsConnected()).toBe(true);
    expect(closed).not.toHaveBeenCalled();
    await app.send(envelope);
    expect(appChannel.sent.map((text) => JSON.parse(text))).toEqual([envelope, envelope]);
    expect(diagnosticsOf("direct-pair")).not.toContain("trying");

    candidateSinks[0](hostSweepDiagnostic(1, { eligible_unresolved: 1 }));
    await vi.advanceTimersByTimeAsync(5000);
    expect(offers(signalled)).toBe(2);
    expect(connectionDiagnosticHistory().filter((entry) => entry.event === "direct-pair" && entry.state === "trying"))
      .toEqual([expect.objectContaining({ reason: "conntrack-sweep" })]);
    resolved.close();
  });

  it.each([
    { eligible: false, status: "skipped", reason: "subnet-too-large", candidates: { mdns_pending: 2 }, eligible_unresolved: 1 },
    { eligible: false, status: "stopped", reason: "window-expired", eligible_unresolved: 1 },
    { eligible: false, status: "stopped", reason: "packet-limit", eligible_unresolved: 1 },
    { eligible: false, status: "stopped", reason: "resolved", candidates: { mdns_pending: 1, mdns_resolved: 1 }, eligible_unresolved: 1 },
  ])("keeps usable unresolved sweep evidence after a later per-port event: %j", async (detail) => {
    const { resolved, signalled, candidateSinks } = await landedOnRelay({ alsoDirect: "failed" });
    candidateSinks[0](bridgeGenerationDiagnostic(1));
    candidateSinks[0](hostSweepDiagnostic(1));
    candidateSinks[0](hostSweepDiagnostic(1, detail));
    await vi.advanceTimersByTimeAsync(20000);
    expect(offers(signalled)).toBe(2);
    expect(connectionDiagnosticHistory().find((entry) => entry.event === "direct-pair"))
      .toMatchObject({ state: "trying", reason: "conntrack-sweep" });
    resolved.close();
  });

  it.each([
    { reason: "resolved", candidates: { mdns_pending: 0, mdns_unresolved: 0 } },
    { reason: "resolved", candidates: { mdns_pending: 1, mdns_resolved: 1 } },
    { reason: "direct-selected", candidates: { mdns_pending: 1 } },
  ])("clears previous sweep upgrade evidence when it is no longer useful: %j", async (detail) => {
    const { resolved, signalled, candidateSinks } = await landedOnRelay({ alsoDirect: "failed" });
    candidateSinks[0](bridgeGenerationDiagnostic(1));
    candidateSinks[0](hostSweepDiagnostic(1));
    candidateSinks[0](hostSweepDiagnostic(1, { ...detail, eligible: false, status: "stopped" }));
    candidateSinks[0](hostSweepDiagnostic(1, { eligible: false, status: "skipped", reason: "subnet-too-large" }));
    await vi.advanceTimersByTimeAsync(20000);
    expect(offers(signalled)).toBe(1);
    resolved.close();
  });

  it("keeps a browser with no gathered host on TURN despite an eligible bridge sweep", async () => {
    const { peer, resolved, signalled, candidateSinks } = await landedOnRelay({ alsoDirect: null });
    peer.gather(null);
    candidateSinks[0](bridgeGenerationDiagnostic(1));
    candidateSinks[0](hostSweepDiagnostic(1));
    await vi.advanceTimersByTimeAsync(20000);
    expect(offers(signalled)).toBe(1);
    expect(connectionDiagnosticHistory().filter((entry) => entry.event === "direct-pair").at(-1))
      .toMatchObject({ state: "none-to-try", reason: "browser-no-host-candidates" });
    resolved.close();
  });

  it("keeps early sweep evidence delivered before initial ICE and DTLS complete", async () => {
    const stood = stand();
    await vi.advanceTimersByTimeAsync(0);
    const peer = stood.peer();
    peer.getStats = async () => asReport([
      ...pairEntries("relayed", { localType: "relay", remoteType: "host", nominated: true }),
      ...pairEntries("failed-direct", { localType: "host", remoteType: "host", state: "failed" }),
    ]);
    stood.candidateSinks[0](bridgeGenerationDiagnostic(1));
    stood.candidateSinks[0](hostSweepDiagnostic(1));
    peer.channels.get("app").open();
    peer.channels.get("term").open();
    peer.connectionState = "connected";
    peer.emit("connectionstatechange");
    const resolved = await stood.link;
    await vi.advanceTimersByTimeAsync(20000);
    expect(offers(stood.signalled)).toBe(2);
    expect(connectionDiagnosticHistory().find((entry) => entry.event === "direct-pair"))
      .toMatchObject({ state: "trying", reason: "conntrack-sweep" });
    resolved.close();
  });

  it("clears sweep evidence when recovery begins and rejects a delayed older sweep after the generation marker", async () => {
    const { peer, resolved, signalled, candidateSinks } = await landedOnRelay({ alsoDirect: "failed" });
    candidateSinks[0](bridgeGenerationDiagnostic(1));
    candidateSinks[0](hostSweepDiagnostic(1));
    peer.fail();
    await vi.advanceTimersByTimeAsync(0);
    expect(offers(signalled)).toBe(2);
    await vi.advanceTimersByTimeAsync(20000);
    expect(offers(signalled)).toBe(2);
    candidateSinks[0](bridgeGenerationDiagnostic(2));
    candidateSinks[0](hostSweepDiagnostic(1));
    await vi.advanceTimersByTimeAsync(5000);
    expect(offers(signalled)).toBe(2);
    candidateSinks[0](hostSweepDiagnostic(2, { candidates: { mdns_unresolved: 1 }, candidateReason: "mdns-unresolved" }));
    await vi.advanceTimersByTimeAsync(10000);
    expect(offers(signalled)).toBe(3);
    resolved.close();
  });

  it("preserves the one sweep upgrade restart budget across multiple failed-path recoveries", async () => {
    const { peer, resolved, signalled, candidateSinks } = await landedOnRelay({ alsoDirect: "failed" });
    candidateSinks[0](bridgeGenerationDiagnostic(1));
    candidateSinks[0](hostSweepDiagnostic(1));
    await vi.advanceTimersByTimeAsync(20000);
    expect(offers(signalled)).toBe(2);
    for (const generation of [3, 4, 5]) {
      peer.fail();
      await vi.advanceTimersByTimeAsync(0);
      candidateSinks[0](bridgeGenerationDiagnostic(generation));
      candidateSinks[0](hostSweepDiagnostic(generation));
      await vi.advanceTimersByTimeAsync(20000);
      expect(offers(signalled)).toBe(generation);
    }
    expect(connectionDiagnosticHistory().filter((entry) => entry.event === "direct-pair" && entry.state === "trying"))
      .toEqual([expect.objectContaining({ reason: "conntrack-sweep" })]);
    resolved.close();
  });

  it("cancels unresolved sweep upgrade evidence when the name resolves in this generation", async () => {
    const { resolved, signalled, candidateSinks } = await landedOnRelay({ alsoDirect: "failed" });
    candidateSinks[0](bridgeGenerationDiagnostic(1));
    candidateSinks[0](hostSweepDiagnostic(1));
    candidateSinks[0]({ type: "rtc.diagnostics", event: "mdns-resolved", reason: "direct-checks-no-success", candidates: { mdns_resolved: 1 } });
    await vi.advanceTimersByTimeAsync(20000);
    expect(offers(signalled)).toBe(2);
    expect(connectionDiagnosticHistory().find((entry) => entry.event === "direct-pair"))
      .toMatchObject({ state: "trying", reason: "mdns-resolved" });
    resolved.close();
  });

  it("keeps resolution evidence arriving between ICE connected and its carrying-path sample", async () => {
    const stood = stand();
    await vi.advanceTimersByTimeAsync(0);
    const peer = stood.peer();
    let finishInitialStats;
    const relay = asReport(pairEntries("relay", { localType: "relay", remoteType: "host", nominated: true }));
    peer.getStats = () => new Promise((resolve) => { finishInitialStats = resolve; });
    peer.channels.get("app").open();
    peer.channels.get("term").open();
    peer.connectionState = "connected";
    peer.emit("connectionstatechange");
    await vi.advanceTimersByTimeAsync(0);
    stood.candidateSinks[0]({ type: "rtc.diagnostics", event: "mdns-resolved", reason: "direct-checks-no-success", candidates: { mdns_resolved: 1 } });
    finishInitialStats(relay);
    const resolved = await stood.link;
    peer.getStats = async () => relay;
    await vi.advanceTimersByTimeAsync(20000);
    expect(offers(stood.signalled)).toBe(2);
    resolved.close();
  });

  it("keeps resolution evidence after ICE nomination while DTLS is still connecting", async () => {
    const stood = stand();
    await vi.advanceTimersByTimeAsync(0);
    const peer = stood.peer();
    peer.localCandidateType = "relay";
    peer.iceConnectionState = "connected";
    peer.connectionState = "connecting";
    peer.emit("iceconnectionstatechange");
    stood.candidateSinks[0]({ type: "rtc.diagnostics", event: "mdns-resolved", reason: "direct-checks-no-success", candidates: { mdns_resolved: 1 } });
    peer.channels.get("app").open();
    peer.channels.get("term").open();
    peer.connectionState = "connected";
    peer.emit("connectionstatechange");
    const resolved = await stood.link;
    await vi.advanceTimersByTimeAsync(20000);
    expect(offers(stood.signalled)).toBe(2);
    resolved.close();
  });

  it("does not reuse pre-recovery mDNS evidence to disturb a fresh relayed path", async () => {
    const { peer, resolved, signalled, candidateSinks } = await landedOnRelay({ alsoDirect: null });
    candidateSinks[0]({ type: "rtc.diagnostics", event: "mdns-resolved", reason: "direct-checks-no-success", candidates: { mdns_resolved: 1 } });
    peer.fail();
    await vi.advanceTimersByTimeAsync(0);
    expect(offers(signalled)).toBe(2);
    await vi.advanceTimersByTimeAsync(30000);
    expect(offers(signalled)).toBe(2);
    resolved.close();
  });

  it("clears queued old resolution evidence at the bridge's ordered new-generation marker", async () => {
    const { peer, resolved, signalled, candidateSinks } = await landedOnRelay({ alsoDirect: null });
    peer.autoConnect = false;
    peer.fail();
    await vi.advanceTimersByTimeAsync(0);
    expect(offers(signalled)).toBe(2);
    candidateSinks[0]({ type: "rtc.diagnostics", event: "mdns-resolved", reason: "direct-checks-no-success", candidates: { mdns_resolved: 1 } });
    candidateSinks[0]({ type: "rtc.diagnostics", event: "generation", reason: "no-host-candidates", candidates: { mdns_resolved: 0 } });
    candidateSinks[0]({ type: "rtc.diagnostics", event: "remote-candidate", reason: "no-host-candidates", candidates: { relay: 1 } });
    peer.connectionState = "connected";
    peer.emit("connectionstatechange");
    await vi.advanceTimersByTimeAsync(30000);
    expect(offers(signalled)).toBe(2);
    expect(connectionDiagnosticHistory().filter((entry) => entry.event === "direct-pair").at(-1))
      .toMatchObject({ state: "none-to-try", reason: "no-host-candidates" });
    resolved.close();
  });

  it("keeps current-generation LAN resolution evidence even before the initial connection lands", async () => {
    const stood = stand();
    await vi.advanceTimersByTimeAsync(0);
    const peer = stood.peer();
    stood.candidateSinks[0]({ type: "rtc.diagnostics", event: "mdns-resolved", reason: "direct-checks-no-success", candidates: { mdns_resolved: 1 } });
    peer.localCandidateType = "relay";
    peer.channels.get("app").open();
    peer.channels.get("term").open();
    peer.connectionState = "connected";
    peer.emit("connectionstatechange");
    const resolved = await stood.link;
    await vi.advanceTimersByTimeAsync(60000);
    expect(offers(stood.signalled)).toBe(2);
    resolved.close();
  });

  it("records safe bridge candidate diagnostics and explains unresolved mDNS", async () => {
    const { candidateSinks, signalled } = await landedOnRelay({ alsoDirect: null });
    candidateSinks[0]({
      type: "rtc.diagnostics", reason: "mdns-unresolved", hostname: "private.local",
      candidates: { host_mdns: 1, mdns_unresolved: 1, extra: "192.168.1.2", relay: -1 },
    });
    await vi.advanceTimersByTimeAsync(20000);
    expect(offers(signalled)).toBe(1);
    expect(connectionDiagnosticHistory().find((entry) => entry.event === "candidate-diagnostics"))
      .toMatchObject({ reason: "mdns-unresolved", candidates: { host_mdns: 1, mdns_unresolved: 1 } });
    expect(connectionDiagnosticHistory().find((entry) => entry.event === "direct-pair"))
      .toMatchObject({ state: "none-to-try", reason: "mdns-unresolved" });
    expect(JSON.stringify(connectionDiagnosticHistory())).not.toMatch(/private.local|192.168.1.2/);
  });

  it("keeps repeated negative samples quiet and drops the monitor when closed", async () => {
    const { resolved, signalled } = await landedOnRelay({ alsoDirect: "failed" });
    await vi.advanceTimersByTimeAsync(60000);
    expect(diagnosticsOf("direct-pair")).toEqual(["none-to-try"]);
    expect(connectionDiagnosticHistory().find((entry) => entry.event === "direct-pair"))
      .toMatchObject({ reason: "direct-checks-failed" });
    resolved.close();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60000);
    expect(offers(signalled)).toBe(1);
  });

  it("does not race a recovery negotiation with a late stats response", async () => {
    const { peer, resolved, signalled } = await landedOnRelay({ alsoDirect: null });
    let finishStats;
    peer.getStats = () => new Promise((resolve) => { finishStats = resolve; });
    await vi.advanceTimersByTimeAsync(20000);
    expect(finishStats).toBeTypeOf("function");
    const pendingStats = finishStats;
    peer.autoConnect = false;
    peer.fail();
    await vi.advanceTimersByTimeAsync(0);
    expect(offers(signalled)).toBe(2);
    pendingStats(asReport([
      ...pairEntries("relayed", { localType: "relay", remoteType: "host", nominated: true }),
      ...pairEntries("direct", { localType: "host", remoteType: "host" }),
    ]));
    await vi.advanceTimersByTimeAsync(0);
    expect(offers(signalled)).toBe(2);
    expect(diagnosticsOf("direct-pair")).not.toContain("trying");
    resolved.close();
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("discards viability stats from the previous ICE generation after recovery finishes", async () => {
    const { peer, resolved, signalled } = await landedOnRelay({ alsoDirect: null });
    let finishStats;
    peer.getStats = () => new Promise((resolve) => { finishStats = resolve; });
    await vi.advanceTimersByTimeAsync(20000);
    const pendingStats = finishStats;
    peer.getStats = async () => asReport(pairEntries("relayed", { localType: "relay", remoteType: "host", nominated: true }));
    peer.fail();
    await vi.advanceTimersByTimeAsync(0);
    expect(offers(signalled)).toBe(2);
    expect(resolved.recovery.snapshot().recovering).toBe(false);
    pendingStats(asReport(pairEntries("old-direct", { localType: "host", remoteType: "host" })));
    await vi.advanceTimersByTimeAsync(0);
    expect(offers(signalled)).toBe(2);
    expect(diagnosticsOf("direct-pair")).not.toContain("trying");
    resolved.close();
  });

  it("holds relay candidates behind hosts again during an optional direct restart", async () => {
    const { peer, resolved, signalled, candidateSinks } = await landedOnRelay();
    peer.autoConnect = false;
    peer.iceGatheringState = "gathering";
    await vi.advanceTimersByTimeAsync(20000);
    const host = { type: "host", candidate: "candidate:1 1 udp 1 10.0.0.2 5000 typ host" };
    const relay = { type: "relay", candidate: "candidate:2 1 udp 1 203.0.113.9 5000 typ relay" };
    peer.gather(host);
    peer.gather(relay);
    candidateSinks[0]({ type: "rtc.ice", candidate: host });
    candidateSinks[0]({ type: "rtc.ice", candidate: relay });
    await vi.advanceTimersByTimeAsync(0);
    expect(signalled.filter(([method]) => method === "rtc.ice").map(([, params]) => params.candidate.type)).toEqual(["host"]);
    expect(peer.remoteCandidates).toEqual([host]);
    await vi.advanceTimersByTimeAsync(1500);
    expect(signalled.filter(([method]) => method === "rtc.ice").map(([, params]) => params.candidate.type)).toEqual(["host", "relay"]);
    expect(peer.remoteCandidates).toEqual([host, relay]);
    resolved.close();
  });

  it("keeps the signaling lease through fresh gathering, relay hold release and outbound candidate replies", async () => {
    const order = [];
    const finishCandidate = {};
    const stood = stand({
      onConnected: () => order.push("released-lease"),
      signalImpl: async (method, params) => {
        if (method === "rtc.offer") return { sdp: "v=0 answer" };
        if (method !== "rtc.ice") return {};
        const type = params.candidate.type;
        order.push(`sent-${type}`);
        await new Promise((resolve) => { finishCandidate[type] = resolve; });
        order.push(`replied-${type}`);
        return {};
      },
    });
    await vi.advanceTimersByTimeAsync(0);
    const peer = stood.peer();
    peer.getStats = async () => asReport([
      ...pairEntries("relayed", { localType: "relay", remoteType: "host", nominated: true }),
      ...pairEntries("direct", { localType: "host", remoteType: "host" }),
    ]);
    peer.channels.get("app").open();
    peer.channels.get("term").open();
    peer.connectionState = "connected";
    peer.emit("connectionstatechange");
    const resolved = await stood.link;
    peer.iceGatheringState = "gathering";
    await vi.advanceTimersByTimeAsync(20000);
    expect(order).toEqual([]);
    peer.gather({ type: "host", candidate: "candidate:1 1 udp 1 10.0.0.2 5000 typ host" });
    peer.gather({ type: "relay", candidate: "candidate:2 1 udp 1 203.0.113.9 5000 typ relay" });
    peer.iceGatheringState = "complete";
    peer.emit("icegatheringstatechange");
    await vi.advanceTimersByTimeAsync(0);
    expect(order).toEqual(["sent-host"]);
    finishCandidate.host();
    await vi.advanceTimersByTimeAsync(1500);
    expect(order).toEqual(["sent-host", "replied-host", "sent-relay"]);
    finishCandidate.relay();
    await vi.advanceTimersByTimeAsync(0);
    expect(order).toEqual(["sent-host", "replied-host", "sent-relay", "replied-relay", "released-lease"]);
    resolved.close();
  });

  it("bounds a stalled gathering round and cancels its listeners when the optional attempt ends", async () => {
    const released = vi.fn();
    const stood = stand({ onConnected: released });
    await vi.advanceTimersByTimeAsync(0);
    const peer = stood.peer();
    peer.getStats = async () => asReport([
      ...pairEntries("relayed", { localType: "relay", remoteType: "host", nominated: true }),
      ...pairEntries("direct", { localType: "host", remoteType: "host" }),
    ]);
    peer.channels.get("app").open();
    peer.channels.get("term").open();
    peer.connectionState = "connected";
    peer.emit("connectionstatechange");
    const resolved = await stood.link;
    peer.iceGatheringState = "gathering";
    await vi.advanceTimersByTimeAsync(20000);
    expect(released).not.toHaveBeenCalled();
    expect(peer.listenerCount("icegatheringstatechange")).toBe(2);
    await vi.advanceTimersByTimeAsync(15001);
    expect(released).toHaveBeenCalledTimes(1);
    expect(peer.listenerCount("icegatheringstatechange")).toBe(1); // the persistent diagnostic observer remains
    expect(peer.closed).toBe(false);
    resolved.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reports a timed-out gathering round as pending when native ICE can still nominate direct later", async () => {
    const { peer, resolved } = await landedOnRelay();
    peer.iceGatheringState = "gathering";
    await vi.advanceTimersByTimeAsync(35001);
    expect(diagnosticsOf("direct-pair")).toEqual(["trying", "pending"]);
    expect(connectionDiagnosticHistory().find((entry) => entry.event === "direct-pair" && entry.state === "pending"))
      .toMatchObject({ reason: "timeout", path: "turn" });
    peer.iceGatheringState = "complete";
    peer.emit("icegatheringstatechange");
    peer.getStats = async () => asReport(pairEntries("direct", { localType: "host", remoteType: "host", nominated: true }));
    await vi.advanceTimersByTimeAsync(5000);
    expect(resolved.transportPath()).toBe("direct");
    expect(diagnosticsOf("direct-pair")).toEqual(["trying", "pending", "renominated"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects late fresh-server results after the optional restart timed out without closing TURN", async () => {
    const { peer, resolved, fetchIceServers, signalled } = await landedOnRelay();
    let finishFetch;
    fetchIceServers.mockImplementationOnce(() => new Promise((resolve) => { finishFetch = resolve; }));
    await vi.advanceTimersByTimeAsync(20000);
    expect(finishFetch).toBeTypeOf("function");
    await vi.advanceTimersByTimeAsync(15001);
    expect(resolved.recovery.snapshot().recovering).toBe(false);
    const exported = JSON.parse(diagnosticsJson(connectionDiagnosticReport()));
    expect(exported.events.filter((entry) => entry.event === "direct-pair" && entry.state === "failed"))
      .toMatchObject([{ reason: "timeout", path: "turn" }]);
    finishFetch(SERVERS);
    await vi.advanceTimersByTimeAsync(0);
    expect(offers(signalled)).toBe(1);
    expect(peer.remoteDescriptions).toHaveLength(1);
    expect(peer.closed).toBe(false);
    expect(resolved.transportPath()).toBe("turn");
    resolved.close();
  });

  it("rejects an offer reply arriving after its optional restart timed out without touching the live description", async () => {
    let asked = 0;
    let finishOffer;
    const { peer, resolved, signalled } = await landedOnRelay({
      signalImpl: async (method) => {
        if (method !== "rtc.offer") return {};
        if (++asked === 1) return { sdp: "v=0 answer" };
        return new Promise((resolve) => { finishOffer = resolve; });
      },
    });
    await vi.advanceTimersByTimeAsync(20000);
    expect(offers(signalled)).toBe(2);
    await vi.advanceTimersByTimeAsync(15001);
    expect(resolved.recovery.snapshot().recovering).toBe(false);
    finishOffer({ sdp: "v=0 stale answer" });
    await vi.advanceTimersByTimeAsync(0);
    expect(peer.remoteDescriptions).toEqual([{ type: "answer", sdp: "v=0 answer" }]);
    expect(peer.closed).toBe(false);
    expect(resolved.transportPath()).toBe("turn");
    resolved.close();
  });

  it("reports a direct nomination that settles after the restart first sampled the old relay path", async () => {
    const { peer, resolved, signalled } = await landedOnRelay();
    const moves = [];
    resolved.onPathChanged((path) => moves.push(path));
    await vi.advanceTimersByTimeAsync(20000);
    expect(resolved.transportPath()).toBe("turn");
    expect(offers(signalled)).toBe(2);
    peer.getStats = async () => asReport(pairEntries("direct", { localType: "host", remoteType: "host", nominated: true }));
    await vi.advanceTimersByTimeAsync(5000);
    expect(resolved.transportPath()).toBe("direct");
    expect(moves).toEqual(["direct"]);
    expect(offers(signalled)).toBe(2);
    expect(diagnosticsOf("direct-pair")).toEqual(["trying", "stayed-relayed", "renominated"]);
    const exported = JSON.parse(diagnosticsJson(connectionDiagnosticReport()));
    expect(exported.events.filter((entry) => entry.event === "direct-pair" && entry.state === "stayed-relayed"))
      .toMatchObject([{ path: "turn" }]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not act on a stats response arriving after the link closes", async () => {
    const { peer, resolved, signalled } = await landedOnRelay({ alsoDirect: null });
    let finishStats;
    peer.getStats = () => new Promise((resolve) => { finishStats = resolve; });
    await vi.advanceTimersByTimeAsync(20000);
    resolved.close();
    finishStats(asReport(pairEntries("direct", { localType: "host", remoteType: "host" })));
    await vi.advanceTimersByTimeAsync(0);
    expect(offers(signalled)).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("tries once for a direct pair, after it has been steady, and says what it landed on", async () => {
    const { peer, signalled, resolved } = await landedOnRelay();
    const before = offers(signalled);

    // Not early: an ICE restart re-gathers and re-checks everything, and a
    // session still settling must not pay for it.
    await vi.advanceTimersByTimeAsync(19000);
    expect(offers(signalled)).toBe(before);

    // The reading the attempt is decided on comes first, then the restart
    // re-nominates and the next reading is the direct pair.
    let asked = 0;
    peer.getStats = async () => {
      asked += 1;
      if (asked === 1) {
        return asReport([
          ...pairEntries("relayed", { localType: "relay", remoteType: "host", nominated: true }),
          ...pairEntries("direct", { localType: "host", remoteType: "host" }),
        ]);
      }
      return asReport(pairEntries("direct", { localType: "host", remoteType: "host", nominated: true }));
    };

    await vi.advanceTimersByTimeAsync(2000);

    expect(offers(signalled)).toBeGreaterThan(before);
    expect(resolved.transportPath()).toBe("direct");
    expect(diagnosticsOf("direct-pair")).toEqual(["trying", "renominated"]);
  });

  // The optional second run at the race is not a reconnect: the path it may
  // leave works, so the ring has nothing to say about it (#123).
  it("is not restoring anything while it tries for a direct pair", async () => {
    const { peer, resolved } = await landedOnRelay();
    const seen = [];
    resolved.recovery.subscribe(() => seen.push(resolved.restoring()));
    peer.getStats = async () => asReport([
      ...pairEntries("relayed", { localType: "relay", remoteType: "host", nominated: true }),
      ...pairEntries("direct", { localType: "host", remoteType: "host" }),
    ]);
    await vi.advanceTimersByTimeAsync(21000);
    expect(diagnosticsOf("direct-pair")[0]).toBe("trying");
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((restoring) => restoring === false)).toBe(true);
  });

  it("does not ask for a new greeting after a direct-pair attempt: nothing failed", async () => {
    const { peer, resolved } = await landedOnRelay();
    const restored = [];
    resolved.onRestored(() => restored.push("restored"));
    let asked = 0;
    peer.getStats = async () => {
      asked += 1;
      if (asked === 1) {
        return asReport([
          ...pairEntries("relayed", { localType: "relay", remoteType: "host", nominated: true }),
          ...pairEntries("direct", { localType: "host", remoteType: "host" }),
        ]);
      }
      return asReport(pairEntries("direct", { localType: "host", remoteType: "host", nominated: true }));
    };
    await vi.advanceTimersByTimeAsync(21000);
    expect(diagnosticsOf("direct-pair")).toEqual(["trying", "renominated"]);
    expect(restored).toEqual([]);
  });

  it("does not try when the check list holds no direct pair that worked", async () => {
    // A symmetric NAT, which is what TURN exists for. Disturbing a working
    // relayed path on a guess is worse than paying for it.
    const { signalled } = await landedOnRelay({ alsoDirect: "failed" });
    const before = offers(signalled);

    await vi.advanceTimersByTimeAsync(60000);

    expect(offers(signalled)).toBe(before);
  });

  it("does not try when there is no direct pair in the report at all", async () => {
    const { signalled } = await landedOnRelay({ alsoDirect: null });
    const before = offers(signalled);

    await vi.advanceTimersByTimeAsync(60000);

    expect(offers(signalled)).toBe(before);
  });

  it("asks once and only once, however long the session runs", async () => {
    const { peer, signalled } = await landedOnRelay();
    const before = offers(signalled);

    await vi.advanceTimersByTimeAsync(21000);
    const afterFirst = offers(signalled);
    expect(afterFirst).toBeGreaterThan(before);
    // The restart never becomes usable, so the attempt fails and the session is
    // left where it was.
    peer.connectionState = "connected";
    await vi.advanceTimersByTimeAsync(120000);

    expect(offers(signalled)).toBe(afterFirst);
  });

  it("stays on relay when the attempt does not land, rather than costing the connection", async () => {
    const { peer, resolved, signalled } = await landedOnRelay();

    await vi.advanceTimersByTimeAsync(21000);
    expect(offers(signalled)).toBeGreaterThan(1);
    // The restart times out inside openTimeoutMs and the peer is still connected.
    await vi.advanceTimersByTimeAsync(20000);

    expect(peer.closed).toBe(false);
    expect(resolved.transportPath()).toBe("turn");
  });

  it("tells its owner the path moved, so the ring can redraw the word", async () => {
    // The ring reads the path off the link and repaints on availability and on
    // recovery; a re-nomination under a steady session is neither, so without
    // this it would keep saying "Connected TURN" until something unrelated drew.
    const { peer, resolved } = await landedOnRelay();
    const moves = [];
    resolved.onPathChanged((path) => moves.push(path));

    let asked = 0;
    peer.getStats = async () => {
      asked += 1;
      if (asked === 1) {
        return asReport([
          ...pairEntries("relayed", { localType: "relay", remoteType: "host", nominated: true }),
          ...pairEntries("direct", { localType: "host", remoteType: "host" }),
        ]);
      }
      return asReport(pairEntries("direct", { localType: "host", remoteType: "host", nominated: true }));
    };
    await vi.advanceTimersByTimeAsync(21000);

    expect(moves).toEqual(["direct"]);
  });

  it("says nothing when a restart comes back on the same kind of path", async () => {
    const { resolved } = await landedOnRelay({ alsoDirect: "failed" });
    const moves = [];
    resolved.onPathChanged((path) => moves.push(path));

    await vi.advanceTimersByTimeAsync(60000);

    expect(moves).toEqual([]);
  });

  it("is never asked of a session that is already direct", async () => {
    const { signalled } = await landedDirect();
    const before = offers(signalled);

    await vi.advanceTimersByTimeAsync(60000);

    expect(offers(signalled)).toBe(before);
  });
});

const clearToken = (byte) => Buffer.alloc(32, byte).toString("base64").replace(/=+$/, "");
const clearSdp = (byte) => `v=0\r\na=fingerprint:sha-256 ${Array(32).fill(byte).join(":")}\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=sctp-port:5000\r\n`;
async function clearStand({ respond, waitForAnswer = true, onLocal = () => {}, offerSdp = () => clearSdp("AB"), ...options } = {}) {
  const binding = { sessionId: "app-session", createChannelBinding: vi.fn(() => ({
    prove: vi.fn(async (challenge) => {
      if (challenge.session_id !== "app-session") throw new Error("wrong session");
      return { type: "channel_bind_v1", session_id: "app-session", envelope: { proof: true } };
    }),
    acceptAck: vi.fn(async (ack) => {
      if (ack.envelope?.valid !== true) throw new Error("bad ack");
      return { encode: (payload) => ({ protocol: "dtls-json-v1", payload }), decode: (frame) => frame, close() {} };
    }), close() {},
  })) };
  class ClearPeer extends FakePeerConnection {
    async createOffer() { return { type: "offer", sdp: offerSdp(this.localDescriptions.length) }; }
    async setLocalDescription(description) { await super.setLocalDescription(description); onLocal(this); }
  }
  const { hashSdp } = await import("../src/core/peerBinding.js");
  const stood = stand({ binding, RTCPeerConnectionImpl: ClearPeer,
    signalImpl: async (method, params) => {
      if (method !== "rtc.offer") return {};
      if (respond) return respond(params);
      return { sdp: clearSdp("CD"), payload_protocol: "dtls-json-v1", peer_nonce: params.peer_nonce,
        negotiation: params.negotiation, peer_token: clearToken(2),
        offer_hash: await hashSdp(params.sdp), answer_hash: await hashSdp(clearSdp("CD")),
        offer_fingerprint: "ab".repeat(32), answer_fingerprint: "cd".repeat(32) };
    }, ...options });
  if (waitForAnswer) await vi.waitFor(() => expect(stood.peer()?.remoteDescriptions).toHaveLength(1));
  else await vi.waitFor(() => expect(stood.peer()).toBeDefined());
  return { ...stood, binding };
}
async function nativeReady(stood) {
  const peer = stood.peer();
  peer.channels.get("app").open(); peer.channels.get("term").open();
  peer.connectionState = "connected"; peer.emit("connectionstatechange");
  await Promise.resolve();
}
const control = (channel, message) => channel.emit("message", { data: JSON.stringify(message) });
const appChallenge = { type: "channel_challenge_v1", session_id: "app-session", challenge: clearToken(3) };
const appAck = { type: "channel_bound_v1", session_id: "app-session", envelope: { valid: true } };

describe("clear peer integration", () => {
  it("advertises before gathering and waits for a verified role ack", async () => {
    const stood = await clearStand();
    const advertised = stood.signalled.find(([method]) => method === "rtc.offer")[1];
    expect(advertised.payload_protocols).toEqual(["dtls-json-v1", "secretbox-v1"]);
    expect(advertised.negotiation).toBe(1);
    let resolved = false; stood.link.then(() => { resolved = true; });
    await nativeReady(stood); expect(resolved).toBe(false);
    const app = stood.peer().channels.get("app"); control(app, appChallenge);
    await vi.waitFor(() => expect(app.sent.length).toBe(1));
    expect(JSON.parse(app.sent[0]).type).toBe("channel_bind_v1");
    control(app, appAck);
    const link = await stood.link;
    expect(link.app.onFrame).toBeTypeOf("function"); expect(link.term).toBeNull();
    expect(stood.binding.createChannelBinding).toHaveBeenCalledWith(expect.objectContaining({ channelId: 0, channelLabel: "app" }));
    link.close();
    expect(stood.signalled.at(-1)).toEqual(["rtc.close", { peer_token: clearToken(2), negotiation: 1 }]);
  });
  it("fails a bad ack without retrying legacy", async () => {
    const stood = await clearStand(); await nativeReady(stood);
    const app = stood.peer().channels.get("app"); control(app, appChallenge);
    await vi.waitFor(() => expect(app.sent.length).toBe(1));
    control(app, { ...appAck, envelope: { valid: false } });
    await expect(stood.link).rejects.toThrow(/ack/);
    expect(stood.peer().closed).toBe(true);
    expect(stood.signalled.filter(([method]) => method === "rtc.offer")).toHaveLength(1);
  });
  it("retains legacy selected by the authenticated answer", async () => {
    const stood = await clearStand({ respond: async () => ({ sdp: clearSdp("CD") }) });
    await nativeReady(stood); const link = await stood.link;
    expect(link.app.onEnvelope).toBeTypeOf("function"); expect(link.app.onFrame).toBeUndefined();
    expect(stood.binding.createChannelBinding).not.toHaveBeenCalled(); link.close();
  });
});

async function clearAnswer(params, changes = {}) {
  const { hashSdp } = await import("../src/core/peerBinding.js");
  return { sdp: clearSdp("CD"), payload_protocol: "dtls-json-v1", peer_nonce: params.peer_nonce,
    negotiation: params.negotiation, peer_token: clearToken(2), offer_hash: await hashSdp(params.sdp),
    answer_hash: await hashSdp(clearSdp("CD")), offer_fingerprint: "ab".repeat(32), answer_fingerprint: "cd".repeat(32), ...changes };
}
async function finishClear(stood) {
  await nativeReady(stood);
  const app = stood.peer().channels.get("app"); control(app, appChallenge);
  await vi.waitFor(() => expect(app.sent.length).toBe(1)); control(app, appAck);
  return stood.link;
}

describe("clear startup boundaries", () => {
  it.each(["dtls-json-v1", "secretbox-v1"])("retains early trickle in both directions for %s", async (protocol) => {
    let answerOffer;
    const local = { candidate: "candidate:1 1 udp 1 10.0.0.1 1 typ host" };
    const remote = { candidate: "candidate:2 1 udp 1 10.0.0.2 2 typ host" };
    const stood = await clearStand({ waitForAnswer: false,
      onLocal: (peer) => { peer.gather(local); peer.gather(null); peer.gather(null); },
      respond: (params) => new Promise((resolve) => { answerOffer = () => clearAnswer(params, { payload_protocol: protocol }).then(resolve); }),
    });
    await vi.waitFor(() => expect(answerOffer).toBeTypeOf("function"));
    const push = { type: "rtc.ice", candidate: remote, peer_token: clearToken(2), negotiation: 1 };
    stood.candidateSinks[0](push);
    stood.candidateSinks[0]({ ...push, candidate: null });
    expect(stood.signalled.filter(([method]) => method === "rtc.ice")).toEqual([]);
    expect(stood.peer().remoteCandidates).toEqual([]);
    // An early control is retained until the authenticated answer is installed.
    if (protocol === "dtls-json-v1") control(stood.peer().channels.get("app"), appChallenge);
    await answerOffer();
    await vi.waitFor(() => expect(stood.peer().remoteDescriptions).toHaveLength(1));
    await nativeReady(stood);
    if (protocol === "dtls-json-v1") {
      const app = stood.peer().channels.get("app");
      await vi.waitFor(() => expect(app.sent.length).toBe(1)); control(app, appAck);
    }
    const link = await stood.link;
    await vi.waitFor(() => expect(stood.peer().remoteCandidates).toEqual([remote, null]));
    const outbound = stood.signalled.filter(([method]) => method === "rtc.ice").map(([, params]) => params);
    expect(outbound.map((params) => params.candidate)).toEqual(protocol === "dtls-json-v1" ? [local, null] : [local]);
    if (protocol === "dtls-json-v1") expect(outbound.every((params) => params.peer_token === clearToken(2) && params.negotiation === 1)).toBe(true);
    else expect(outbound.every((params) => params.peer_token === undefined)).toBe(true);
    link.close();
  });

  it("rejects candidate overflow while the answer is pending and ignores its late completion", async () => {
    let complete;
    const stood = await clearStand({ waitForAnswer: false, respond: (params) => new Promise((resolve) => { complete = () => clearAnswer(params).then(resolve); }) });
    await vi.waitFor(() => expect(complete).toBeTypeOf("function"));
    for (let i = 0; i < 129; i++) stood.peer().gather({ candidate: `candidate:${i} typ host` });
    await expect(stood.link).rejects.toThrow();
    expect(stood.peer().closed).toBe(true);
    await complete();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(stood.peer().remoteDescriptions).toEqual([]);
    expect(stood.signalled.filter(([method]) => method === "rtc.ice")).toEqual([]);
  });

  it("rejects unknown selection before touching native remote SDP", async () => {
    const stood = await clearStand({ waitForAnswer: false, respond: (params) => clearAnswer(params, { payload_protocol: "invalid" }) });
    await expect(stood.link).rejects.toThrow(/protocol/);
    expect(stood.peer().remoteDescriptions).toEqual([]);
  });

  it("drops tokenless, stale-token and stale-generation ICE after clear selection", async () => {
    const stood = await clearStand(); const link = await finishClear(stood);
    const push = { type: "rtc.ice", candidate: { candidate: "candidate:1 typ host" }, peer_token: clearToken(2), negotiation: 1 };
    stood.candidateSinks[0]({ ...push, peer_token: undefined });
    stood.candidateSinks[0]({ ...push, peer_token: clearToken(9) });
    stood.candidateSinks[0]({ ...push, negotiation: 2 });
    expect(stood.peer().remoteCandidates).toEqual([]);
    stood.candidateSinks[0](push);
    expect(stood.peer().remoteCandidates).toEqual([push.candidate]);
    link.close();
  });

  it("bounds app binding by ten seconds from native channel open", async () => {
    const stood = await clearStand();
    vi.useFakeTimers(); onTestFinished(() => vi.useRealTimers());
    await nativeReady(stood);
    await vi.advanceTimersByTimeAsync(10001);
    await expect(stood.link).rejects.toThrow(/binding timed out/);
    expect(stood.peer().closed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects a second early control and oversized control", async () => {
    for (const extra of [appChallenge, { ...appChallenge, padding: "x".repeat(65536) }]) {
      let complete;
      const stood = await clearStand({ waitForAnswer: false, respond: (params) => new Promise((resolve) => { complete = () => clearAnswer(params).then(resolve); }) });
      await vi.waitFor(() => expect(complete).toBeTypeOf("function"));
      const app = stood.peer().channels.get("app"); control(app, appChallenge); control(app, extra);
      await complete(); await nativeReady(stood);
      await expect(stood.link).rejects.toThrow(/binding controls|oversized/);
      expect(stood.peer().closed).toBe(true);
    }
  });
});

function terminalHandle(sessionId) {
  return { sessionId, createChannelBinding: () => ({
    prove: async (message) => {
      if (message.session_id !== sessionId) throw new Error("wrong terminal session");
      return { type: "channel_bind_v1", session_id: sessionId, envelope: {} };
    },
    acceptAck: async (message) => {
      if (message.session_id !== sessionId || !message.envelope?.valid) throw new Error("wrong terminal ack");
      return { bindingId: clearToken(4), encode: (payload) => ({ payload }), decode: (frame) => frame, close() {} };
    }, close() {},
  }) };
}
async function proveTerminal(channel, sessionId, start) {
  await vi.waitFor(() => expect(channel.sent.length).toBe(start + 1));
  expect(JSON.parse(channel.sent[start])).toMatchObject({ type: "channel_bind_begin_v1", session_id: sessionId, peer_token: clearToken(2) });
  control(channel, { ...appChallenge, session_id: sessionId });
  await vi.waitFor(() => expect(channel.sent.length).toBe(start + 2));
  control(channel, { ...appAck, session_id: sessionId });
}

describe("independent terminal proof", () => {
  it("keeps app and old terminal usable through failed attempts, retiring old only after replacement ack", async () => {
    const stood = await clearStand(); const link = await finishClear(stood); const term = stood.peer().channels.get("term");
    const firstPending = link.bindTerminal(terminalHandle("term-1"));
    await proveTerminal(term, "term-1", 0); const first = await firstPending;
    const retired = vi.fn(); first.onClose(retired);
    const failed = link.bindTerminal(terminalHandle("term-bad"));
    await vi.waitFor(() => expect(term.sent.length).toBe(3));
    control(term, { ...appAck, session_id: "term-bad" });
    await expect(failed).rejects.toThrow(/unexpected/);
    expect(first.isClosed()).toBe(false); expect(link.app.isClosed()).toBe(false); expect(term.readyState).toBe("open");
    const next = link.bindTerminal(terminalHandle("term-2"));
    await vi.waitFor(() => expect(term.sent.length).toBe(4)); expect(retired).not.toHaveBeenCalled();
    await proveTerminal(term, "term-2", 3); const second = await next;
    expect(retired).toHaveBeenCalledTimes(1); expect(first.isClosed()).toBe(true); expect(second.isClosed()).toBe(false);
    first.close(); expect(term.readyState).toBe("open"); expect(stood.peer().closed).toBe(false); link.close();
  });

  it("cancels a pending terminal bind on replacement and bounds an unanswered begin", async () => {
    const stood = await clearStand(); const link = await finishClear(stood);
    vi.useFakeTimers(); onTestFinished(() => vi.useRealTimers());
    const previous = link.bindTerminal(terminalHandle("term-old"));
    const pending = link.bindTerminal(terminalHandle("term-new"));
    await expect(previous).rejects.toThrow(/replaced/);
    const refusal = expect(pending).rejects.toThrow(/timed out/);
    await vi.advanceTimersByTimeAsync(10001);
    await refusal;
    expect(stood.peer().closed).toBe(false); expect(link.app.isClosed()).toBe(false); link.close();
  });
});

describe("real role proof over the browser carrier", () => {
  it("proves app and separately minted terminal credentials, then carries clear framed payloads", async () => {
    const transport = await import("@build/secure-transport");
    const { createChannelBinding } = await import("../src/core/peerBinding.js");
    const appKey = await transport.generateSessionKey();
    const termKey = await transport.generateSessionKey();
    const binding = { sessionId: "app-session", transport,
      createChannelBinding: (options) => createChannelBinding({ ...options, transport, sessionId: "app-session", sessionKeyB64: appKey, deviceId: "device-1" }) };
    const stood = await clearStand({ binding }); await nativeReady(stood);
    const app = stood.peer().channels.get("app"); control(app, appChallenge);
    await vi.waitFor(() => expect(app.sent.length).toBe(1));
    const acknowledge = async (channel, index, sessionId, sessionKeyB64, bindingId) => {
      const proof = JSON.parse(channel.sent[index]);
      const decoded = await transport.decryptEnvelope({ sessionKeyB64, envelope: proof.envelope });
      expect(decoded.payload).toMatchObject({ domain: "channel_bind_v1", session_id: sessionId, peer_token: clearToken(2), channel_id: channel.id, channel_label: channel.label });
      const envelope = await transport.encryptFrame({ sessionKeyB64,
        outerFields: { session_id: sessionId, route_to: "client" },
        frameFields: { frame_type: "data", sender: "device", payload: { ...decoded.payload, domain: "channel_bound_v1", binding_id: bindingId } } });
      control(channel, { type: "channel_bound_v1", session_id: sessionId, envelope });
    };
    await acknowledge(app, 0, "app-session", appKey, clearToken(4));
    const link = await stood.link;
    await link.app.sendFrame({ method: "ping" });
    const clear = JSON.parse(app.sent[1]);
    expect(clear).toEqual({ protocol: "dtls-json-v1", binding_id: clearToken(4), seq: 1, frame_type: "data", payload: { method: "ping" } });
    const heard = vi.fn(); link.app.onFrame(heard);
    control(app, { ...clear, payload: { type: "changed" } });
    expect(heard).toHaveBeenCalledWith({ frame_type: "data", payload: { type: "changed" } });
    const term = stood.peer().channels.get("term");
    const terminal = link.bindTerminal({ sessionId: "term-session", sessionKeyB64: termKey, deviceId: "device-1" });
    await vi.waitFor(() => expect(term.sent.length).toBe(1));
    control(term, { ...appChallenge, session_id: "term-session" });
    await vi.waitFor(() => expect(term.sent.length).toBe(2));
    await acknowledge(term, 1, "term-session", termKey, clearToken(5));
    const termCarrier = await terminal;
    await termCarrier.sendFrame({ method: "term.input", params: { data: "pwd\n" } });
    expect(JSON.parse(term.sent[2])).toMatchObject({ binding_id: clearToken(5), seq: 1, payload: { method: "term.input" } });
    expect(link.app.isClosed()).toBe(false); link.close();
  });
});

describe("pending terminal payload fence", () => {
  it("delivers the old binding while rejecting a pending binding's premature payload", async () => {
    const stood = await clearStand(); const link = await finishClear(stood);
    onTestFinished(() => link.close());
    const term = stood.peer().channels.get("term");
    const firstAttempt = link.bindTerminal(terminalHandle("term-1"));
    await proveTerminal(term, "term-1", 0); const first = await firstAttempt;
    const oldFrames = vi.fn(); first.onFrame(oldFrames);
    const pending = link.bindTerminal(terminalHandle("term-2"));
    let refusal; pending.catch((error) => { refusal = error; });
    control(term, { binding_id: clearToken(4), frame_type: "data", payload: { old: true } });
    expect(oldFrames).toHaveBeenCalledTimes(1);
    control(term, { binding_id: clearToken(9), frame_type: "data", payload: { premature: true } });
    await vi.waitFor(() => expect(refusal).toBeInstanceOf(Error), { timeout: 150 });
    expect(oldFrames).toHaveBeenCalledTimes(1);
    expect(first.isClosed()).toBe(false); expect(link.app.isClosed()).toBe(false);
  });
});

describe("clear negotiation attempt fences", () => {
  it.each(["local", "remote"])("includes held %s relay objects in the queue bound", async (direction) => {
    const stood = await clearStand(); const peer = stood.peer();
    const candidate = (index, type) => ({ type, candidate: `candidate:${index} typ ${type}` });
    const sink = stood.candidateSinks[0];
    const emit = direction === "local" ? (value) => peer.gather(value) : (value) => sink({ type: "rtc.ice", candidate: value, peer_token: clearToken(2), negotiation: 1 });
    emit(candidate(0, "host"));
    for (let i = 0; i < 129; i++) emit(candidate(i, "relay"));
    await expect(stood.link).rejects.toThrow();
    expect(peer.closed).toBe(true);
    expect(peer.remoteCandidates.every((value) => value.type !== "relay")).toBe(true);
    expect(stood.signalled.filter(([method, params]) => method === "rtc.ice" && params.candidate.type === "relay")).toEqual([]);
  });

  it("keeps the original setup deadline while early candidates arrive", async () => {
    vi.useFakeTimers(); onTestFinished(() => vi.useRealTimers());
    let complete;
    const stood = await clearStand({ waitForAnswer: false, openTimeoutMs: 1000,
      respond: (params) => new Promise((resolve) => { complete = () => clearAnswer(params).then(resolve); }) });
    await vi.waitFor(() => expect(complete).toBeTypeOf("function"));
    for (let i = 0; i < 3; i++) { stood.peer().gather({ candidate: `candidate:${i} typ host` }); await vi.advanceTimersByTimeAsync(300); }
    await vi.advanceTimersByTimeAsync(101);
    await expect(stood.link).rejects.toMatchObject({ blockedReason: "timeout" });
    expect(stood.peer().closed).toBe(true); expect(vi.getTimerCount()).toBe(0);
    await complete(); await vi.advanceTimersByTimeAsync(0);
    expect(stood.peer().remoteDescriptions).toEqual([]);
  });

  it("retains the committed transcript and original token on ICE restart", async () => {
    const stood = await clearStand(); const link = await finishClear(stood); const peer = stood.peer();
    peer.fail();
    await vi.waitFor(() => expect(peer.remoteDescriptions).toHaveLength(2));
    const restarted = stood.signalled.filter(([method]) => method === "rtc.offer").map(([, params]) => params);
    expect(restarted.map((params) => params.negotiation)).toEqual([1, 2]);
    expect(restarted[1].peer_nonce).toBe(restarted[0].peer_nonce);
    expect(restarted[0].peer_token).toBeUndefined();
    expect(restarted[1].peer_token).toBe(clearToken(2));
    const push = { type: "rtc.ice", candidate: { candidate: "candidate:1 typ host" }, peer_token: clearToken(2), negotiation: 1 };
    stood.candidateSinks[0](push); expect(peer.remoteCandidates).toEqual([]);
    stood.candidateSinks[0]({ ...push, negotiation: 2 }); expect(peer.remoteCandidates).toEqual([push.candidate]);
    expect(stood.binding.createChannelBinding).toHaveBeenCalledTimes(1);
    link.close();
  });

  it.each([
    ["keeps the transcript, proof and payload mode", (params) => clearAnswer(params), false],
    ["closes the peer when the answer drops back to sealed payloads", async () => ({ sdp: clearSdp("CD") }), true],
  ])("on a scheduled TURN renewal %s", async (_, renewed, closed) => {
    vi.useFakeTimers(); vi.spyOn(Math, "random").mockReturnValue(0.5);
    onTestFinished(() => { vi.restoreAllMocks(); vi.useRealTimers(); });
    const settled = vi.fn();
    const grant = { rtc_session_id: "6f6eeabb-4037-442c-8289-17e0f8224959", turn_ttl_s: 600,
      iceServers: [{ urls: ["turn:relay.example"], username: "login", credential: "fixture" }] };
    let offered = 0;
    const stood = await clearStand({ fetchIceServers: async () => grant, confirmCarried: async () => true, onConnected: settled,
      respond: (params) => ++offered === 1 ? clearAnswer(params) : renewed(params) });
    const peer = stood.peer();
    peer.getStats = async () => asReport(pairEntries(`round-${peer.remoteDescriptions.length}`, { localType: "relay", remoteType: "host", nominated: true }));
    const link = await finishClear(stood);
    await vi.advanceTimersByTimeAsync(420000);
    // Hashing runs in real time, so never jump the clock to the deadline.
    await vi.waitFor(() => expect(settled).toHaveBeenCalledOnce(), 5000);
    expect(offered).toBe(2);
    expect(peer.remoteDescriptions).toHaveLength(closed ? 1 : 2);
    const [first, second] = stood.signalled.filter(([method]) => method === "rtc.offer").map(([, params]) => params);
    expect([first.peer_token, second.peer_token]).toEqual([undefined, clearToken(2)]);
    expect([second.negotiation, second.peer_nonce]).toEqual([2, first.peer_nonce]);
    expect(peer.closed).toBe(closed);
    expect(stood.binding.createChannelBinding).toHaveBeenCalledTimes(1);
    link.close();
  });

  it("fails an attempted codec downgrade after clear commitment", async () => {
    let count = 0;
    const stood = await clearStand({ respond: (params) => ++count === 1 ? clearAnswer(params) : Promise.resolve({ sdp: clearSdp("CD") }) });
    const link = await finishClear(stood); stood.peer().fail();
    await vi.waitFor(() => expect(stood.peer().closed).toBe(true));
    expect(stood.peer().remoteDescriptions).toHaveLength(1); link.close();
  });

  it("compares native channel identity before producing a proof", async () => {
    const stood = await clearStand(); stood.peer().channels.get("app").id = 1;
    await nativeReady(stood); control(stood.peer().channels.get("app"), appChallenge);
    await expect(stood.link).rejects.toThrow(/native channel/);
    expect(stood.binding.createChannelBinding).not.toHaveBeenCalled();
  });
});

describe("retired terminal control isolation", () => {
  it("ignores a canceled session's delayed challenge during a newer bind", async () => {
    const stood = await clearStand(); const link = await finishClear(stood); onTestFinished(() => link.close());
    const term = stood.peer().channels.get("term");
    const old = link.bindTerminal(terminalHandle("old-term"));
    const newer = link.bindTerminal(terminalHandle("new-term")); newer.catch(() => {});
    await expect(old).rejects.toThrow(/replaced/);
    await vi.waitFor(() => expect(term.sent.length).toBe(1));
    control(term, { ...appChallenge, session_id: "old-term" });
    control(term, { ...appChallenge, session_id: "new-term" });
    await vi.waitFor(() => expect(term.sent.length).toBe(2));
    control(term, { ...appAck, session_id: "new-term" });
    expect((await newer).isClosed()).toBe(false);
  });
});

describe("physical proof write cancellation", () => {
  it("does not send a superseded terminal begin parked behind channel backpressure", async () => {
    const stood = await clearStand(); const link = await finishClear(stood); onTestFinished(() => link.close());
    const term = stood.peer().channels.get("term"); term.bufferedAmount = 2 * 1024 * 1024;
    const old = link.bindTerminal(terminalHandle("old-term"));
    await Promise.resolve();
    const newer = link.bindTerminal(terminalHandle("new-term")); newer.catch(() => {});
    await expect(old).rejects.toThrow(/replaced/);
    term.bufferedAmount = 0; term.emit("bufferedamountlow");
    await vi.waitFor(() => expect(term.sent.length).toBe(1));
    expect(JSON.parse(term.sent[0]).session_id).toBe("new-term");
    control(term, { ...appChallenge, session_id: "new-term" });
    await vi.waitFor(() => expect(term.sent.length).toBe(2));
    control(term, { ...appAck, session_id: "new-term" }); await newer;
  });
});

describe("terminal replacement publication", () => {
  it("publishes the current bound term and preserves it across a failed replacement", async () => {
    const stood = await clearStand(); const link = await finishClear(stood); onTestFinished(() => link.close());
    const term = stood.peer().channels.get("term");
    expect(link.term).toBeNull();
    const firstPending = link.bindTerminal(terminalHandle("term-1")); await proveTerminal(term, "term-1", 0);
    const first = await firstPending; expect(link.term).toBe(first);
    const bad = link.bindTerminal(terminalHandle("term-bad"));
    control(term, { ...appAck, session_id: "term-bad" }); await expect(bad).rejects.toThrow();
    expect(link.term).toBe(first);
    const start = term.sent.length;
    const secondPending = link.bindTerminal(terminalHandle("term-2")); await proveTerminal(term, "term-2", start);
    const second = await secondPending; expect(link.term).toBe(second);
    term.close(); expect(link.term).toBeNull();
  });

  it("pauses old outbound admission until replacement proof fails or commits", async () => {
    const stood = await clearStand(); const link = await finishClear(stood); onTestFinished(() => link.close());
    const term = stood.peer().channels.get("term");
    const firstPending = link.bindTerminal(terminalHandle("term-1")); await proveTerminal(term, "term-1", 0); const first = await firstPending;
    const bad = link.bindTerminal(terminalHandle("term-bad"));
    const held = first.sendFrame({ old: "resumes on failure" }); held.catch(() => {});
    await vi.waitFor(() => expect(term.sent.length).toBe(3));
    expect(term.sent.map((text) => JSON.parse(text).payload).filter(Boolean)).toEqual([]);
    control(term, { ...appAck, session_id: "term-bad" }); await expect(bad).rejects.toThrow();
    await held; expect(JSON.parse(term.sent.at(-1)).payload).toEqual({ old: "resumes on failure" });
    const next = link.bindTerminal(terminalHandle("term-2"));
    const canceled = first.sendFrame({ old: "never sent after ack" }); const rejected = expect(canceled).rejects.toThrow();
    const start = term.sent.length;
    await proveTerminal(term, "term-2", start); await next; await rejected;
    expect(term.sent.some((text) => JSON.parse(text).payload?.old === "never sent after ack")).toBe(false);
  });
});

describe("native attempt callback fencing", () => {
  it("ignores an old handler and old ufrag after restarting the same native peer", async () => {
    const stood = await clearStand({ offerSdp: (round) => clearSdp("AB") + `a=ice-ufrag:round-${round}\r\n` });
    const link = await finishClear(stood); onTestFinished(() => link.close());
    const peer = stood.peer(); const oldCallback = peer.listeners.icecandidate[0];
    peer.fail(); await vi.waitFor(() => expect(peer.remoteDescriptions).toHaveLength(2));
    const candidate = { candidate: "candidate:1 typ host", usernameFragment: "round-0" };
    peer.gather(candidate);
    oldCallback({ candidate: { ...candidate, usernameFragment: "round-1" } });
    expect(stood.signalled.filter(([method]) => method === "rtc.ice")).toEqual([]);
    peer.gather({ ...candidate, usernameFragment: "round-1" });
    await vi.waitFor(() => expect(stood.signalled.filter(([method]) => method === "rtc.ice")).toHaveLength(1));
    expect(stood.signalled.find(([method]) => method === "rtc.ice")[1]).toMatchObject({ peer_token: clearToken(2), negotiation: 2 });
  });

  it("binds outgoing candidates to this ICE generation even if a browser omits its username fragment", async () => {
    const grant = { iceServers: SERVERS, rtc_session_id: "90d92920-f3e1-491e-8703-585c49729d6d" };
    const stood = await clearStand({ servers: grant, offerSdp: () => clearSdp("AB") + "a=ice-ufrag:mine\r\n",
      respond: async () => ({ sdp: clearSdp("CD") + "a=ice-ufrag:theirs\r\n" }),
    });
    await nativeReady(stood);
    const link = await stood.link;
    onTestFinished(() => link.close());
    const local = { candidate: "candidate:1 typ host" };
    stood.peer().gather({ ...local, toJSON: () => local });
    await vi.waitFor(() => expect(stood.signalled.find(([method]) => method === "rtc.ice")?.[1].candidate)
      .toEqual({ ...local, usernameFragment: "mine" }));
    for (const usernameFragment of ["stale", "theirs"]) {
      stood.candidateSinks[0]({ type: "rtc.ice", candidate: { ...local, usernameFragment } });
    }
    expect(stood.peer().remoteCandidates).toEqual([{ ...local, usernameFragment: "theirs" }]);
  });

  it("handles a raw close replayed before role binder initialization", async () => {
    class ClosingPeer extends FakePeerConnection {
      async createOffer() { return { type: "offer", sdp: clearSdp("AB") }; }
      createDataChannel(label, init) {
        const channel = super.createDataChannel(label, init);
        const add = channel.addEventListener.bind(channel);
        let closed = false;
        channel.addEventListener = (type, callback) => {
          add(type, callback);
          if (label === "app" && type === "close" && !closed) { closed = true; channel.readyState = "closed"; callback(); }
        };
        return channel;
      }
    }
    const stood = await clearStand({ waitForAnswer: false, RTCPeerConnectionImpl: ClosingPeer });
    await expect(stood.link).rejects.toThrow(/peer binding closed/);
    expect(stood.peer().closed).toBe(true);
  });
});

describe("finite signaling tail", () => {
  it.each([false, true])("expires pending ICE work without penalizing empty native gathering (pending=%s)", async (pending) => {
    vi.useFakeTimers(); onTestFinished(() => vi.useRealTimers());
    const stood = await clearStand({ openTimeoutMs: 1000,
      onLocal: (peer) => { peer.iceGatheringState = "gathering"; if (pending) peer.gather({ candidate: "candidate:1 typ host" }); },
      signalImpl: (method, params) => {
        if (method === "rtc.offer") return clearAnswer(params);
        if (method === "rtc.ice") return new Promise(() => {});
        return Promise.resolve({});
      } });
    const link = await finishClear(stood); onTestFinished(() => link.close());
    await vi.advanceTimersByTimeAsync(1001);
    await link.whenInitialSignalingComplete();
    expect(stood.peer().closed).toBe(pending);
    const before = stood.signalled.length;
    stood.peer().gather({ candidate: "candidate:late typ host" });
    expect(stood.signalled.length).toBe(before);
  });
});

describe("actual pending ICE completion bounds", () => {
  it.each(["local", "remote"])("retains the %s reservation across asynchronous delivery", async (direction) => {
    const stood = await clearStand({ onLocal: (peer) => { peer.iceGatheringState = "gathering"; },
      signalImpl: (method, params) => method === "rtc.offer" ? clearAnswer(params) : method === "rtc.ice" ? new Promise(() => {}) : Promise.resolve({}) });
    const link = await finishClear(stood); onTestFinished(() => link.close());
    const peer = stood.peer(); peer.addIceCandidate = vi.fn(() => new Promise(() => {}));
    const emit = (candidate) => direction === "local" ? peer.gather(candidate) : stood.candidateSinks[0]({ type: "rtc.ice", peer_token: clearToken(2), negotiation: 1, candidate });
    for (let i = 0; i < 128; i++) emit({ candidate: `candidate:${i} typ host` });
    expect(peer.closed).toBe(false);
    emit({ candidate: "candidate:overflow typ host" }); expect(peer.closed).toBe(true);
  });
  it.each(["local", "remote"])("retains the %s byte budget across asynchronous delivery", async (direction) => {
    const stood = await clearStand({ onLocal: (peer) => { peer.iceGatheringState = "gathering"; },
      signalImpl: (method, params) => method === "rtc.offer" ? clearAnswer(params) : method === "rtc.ice" ? new Promise(() => {}) : Promise.resolve({}) });
    const link = await finishClear(stood); onTestFinished(() => link.close());
    const peer = stood.peer(); peer.addIceCandidate = vi.fn(() => new Promise(() => {}));
    const emit = (candidate) => direction === "local" ? peer.gather(candidate) : stood.candidateSinks[0]({ type: "rtc.ice", peer_token: clearToken(2), negotiation: 1, candidate });
    for (let i = 0; i < 3; i++) emit({ candidate: `candidate:${i} typ host ${"x".repeat(20000)}` });
    expect(peer.closed).toBe(false);
    emit({ candidate: `candidate:overflow typ host ${"x".repeat(20000)}` }); expect(peer.closed).toBe(true);
  });

  it.each([["local", false], ["remote", false], ["local", true], ["remote", true]])("orders the %s marker behind asynchronous handoff (nullFirst=%s)", async (direction, nullFirst) => {
    vi.useFakeTimers(); onTestFinished(() => vi.useRealTimers());
    const releases = [];
    const delivered = [];
    const stood = await clearStand({ onLocal: (peer) => { peer.iceGatheringState = "gathering"; },
      signalImpl: (method, params) => {
        if (method === "rtc.offer") return clearAnswer(params);
        if (method !== "rtc.ice") return Promise.resolve({});
        delivered.push(params.candidate); return new Promise((resolve) => releases.push(resolve));
      } });
    const peer = stood.peer(); peer.addIceCandidate = vi.fn((candidate) => { delivered.push(candidate); return new Promise((resolve) => releases.push(resolve)); });
    const emit = (candidate) => direction === "local" ? peer.gather(candidate) : stood.candidateSinks[0]({ type: "rtc.ice", peer_token: clearToken(2), negotiation: 1, candidate });
    emit({ candidate: "candidate:1 typ host" }); emit({ candidate: "candidate:2 typ relay" }); if (nullFirst) emit(null); emit({ candidate: "" }); if (!nullFirst) emit(null);
    expect(delivered.map((value) => value?.candidate || null)).toEqual(["candidate:1 typ host"]);
    await vi.advanceTimersByTimeAsync(1501);
    expect(delivered.map((value) => value?.candidate || null)).toEqual(["candidate:1 typ host", "candidate:2 typ relay"]);
    releases.splice(0).forEach((release) => release()); await vi.advanceTimersByTimeAsync(0);
    expect(delivered.map((value) => value?.candidate || null)).toEqual(["candidate:1 typ host", "candidate:2 typ relay", null]);
    releases.splice(0).forEach((release) => release());
    stood.peer().close(); await expect(stood.link).rejects.toThrow();
  });
});

describe("ICE audit lifecycle regressions", () => {
  it("retires a healthy optional restart at its deadline without admitting late ICE", async () => {
    vi.useFakeTimers(); onTestFinished(() => vi.useRealTimers());
    let peer;
    const stood = await clearStand({ openTimeoutMs: 1000, onFailed: async () => { peer.iceGatheringState = "gathering"; } });
    peer = stood.peer();
    peer.getStats = async () => asReport([
      ...pairEntries("relayed", { localType: "relay", remoteType: "host", nominated: true }),
      ...pairEntries("direct", { localType: "host", remoteType: "host" }),
    ]);
    const link = await finishClear(stood); onTestFinished(() => link.close());
    await vi.advanceTimersByTimeAsync(20001);
    expect(stood.signalled.filter(([method]) => method === "rtc.offer")).toHaveLength(2);
    const callback = peer.listeners.icecandidate[0];
    await vi.advanceTimersByTimeAsync(1001);
    expect(peer.closed).toBe(false);
    callback({ candidate: { candidate: "candidate:late typ host" } });
    peer.gather({ candidate: "candidate:later typ host" });
    stood.candidateSinks[0]({ type: "rtc.ice", candidate: { candidate: "candidate:remote typ host" }, peer_token: clearToken(2), negotiation: 2 });
    expect(stood.signalled.filter(([method]) => method === "rtc.ice")).toEqual([]);
    expect(peer.remoteCandidates).toEqual([]);
  });

  it("expires pending native ICE after signaling already completed", async () => {
    vi.useFakeTimers(); onTestFinished(() => vi.useRealTimers());
    const stood = await clearStand({ openTimeoutMs: 1000 }); const link = await finishClear(stood);
    onTestFinished(() => link.close()); await link.whenInitialSignalingComplete();
    let finishNative;
    stood.peer().addIceCandidate = () => new Promise((resolve) => { finishNative = resolve; });
    stood.candidateSinks[0]({ type: "rtc.ice", candidate: { candidate: "candidate:pending typ host" }, peer_token: clearToken(2), negotiation: 1 });
    await vi.advanceTimersByTimeAsync(1001);
    expect(stood.peer().closed).toBe(true); expect(vi.getTimerCount()).toBe(0);
    finishNative(); await vi.advanceTimersByTimeAsync(0);
    expect(stood.peer().closed).toBe(true);
  });

  it("does not release reused successor candidate reservations when an old signal settles", async () => {
    const completes = [];
    const stood = await clearStand({ signalImpl: (method, params) => method === "rtc.offer" ? clearAnswer(params)
      : method === "rtc.ice" ? new Promise((resolve) => completes.push(resolve)) : Promise.resolve({}) });
    const link = await finishClear(stood); onTestFinished(() => link.close()); const peer = stood.peer();
    const reused = { candidate: "candidate:reused typ host" }; peer.gather(reused);
    const oldSignal = completes[0]; peer.fail(); await vi.waitFor(() => expect(peer.remoteDescriptions).toHaveLength(2));
    peer.gather(reused); oldSignal(); await Promise.resolve(); await Promise.resolve();
    for (let i = 0; i < 127; i++) peer.gather({ candidate: `candidate:${i} typ host` });
    expect(peer.closed).toBe(false);
    peer.gather({ candidate: "candidate:overflow typ host" }); expect(peer.closed).toBe(true);
  });

  it("preserves the legacy empty marker while suppressing the global null", async () => {
    const host = { candidate: "candidate:1 typ host" };
    const stood = await clearStand({ respond: async () => ({ sdp: clearSdp("CD") }), onLocal: (peer) => {
      peer.gather(host); peer.gather({ candidate: "" }); peer.gather(null);
    } });
    await nativeReady(stood); const link = await stood.link; onTestFinished(() => link.close());
    await link.whenInitialSignalingComplete();
    expect(stood.signalled.filter(([method]) => method === "rtc.ice").map(([, params]) => params)).toEqual([{ candidate: host }, { candidate: { candidate: "" } }]);
  });
});

it("ignores stale negotiation pushes before the fresh answer authenticates its token", async () => {
  let complete;
  const stood = await clearStand({ waitForAnswer: false, respond: (params) => new Promise((resolve) => { complete = () => clearAnswer(params).then(resolve); }) });
  await vi.waitFor(() => expect(complete).toBeTypeOf("function"));
  const sink = stood.candidateSinks[0];
  for (let i = 0; i < 129; i++) sink({ type: "rtc.ice", candidate: { candidate: `candidate:${i} typ host` }, peer_token: clearToken(9), negotiation: 0 });
  expect(stood.peer().closed).toBe(false);
  await complete(); await vi.waitFor(() => expect(stood.peer().remoteDescriptions).toHaveLength(1));
  const link = await finishClear(stood); expect(stood.peer().remoteCandidates).toEqual([]); link.close();
});

describe("legacy empty ICE candidate compatibility", () => {
  it.each([false, true])("preserves native per-generation empty metadata in the legacy-only path (nullFirst=%s)", async (nullFirst) => {
    const stood = stand(); await vi.waitFor(() => expect(stood.peer()?.remoteDescriptions).toHaveLength(1));
    const host = { candidate: "candidate:1 typ host", sdpMid: "0", usernameFragment: "round-1" };
    const empty = { candidate: "", sdpMid: "0", usernameFragment: "round-1" };
    stood.peer().gather(host); if (nullFirst) stood.peer().gather(null); stood.peer().gather(empty); if (!nullFirst) stood.peer().gather(null);
    await nativeReady(stood); const link = await stood.link; onTestFinished(() => link.close());
    await link.whenInitialSignalingComplete();
    expect(stood.signalled.filter(([method]) => method === "rtc.ice").map(([, params]) => params)).toEqual([{ candidate: host }, { candidate: empty }]);
  });

  it.each([false, true])("preserves empty metadata after authenticated legacy selection (nullFirst=%s)", async (nullFirst) => {
    const host = { candidate: "candidate:1 typ host", sdpMid: "0", usernameFragment: "round-1" };
    const empty = { candidate: "", sdpMid: "0", usernameFragment: "round-1" };
    const stood = await clearStand({ offerSdp: () => clearSdp("AB") + "a=ice-ufrag:round-1\r\n",
      respond: async () => ({ sdp: clearSdp("CD") }), onLocal: (peer) => { peer.gather(host); if (nullFirst) peer.gather(null); peer.gather(empty); if (!nullFirst) peer.gather(null); } });
    await nativeReady(stood); const link = await stood.link; onTestFinished(() => link.close());
    await link.whenInitialSignalingComplete();
    expect(stood.signalled.filter(([method]) => method === "rtc.ice").map(([, params]) => params)).toEqual([{ candidate: host }, { candidate: empty }]);
  });
});

it.each([false, true])("retains127 early candidates and both end forms in one reservation (nullFirst=%s)", async (nullFirst) => {
  let complete;
  const stood = await clearStand({ waitForAnswer: false, onLocal: (peer) => {
    for (let i = 0; i < 127; i++) peer.gather({ candidate: `candidate:${i} typ host` });
    if (nullFirst) peer.gather(null); peer.gather({ candidate: "" }); if (!nullFirst) peer.gather(null);
  }, respond: (params) => new Promise((resolve) => { complete = () => clearAnswer(params).then(resolve); }) });
  expect(stood.peer().closed).toBe(false);
  await vi.waitFor(() => expect(complete).toBeTypeOf("function")); await complete();
  await vi.waitFor(() => expect(stood.peer().remoteDescriptions).toHaveLength(1));
  const link = await finishClear(stood); onTestFinished(() => link.close()); await link.whenInitialSignalingComplete();
  const candidates = stood.signalled.filter(([method]) => method === "rtc.ice").map(([, params]) => params.candidate);
  expect(candidates).toHaveLength(128); expect(candidates.at(-1)).toBeNull();
});

describe("the voice channel", () => {
  it("is made on the standing peer the first time it is asked for, once", async () => {
    const { peer, resolved, signalled } = await upgrade();
    expect([...peer.channels.keys()]).toEqual(["app", "term"]);
    const channel = resolved.voiceChannel();
    expect(peer.channels.get("voice")).toBe(channel);
    expect(channel.init).toEqual({ negotiated: true, id: 2, ordered: true });
    expect(resolved.voiceChannel()).toBe(channel);
    expect(signalled.filter(([method]) => method === "rtc.offer")).toHaveLength(1);
    resolved.close();
    expect(channel.readyState).toBe("closed");
    expect(() => resolved.voiceChannel()).toThrow();
  });

  it("leaves the app, terminal and peer as they were when it fails", async () => {
    clearConnectionDiagnosticHistory();
    const { peer, resolved } = await upgrade();
    const closed = vi.fn();
    resolved.app.onClose(closed);
    resolved.onTerminalClose(closed);
    const channel = resolved.voiceChannel();
    channel.open();
    const said = JSON.stringify(connectionDiagnosticHistory());
    channel.emit("message", { data: "not a voice message" });
    channel.emit("error");
    channel.close();
    expect(closed).not.toHaveBeenCalled();
    expect(peer.closed).toBe(false);
    expect(resolved.recovery.snapshot().recovering).toBe(false);
    expect(JSON.stringify(connectionDiagnosticHistory())).toBe(said);
    await resolved.app.send({ still: "carried" });
    expect(peer.channels.get("app").sent).toHaveLength(1);
    resolved.close();
  });
});

describe("renewable TURN logins", () => {
  const sessionId = "6f6eeabb-4037-442c-8289-17e0f8224959";
  const grant = (generation) => ({
    rtc_session_id: sessionId,
    turn_ttl_s: 600,
    iceServers: [{ urls: ["turn:relay.example"], username: `login-${generation}`, credential: "private-password" }],
  });
  const relay = (id) => asReport(pairEntries(id, { localType: "relay", remoteType: "host", nominated: true }));
  const direct = () => asReport(pairEntries("direct", { localType: "host", remoteType: "host", nominated: true }));
  const renewable = async (overrides = {}) => {
    let generation = 0;
    const fetchIceServers = vi.fn(async () => grant(++generation));
    const onFailed = vi.fn();
    const onConnected = vi.fn();
    const confirmCarried = vi.fn(async () => true);
    const link = await landed({
      report: async () => relay("initial"), path: "turn", fetchIceServers, onFailed, onConnected, confirmCarried, ...overrides,
    });
    link.peer.getStats = async () => relay(`round-${link.peer.remoteDescriptions.length}`);
    return { ...link, fetchIceServers, onFailed, onConnected, confirmCarried };
  };
  beforeEach(() => {
    clearConnectionDiagnosticHistory();
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0.5);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("rotates both peers' credentials for an hour on the same app, terminal and voice channels", async () => {
    const { peer, resolved, signalled, onFailed, onConnected, confirmCarried } = await renewable();
    const initial = [resolved.app, resolved.term, resolved.voiceChannel()];
    initial[2].open();
    // createSessionVoice retires the stream at the first recovery signal.
    const recover = vi.fn();
    resolved.recovery.subscribe(recover);
    const restored = vi.fn();
    resolved.onRestored(restored);
    for (let i = 1; i <= 9; i += 1) {
      expect(offers(signalled)).toBe(i);
      expect(peer.config.iceServers).toEqual(grant(i).iceServers);
      const [, params] = signalled.filter(([method]) => method === "rtc.offer").at(-1);
      expect(params).toMatchObject({ rtc_session_id: sessionId, ice_servers: grant(i).iceServers });
      if (i > 1) expect(params.sdp).toContain("restart");
      await resolved.app.send({ payload: "chat" });
      await resolved.term.send({ payload: "terminal" });
      resolved.voiceChannel().send("audio");
      await vi.advanceTimersByTimeAsync(419999);
      expect(offers(signalled)).toBe(i);
      await vi.advanceTimersByTimeAsync(1);
    }
    expect(onFailed).toHaveBeenCalledTimes(9);
    expect(onConnected).toHaveBeenCalledTimes(9);
    expect(confirmCarried).toHaveBeenCalledTimes(9);
    expect(recover).not.toHaveBeenCalled();
    expect(initial[2].readyState).toBe("open");
    expect(restored).not.toHaveBeenCalled();
    expect(FakePeerConnection.instances).toEqual([peer]);
    expect([resolved.app, resolved.term, resolved.voiceChannel()]).toEqual(initial);
    expect(peer.closed).toBe(false);
    expect(JSON.stringify(connectionDiagnosticHistory())).not.toMatch(/6f6eeabb|login-|private-password/);
    resolved.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([0, 1])("spreads renewal around minute seven (jitter %s)", async (random) => {
    Math.random.mockReturnValue(random);
    const { resolved, fetchIceServers } = await renewable();
    await vi.advanceTimersByTimeAsync(390000 + random * 60000 - 1);
    expect(fetchIceServers).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchIceServers).toHaveBeenCalledTimes(2);
    resolved.close();
  });

  it("does no proactive mint or restart for a legacy pair", async () => {
    const { resolved, signalled, fetchIceServers } = await landedOnRelay({ alsoDirect: null, servers: grant(1).iceServers });
    await vi.advanceTimersByTimeAsync(3600000);
    expect(fetchIceServers).toHaveBeenCalledOnce();
    expect(offers(signalled)).toBe(1);
    resolved.close();
  });

  it("requires a new dial to bind a sign-in after an issuer upgrade", async () => {
    const { peer, fetchIceServers, signalled } = await landedOnRelay({ alsoDirect: null, servers: grant(1).iceServers });
    fetchIceServers.mockResolvedValueOnce(grant(2));
    peer.fail();
    await vi.advanceTimersByTimeAsync(16000);
    expect(offers(signalled)).toBe(1);
    expect(peer.closed).toBe(true);
  });

  it.each([
    ["no expiry", { ...grant(1), turn_ttl_s: undefined }],
    ["no session", { ...grant(1), rtc_session_id: undefined }],
    ["legacy expiry", { ...grant(1), turn_ttl_s: 86400 }],
    ["no relay", { ...grant(1), iceServers: SERVERS }],
  ])("rejects a malformed negotiated TURN login (%s) before signaling", async (_, servers) => {
    const { link, signalled } = stand({ servers });
    await vi.advanceTimersByTimeAsync(0);
    expect(signalled).toHaveLength(0);
    await expect(link).rejects.toThrow(/Invalid renewable TURN login/);
  });

  it.each(["direct", "unknown"])("never acts on stale TURN evidence when the selected path is %s", async (path) => {
    const { peer, resolved, fetchIceServers, onFailed } = await renewable();
    peer.getStats = async () => path === "direct" ? direct() : null;
    await vi.advanceTimersByTimeAsync(3600000);
    expect(fetchIceServers).toHaveBeenCalledOnce();
    expect(onFailed).not.toHaveBeenCalled();
    expect(peer.closed).toBe(false);
    if (path === "direct") expect(resolved.transportPath()).toBe("direct");
    resolved.close();
  });

  it.each(["transport", "nominations"])("does not renew on ambiguous stale %s evidence", async (kind) => {
    const { peer, resolved, fetchIceServers } = await renewable();
    peer.getStats = async () => asReport([
      ...relay("old").values(),
      ...(kind === "transport" ? [{ id: "transport", type: "transport", selectedCandidatePairId: "missing" }] : direct().values()),
    ]);
    await vi.advanceTimersByTimeAsync(700000);
    expect(fetchIceServers).toHaveBeenCalledOnce();
    expect(peer.closed).toBe(false);
    resolved.close();
  });

  it("does not let an automatic direct-pair attempt extend a login without a fresh nomination", async () => {
    const { peer, resolved, fetchIceServers } = await renewable();
    peer.getStats = async () => asReport([
      ...relay("old").values(), ...pairEntries("candidate", { localType: "host", remoteType: "host" }),
    ]);
    await vi.advanceTimersByTimeAsync(36000);
    expect(fetchIceServers).toHaveBeenCalledTimes(2);
    expect(peer.closed).toBe(false);
    fetchIceServers.mockRejectedValue({ status: 503 });
    await vi.advanceTimersByTimeAsync(564000);
    expect(peer.closed).toBe(true);
    resolved.close();
  });

  it("still renews after the native selection switches from direct to TURN", async () => {
    const { peer, resolved, fetchIceServers } = await renewable();
    peer.getStats = async () => direct();
    await vi.advanceTimersByTimeAsync(430000);
    expect(fetchIceServers).toHaveBeenCalledOnce();
    peer.getStats = async () => relay(`round-${peer.remoteDescriptions.length}`);
    await vi.advanceTimersByTimeAsync(60000);
    expect(fetchIceServers).toHaveBeenCalledTimes(2);
    expect(peer.closed).toBe(false);
    resolved.close();
  });

  it("retires an expired login only when the browser actually selects TURN", async () => {
    const { peer, fetchIceServers } = await renewable();
    peer.getStats = async () => direct();
    await vi.advanceTimersByTimeAsync(850000);
    expect(peer.closed).toBe(false);
    peer.getStats = async () => relay("old");
    await vi.advanceTimersByTimeAsync(60000);
    expect(fetchIceServers).toHaveBeenCalledOnce();
    expect(peer.closed).toBe(true);
  });

  it("leaves a path that became direct during the mint untouched and releases signaling", async () => {
    const { peer, signalled, resolved, fetchIceServers, onConnected } = await renewable();
    fetchIceServers.mockImplementationOnce(async () => { peer.getStats = async () => direct(); return grant(2); });
    await vi.advanceTimersByTimeAsync(800000);
    expect(offers(signalled)).toBe(1);
    expect(peer.config.iceServers).toEqual(grant(1).iceServers);
    expect(onConnected).toHaveBeenCalledOnce();
    expect(peer.closed).toBe(false);
    expect(resolved.transportPath()).toBe("direct");
    resolved.close();
  });

  it.each([401, 403])("keeps the peer and retries on a proxy %i", async (status) => {
    const { peer, resolved, fetchIceServers } = await renewable();
    fetchIceServers.mockRejectedValueOnce({ status });
    await vi.advanceTimersByTimeAsync(480000);
    expect(peer.closed).toBe(false);
    expect(fetchIceServers).toHaveBeenCalledTimes(3);
    resolved.close();
  });

  it.each([
    ["sign-out", () => Promise.reject({ status: 401, rtcAccessRefused: true })],
    ["membership revoked", () => Promise.reject({ status: 403, rtcAccessRefused: true })],
    ["new sign-in", async () => ({ ...grant(2), rtc_session_id: "72e4716e-fc26-4356-aa2d-7342c843f21e" })],
    ["TURN withheld", async () => ({ iceServers: SERVERS, rtc_session_id: sessionId })],
  ])("ends the relayed peer promptly when access ends (%s)", async (_, refusal) => {
    const { peer, resolved, fetchIceServers, signalled } = await renewable();
    const closed = vi.fn();
    resolved.app.onClose(closed);
    fetchIceServers.mockImplementationOnce(refusal);
    await vi.advanceTimersByTimeAsync(420001);
    expect(offers(signalled)).toBe(1);
    expect(peer.closed).toBe(true);
    expect(closed).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["grace", "warning", "incomplete"])("keeps renewing advisory grants (%s)", async (decision) => {
    const { peer, resolved, fetchIceServers, signalled } = await renewable();
    fetchIceServers.mockResolvedValueOnce({ ...grant(2), turn_notice: { decision, pause_at: "2030-01-01T00:00:00+00:00" } });
    await vi.advanceTimersByTimeAsync(840001);
    expect(offers(signalled)).toBe(3);
    expect(JSON.stringify(signalled)).not.toContain("turn_notice");
    expect(peer.closed).toBe(false);
    resolved.close();
  });

  it.each(["limit", "global", "stopped", "unavailable", "rate"])("keeps a route that went direct during a quota refusal (%s)", async (decision) => {
    const { peer, resolved, fetchIceServers, signalled } = await renewable();
    fetchIceServers.mockImplementationOnce(async () => {
      peer.getStats = async () => direct();
      return { iceServers: SERVERS, rtc_session_id: sessionId, turn_notice: { decision, reset_at: null, retry_at: null } };
    });
    await vi.advanceTimersByTimeAsync(1200000);
    expect(offers(signalled)).toBe(1);
    expect(fetchIceServers).toHaveBeenCalledTimes(2);
    expect(peer.closed).toBe(false);
    resolved.close();
  });

  it("keeps TURN until the issuer retry time and never forwards its notice to the bridge", async () => {
    const { resolved, peer, signalled, fetchIceServers } = await renewable();
    fetchIceServers.mockImplementationOnce(async () => ({
      iceServers: SERVERS, rtc_session_id: sessionId,
      turn_notice: { decision: "retry", retry_at: new Date(Date.now() + 30000).toISOString(), reset_at: null },
    }));
    await vi.advanceTimersByTimeAsync(449999);
    expect(fetchIceServers).toHaveBeenCalledTimes(2);
    expect(offers(signalled)).toBe(1);
    expect(peer.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(offers(signalled)).toBe(2);
    expect(peer.config.iceServers).toEqual(grant(2).iceServers);
    expect(JSON.stringify(signalled)).not.toContain("turn_notice");
    resolved.close();
  });

  it("opens directly on a STUN-only retry response without a recurring mint", async () => {
    const { peer, resolved, signalled, fetchIceServers } = await landed({
      report: async () => direct(), path: "direct",
      servers: { iceServers: SERVERS, rtc_session_id: sessionId,
        turn_notice: { decision: "retry", retry_at: new Date(Date.now() + 30000).toISOString(), reset_at: null } },
    });
    await vi.advanceTimersByTimeAsync(3600000);
    expect(fetchIceServers).toHaveBeenCalledOnce();
    expect(signalled[0][1]).toMatchObject({ ice_servers: SERVERS, rtc_session_id: sessionId });
    expect(JSON.stringify(signalled)).not.toContain("turn_notice");
    expect(peer.closed).toBe(false);
    resolved.close();
  });

  it("retries a transient outage while the existing login is valid", async () => {
    const { peer, resolved, fetchIceServers, onConnected } = await renewable();
    fetchIceServers.mockRejectedValueOnce({ status: 502 });
    await vi.advanceTimersByTimeAsync(420001);
    expect(peer.closed).toBe(false);
    expect(onConnected).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(60000);
    expect(fetchIceServers).toHaveBeenCalledTimes(3);
    expect(peer.config.iceServers).toEqual(grant(2).iceServers);
    expect(peer.closed).toBe(false);
    resolved.close();
  });

  it.each(["issuer", "relay", "issuer rollback"])("never extends the old login during %s outage", async (outage) => {
    const { peer, signalled, fetchIceServers, onFailed } = await renewable();
    if (outage === "issuer") fetchIceServers.mockRejectedValue({ status: 503 });
    if (outage === "relay") onFailed.mockRejectedValue(new Error("offline"));
    if (outage === "issuer rollback") fetchIceServers.mockResolvedValue(grant(2).iceServers);
    await vi.advanceTimersByTimeAsync(599999);
    expect(peer.closed).toBe(false);
    expect(offers(signalled)).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(peer.closed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps a direct route when the issuer times out after the path has changed", async () => {
    const { peer, resolved, fetchIceServers } = await renewable();
    fetchIceServers.mockImplementationOnce(() => new Promise(() => {}));
    await vi.advanceTimersByTimeAsync(420000);
    peer.getStats = async () => direct();
    await vi.advanceTimersByTimeAsync(4000000);
    expect(fetchIceServers).toHaveBeenCalledTimes(2);
    expect(peer.closed).toBe(false);
    expect(resolved.transportPath()).toBe("direct");
    resolved.close();
  });

  it("rechecks a delayed timer on wake without opening a second negotiation", async () => {
    const target = new EventTarget();
    vi.stubGlobal("document", target);
    try {
      const { peer, resolved, signalled, fetchIceServers } = await renewable();
      vi.setSystemTime(Date.now() + 500000);
      target.dispatchEvent(new Event("resume"));
      target.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(0);
      expect(offers(signalled)).toBe(2);
      expect(fetchIceServers).toHaveBeenCalledTimes(2);
      expect(peer.closed).toBe(false);
      resolved.close();
      vi.setSystemTime(Date.now() + 800000);
      target.dispatchEvent(new Event("resume"));
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.unstubAllGlobals(); }
  });

  it("requires the relayed candidate to change when only the opposite end moves", async () => {
    const { peer } = await renewable();
    peer.getStats = async () => {
      const [pair, local, remote] = pairEntries("pair-" + peer.remoteDescriptions.length,
        { localType: "relay", remoteType: "host", nominated: true });
      local.id = pair.localCandidateId = "stale-relay";
      return asReport([pair, local, remote]);
    };
    await vi.advanceTimersByTimeAsync(436000);
    expect(peer.closed).toBe(true);
  });

  it("does not accept connected on the old TURN pair as a renewal", async () => {
    const { peer, signalled } = await renewable();
    peer.getStats = async () => relay("original");
    await vi.advanceTimersByTimeAsync(436000);
    expect(offers(signalled)).toBe(2);
    expect(peer.closed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("waits for nomination and confirms the carrier without letting a pending restart freeze writes", async () => {
    const { peer, resolved, confirmCarried, onConnected } = await renewable();
    peer.getStats = async () => relay("original");
    await vi.advanceTimersByTimeAsync(421000);
    expect(confirmCarried).not.toHaveBeenCalled();
    await resolved.app.send({ payload: "during" });
    expect(peer.channels.get("app").sent.map((text) => JSON.parse(text))).toEqual([{ payload: "during" }]);
    expect(resolved.restoring()).toBe(false);
    peer.getStats = async () => relay("fresh");
    await vi.advanceTimersByTimeAsync(1000);
    expect(confirmCarried).toHaveBeenCalledOnce();
    expect(onConnected).toHaveBeenCalledOnce();
    expect(peer.closed).toBe(false);
    resolved.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("resets the renewal deadline after a network recovery and ignores the old timer", async () => {
    const { peer, resolved, signalled } = await renewable();
    await vi.advanceTimersByTimeAsync(390000);
    peer.fail();
    await vi.advanceTimersByTimeAsync(42000);
    expect(offers(signalled)).toBe(2);
    await vi.advanceTimersByTimeAsync(378000);
    expect(offers(signalled)).toBe(3);
    expect(peer.closed).toBe(false);
    resolved.close();
  });

  it("lets the connection close while reauthorization is in flight without signaling a late grant", async () => {
    const { resolved, fetchIceServers, signalled } = await renewable();
    let finish;
    fetchIceServers.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    await vi.advanceTimersByTimeAsync(420000);
    expect(finish).toBeTypeOf("function");
    resolved.close();
    finish(grant(2));
    await vi.advanceTimersByTimeAsync(200000);
    expect(offers(signalled)).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
