// One E2EE session with one device: minted over a rendezvous, carried by the
// peer connection and by nothing else (spec rules 1 and 2).

import { transportEpoch } from "./transportEpoch.js";
import { beforeEach, describe, it, expect, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { CARRY_CONFIRM_MS, DEFAULT_RPC_TIMEOUT_MS, openSession, replyOrNothing } from "../src/core/session.js";
import { ANSWER_TIMEOUT_MS } from "../src/core/sessionRpc.js";
import { PING_TIMEOUT_MS } from "../src/core/pathLiveness.js";
import { PATH_PROBE_EVENT } from "../src/core/pathProbe.js";
import { clearConnectionDiagnosticHistory, connectionDiagnosticHistory } from "../src/core/connectionDiagnostics.js";
import { ApiError, selectAdapter } from "../src/core/bridgeApi/index.js";
import { wipeCache } from "../src/core/localCache.js";

globalThis.indexedDB = new IDBFactory();
globalThis.IDBKeyRange = IDBKeyRange;
beforeEach(wipeCache);

// ---- fakes -------------------------------------------------------------------

// A transparent "transport": envelopes are plain objects, no real crypto.
const fakeTransport = {
  ready: async () => {},
  createSessionInit: async ({ sessionId, deviceId }) => ({
    sessionKeyB64: `key-${deviceId}`,
    sessionInit: { session_id: sessionId, device_id: deviceId },
  }),
  openSessionAccept: async ({ envelope }) => ({ sessionId: envelope.session_id }),
  encryptFrame: async ({ outerFields, frameFields }) => ({ outerFields, frameFields }),
  decryptEnvelope: async ({ envelope }) => ({ payload: envelope.frameFields.payload }),
};

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** A carrier a test drives: what it was handed, and what it hands back. Its
 *  listener slots are subscriptions, as the real carrier's are. */
function fakeCarrier({ sendFails = null } = {}) {
  const envelopeListeners = new Set();
  const closeListeners = new Set();
  const subscribe = (listeners) => (fn) => {
    listeners.add(fn);
    return () => listeners.delete(fn);
  };
  const carrier = {
    sent: [],
    closed: false,
    // What a real carrier tells a liveness reader about the path under it
    // (core/carrier.js): when a frame last arrived on any channel of this peer,
    // and whether the browser's own ICE still holds it open.
    frames: { at: 0, partAt: 0, connected: false },
    peerFrameAt: () => carrier.frames.at,
    peerPartAt: () => carrier.frames.partAt,
    peerIsConnected: () => carrier.frames.connected === true,
    send: async (envelope) => {
      if (sendFails) throw new Error(sendFails);
      carrier.sent.push(envelope);
    },
    onEnvelope: subscribe(envelopeListeners),
    onClose: subscribe(closeListeners),
    close: () => {
      carrier.closed = true;
      closeListeners.forEach((fn) => fn());
    },
    reply: (payload) => envelopeListeners.forEach((fn) => fn({ frameFields: { payload } })),
  };
  return carrier;
}

const replyTo = (carrier, index = -1) => carrier.sent.at(index).frameFields.payload;
const answer = (carrier, result) => carrier.reply({ id: replyTo(carrier).id, ok: true, result });

/** The device's rendezvous, as this module holds it: it mints sessions and
 *  hands out a signaling wire per session. Whether it is a relay socket or a
 *  direct listener is not this file's subject (test/rendezvous.test.js). */
function fakeRendezvous({ deviceId = "dev-a", mintFails = null } = {}) {
  const rendezvous = {
    minted: [],
    wires: [],
    open: vi.fn(async () => {}),
    mint: vi.fn(async (args = {}) => {
      rendezvous.minted.push(args);
      if (mintFails) throw new Error(mintFails);
      return {
        sessionId: args.sessionId || "sess-1",
        sessionKeyB64: args.sessionKeyB64 || `key-${deviceId}`,
        deviceId,
      };
    }),
    signalCarrier: vi.fn((sessionId) => {
      const wire = fakeCarrier();
      wire.sessionId = sessionId;
      rendezvous.wires.push(wire);
      return wire;
    }),
    isOpen: () => true,
    onClosed: () => () => {},
    close: vi.fn(),
  };
  return rendezvous;
}

/** A session, its rendezvous, and what it reported. */
async function opened(overrides = {}) {
  const events = { lost: 0, pushes: [] };
  const rendezvous = overrides.rendezvous || fakeRendezvous();
  const session = await openSession({
    rendezvous,
    bridgeEpoch: transportEpoch(),
    transport: fakeTransport,
    deviceId: "dev-a",
    onLost: () => events.lost++,
    onPush: (payload) => events.pushes.push(payload),
    ...overrides,
  });
  if (overrides.greet !== false) session.installAdapter(selectAdapter({ api_version: "3.24.0" }));
  return { session, rendezvous, events, signaling: () => rendezvous.wires.at(-1) };
}

/** A session that is live: the two channels opened and the app one is carrying. */
async function carrying(overrides = {}) {
  const stood = await opened(overrides);
  const peer = fakeCarrier();
  await stood.session.peer(peer);
  return { ...stood, peer };
}

// ---- minting -----------------------------------------------------------------

describe("openSession", () => {
  it("carries sealed renewal support through the session and refuses a downgrade on reattachment", async () => {
    const rendezvous = fakeRendezvous();
    rendezvous.mint.mockResolvedValueOnce({ sessionId: "session", sessionKeyB64: "key", turnRenewal: true });
    const { session } = await opened({ rendezvous });
    expect(session.turnRenewal).toBe(true);
    await expect(session.reattachSignaling()).rejects.toThrow(/renewal/);
    expect(rendezvous.wires).toHaveLength(1);
    session.close();
  });

  it("uses the newest whole or partial peer frame as wake evidence", async () => {
    const { session, peer } = await carrying();
    peer.frames.at = Date.now();
    peer.frames.partAt = peer.frames.at + 100;
    expect(session.lastPeerAt()).toBe(peer.frames.partAt);
    session.close();
  });

  it("holds application calls for the authoritative adapter while hello and signaling can run", async () => {
    const { session, peer, signaling } = await carrying({ greet: false });
    const mutation = session.call("tasks.comment", { task_id: "task", body: "preserved" });
    await tick();
    expect(peer.sent).toHaveLength(0);
    const hello = session.call("session.hello", {});
    const rtc = session.call("rtc.offer", {});
    await tick();
    expect(replyTo(peer).method).toBe("session.hello");
    expect(replyTo(signaling()).method).toBe("rtc.offer");
    answer(peer, { api_version: "3.24.0" });
    answer(signaling(), {});
    await hello;
    await rtc;
    const submit = vi.fn(async () => ({ accepted: true }));
    session.installAdapter(selectAdapter({ api_version: "3.24.0", capabilities: ["bridge.epoch"], ack_confirm_methods: ["tasks.comment"] }), { writeOperations: { submit } });
    await expect(mutation).resolves.toMatchObject({ accepted: true, phase: "ack" });
    expect(submit).toHaveBeenCalledTimes(1);
    expect(peer.sent.map((entry) => entry.frameFields.payload.method)).toEqual(["session.hello"]);
    session.close();
  });

  it.each(["close", "fail"])("settles unsent calls waiting for a greeting when the session must %s", async (action) => {
    const { session, peer } = await carrying({ greet: false });
    const queued = session.call("tasks.comment", {});
    session[action](new Error("opening ended"));
    await expect(queued).rejects.toMatchObject({ code: "scope_ended", uncertain: false });
    expect(peer.sent).toHaveLength(0);
  });

  it("marks declarative controls waiting for greeting eligible for fresh reconciliation", async () => {
    const { session } = await carrying({ greet: false });
    const queued = session.call("term.attach", {});
    session.close();
    await expect(queued).rejects.toMatchObject({ code: "scope_ended", uncertain: false, retryable: true });
  });

  it("refuses greeting-waiting application calls when the selected bridge is unsupported", async () => {
    const { session, peer } = await carrying({ greet: false });
    const queued = session.call("tasks.comment", {});
    session.installAdapter({ unsupported: "bridge" });
    await expect(queued).rejects.toMatchObject({ code: "unsupported_version" });
    expect(peer.sent).toHaveLength(0);
    session.close();
  });

  it("cancels a call waiting for greeting without dispatching it when the adapter arrives", async () => {
    const { session, peer } = await carrying({ greet: false });
    const abort = new AbortController();
    const rejected = vi.fn();
    const queued = session.call("tasks.comment", {}, { signal: abort.signal });
    queued.catch(rejected);
    abort.abort();
    try {
      await tick();
      expect(rejected).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: "AbortError" }));
      session.installAdapter(selectAdapter({ api_version: "3.24.0" }));
      await tick();
      expect(peer.sent).toHaveLength(0);
    } finally {
      session.close();
    }
  });

  it("mints one session over the rendezvous and takes its signaling wire", async () => {
    const { session, rendezvous } = await opened();

    expect(rendezvous.mint).toHaveBeenCalledTimes(1);
    expect(rendezvous.signalCarrier).toHaveBeenCalledWith("sess-1");
    expect(session.deviceId).toBe("dev-a");
  });

  it("fails to open when the device does not answer the rendezvous", async () => {
    await expect(
      opened({ rendezvous: fakeRendezvous({ mintFails: "device did not answer" }) }),
    ).rejects.toThrow("device did not answer");
  });
});

