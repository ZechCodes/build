// @vitest-environment jsdom
// The rail's device filter: which machines the inbox shows.
//
// It is a snapshot-to-snapshot function whose "all devices" case is the
// identity, so no list painter branches on whether a filter is set — each one
// wraps the snapshot it was handed and paints whatever comes back. Remembering
// a pick is the other half: it is kept on this browser, and every surface that
// paints a list is handed the merge again so it repaints through the path it
// already has.

import { describe, it, expect, beforeEach, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";

const subscribers = vi.hoisted(() => new Set());
vi.mock("../src/core/taskFeed.js", () => ({
  subscribeFeed: (fn) => {
    subscribers.add(fn);
    return () => subscribers.delete(fn);
  },
  deliverFeed: () => subscribers.forEach((fn) => fn(merged)),
  dropFeedDevice: () => {},
  refreshFeed: async () => [],
  startFeed: () => {},
  stopFeed: () => {},
}));

const { App } = await import("../src/app.js");
const { filterByDevice, rememberDeviceFilter } = await import("../src/core/deviceFilter.js");
const uiStore = await import("../src/core/localUiStore.js");

const row = (deviceId, id) => ({ id, deviceId, projectKey: `${deviceId}/p1`, project_id: "p1" });

const viewFor = (deviceId) => ({
  items: [row(deviceId, `${deviceId}-item`)],
  plans: [row(deviceId, `${deviceId}-plan`)],
  runs: [row(deviceId, `${deviceId}-run`)],
  externalWorktrees: [row(deviceId, `${deviceId}-wt`)],
  pending: [row(deviceId, `${deviceId}-pending`)],
  projects: [row(deviceId, `${deviceId}-project`)],
});

const COLLECTIONS = Object.keys(viewFor("dev-a"));

/** Two machines' snapshots as the feed merges them. */
function merge(cached = false) {
  const mine = viewFor("dev-a");
  const theirs = viewFor("dev-b");
  const both = Object.fromEntries(COLLECTIONS.map((field) => [field, [...mine[field], ...theirs[field]]]));
  return { ...both, devices: { "dev-a": mine, "dev-b": theirs }, cached };
}

let merged = merge();

beforeEach(() => {
  merged = merge();
  subscribers.clear();
  localStorage.clear();
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  App.deviceFilter = [];
});

describe("filtering the merge to chosen machines", () => {
  it("answers the same snapshot for no filter", () => {
    expect(filterByDevice(merged, null)).toBe(merged);
    expect(filterByDevice(merged, [])).toBe(merged);
  });

  it("keeps every chosen device's rows, and its entry under devices", () => {
    const extra = { ...merged, items: [...merged.items, row("dev-c", "c-item")], devices: { ...merged.devices, "dev-c": viewFor("dev-c") } };
    const shown = filterByDevice(extra, ["dev-a", "dev-c"]);
    expect(shown.items.map((entry) => entry.deviceId)).toEqual(["dev-a", "dev-c"]);
    expect(Object.keys(shown.devices)).toEqual(["dev-a", "dev-c"]);
  });

  it("keeps only one device's rows in every collection, and only its entry under devices", () => {
    const shown = filterByDevice(merged, ["dev-b"]);

    for (const field of COLLECTIONS) {
      expect(shown[field].map((entry) => entry.deviceId), field).toEqual(["dev-b"]);
    }
    expect(Object.keys(shown.devices)).toEqual(["dev-b"]);
    expect(shown.devices["dev-b"]).toBe(merged.devices["dev-b"]);
    // …and the merge it was made from is untouched: other subscribers read it.
    expect(merged.items).toHaveLength(2);
  });

  // The collections are the feed's own list (core/feedMerge.js), not "every
  // array on the snapshot": an array of something other than rows carries no
  // device to be kept by, and emptying it would be a device filter deciding
  // something that is about no device.
  it("carries an array that is not a collection of rows over whole", () => {
    const shown = filterByDevice({ ...merged, deviceOrder: ["dev-a", "dev-b"] }, ["dev-b"]);

    expect(shown.deviceOrder).toEqual(["dev-a", "dev-b"]);
  });

  it("carries cached over", () => {
    expect(filterByDevice(merge(true), ["dev-a"]).cached).toBe(true);
    expect(filterByDevice(merge(false), ["dev-a"]).cached).toBe(false);
  });
});

describe("remembering which machines the inbox shows", () => {
  it("writes the filter to cache and repaints subscribers from its announcement", async () => {
    const painted = [];
    subscribers.add((snapshot) => painted.push(snapshot));

    await rememberDeviceFilter(["dev-b", "dev-a"]);

    expect(App.deviceFilter).toEqual(["dev-b", "dev-a"]);
    expect((await uiStore.readUiRecord({ deviceId: "", entityId: "", kind: "ui-filter", sub: "inbox:device" })).value.deviceIds).toEqual(["dev-b", "dev-a"]);
    expect(painted).toHaveLength(1);

    await rememberDeviceFilter([]);

    expect(App.deviceFilter).toEqual([]);
    expect((await uiStore.readUiRecord({ deviceId: "", entityId: "", kind: "ui-filter", sub: "inbox:device" })).value.deviceIds).toEqual([]);
    expect(painted).toHaveLength(2);
  });

  it("reads the one device a record from before multi-select names", async () => {
    const { mountDeviceFilterCache, resetDeviceFilterCache } = await import("../src/core/deviceFilter.js");
    const address = { deviceId: "", entityId: "", kind: "ui-filter", sub: "inbox:device" };
    for (const [saved, expected] of [["dev-b", ["dev-b"]], [null, []]]) {
      resetDeviceFilterCache();
      await uiStore.writeUiRecord(address, { deviceId: saved });
      await mountDeviceFilterCache();
      expect(App.deviceFilter).toEqual(expected);
    }
  });
});
