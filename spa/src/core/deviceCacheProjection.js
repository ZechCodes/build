// One cached record per device, held synchronously for the views that paint it.
//
// The cache is the rendering boundary: a writer commits a record, this hears
// the commit, reads it back, and only then moves what a view paints from.

import { readCached, subscribeCache } from "./localCache.js";

/** `kind` names the record; `accept` turns a stored value into the held one,
 *  or null when it is not one. */
export function createDeviceProjection(kind, accept = (value) => value ?? null) {
  const held = new Map();
  const reads = new Map();
  const listeners = new Set();
  const address = (deviceId) => ({ deviceId, entityId: "", kind });

  function hold(deviceId, value) {
    if (JSON.stringify(held.get(deviceId) ?? null) === JSON.stringify(value)) return;
    if (value === null) held.delete(deviceId);
    else held.set(deviceId, value);
    for (const listener of [...listeners]) listener(deviceId);
  }

  /** Read one device's record into the projection. The newest read moves what
   *  is held; each caller gets what its own read found. */
  async function read(deviceId) {
    if (!deviceId) return null;
    const turn = Symbol(deviceId);
    reads.set(deviceId, turn);
    const record = await readCached(address(deviceId));
    const value = record ? accept(record.value) : null;
    if (reads.get(deviceId) === turn) hold(deviceId, value);
    return value;
  }

  // A change that names no kind is the whole cache going.
  subscribeCache({}, (changed) => {
    if (changed.kind === kind && changed.deviceId) void read(changed.deviceId);
    else if (changed.kind === undefined) for (const deviceId of [...held.keys()]) void read(deviceId);
  });

  return {
    address,
    read,
    of: (deviceId) => held.get(deviceId) ?? null,
    onChanged(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