// ---- which wire a call rides -------------------------------------------------

describe("a session that is being upgraded", () => {
  it("keeps SQL credit waits off path probes and exposes reset before new pulls", async () => {
    vi.useFakeTimers();
    const { session, peer } = await carrying();
    const ask = (method, options = {}) => {
      const call = session.call(method, {}, options);
      call.catch(() => {});
      return call;
    };
    try {
      session.installAdapter(selectAdapter({ api_version: "3.24.0" }));
      const old = Array.from({ length: 8 }, () => ask("tasks.list", { timeoutMs: 0 }));
      const queued = ask("tasks.get", { timeoutMs: 10 });
      await vi.advanceTimersByTimeAsync(100);
      expect(peer.sent).toHaveLength(8);
      expect(peer.sent.some((frame) => frame.frameFields.payload.method === "ping")).toBe(false);

      session.resetSqlReads();
      for (const call of [...old, queued]) await expect(call).rejects.toMatchObject({ uncertain: true, retryable: true });
      const next = ask("tasks.get");
      await vi.advanceTimersByTimeAsync(0);
      answer(peer, { task: { id: "fresh" } });
      await expect(next).resolves.toEqual({ task: { id: "fresh" } });
      expect(session.sessionId).toBe("sess-1");
    } finally {
      session.close();
      vi.useRealTimers();
    }
  });

  it("does not probe a live carrier after background SQL admission expires", async () => {
    vi.useFakeTimers();
    const { session, peer, events } = await carrying();
    session.installAdapter(selectAdapter({ api_version: "3.24.0" }));
    const holders = Array.from({ length: 8 }, () => session.call("tasks.list", {}, { timeoutMs: 0 }).catch(() => {}));
    const queued = session.call("tasks.get", {}, { priority: "background" }).catch((error) => error);
    try {
      await vi.advanceTimersByTimeAsync(12000);
      expect(await queued).toMatchObject({ deadline: "admission", uncertain: false, retryable: true });
      await vi.advanceTimersByTimeAsync(3000);
      expect(peer.sent).toHaveLength(8);
      expect(events.lost).toBe(0);
    } finally {
      session.close();
      await Promise.all(holders);
      vi.useRealTimers();
    }
  });

  it("passes cancellation through the public session without freeing sent SQL credit", async () => {
    const { session, peer } = await carrying();
    const abort = new AbortController();
    const cancelled = session.call("tasks.get", {}, { signal: abort.signal });
    cancelled.catch(() => {});
    await tick();
    abort.abort();
    try {
      await expect(cancelled).rejects.toMatchObject({ cause: { name: "AbortError" } });
      const held = Array.from({ length: 8 }, () => session.call("tasks.list", {}, { timeoutMs: 0 }));
      held.forEach((call) => call.catch(() => {}));
      await tick();
      expect(peer.sent).toHaveLength(8);
      peer.reply({ id: replyTo(peer, 0).id, ok: true, result: {} });
      await tick();
      expect(peer.sent).toHaveLength(9);
    } finally {
      session.close();
    }
  });

  it("holds the user's calls for the channel rather than putting them on the relay", async () => {
    const { session, signaling } = await opened();

    const pending = session.call("board.list", {});
    await tick();
    expect(signaling().sent).toHaveLength(0); // rule 1: the relay is not a data plane

    const peer = fakeCarrier();
    await session.peer(peer);
    await tick();
    expect(peer.sent).toHaveLength(1);
    answer(peer, { tasks: [] });
    await expect(pending).resolves.toEqual({ tasks: [] });
  });

  it("puts rtc.* on the rendezvous, never on the channel it is negotiating", async () => {
    const { session, signaling, peer } = await carrying();

    const offered = session.call("rtc.offer", { sdp: "v=0" });
    await tick();
    expect(peer.sent).toHaveLength(0);
    expect(replyTo(signaling()).method).toBe("rtc.offer");
    answer(signaling(), { sdp: "v=0 a" });
    await expect(offered).resolves.toEqual({ sdp: "v=0 a" });
  });

  it("sends the user's calls over the channel once it carries, and answers from it", async () => {
    const { session, peer, signaling } = await carrying();

    const reply = session.call("board.list", {});
    await tick();
    expect(peer.sent).toHaveLength(1);
    expect(signaling().sent).toHaveLength(0);
    answer(peer, { tasks: [] });
    await expect(reply).resolves.toEqual({ tasks: [] });
  });

  it("lets the pause policy distinguish a provisional greeting from a user call", async () => {
    const { session, peer } = await carrying({ isPaused: method => method !== "session.hello" });
    const result = session.call("session.hello").catch(error => error);
    await tick();
    expect(peer.sent).toHaveLength(1);
    answer(peer, { api_version: "3.24.0" });
    await expect(result).resolves.toMatchObject({ api_version: "3.24.0" });
    await expect(session.call("board.list")).rejects.toThrow(/offline/);
  });

  it("signals even while the app is paused — the pause holds user actions, not the upgrade", async () => {
    let paused = false;
    const { session, signaling } = await carrying({ isPaused: () => paused });
    paused = true;

    session.call("rtc.offer", { sdp: "v=0" }).catch(() => {});
    await tick();
    expect(replyTo(signaling()).method).toBe("rtc.offer");
    await expect(session.call("board.list", {})).rejects.toThrow(/offline/);
  });

  it("refuses what was waiting for a wire when the caller says the device is blocked", async () => {
    const { session } = await opened();
    const pending = session.call("board.list", {});
    await tick();
    session.fail(new Error("this device is blocked: timeout"));

    await expect(pending).rejects.toThrow("this device is blocked: timeout");
  });
});

