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

// A viewport report is a device-wide mutation. Give the current reads a
// chance to commit first, without letting slow or later reads strand a mark.
// The exact sequence and generation were already fixed by the viewport.
export function viewportReportDelay(adapter) {
  const reads = pending.get(adapter);
  const page = globalThis.document;
  if (!reads?.size || page?.hidden) return null;
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      globalThis.removeEventListener?.("pagehide", finish);
      globalThis.removeEventListener?.("offline", finish);
      page?.removeEventListener?.("freeze", finish);
      page?.removeEventListener?.("visibilitychange", onVisibility);
      resolve();
    };
    const onVisibility = () => { if (page.hidden) finish(); };
    const timer = setTimeout(finish, 500);
    globalThis.addEventListener?.("pagehide", finish);
    globalThis.addEventListener?.("offline", finish);
    page?.addEventListener?.("freeze", finish);
    page?.addEventListener?.("visibilitychange", onVisibility);
    void Promise.allSettled(reads).then(finish);
  });
}
