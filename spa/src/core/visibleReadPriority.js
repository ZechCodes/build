// Only background work waits. Each negotiated adapter has its own set,
// so a slow device or retired connection cannot block another greeting.
const pending = new WeakMap();

export function trackVisibleRead(adapter, read) {
  if (!adapter) return read;
  let reads = pending.get(adapter);
  if (!reads) pending.set(adapter, reads = new Set());
  reads.add(read);
  const finished = () => reads.delete(read);
  read.then(finished, finished);
  return read;
}

// Recheck at slot admission too. A pane may open while a worker is queued.
export async function visibleReadsSettled(adapter) {
  const ready = () => !pending.get(adapter)?.size;
  while (!ready()) await Promise.allSettled(pending.get(adapter));
  return ready;
}