// ---- the rendezvous comes and goes under a live session ----------------------

describe("a session whose rendezvous has closed", () => {
  it("is not lost: the rendezvous is not a carrier", async () => {
    const { session, events, signaling } = await carrying();

    signaling().close();
    await tick();

    expect(events.lost).toBe(0);
    const reply = session.call("board.list", {});
    await tick();
    reply.catch(() => {});
    expect(reply).toBeInstanceOf(Promise);
  });

  it("answers an ICE restart asked for while it was closed, once it is reopened", async () => {
    const { session, rendezvous, signaling } = await carrying();
    const first = signaling();
    first.close(); // closed once the channels opened (rule 4)

    const restart = session.call("rtc.offer", { sdp: "v=0 restart" });
    await tick();
    expect(first.sent).toHaveLength(0);

    await session.reattachSignaling();
    await tick();

    // The same session, re-presented: a carrier re-attach, not a second session.
    expect(rendezvous.mint).toHaveBeenLastCalledWith({ sessionId: "sess-1", sessionKeyB64: "key-dev-a" });
    const wire = signaling();
    expect(replyTo(wire).method).toBe("rtc.offer");
    answer(wire, { sdp: "v=0 answer" });
    await expect(restart).resolves.toEqual({ sdp: "v=0 answer" });
  });
});

