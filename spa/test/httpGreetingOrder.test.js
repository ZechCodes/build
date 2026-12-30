// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dispatchChangeEvent, greetBridge, resetChangeEvents, subscriptionsSettled, watchChanges } from "../src/core/changeEvents.js";
import { clearConnectionDiagnosticHistory, connectionDiagnosticHistory } from "../src/core/connectionDiagnostics.js";

const greeting = { api_version: "3.24.0", push_events: true, capabilities: ["changes.subscriptions"] };
const flush = async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); };
beforeEach(() => { resetChangeEvents(); clearConnectionDiagnosticHistory(); });
afterEach(() => { resetChangeEvents(); vi.useRealTimers(); });

describe("HTTP greeting subscribes before refresh", () => {
  it("holds ordinary refresh until logical subscriptions settle", async () => {
    let accept;
    const refresh = vi.fn(); const ready = vi.fn();
    const dispose = watchChanges({ deviceId: "device", scope: "all", kinds: ["state"], refresh });
    const call = vi.fn((method) => method === "session.hello" ? Promise.resolve(greeting) : new Promise((resolve) => { accept = resolve; }));
    const pending = greetBridge(call, { deviceId: "device", beforeRefresh: ready });
    await flush();
    expect(call).toHaveBeenCalledWith("changes.subscribe", expect.anything());
    expect(refresh).not.toHaveBeenCalled();
    expect(ready).not.toHaveBeenCalled();
    accept({}); await pending;
    expect(ready).toHaveBeenCalledOnce();
    expect(refresh).toHaveBeenCalledOnce();
    dispose.dispose();
  });

  it("opens after a permanent refusal, fills the freed slot and reports the refused spec", async () => {
    const ready = vi.fn();
    const refresh = vi.fn();
    const onSubscriptionRefused = vi.fn();
    const refused = "private-entity";
    const call = vi.fn(async (method, spec) => {
      if (method === "session.hello") return greeting;
      if (spec.scope.id === refused) throw Object.assign(Error("invalid scope"), { error_code: "invalid_params" });
    });
    watchChanges({ id: "bad", deviceId: "device", entity: refused, kinds: ["git"], refresh, onSubscriptionRefused });
    for (let index = 0; index < 7; index += 1) {
      watchChanges({ id: `healthy-${index}`, deviceId: "device", entity: `run-${index}`, kinds: ["state"], refresh() {} });
    }
    await expect(greetBridge(call, { deviceId: "device", beforeRefresh: ready })).resolves.toBe(true);
    expect(ready).toHaveBeenCalledOnce();
    expect(refresh).toHaveBeenCalledOnce();
    expect(onSubscriptionRefused).toHaveBeenCalledWith("invalid_params", { deviceId: "device", subscriptionId: "bad:private-entity" });
    expect(call).toHaveBeenCalledWith("changes.subscribe", expect.objectContaining({ subscription_id: "healthy-6:run-6" }));
    const event = connectionDiagnosticHistory().find(({ event }) => event === "subscription");
    expect(event).toMatchObject({ state: "refused", code: "invalid_params", scope: "entity", kinds: ["git"] });
    expect(event.subscription).toBe("bad");
    expect(JSON.stringify(event)).not.toContain(refused);
  });

  it("holds a slot for the mounted thread on a bridge with the old eight-slot limit", async () => {
    const held = new Map();
    const call = vi.fn(async (method, spec) => {
      if (method === "session.hello") return greeting;
      if (method === "changes.unsubscribe") return held.delete(spec.subscription_id);
      if (!held.has(spec.subscription_id) && held.size === 8) throw Object.assign(Error("no capacity"), { error_code: "busy" });
      held.set(spec.subscription_id, spec);
    });
    for (let index = 0; index < 10; index += 1) {
      watchChanges({ id: `source-${index}`, deviceId: "device", scope: "all", kinds: ["terminals"], refresh() {} });
    }
    await greetBridge(call, { deviceId: "device", beforeRefresh() {} });
    expect(held.size).toBe(7);
    const catchUp = vi.fn();
    const thread = (entity) => watchChanges({ id: "s-thread", deviceId: "device", entity, kinds: ["thread"], refresh() {}, catchUp });
    const first = thread("first");
    await subscriptionsSettled();
    expect(held.get("s-thread")?.scope).toEqual({ kind: "entity", id: "first" });
    first.dispose();
    thread("second");
    await subscriptionsSettled();
    expect(held.get("s-thread")?.scope).toEqual({ kind: "entity", id: "second" });
    expect(held.size).toBe(8);
    expect(catchUp).not.toHaveBeenCalled();
    expect(call.mock.calls).not.toContainEqual(["changes.unsubscribe", { subscription_id: "s-thread" }]);
  });

  it("retains a busy HTTP subscription and catches up on its own timer, not on pushes", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const ready = vi.fn();
    const catchUp = vi.fn();
    let blocked = true;
    const call = vi.fn(async (method, spec) => {
      if (method === "session.hello") return greeting;
      if (spec.subscription_id === "s-thread" && blocked) throw Object.assign(Error("no capacity"), { error_code: "busy" });
    });
    watchChanges({ id: "inbox", deviceId: "device", scope: "all", kinds: ["state"], refresh() {} });
    watchChanges({ id: "s-thread", deviceId: "device", entity: "thread", kinds: ["thread"], refresh() {}, catchUp });
    await greetBridge(call, { deviceId: "device", beforeRefresh: ready });
    expect(ready).toHaveBeenCalledOnce();
    expect(catchUp).not.toHaveBeenCalled();
    expect(connectionDiagnosticHistory()).toContainEqual(expect.objectContaining({
      event: "subscription", state: "refused", subscription: "s-thread", code: "busy",
    }));
    const attempts = () => call.mock.calls.filter(([method, spec]) => method === "changes.subscribe" && spec.subscription_id === "s-thread");
    const push = async () => {
      dispatchChangeEvent({ type: "changes", subscription_id: "inbox", items: [{ entity_id: "thread", state: {} }] }, "device");
      await subscriptionsSettled();
    };
    // Pushes never add an ask: the episode's timer alone owns the next one.
    for (let i = 0; i < 4; i += 1) await push();
    expect(attempts()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(500);
    expect(attempts()).toHaveLength(2);
    for (let i = 0; i < 4; i += 1) await push();
    expect(attempts()).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(attempts()).toHaveLength(3);
    expect(connectionDiagnosticHistory().filter(({ event, subscription }) => event === "subscription" && subscription === "s-thread")).toHaveLength(1);
    blocked = false;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(attempts()).toHaveLength(4);
    expect(catchUp).toHaveBeenCalledOnce();
    vi.restoreAllMocks();
  });

  it("retries after a slot is released and keeps an otherwise quiet refusal on a bounded timer", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const held = new Set();
    const freed = vi.fn();
    const waiting = watchChanges({ id: "waiting", deviceId: "device", scope: "all", kinds: ["state"], refresh() {} });
    watchChanges({ id: "contender", deviceId: "device", scope: "all", kinds: ["state"], refresh() {}, catchUp: freed });
    const call = vi.fn(async (method, spec) => {
      if (method === "session.hello") return greeting;
      if (method === "changes.unsubscribe") return held.delete(spec.subscription_id);
      if (held.size && !held.has(spec.subscription_id)) throw Object.assign(Error("no capacity"), { error_code: "busy" });
      held.add(spec.subscription_id);
    });
    await greetBridge(call, { deviceId: "device", beforeRefresh() {} });
    const attempts = () => call.mock.calls.filter(([method, p]) => method === "changes.subscribe" && p.subscription_id === "contender");
    expect(attempts()).toHaveLength(1);
    // 500 ms, 1 s, 2 s, 4 s, then the ten-second ceiling.
    await vi.advanceTimersByTimeAsync(7_500);
    expect(attempts()).toHaveLength(5);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(attempts()).toHaveLength(7);
    dispatchChangeEvent({ type: "changes", subscription_id: "waiting", items: [{ entity_id: "thread", state: {} }] }, "device");
    await subscriptionsSettled();
    expect(attempts()).toHaveLength(7);
    // This release should retry immediately even though the last refusal is fresh.
    waiting.dispose();
    await subscriptionsSettled();
    expect(held).toEqual(new Set(["contender"]));
    expect(attempts()).toHaveLength(8);
    expect(freed).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(attempts()).toHaveLength(8);
    vi.restoreAllMocks();
  });

  it("ends a refusal episode when the mounted view goes back to the already held thread", async () => {
    vi.useFakeTimers();
    let entity = "held";
    const catchUp = vi.fn();
    watchChanges({ id: "s-thread", deviceId: "device", entity: () => entity, kinds: ["thread"], refresh() {}, catchUp });
    const call = vi.fn(async (method, spec) => {
      if (method === "session.hello") return greeting;
      if (spec.scope.id === "blocked") throw Object.assign(Error("no capacity"), { error_code: "busy" });
    });
    await greetBridge(call, { deviceId: "device", beforeRefresh() {} });
    for (const wanted of ["blocked", "held", "blocked"]) {
      entity = wanted;
      dispatchChangeEvent({ type: "changes", subscription_id: "s-thread", items: [{ entity_id: "held", thread: [] }] }, "device");
      await subscriptionsSettled();
    }
    expect(call.mock.calls.filter(([method]) => method === "changes.subscribe").map(([, spec]) => spec.scope.id))
      .toEqual(["held", "blocked", "blocked"]);
    expect(connectionDiagnosticHistory().filter(({ event, code }) => event === "subscription" && code === "busy")).toHaveLength(2);
    expect(catchUp).not.toHaveBeenCalled();
  });

  it("reasserts and catches up the previous thread when a timed-out upsert might have replaced it", async () => {
    vi.useFakeTimers();
    let entity = "first";
    const catchUp = vi.fn();
    watchChanges({ id: "s-thread", deviceId: "device", entity: () => entity, kinds: ["thread"], refresh() {}, catchUp });
    const call = vi.fn(async (method, spec) => {
      if (method === "session.hello") return greeting;
      if (spec.scope.id === "second") throw Object.assign(Error("timed out"), { code: "timeout", uncertain: true });
    });
    await greetBridge(call, { deviceId: "device", beforeRefresh() {} });
    for (const wanted of ["second", "first"]) {
      entity = wanted;
      dispatchChangeEvent({ type: "changes", subscription_id: "s-thread", items: [{ entity_id: "first", thread: [] }] }, "device");
      await subscriptionsSettled();
    }
    expect(call.mock.calls.filter(([method]) => method === "changes.subscribe").map(([, spec]) => spec.scope.id))
      .toEqual(["first", "second", "first"]);
    expect(catchUp).toHaveBeenCalledOnce();
  });

  it("does not release or refresh after its opening is retired", async () => {
    let accept; let active = true;
    const refresh = vi.fn(); const ready = vi.fn();
    const dispose = watchChanges({ deviceId: "device", scope: "all", kinds: ["state"], refresh });
    const pending = greetBridge((method) => method === "session.hello" ? Promise.resolve(greeting) : new Promise((resolve) => { accept = resolve; }), {
      deviceId: "device", isCurrent: () => active, beforeRefresh: ready,
    });
    await flush(); active = false; accept({}); await pending;
    expect(ready).not.toHaveBeenCalled(); expect(refresh).not.toHaveBeenCalled();
    dispose.dispose();
  });

  it("retains the existing WebRTC default refresh timing", async () => {
    const refresh = vi.fn(); let accept;
    const dispose = watchChanges({ deviceId: "device", scope: "all", kinds: ["state"], refresh });
    await greetBridge((method) => method === "session.hello" ? Promise.resolve(greeting) : new Promise((resolve) => { accept = resolve; }), { deviceId: "device" });
    expect(refresh).toHaveBeenCalledOnce();
    await flush(); accept({}); dispose.dispose();
  });

  it("cannot release a replacement through an old opening's subscription completion", async () => {
    let finishOld;
    let oldCurrent = true;
    const oldReady = vi.fn(); const nextReady = vi.fn(); const refresh = vi.fn();
    const watcher = watchChanges({ deviceId: "device", scope: "all", kinds: ["state"], refresh });
    const oldGreeting = greetBridge((method) => method === "session.hello" ? Promise.resolve(greeting) : new Promise((resolve) => { finishOld = resolve; }), {
      deviceId: "device", isCurrent: () => oldCurrent, beforeRefresh: oldReady,
    });
    await flush(); oldCurrent = false;
    const nextGreeting = greetBridge(async (method) => method === "session.hello" ? greeting : {}, { deviceId: "device", beforeRefresh: nextReady });
    await flush(); finishOld({});
    await Promise.all([oldGreeting, nextGreeting]);
    expect(oldReady).not.toHaveBeenCalled();
    expect(nextReady).toHaveBeenCalledOnce();
    expect(refresh).toHaveBeenCalledOnce();
    watcher.dispose();
  });
});

it("opens both core watches in one round trip and gates HTTP reads on both replies", async () => {
  const inbox = Promise.withResolvers(), background = Promise.withResolvers();
  const refresh = vi.fn(), ready = vi.fn();
  const deviceId = "device";
  const asked = [];
  for (const id of ["s-inbox", "s-background"]) {
    watchChanges({ id, deviceId, scope: "all", kinds: [id === "s-inbox" ? "state" : "git"], refresh });
  }
  const pending = greetBridge(async (method, spec) => {
    if (method === "session.hello") return greeting;
    asked.push(spec.subscription_id);
    return spec.subscription_id === "s-inbox" ? inbox.promise : background.promise;
  }, { deviceId, beforeRefresh: ready });
  await flush();
  expect(asked).toEqual(["s-inbox", "s-background"]);
  background.resolve({});
  await flush();
  expect(ready).not.toHaveBeenCalled();
  expect(refresh).not.toHaveBeenCalled();
  inbox.resolve({});
  await pending;
  expect(ready).toHaveBeenCalledOnce();
  expect(refresh).toHaveBeenCalledTimes(2);
});
