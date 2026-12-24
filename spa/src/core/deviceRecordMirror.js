// One cached record per device, held in memory so a paint can read it without
// waiting. The record in storage stays the truth: every write to it, from any
// tab, is read back here and announced.

/**
 * `read(deviceId)` answers the stored value, `subscribe(deviceId, listener)`
 * hears it change. `empty` stands until a device's first read lands.
 */
export function createDeviceRecordMirror({ read, subscribe, empty }) {
  const held = new Map(); // deviceId → { value, reads, writing, ready }
  const listeners = new Set();

  const announce = (deviceId) => {
    for (const listener of [...listeners]) listener(deviceId);
  };

  /** The newest read wins, and none lands over an edit still being stored. */
  async function reread(deviceId, entry) {
    const asked = ++entry.reads;
    const value = await read(deviceId);
    if (asked !== entry.reads || entry.writing) return;
    const next = value ?? empty;
    if (next === entry.value) return; // nothing stored, and nothing was shown
    entry.value = next;
    announce(deviceId);
  }

  function follow(deviceId) {
    if (held.has(deviceId)) return held.get(deviceId);
    const entry = { value: empty, reads: 0, writing: 0 };
    held.set(deviceId, entry);
    subscribe(deviceId, () => void reread(deviceId, entry));
    entry.ready = reread(deviceId, entry);
    return entry;
  }

  return {
    /** The value as last read. The first ask starts following the device. */
    get: (deviceId) => (deviceId ? follow(deviceId).value : empty),
    /** Resolves once each device's stored record has been read. */
    load: (deviceIds) => Promise.all(deviceIds.filter(Boolean).map((deviceId) => follow(deviceId).ready)),
    /** Show an edit now, then store it; `store` answers whether it did. */
    async edit(deviceId, value, store) {
      const entry = follow(deviceId);
      entry.value = value;
      entry.writing += 1;
      announce(deviceId);
      let stored = false;
      try {
        stored = await store();
      } finally {
        entry.writing -= 1;
      }
      // With storage unavailable the edit still stands on this page.
      if (stored && !entry.writing) await reread(deviceId, entry);
    },
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
