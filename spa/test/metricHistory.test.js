// @vitest-environment jsdom
// A device's history paints from its cached record, asks behind it, and is
// readable with a keyboard and as a table.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { historyReply } from "./metricHistorySeed.mjs";

const bridge = { answers: true, call: vi.fn(), greet: new Set() };
let cache;
let history;
let mountMetricHistory;
let mounted;
let serves;
let support;

beforeEach(async () => {
  vi.resetModules();
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  document.body.innerHTML = `<div id="host"></div>`;
  Object.assign(bridge, { answers: true, call: vi.fn(async (_method, { range }) => historyReply({ range })) });
  bridge.greet.clear();
  vi.doMock("../src/core/deviceContexts.js", () => ({
    contextFor: () => ({ call: (...args) => bridge.call(...args) }),
    canAnswer: () => bridge.answers,
  }));
  vi.doMock("../src/core/changeEvents.js", () => ({
    bridgeAdapter: () => bridge.answers,
    onBridgeGreeted: (fn) => { bridge.greet.add(fn); return () => bridge.greet.delete(fn); },
  }));
  cache = await import("../src/core/localCache.js");
  history = await import("../src/core/deviceMetricHistory.js");
  support = await import("../src/core/deviceMethodSupport.js");
  // Greeted, and the projection every view reads from has caught up.
  serves = async (...methods) => {
    await support.rememberDeviceMethodSupport("dev-1", methods);
    await vi.waitFor(() => expect(support.deviceMethodSupport("dev-1", history.HISTORY_METHOD))
      .toBe(methods.includes(history.HISTORY_METHOD)));
  };
  await serves("device.metrics_history");
  ({ mountMetricHistory } = await import("../src/views/deviceDashboard/metricHistory.js"));
});

afterEach(() => {
  mounted?.dispose();
  mounted = null;
});

const host = () => document.querySelector("#host");
const mount = (options) => { mounted = mountMetricHistory(host(), { deviceId: "dev-1", range: "24h", ...options }); };
const titles = () => [...host().querySelectorAll(".mh-title")].map((node) => node.textContent);
const cached = async (range = "24h") => (await cache.readCached(history.metricHistoryAddress("dev-1", range)))?.value;
const hold = (value, range = "24h") => cache.writeCached(history.metricHistoryAddress("dev-1", range), value);
const painted = () => vi.waitFor(() => expect(titles()).toEqual(["CPU", "Memory", "System drive"]));

describe("asking for history", () => {
  it("shares one request between asks for the same range", async () => {
    await Promise.all([history.refreshMetricHistory("dev-1", "7d"), history.refreshMetricHistory("dev-1", "7d")]);
    expect(bridge.call).toHaveBeenCalledTimes(1);
    expect(bridge.call).toHaveBeenCalledWith("device.metrics_history", { range: "7d" });
    expect((await cached("7d")).reply.range).toBe("7d");
  });

  it("keeps the held history when the machine refuses, and says why", async () => {
    await history.refreshMetricHistory("dev-1", "24h");
    bridge.call = vi.fn(async () => { throw Object.assign(new Error("The device is busy."), { code: "busy" }); });
    await history.refreshMetricHistory("dev-1", "24h");
    expect(await cached()).toMatchObject({ problem: "The device is busy.", reply: { range: "24h" } });
  });

  it("changes nothing when the machine could not be reached", async () => {
    bridge.call = vi.fn(async () => { throw new Error("connection lost"); });
    await history.refreshMetricHistory("dev-1", "24h");
    bridge.answers = false;
    await history.refreshMetricHistory("dev-1", "24h");
    expect(await cached()).toBeUndefined();
  });

  it("never calls a bridge that does not serve history", async () => {
    await serves("device.metrics");
    await history.refreshMetricHistory("dev-1", "24h");
    expect(bridge.call).not.toHaveBeenCalled();
  });
});