// ---- what ends a session -----------------------------------------------------

describe("the end of a session", () => {
  it("is the channel going, once and for all", async () => {
    const { session, events, peer } = await carrying();
    const pending = session.call("board.list", {});
    await tick();
    expect(peer.sent).toHaveLength(1);

    await session.peer(null);

    await expect(pending).rejects.toThrow(/offline/);
    expect(events.lost).toBe(1);
    await expect(session.call("board.list", {})).rejects.toMatchObject({ code: "scope_ended", uncertain: false });
  });

  it("is reported once, whatever else drops after it", async () => {
    const { session, events, signaling } = await carrying();
    session.peer(null);
    signaling().close();
    session.peer(null);
    expect(events.lost).toBe(1);
  });

  it("says nothing about carriers dropping after a deliberate close", async () => {
    const { session, events, peer, signaling } = await carrying();
    session.close();
    peer.close();
    signaling().close();
    expect(events.lost).toBe(0);
  });

  it("lets its lease on the rendezvous go when it closes", async () => {
    const { session, signaling } = await carrying();
    session.close();
    expect(signaling().closed).toBe(true);
  });

  it("re-establishes on every carrier it takes", async () => {
    const { session } = await opened();
    const carrierChanges = [];
    session.onCarrier(() => carrierChanges.push("changed"));

    await session.peer(fakeCarrier());
    expect(carrierChanges).toHaveLength(1);
    await session.peer(fakeCarrier()); // an ICE restart on fresh channels
    expect(carrierChanges).toHaveLength(2);
  });
});

// ---- the rpc through the session --------------------------------------------

