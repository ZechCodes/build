// A read can still be out when the toolbar or the inbox stops its watcher.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";

const laptop = { id: "laptop", name: "Laptop" };
const settled = () => new Promise((done) => setTimeout(done, 20));

let watcher;
let onChange;
let deviceListChanged;

beforeEach(async () => {
  vi.resetModules();
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  const { followEnvironmentNavigation } = await import("../src/core/environmentNavigation.js");
  onChange = vi.fn();
  watcher = followEnvironmentNavigation(() => [laptop], onChange, {
    subscribeDevices: (listener) => {
      deviceListChanged = listener;
      return () => {};
    },
  });
  await watcher.ready;
  onChange.mockClear();
});

afterEach(() => watcher.dispose());

it("reports a read that finishes while it is running", async () => {
  deviceListChanged();
  await vi.waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
  expect(onChange.mock.calls[0][0].devices).toEqual([laptop]);
});

it("reports nothing when the read finishes after it stopped", async () => {
  deviceListChanged();
  watcher.dispose();
  await settled();
  expect(onChange).not.toHaveBeenCalled();
});
