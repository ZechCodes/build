// @vitest-environment jsdom
// #1550: a transiently refused subscription recovers on its own timer, with no
// push in between, at a bounded jittered rate, and catches up exactly once.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { greetBridge, resetChangeEvents, subscriptionsSettled, watchChanges } from "../src/core/changeEvents.js";
import { clearConnectionDiagnosticHistory, connectionDiagnosticHistory } from "../src/core/connectionDiagnostics.js";

const greeting = { api_version: "3.24.0", push_events: true, capabilities: ["changes.subscriptions"] };
const BACKOFF_CEILING_MS = 10_000;

beforeEach(() => {
  resetChangeEvents();
  clearConnectionDiagnosticHistory();
  vi.useFakeTimers();
});
afterEach(() => {
  resetChangeEvents();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** A bridge that refuses one subscription id `refusals` times, then holds it.
 *  Records when each subscribe for that id arrived. */
function refusingBridge({ id, refusals, refusal }) {
  const held = new Map();
  const asked = [];
  let left = refusals;
  const call = vi.fn(async (method, spec) => {
    if (method === "session.hello") return greeting;
    if (method === "changes.unsubscribe") return held.delete(spec.subscription_id);
    if (spec.subscription_id === id) {
      asked.push(performance.now());
      if (left > 0) { left -= 1; throw refusal(); }
    }
    held.set(spec.subscription_id, spec);
  });
  return { call, held, asked };
}

const busy = () => Object.assign(Error("no capacity"), { error_code: "busy", retryable: false });
const overloaded = () => Object.assign(Error("overloaded"), { error_code: "overloaded", retryable: true });
const gapsOf = (times) => times.slice(1).map((at, index) => at - times[index]);

async function quietlyRecovers({ refusal, http }) {
  const catchUp = vi.fn();
  const ready = vi.fn();
  const bridge = refusingBridge({ id: "s-thread", refusals: 6, refusal });
  watchChanges({ id: "inbox", deviceId: "device", scope: "all", kinds: ["state"], refresh() {} });
  watchChanges({ id: "s-thread", deviceId: "device", entity: "thread", kinds: ["thread"], refresh() {}, catchUp });
  await greetBridge(bridge.call, { deviceId: "device", ...(http && { beforeRefresh: ready }) });
  if (http) expect(ready).toHaveBeenCalledOnce();
  // No push, no mount, no visibility change: only time passes.
  await vi.advanceTimersByTimeAsync(120_000);
  await subscriptionsSettled();
  return { bridge, catchUp };
}

describe("quiet recovery after repeated transient subscription refusals", () => {
  it.each([
    ["HTTPS busy", busy, true],
    ["WebRTC busy", busy, false],
    ["HTTPS retryable overloaded", overloaded, true],
  ])("%s: subscribes and catches up without any intervening push", async (_label, refusal, http) => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const { bridge, catchUp } = await quietlyRecovers({ refusal, http });

    expect(bridge.held.has("s-thread")).toBe(true);
    expect(bridge.asked).toHaveLength(7);
    expect(catchUp).toHaveBeenCalledOnce();
    // Bounded: waits grow and never exceed the ceiling.
    const gaps = gapsOf(bridge.asked);
    for (let index = 1; index < gaps.length; index += 1) expect(gaps[index]).toBeGreaterThanOrEqual(gaps[index - 1]);
    expect(Math.max(...gaps)).toBeLessThanOrEqual(BACKOFF_CEILING_MS);
    // One diagnostic for the whole refusal episode.
    expect(connectionDiagnosticHistory().filter(({ event, subscription }) => event === "subscription" && subscription === "s-thread"))
      .toHaveLength(1);

    // Held now: no further subscribes, no further catch-ups.
    await vi.advanceTimersByTimeAsync(120_000);
    expect(bridge.asked).toHaveLength(7);
    expect(catchUp).toHaveBeenCalledOnce();
  });

  it("spreads retries across clients with jitter", async () => {
    const randoms = [0, 1];
    const firstGaps = [];
    for (const value of randoms) {
      resetChangeEvents();
      vi.spyOn(Math, "random").mockReturnValue(value);
      const { bridge } = await quietlyRecovers({ refusal: busy, http: true });
      firstGaps.push(gapsOf(bridge.asked));
      vi.restoreAllMocks();
    }
    expect(firstGaps[0][1]).not.toBe(firstGaps[1][1]);
  });

  it("keeps retrying a quietly refused unsubscribe until the slot is released", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const held = new Set();
    let refusals = 4;
    const unsubscribes = [];
    const call = vi.fn(async (method, spec) => {
      if (method === "session.hello") return greeting;
      if (method === "changes.unsubscribe") {
        unsubscribes.push(performance.now());
        if (refusals > 0) { refusals -= 1; throw busy(); }
        return held.delete(spec.subscription_id);
      }
      held.add(spec.subscription_id);
    });
    const stale = watchChanges({ id: "stale", deviceId: "device", scope: "all", kinds: ["state"], refresh() {} });
    await greetBridge(call, { deviceId: "device", beforeRefresh() {} });
    expect(held).toEqual(new Set(["stale"]));
    stale.dispose();
    await subscriptionsSettled();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(held).toEqual(new Set());
    expect(unsubscribes).toHaveLength(5);
  });

  it("still fails an opening closed on a permanent refusal", async () => {
    const ready = vi.fn();
    watchChanges({ id: "inbox", deviceId: "device", scope: "all", kinds: ["state"], refresh() {} });
    await expect(greetBridge(async (method) => {
      if (method === "session.hello") return greeting;
      throw Object.assign(Error("unknown kind"), { error_code: "invalid_params", retryable: false });
    }, { deviceId: "device", beforeRefresh: ready })).rejects.toThrow();
    expect(ready).not.toHaveBeenCalled();
  });
});
