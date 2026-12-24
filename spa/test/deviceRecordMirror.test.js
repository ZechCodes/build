// One cached record per device, held in memory for paints (#425).
import { describe, expect, it, vi } from "vitest";
import { createDeviceRecordMirror } from "../src/core/deviceRecordMirror.js";

const EMPTY = Object.freeze({});

function mirrorOf(stored) {
  const changed = vi.fn();
  let written;
  const mirror = createDeviceRecordMirror({
    read: async () => stored.value, subscribe: (_deviceId, listener) => { written = listener; }, empty: EMPTY,
  });
  mirror.onChange(changed);
  return { mirror, changed, written: () => written() };
}

describe("a device's mirrored record", () => {
  it("announces nothing for a device with nothing stored", async () => {
    const { mirror, changed } = mirrorOf({});
    await mirror.load(["dev-1"]);
    expect(mirror.get("dev-1")).toBe(EMPTY);
    expect(changed).not.toHaveBeenCalled();
  });

  it("announces what it finds, and every write after", async () => {
    const stored = { value: { a: 1 } };
    const { mirror, changed, written } = mirrorOf(stored);
    await mirror.load(["dev-1"]);
    expect(changed).toHaveBeenCalledTimes(1);
    stored.value = { a: 2 };
    written();
    await vi.waitFor(() => expect(mirror.get("dev-1")).toEqual({ a: 2 }));
    expect(changed).toHaveBeenCalledTimes(2);
  });
});
