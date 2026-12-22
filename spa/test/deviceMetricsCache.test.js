// @vitest-environment jsdom
// The last machine reading and the dashboard's bridge support are cache
// records: a write announces, and only then does what the menu and dashboard
// paint from move.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import warming from "../../fixtures/api/device-metrics/warming-up.json";
import partial from "../../fixtures/api/device-metrics/partial.json";

let cache;
let metrics;
let support;

beforeEach(async () => {
  vi.resetModules();
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  delete globalThis.navigator?.locks;
  cache = await import("../src/core/localCache.js");
  metrics = await import("../src/core/deviceMetrics.js");
  support = await import("../src/core/deviceMethodSupport.js");
});

describe("a device's last reading", () => {
  it("is null until the cache holds one", () => {
    expect(metrics.deviceMetricsOf("dev-1")).toBeNull();
  });

  it("keeps the reading with the moment it arrived, and tells listeners which device moved", async () => {
    const heard = vi.fn();
    metrics.onDeviceMetricsChanged(heard);
    await metrics.writeDeviceMetrics("dev-1", partial, 5000);
    await vi.waitFor(() => expect(heard).toHaveBeenCalledWith("dev-1"));
    expect(metrics.deviceMetricsOf("dev-1")).toEqual({ reading: partial, receivedAt: 5000 });
    expect(metrics.deviceMetricsOf("dev-2")).toBeNull();
  });

  it("reads back what an earlier visit left, without a write", async () => {
    await cache.writeCached(metrics.deviceMetricsAddress("dev-1"), { reading: warming, receivedAt: 7 });
    vi.resetModules();
    const fresh = await import("../src/core/deviceMetrics.js");
    await fresh.readDeviceMetrics("dev-1");
    expect(fresh.deviceMetricsOf("dev-1")).toEqual({ reading: warming, receivedAt: 7 });
  });

  it("forgets a reading when the cache is wiped for another account", async () => {
    await metrics.writeDeviceMetrics("dev-1", partial, 5000);
    await vi.waitFor(() => expect(metrics.deviceMetricsOf("dev-1")).not.toBeNull());
    await cache.wipeCache();
    await vi.waitFor(() => expect(metrics.deviceMetricsOf("dev-1")).toBeNull());
  });
});

describe("which dashboard methods a bridge serves", () => {
  it("is unknown before any greeting, then yes or no by name", async () => {
    expect(support.deviceMethodSupport("dev-1", "device.metrics")).toBeUndefined();
    await support.rememberDeviceMethodSupport("dev-1", ["device.metrics", "tasks.counts"]);
    await vi.waitFor(() => expect(support.deviceMethodSupport("dev-1", "device.metrics")).toBe(true));
    expect(support.deviceMethodSupport("dev-1", "device.metrics_history")).toBe(false);
    expect(support.deviceMethodSupport("dev-1", "project.disk")).toBe(false);
  });

  it("follows a downgrade", async () => {
    await support.rememberDeviceMethodSupport("dev-1", ["device.metrics"]);
    await support.rememberDeviceMethodSupport("dev-1", []);
    await vi.waitFor(() => expect(support.deviceMethodSupport("dev-1", "device.metrics")).toBe(false));
  });

  it("answers nothing for a method the record does not track", () => {
    expect(() => support.deviceMethodSupport("dev-1", "tasks.list")).toThrow(/not a dashboard method/);
  });
});
