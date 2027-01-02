import { cachedWriteOf, deleteCached, mergeCachedAtomically, mergeCachedIfUnwritten, readCanonicalCached, recordWriteOf, subscribeCache } from "./localCache.js";
import { followThreadEvents, matchesResource } from "./liveThreadWatch.js";
import { nextWatchId, removeWatch } from "./liveWatchRegistration.js";

/** Install the interest before reading the independent view it describes. */
export function followProjectedView({ session, address, active, definition, apply, onFailure, threadId, bootstrap }) {
  const watch = session?.watchStream;
  if (!watch?.carriedData) return null;
  const clear = () => deleteCached([address], { still: active });
  const id = nextWatchId(session);
  const live = definition
    ? followReadView({ id, session, watch, address, active, definition, apply, onFailure, clear })
    : followThreadEvents({
      id, watch, threadId, active, bootstrap, clear,
      subscribe: (accept) => session.onPush(accept),
      observe: (accept) => subscribeCache(address, accept),
      current: async () => {
        const record = await readCanonicalCached(address);
        return { value: record?.value, stamp: cachedWriteOf(record) };
      },
      write: (merge, stamp) => stamp === undefined
        ? mergeCachedAtomically(address, merge) : mergeCachedIfUnwritten(address, stamp, merge),
    });
  const stop = session.onClose?.(() => live.dispose());
  return { ready: live.ready, active: () => live.stands(), dispose() { stop?.(); return live.dispose(); } };
}

function followReadView({ id, session, watch, address, active, definition, apply, onFailure, clear }) {
  const { field, resource, target, validData } = definition;
  const route = `/v2/subscriptions/${id}`;
  const binding = { binding: watch.binding };
  const abort = new AbortController();
  let registration, closed;
  const stands = () => !abort.signal.aborted && active();
  const stored = (held) => held?.[field]?.databaseId === watch.databaseId && held[field].resource === resource ? held[field].cursor : null;
  const current = () => readCanonicalCached(address);
  const dispose = () => {
    if (abort.signal.aborted) return closed;
    abort.abort();
    stop();
    closed = removeWatch(watch, route, binding, registration);
    return closed;
  };
  const fail = (error) => {
    if (stands()) {
      if ([401, 403].includes(error?.httpStatus)) void clear();
      else onFailure?.();
    }
    dispose();
  };
  const commit = (before, data, cursor, snapshot, atWrite) => mergeCachedAtomically(address, (held) => {
    if (!stands() || stored(held) !== before) return null;
    const replace = Boolean(held?.[field]?.databaseId && held[field].databaseId !== watch.databaseId);
    const value = apply(held, data, cursor, watch.databaseId, replace, snapshot);
    return value && { ...value, [field]: { databaseId: watch.databaseId, resource, cursor } };
  }, { atWrite });
  async function recover() {
    while (stands()) {
      const held = await current();
      const before = stored(held?.value);
      const written = recordWriteOf(held);
      const data = await watch.request(resource, "GET", undefined, { signal: abort.signal });
      if (!validData(data) || !isCursor(data.sync_cursor)) throw new Error("Unexpected application view");
      if (await commit(before, data, data.sync_cursor, true, written) || !stands()) return;
      if (recordWriteOf(await current()) === written) throw new Error("Could not save the application view");
    }
  }
  async function start() {
    try {
      registration = watch.request(route, "PUT", target, { ...binding, createOnly: true });
      const response = await registration;
      if (!stands()) { void dispose(); return false; }
      if (!matchesResource(response?.read, resource)) throw new Error("Unexpected application resource");
      await recover();
      return stands();
    } catch (error) {
      fail(error);
      return false;
    }
  }
  const stop = session.onPush((event) => {
    if (!stands() || event?.type !== "changed" || event.subscription !== id || !matchesResource(event.resource, resource)) return;
    serial = serial.then(async () => {
      if (!stands()) return;
      if (isCursor(event.before) && isCursor(event.after) && validData(event.data)
          && await commit(event.before, event.data, event.after, false)) return;
      await recover();
    }).catch(fail);
    return serial;
  });
  const ready = start();
  let serial = ready;
  return { ready, stands, dispose };
}

const isCursor = (value) => typeof value === "string" && value.length > 0 && value.length <= 1024;

export function patchViewItems(items, updates, removed) {
  const selected = new Map(items.map((item) => [item.id, item]));
  for (const id of removed) selected.delete(id);
  for (const item of updates) selected.set(item.id, item);
  return [...selected.values()];
}

export const validViewItems = (data) => Array.isArray(data?.items) && data.items.every((item) => typeof item?.id === "string");