describe("the history section", () => {
  it("paints the held history while the machine is unreachable", async () => {
    bridge.answers = false;
    await hold({ reply: historyReply(), problem: "" });
    mount();
    await painted();
    expect(bridge.call).not.toHaveBeenCalled();
  });

  it("explains drive sampling and gaps from cached history", async () => {
    bridge.answers = false;
    await hold({ reply: historyReply(), problem: "" });
    mount();
    await painted();
    const caption = host().querySelector(".mh-drives");
    expect(caption.hidden).toBe(false);
    expect(caption.textContent).toContain("when someone views device usage");
    expect(caption.textContent).toContain("if the bridge supports background readings, every 5 minutes while agents are working");
    expect(caption.textContent).toContain("Gaps show periods without readings.");
  });

  it("asks again when the bridge greets, and stops listening once gone", async () => {
    bridge.answers = false;
    mount();
    await vi.waitFor(() => expect(host().textContent).toContain("No history saved in this browser yet"));
    bridge.answers = true;
    for (const greet of bridge.greet) greet("dev-1");
    await painted();
    mounted.dispose();
    expect(bridge.greet.size).toBe(0);
    expect(host().children).toHaveLength(0);
  });

  it("asks for an update of an old bridge, and fills in once it is updated", async () => {
    await serves("device.metrics");
    mount();
    await vi.waitFor(() => expect(host().textContent).toContain("Update this device's bridge"));
    expect(titles()).toEqual([]);
    await serves("device.metrics", "device.metrics_history");
    await painted();
    expect(host().textContent).not.toContain("Update this device's bridge");
  });

  it("tells the caller the range chosen and shows that range", async () => {
    const onRangeChange = vi.fn();
    mount({ range: "nonsense", onRangeChange });
    const pressed = () => host().querySelector('[aria-pressed="true"]').dataset.range;
    expect(pressed()).toBe("24h");
    host().querySelector('[data-range="7d"]').click();
    expect(onRangeChange.mock.calls).toEqual([["7d"]]);
    expect(pressed()).toBe("7d");
    await vi.waitFor(async () => expect((await cached("7d"))?.reply.range).toBe("7d"));
  });

  it("walks the bars with the arrow keys and puts the summary back", async () => {
    mount();
    await painted();
    const plot = host().querySelector(".mh-plot");
    const readout = host().querySelector(".mh-readout");
    const summary = readout.textContent;
    const press = (key) => plot.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    press("Home");
    expect(plot.getAttribute("aria-valuenow")).toBe("1");
    expect(plot.getAttribute("aria-valuetext")).toMatch(/average 40%, highest 50%, 180 readings$/);
    press("ArrowRight");
    expect(plot.getAttribute("aria-valuenow")).toBe("2");
    expect(readout.textContent).toBe(plot.getAttribute("aria-valuetext"));
    press("Escape");
    expect(readout.textContent).toBe(summary);
  });

  it("keeps the focus, the chosen bar and the open table through an update", async () => {
    mount();
    await painted();
    const plot = host().querySelector(".mh-plot");
    const details = host().querySelector("details");
    plot.focus();
    plot.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
    details.open = true;
    await vi.waitFor(() => expect(details.querySelectorAll("tbody tr").length).toBeGreaterThan(50));
    const next = historyReply();
    next.series[0].points[0].samples = 7;
    await hold({ reply: next, problem: "" });
    await vi.waitFor(() => expect(plot.getAttribute("aria-valuetext")).toMatch(/7 readings$/));
    expect(document.activeElement).toBe(plot);
    expect(details.querySelector("tbody tr").textContent).toContain("40%50%7");
  });

  it("writes a drive's label as text", async () => {
    const reply = historyReply();
    reply.series[2].label = "<img src=x>";
    await hold({ reply, problem: "" });
    bridge.answers = false;
    mount();
    await vi.waitFor(() => expect(titles()).toContain("<img src=x>"));
    expect(host().querySelector("img")).toBeNull();
  });
});
