// @vitest-environment jsdom
// The last machine reading and a bridge's served methods are cache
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

  it("gives overlapping reads the latest write, not the value held before it", async () => {
    await metrics.writeDeviceMetrics("dev-1", warming, 1);
    await vi.waitFor(() => expect(metrics.deviceMetricsOf("dev-1")?.receivedAt).toBe(1));
    await metrics.writeDeviceMetrics("dev-1", partial, 2);
    const reads = await Promise.all([metrics.readDeviceMetrics("dev-1"), metrics.readDeviceMetrics("dev-1")]);
    expect(reads.map((record) => record.receivedAt)).toEqual([2, 2]);
  });

  it("forgets a reading when the cache is wiped for another account", async () => {
    await metrics.writeDeviceMetrics("dev-1", partial, 5000);
    await vi.waitFor(() => expect(metrics.deviceMetricsOf("dev-1")).not.toBeNull());
    await cache.wipeCache();
    await vi.waitFor(() => expect(metrics.deviceMetricsOf("dev-1")).toBeNull());
  });
});

describe("which methods a bridge serves", () => {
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

  it("keeps every method named, so a newer app needs no new greeting to know one", async () => {
    await support.rememberDeviceMethodSupport("dev-1", ["tasks.list", "device.metrics"]);
    await vi.waitFor(() => expect(support.deviceMethodSupport("dev-1", "tasks.list")).toBe(true));
  });

  it("does not write again when a greeting names the same methods in another order", async () => {
    await support.rememberDeviceMethodSupport("dev-1", ["a.one", "b.two"]);
    const heard = vi.fn();
    cache.subscribeCache({}, heard);
    await support.rememberDeviceMethodSupport("dev-1", ["b.two", "a.one"]);
    expect(heard).not.toHaveBeenCalled();
  });
});
