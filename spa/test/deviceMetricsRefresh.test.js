// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import partial from "../../fixtures/api/device-metrics/partial.json";
import unsupported from "../../fixtures/api/device-metrics/unsupported.json";

const devices = new Map();
let identity = 0;
const written = vi.fn(() => Promise.resolve());
vi.mock("../src/core/deviceContexts.js", () => ({
  knownDeviceContext: (id) => devices.get(id) || null,
  canAnswer: (context) => context.live,
  deviceContextIdentity: () => String(identity),
}));
vi.mock("../src/core/deviceMetrics.js", () => ({ writeDeviceMetrics: (...args) => written(...args) }));
vi.mock("../src/core/deviceMethodSupport.js", () => ({
  readDeviceMethodSupport: async (id) => devices.get(id)?.support ?? null,
}));
const { keepDeviceMetricsFresh, refreshDeviceMetrics, REFRESH_EVERY_MS } = await import("../src/core/deviceMetricsRefresh.js");

const device = (id, over = {}) => {
  const context = { live: true, support: { methods: ["device.metrics"] }, active: () => true, rpc: vi.fn(async () => partial), ...over };
  devices.set(id, context);
  return context;
};
let visibility = "visible";
const settle = () => vi.advanceTimersByTimeAsync(0);
let stop = null;

beforeEach(() => {
  vi.useFakeTimers();
  devices.clear();
  written.mockClear();
  visibility = "visible";
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
});
afterEach(() => {
  stop?.();
  stop = null;
  vi.useRealTimers();
});

describe("keeping machine readings fresh", () => {
  it("asks on open, then every few seconds, and stops when closed", async () => {
    const one = device("one");
    stop = keepDeviceMetricsFresh(() => ["one"]);
    await settle();
    expect(written).toHaveBeenCalledWith("one", partial);
    await vi.advanceTimersByTimeAsync(REFRESH_EVERY_MS);
    expect(one.rpc).toHaveBeenCalledTimes(2);
    stop();
    await vi.advanceTimersByTimeAsync(REFRESH_EVERY_MS * 3);
    expect(one.rpc).toHaveBeenCalledTimes(2);
  });

  it("asks a machine that can never be measured only once", async () => {
    const one = device("one", { rpc: vi.fn(async () => unsupported) });
    stop = keepDeviceMetricsFresh(() => ["one"]);
    await vi.advanceTimersByTimeAsync(REFRESH_EVERY_MS * 3);
    expect(one.rpc).toHaveBeenCalledTimes(1);
    expect(written).toHaveBeenCalledWith("one", unsupported);
  });

  it("does not let a slow device hold up another, or stack requests on it", async () => {
    const slow = device("slow", { rpc: vi.fn(() => new Promise(() => {})) });
    const quick = device("quick");
    stop = keepDeviceMetricsFresh(() => ["slow", "quick"]);
    await vi.advanceTimersByTimeAsync(REFRESH_EVERY_MS * 2);
    expect(slow.rpc).toHaveBeenCalledTimes(1);
    expect(quick.rpc).toHaveBeenCalledTimes(3);
  });

  it("asks nothing of a device that is away, or whose bridge is older", async () => {
    const away = device("away", { live: false });
    const old = device("old", { support: { methods: [] } });
    stop = keepDeviceMetricsFresh(() => ["away", "old", "gone"]);
    await settle();
    expect(away.rpc).not.toHaveBeenCalled();
    expect(old.rpc).not.toHaveBeenCalled();
  });

  it("asks nothing while the page is hidden, and at once when it is back", async () => {
    visibility = "hidden";
    const one = device("one");
    stop = keepDeviceMetricsFresh(() => ["one"]);
    await vi.advanceTimersByTimeAsync(REFRESH_EVERY_MS);
    expect(one.rpc).not.toHaveBeenCalled();
    visibility = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
    await settle();
    expect(one.rpc).toHaveBeenCalledTimes(1);
  });

  it("keeps the last reading when a request fails, and drops an answer from a retired device", async () => {
    device("bad", { rpc: vi.fn(async () => { throw new Error("no"); }) });
    await refreshDeviceMetrics("bad");
    let answer;
    device("late", { rpc: () => new Promise((resolve) => { answer = resolve; }) });
    const asked = refreshDeviceMetrics("late");
    await settle();
    identity += 1;
    answer(partial);
    await asked;
    expect(written).not.toHaveBeenCalled();
  });
});