describe("what a session's calls carry", () => {
  it("rejects RPC errors from the device", async () => {
    const { session, peer } = await carrying();
    const reply = session.call("run.get", { run_id: "x" });
    await tick();
    peer.reply({ id: replyTo(peer).id, ok: false, error: "no such run" });
    await expect(reply).rejects.toThrow("no such run");
  });

  it("keeps a coded refusal's wire fields on the rejection", async () => {
    const { session, peer } = await carrying();
    const reply = session.call("run.get", { run_id: "x" });
    await tick();
    peer.reply({
      id: replyTo(peer).id,
      ok: false,
      error: "no such run",
      error_code: "not_found",
      details: { run_id: "x" },
    });
    await expect(reply).rejects.toMatchObject({ code: "not_found", details: { run_id: "x" } });
  });

  it("takes an options object as the third argument and stamps a background priority", async () => {
    const { session, peer } = await carrying();
    session.call("git.status", { run_id: "x" }, { priority: "background" }).catch(() => {});
    session.call("board.list", {}, 5000).catch(() => {});
    session.call("run.get", {}, { timeoutMs: 5000 }).catch(() => {});
    await tick();
    const payloads = peer.sent.slice(-3).map((envelope) => envelope.frameFields.payload);
    expect(payloads[0].priority).toBe("background");
    expect(payloads[1]).not.toHaveProperty("priority");
    expect(payloads[2]).not.toHaveProperty("priority");
  });

  it("routes calls and their refusals through the installed adapter", async () => {
    const { session, peer } = await carrying({ greet: false });
    expect(session.adapter()).toBe(null);

    const installed = session.installAdapter(selectAdapter({ api_version: "3.24.0", capabilities: ["errors.codes"] }));
    expect(session.adapter()).toBe(installed);
    expect(installed.capabilities.errors.codes).toBe(true);

    const reply = session.call("run.get", { run_id: "x" });
    await tick();
    expect(replyTo(peer).method).toBe("run.get");
    peer.reply({ id: replyTo(peer).id, ok: false, error: "no such run", error_code: "not_found" });
    const error = await reply.catch((thrown) => thrown);
    expect(error).toBeInstanceOf(ApiError);
    expect(error.code).toBe("not_found");

    // A bridge nobody speaks to leaves the session with no adapter at all.
    expect(session.installAdapter({ unsupported: "app", version: "3.24.0" })).toBe(null);
    expect(session.adapter()).toBe(null);
  });

  it.each(["thread.attach", "thread.post", "agent.start", "agent.interrupt"])("preserves captured generation fields on %s before and after greeting", async (method) => {
    const { session, peer } = await carrying();
    const params = { entity_id: "entity", agent_id: "agent", thread_id: "captured-generation" };
    for (const greeting of [null, { api_version: "3.24.0", capabilities: ["conversation.reset"] }]) {
      if (greeting) session.installAdapter(selectAdapter(greeting));
      const count = peer.sent.length;
      const request = session.call(method, params);
      await vi.waitFor(() => expect(peer.sent).toHaveLength(count + 1));
      expect(replyTo(peer).params).toEqual(params);
      answer(peer, {});
      await request;
    }
    session.close();
  });

  it("provides the raw call and persistent write service to adapter installation", async () => {
    const { session } = await carrying();
    const writeOperations = { submit: vi.fn() };
    const create = vi.fn(() => ({ call: vi.fn() }));
    session.installAdapter({ create }, { writeOperations });
    expect(create).toHaveBeenCalledExactlyOnceWith(session.rawCall, { writeOperations });
    session.close();
  });

  it("hands the bridge's unsolicited pushes to onPush, and its replies to nobody else", async () => {
    const { session, peer, events } = await carrying();
    const reply = session.call("ping", {});
    await tick();
    answer(peer, { pong: true });
    await expect(reply).resolves.toEqual({ pong: true });

    peer.reply({ type: "entity.changed", id: "run-7" });
    await tick();
    expect(events.pushes).toEqual([{ type: "entity.changed", id: "run-7" }]);
  });

  it("hands one frame up once, however many wires it has ridden", async () => {
    const { session, peer, events } = await carrying();
    const second = fakeCarrier();
    await session.peer(second);

    second.reply({ type: "board.changed" });
    await tick();
    expect(events.pushes).toEqual([{ type: "board.changed" }]);
  });

  it("fails a call whose envelope never crossed the wire, rather than waiting out its timeout", async () => {
    const { session } = await opened();
    await session.peer(fakeCarrier({ sendFails: "the channel closed" }));

    await expect(session.call("board.list", {}, 60000)).rejects.toThrow(/the channel closed/);
  });

  it("gives workspace detail no default deadline while other calls retain one", async () => {
    vi.useFakeTimers();
    try {
      const { session, peer } = await carrying();
      const workspace = session.call("workspace.get", { workspace_id: "ws-1" });
      const ordinary = session.call("project.list", {});
      workspace.catch(() => {});
      ordinary.catch(() => {});
      await vi.advanceTimersByTimeAsync(DEFAULT_RPC_TIMEOUT_MS + 1);
      await expect(ordinary).rejects.toThrow("project.list timed out");

      const request = peer.sent
        .map((envelope) => envelope.frameFields.payload)
        .find((payload) => payload.method === "workspace.get");
      peer.reply({ id: request.id, ok: true, result: { id: "ws-1" } });
      await expect(workspace).resolves.toEqual({ id: "ws-1" });
      session.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("times out RPCs that never get a reply", async () => {
    vi.useFakeTimers();
    try {
      const { session } = await carrying();
      const reply = session.call("slow.method", {}, 1000);
      reply.catch(() => {});
      await vi.advanceTimersByTimeAsync(1500);
      await expect(reply).rejects.toThrow("timed out");
      // A reply that never came is not a refusal: the daemon answers a mutation
      // when its own state change is durable, and the work behind it can outlast
      // the timer. The rejection carries which of the two this is, and
      // `replyOrNothing` is the one place that reads it.
      await expect(replyOrNothing(reply)).resolves.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("says the timer is the browser's own, at twelve seconds", () => {
    expect(DEFAULT_RPC_TIMEOUT_MS).toBe(12000);
  });
});

// ---- carrying on without a reply ---------------------------------------------
// The one rule every mutation that outlives the timer follows, in the module
// that owns the timer: a reply the browser stopped waiting for is not a refusal.

describe("a reply the browser stopped waiting for", () => {
  const timedOut = (uncertain = true) =>
    Object.assign(new Error("worktree.create timed out"), { timedOut: true, ...(uncertain ? { uncertain: true } : {}) });

  it("answers nothing, so the caller carries on with what the board already has", async () => {
    await expect(replyOrNothing(Promise.reject(timedOut()))).resolves.toBeNull();
  });

  it("raises a timeout that happened before carrier handoff as a definite failure", async () => {
    await expect(replyOrNothing(Promise.reject(timedOut(false)))).rejects.toMatchObject({ timedOut: true });
  });

  it("still raises a refusal, which is the daemon saying no", async () => {
    await expect(replyOrNothing(Promise.reject(new Error("branch exists")))).rejects.toThrow("branch exists");
  });

  it("hands a reply that did arrive straight through", async () => {
    await expect(replyOrNothing(Promise.resolve({ branch: "build/x" }))).resolves.toEqual({ branch: "build/x" });
  });
});

// ---- a path that died with ICE still calling it connected (#30) ---------------

describe("a session whose path has silently died", () => {
  /** A live session with the clock in the test's hands from the moment it is
   *  live, so a 12-second deadline and a 3-second probe cost no wall time. */
  const onFakeTime = async (body) => {
    const stood = await carrying();
    vi.useFakeTimers();
    try {
      return await body(stood);
    } finally {
      vi.useRealTimers();
    }
  };

  /** A call that waits out its whole path deadline with nothing coming back —
   *  the shape of the maintainer's post: it reached the bridge, and the
   *  receipt did not reach them. */
  const deadlineOn = async (session, method = "thread.post") => {
    const failed = session.call(method, {}, DEFAULT_RPC_TIMEOUT_MS).catch((error) => error);
    await vi.advanceTimersByTimeAsync(DEFAULT_RPC_TIMEOUT_MS);
    return failed;
  };

  it("pings the wire when a call hits its path deadline", async () => {
    await onFakeTime(async ({ session, peer, events }) => {
      const error = await deadlineOn(session);

      expect(error.timedOut).toBe(true);
      expect(error.deadline).toBe("path");
      await vi.advanceTimersByTimeAsync(0);
      expect(replyTo(peer).method).toBe("ping");
      expect(events.lost).toBe(0); // nothing is judged until the ping has had its say
    });
  });

  it("keeps the session when the pong comes back", async () => {
    await onFakeTime(async ({ session, peer, events }) => {
      await deadlineOn(session);
      await vi.advanceTimersByTimeAsync(0);
      answer(peer, {});
      await vi.advanceTimersByTimeAsync(PING_TIMEOUT_MS);

      expect(events.lost).toBe(0);
      expect(peer.closed).toBe(false);
    });
  });

  it("ends the session when the ping goes unanswered, though ICE still says connected", async () => {
    await onFakeTime(async ({ session, peer, events }) => {
      peer.frames.connected = true; // the ring is showing connected, as the maintainer's was
      await deadlineOn(session);
      await vi.advanceTimersByTimeAsync(PING_TIMEOUT_MS + 1);

      // The down edge the recovery supervisor mints the next session from — not
      // a wait for SCTP to give up 105 seconds later.
      expect(events.lost).toBe(1);
      // And it is reported once, however many calls were waiting on that wire.
      await deadlineOn(session, "board.list");
      await vi.advanceTimersByTimeAsync(PING_TIMEOUT_MS + 1);
      expect(events.lost).toBe(1);
      const pings = peer.sent.filter((sent) => sent.frameFields.payload.method === "ping");
      expect(pings).toHaveLength(1); // a path judged dead is not asked about again
    });
  });

  it("keeps a session whose channel carried something while the ping was out", async () => {
    await onFakeTime(async ({ session, peer, events }) => {
      await deadlineOn(session);
      await vi.advanceTimersByTimeAsync(0);
      // A frame for another session on the same peer: proof the path carries,
      // and the pong is merely behind a backlog.
      peer.frames.at = Date.now();
      await vi.advanceTimersByTimeAsync(PING_TIMEOUT_MS + 1);

      expect(events.lost).toBe(0);
    });
  });

  it("does not ping a path that carried a frame moments ago — busy is not dead", async () => {
    await onFakeTime(async ({ session, peer, events }) => {
      const failed = session.call("thread.post", {}, DEFAULT_RPC_TIMEOUT_MS).catch((error) => error);
      await vi.advanceTimersByTimeAsync(DEFAULT_RPC_TIMEOUT_MS - 1);
      peer.frames.at = Date.now();
      await vi.advanceTimersByTimeAsync(1);
      await failed;
      await vi.advanceTimersByTimeAsync(PING_TIMEOUT_MS + 1);

      expect(peer.sent.map((sent) => sent.frameFields.payload.method)).toEqual(["thread.post"]);
      expect(events.lost).toBe(0);
    });
  });

  it("does not judge the peer on a signaling deadline — rtc.* rides the rendezvous", async () => {
    await onFakeTime(async ({ session, peer, signaling, events }) => {
      await deadlineOn(session, "rtc.offer");
      await vi.advanceTimersByTimeAsync(PING_TIMEOUT_MS + 1);

      expect(signaling().sent.map((sent) => sent.frameFields.payload.method)).toEqual(["rtc.offer"]);
      expect(peer.sent).toHaveLength(0);
      expect(events.lost).toBe(0);
    });
  });

  it("does not judge the peer when the bridge has the request and is taking its time", async () => {
    await onFakeTime(async ({ session, peer, events }) => {
      const pending = session.call("thread.post", {}, DEFAULT_RPC_TIMEOUT_MS).catch((error) => error);
      await vi.advanceTimersByTimeAsync(0);
      // The bridge's admission receipt: it has the request. That takes the call
      // off the path's deadline and onto the answer's, and the wire is not in
      // doubt any more.
      peer.reply({ id: replyTo(peer).id, accepted: true });
      await vi.advanceTimersByTimeAsync(ANSWER_TIMEOUT_MS + 1);

      expect((await pending).deadline).toBe("answer");
      expect(peer.sent.map((sent) => sent.frameFields.payload.method)).toEqual(["thread.post"]);
      expect(events.lost).toBe(0);
    });
  });
});

// ---- an ICE restart that reached a different bridge (#123) ------------------

// After the bridge restarts, an ICE restart re-attaches this session to the NEW
// bridge process: it mints the id afresh, ICE and DTLS connect, and the
// browser's channels still read `open` from the dead process's association.
// Nothing crosses them. Only an answer on the channel says the restart landed.
describe("confirming a restarted path carries this session", () => {
  const onFakeTime = async (body) => {
    const stood = await carrying();
    vi.useFakeTimers();
    try {
      return await body(stood);
    } finally {
      vi.useRealTimers();
    }
  };

  it("is carried when the ping on the channel is answered", async () => {
    await onFakeTime(async ({ session, peer }) => {
      const confirmed = session.confirmCarried();
      await vi.advanceTimersByTimeAsync(0);
      expect(replyTo(peer).method).toBe("ping");
      answer(peer, {});
      expect(await confirmed).toBe(true);
    });
  });

  it("is carried when a frame arrives while the ping is behind a backlog", async () => {
    await onFakeTime(async ({ session, peer }) => {
      const confirmed = session.confirmCarried();
      await vi.advanceTimersByTimeAsync(1);
      peer.frames.at = Date.now();
      await vi.advanceTimersByTimeAsync(CARRY_CONFIRM_MS);
      expect(await confirmed).toBe(true);
    });
  });

  // A path that reaches the same bridge resumes whatever was in flight, and an
  // answer too large to finish inside the window holds the pong behind it on
  // the ordered channel. Its parts arriving is proof enough.
  it("is carried while the pong is behind a large envelope still arriving", async () => {
    await onFakeTime(async ({ session, peer }) => {
      const confirmed = session.confirmCarried();
      await vi.advanceTimersByTimeAsync(1);
      peer.frames.partAt = Date.now();
      await vi.advanceTimersByTimeAsync(CARRY_CONFIRM_MS);
      expect(await confirmed).toBe(true);
    });
  });

  // A path that has just come back can lose the first question into an
  // association still being made; the answer to a later one is as good.
  it("asks again when a ping goes unanswered, and is carried by a later answer", async () => {
    await onFakeTime(async ({ session, peer }) => {
      const confirmed = session.confirmCarried();
      await vi.advanceTimersByTimeAsync(PING_TIMEOUT_MS + 1);
      const pings = peer.sent.filter((sent) => sent.frameFields.payload.method === "ping");
      expect(pings).toHaveLength(2);
      answer(peer, {});
      expect(await confirmed).toBe(true);
    });
  });

  it("is not carried when nothing comes back, however connected ICE says it is", async () => {
    await onFakeTime(async ({ session, peer, events }) => {
      peer.frames.connected = true;
      peer.frames.at = Date.now(); // before the restart: says nothing about after it
      await vi.advanceTimersByTimeAsync(1);
      const confirmed = session.confirmCarried();
      await vi.advanceTimersByTimeAsync(CARRY_CONFIRM_MS);
      expect(await confirmed).toBe(false);
      // The verdict is the caller's to act on: asking severs nothing.
      expect(events.lost).toBe(0);
      // It kept asking for the whole window, and stopped at its end.
      const pings = () => peer.sent.filter((sent) => sent.frameFields.payload.method === "ping").length;
      expect(pings()).toBe(Math.ceil(CARRY_CONFIRM_MS / PING_TIMEOUT_MS));
      await vi.advanceTimersByTimeAsync(CARRY_CONFIRM_MS);
      expect(pings()).toBe(Math.ceil(CARRY_CONFIRM_MS / PING_TIMEOUT_MS));
    });
  });

  it("is not carried when the channel refuses the question outright", async () => {
    const stood = await opened();
    await stood.session.peer(fakeCarrier({ sendFails: "the channel closed" }));
    expect(await stood.session.confirmCarried()).toBe(false);
  });

  it("is not carried when the session has no channel to ask on", async () => {
    const { session } = await opened();
    expect(await session.confirmCarried()).toBe(false);
  });
});

// ---- what the next report from a phone carries (#30 point 4) ------------------

describe("the diagnostic history of a path that died", () => {
  it("records the probe, its verdict and the restart against the session id", async () => {
    const stood = await carrying();
    clearConnectionDiagnosticHistory();
    vi.useFakeTimers();
    try {
      stood.peer.frames.connected = true;
      stood.session.call("thread.post", {}, DEFAULT_RPC_TIMEOUT_MS).catch(() => {});
      await vi.advanceTimersByTimeAsync(DEFAULT_RPC_TIMEOUT_MS);
      await vi.advanceTimersByTimeAsync(PING_TIMEOUT_MS + 1);
    } finally {
      vi.useRealTimers();
    }

    const written = connectionDiagnosticHistory().filter((entry) => entry.event === PATH_PROBE_EVENT);
    expect(written.map((entry) => entry.state)).toEqual(["asked", "dead", "restarting"]);
    expect(new Set(written.map((entry) => entry.connection))).toEqual(new Set(["dev-a:sess-1"]));
    expect(written[0].method).toBe("thread.post");
    expect(written[1].vouched).toBe("ice-connected");
  });
});

describe("peer binding credential capability", () => {
  it("keeps the session key private and allocates monotonic negotiation generations", async () => {
    const session = await openSession({ rendezvous: fakeRendezvous(), transport: fakeTransport, deviceId: "dev-a" });
    expect(Object.isFrozen(session.peerBinding)).toBe(true);
    expect(session.peerBinding).not.toHaveProperty("sessionKeyB64");
    expect(session.peerBinding.sessionId).toBe(session.sessionId);
    expect(session.peerBinding.allocateNegotiation()).toBe(1);
    expect(session.peerBinding.allocateNegotiation()).toBe(2);
    session.close();
  });
});

async function rtcWatchFixture() {
  const { readCached } = await import("../src/core/localCache.js");
  const { followProjectedView } = await import("../src/core/liveProjectedView.js");
  const { session, peer } = await carrying();
  const live = new Map();
  const retired = new Set();
  const deleted = [];
  const greeting = {
    api_version: "3.24.0", bridge_epoch: "boot",
    application_events: { type: "hello", binding: "unchanged", database_id: "db", changed_data: true },
  };
  const greet = () => expect(session.acceptGreeting(greeting)).toBe(true);
  const resource = (name) => `/v2/agents/${name}`;
  const address = (name) => ({ deviceId: session.deviceId, entityId: name, kind: "row" });
  peer.sendFrame = async ({ id, request }, { assertCurrent, onHandoff }) => {
    assertCurrent();
    onHandoff();
    const [raw, body = "null"] = request.split("\n");
    const { path, method, headers } = JSON.parse(raw);
    expect(headers["x-build-subscription"]).toBe(greeting.application_events.binding);
    let status = 200;
    let reply = { binding: greeting.application_events.binding };
    if (method === "PUT" && path.startsWith("/v2/subscriptions/")) {
      expect(headers["if-none-match"]).toBe("*");
      const idOnBridge = path.split("/").at(-1);
      if (live.has(idOnBridge)) {
        status = 412;
        reply = { code: "subscription_exists" };
      } else if (retired.has(idOnBridge)) {
        status = 409;
        reply = { code: "subscription_conflict" };
      } else {
        const name = JSON.parse(body).agent_id;
        live.set(idOnBridge, name);
        status = 201;
        reply = { read: resource(name) };
      }
    }
    if (method === "DELETE") {
      const idOnBridge = path.split("/").at(-1);
      deleted.push(idOnBridge);
      if (live.delete(idOnBridge)) retired.add(idOnBridge);
      status = 204;
    }
    if (method === "GET") reply = { sync_cursor: "c0", items: [] };
    const data = status === 204 ? "" : JSON.stringify(reply);
    const meta = { status, length: new TextEncoder().encode(data).length, headers: { "x-build-request-id": id } };
    peer.reply({ id, resource: `${JSON.stringify(meta)}\n${data}` });
  };
  const watch = (name) => followProjectedView({
    session, address: address(name), active: () => true,
    definition: {
      field: "view", resource: resource(name),
      target: { topic: "agent", agent_id: name }, validData: (data) => Array.isArray(data?.items),
    },
    apply: (_held, data) => ({ items: data.items }),
  });
  const emit = (id, name) => peer.reply({
    type: "changed", subscription: id, resource: resource(name), before: "c0", after: "c1",
    data: { items: [{ id: "delivered" }] },
  });
  return { session, greet, watch, live, retired, deleted, emit, record: (name) => readCached(address(name)) };
}

it("keeps allocating fresh watch IDs after greeting the same RTC binding again", async () => {
  const bridge = await rtcWatchFixture();
  const watches = [];
  try {
    bridge.greet();
    const retained = bridge.watch("retained");
    watches.push(retained);
    expect(await retained.ready).toBe(true);
    const [retainedId] = bridge.live.keys();
    for (let visit = 0; visit < 512; visit += 1) {
      const temporary = bridge.watch("temporary");
      expect(await temporary.ready).toBe(true);
      await temporary.dispose();
    }
    expect(bridge.retired.size).toBe(512);
    const previous = bridge.session.watchStream;

    bridge.greet();
    expect(bridge.session.watchStream).not.toBe(previous);
    expect(bridge.session.watchStream.binding).toBe(previous.binding);
    const pair = [bridge.watch("next"), bridge.watch("status")];
    watches.push(...pair);
    expect(await Promise.all(pair.map((watch) => watch.ready))).toEqual([true, true]);
    expect([...bridge.live.values()]).toEqual(["retained", "next", "status"]);
    expect(bridge.deleted).not.toContain(retainedId);
    bridge.emit(retainedId, "retained");
    await vi.waitFor(async () => expect((await bridge.record("retained"))?.value.items)
      .toEqual([{ id: "delivered" }]), { interval: 5 });
  } finally {
    await Promise.all(watches.map((watch) => watch.dispose()));
    bridge.session.close();
  }
}, 20_000);

it("keeps an existing watch when a create-only registration is refused", async () => {
  const bridge = await rtcWatchFixture();
  try {
    bridge.greet();
    bridge.live.set("watch-seq:1", "other-view");
    const refused = bridge.watch("another-view");
    expect(await refused.ready).toBe(false);
    await refused.dispose();
    expect([...bridge.live.values()]).toEqual(["other-view"]);
    expect(bridge.deleted).toEqual([]);
  } finally {
    bridge.session.close();
  }
});
