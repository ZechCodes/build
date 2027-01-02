import { deleteCached, mergeCachedAtomically, readCached } from "./localCache.js";
import { followThreadEvents } from "./liveThreadWatch.js";

/** Use the same install-before-read and cursor compare as the thread view. */
export function followProjectedView({ session, address, active, definition, apply, onFailure, threadId, unreadAfter, bootstrap = () => true }) {
  const watch = session?.watchStream;
  if (!watch?.carriedData) return null;
  const live = followThreadEvents({
    watch, threadId, unreadAfter, active, definition, bootstrap,
    subscribe: (accept) => session.onPush(accept),
    current: async () => (await readCached(address))?.value,
    write: (merge) => mergeCachedAtomically(address, merge),
    clear: () => deleteCached([address], { still: active }),
    apply, onFailure,
  });
  const stop = session.onClose?.(() => live.dispose());
  return { ready: live.ready, active: () => live.stands(), dispose() { stop?.(); live.dispose(); } };
}

export function patchViewItems(items, updates, removed) {
  const selected = new Map(items.map((item) => [item.id, item]));
  for (const id of removed) selected.delete(id);
  for (const item of updates) selected.set(item.id, item);
  return [...selected.values()];
}

export const validViewItems = (data) => Array.isArray(data?.items) && data.items.every((item) => typeof item?.id === "string");
