// What the pushes wrote while a pass was out reading (#142).
//
// A pass holds its subscriptions before it asks for anything
// (core/cacheSync.js), so whatever changes after a read is asked is pushed.
// That closes the gap the bridge leaves — it records a change only for the
// subscriptions it holds when the change happens — and opens a race in its
// place: a push can land before the read it overtook is written, and the read
// is then the older word. So every push marks the record it wrote, a read
// takes the fence before it asks, and a read writes only where no push has
// marked the record since.
//
// A push that takes an entity off the board is the newer word on every record
// under it, not only on its row: a read of its status or its tree that was out
// when it went would otherwise write the entity's data back under nothing.
//
// Held in memory only, one mark per record a push has touched: a read never
// outlives the tab that asked it, and the sync layer forgets them all when it
// stands down.

let pushes = 0;
const gitDeliveries = new Map(); // checkout → its latest Git delivery, including invalidations
const marks = new Map(); // record address → the latest push that touched it
const entityChanges = new Map(); // entity → its latest cache change or push
const invalidations = new Map(); // entity data lifetime, independent of board membership
const removals = new Map(); // entity → the latest push that took it away

const markKey = ({ deviceId, entityId, kind, sub = "" }) => JSON.stringify([deviceId, entityId, kind, sub]);
const entityKey = ({ deviceId, entityId }) => JSON.stringify([deviceId, entityId]);

/** A Git hint can supersede an older fallback before writing any data. Its
 * delivery guard orders those reads independently of the records they repair. */
export function noteGitDelivery(address) {
  const key = entityKey(address);
  const delivery = ++pushes;
  gitDeliveries.set(key, delivery);
  return () => gitDeliveries.get(key) === delivery;
}

/** Where the pushes stand now: what a read takes before it asks. */
export const pushFence = () => pushes;

/** A push wrote this record — or took it away, with the entity it belonged to. */
export function notePush(address, { removed = false } = {}) {
  pushes += 1;
  marks.set(markKey(address), { at: pushes, removed });
  entityChanges.set(entityKey(address), pushes);
  if (removed) removals.set(entityKey(address), pushes);
}

/** Eviction ends outstanding readers without removing the retained feed row. */
export function invalidateEntityData(address) {
  invalidations.set(entityKey(address), ++pushes);
}

export const entityDataInvalidatedSince = (address, fence) =>
  (invalidations.get(entityKey(address)) || 0) > fence;

/** Whether a push took this record's entity off the board after the fence. */
export const removedSince = (address, fence) => (removals.get(entityKey(address)) || 0) > fence;

/** Cleanup observes the cache boundary, including merges and reads completing
 * invalidations. This is separate from per-record push/response ordering. */
export function noteEntityCacheChange(address) {
  entityChanges.set(entityKey(address), ++pushes);
}

export const entityChangedSince = (address, fence) => (entityChanges.get(entityKey(address)) || 0) > fence;

/** What a push did to this record after the fence — wrote it, or took its
 *  entity away — or null where none did. */
export function pushedSince(address, fence) {
  const mark = marks.get(markKey(address));
  if (mark && mark.at > fence) return mark;
  return removedSince(address, fence) ? { at: removals.get(entityKey(address)), removed: true } : null;
}

/** The sync layer stood down: no read it asked will be written. */
export function forgetPushes() {
  gitDeliveries.clear();
  marks.clear();
  entityChanges.clear();
  removals.clear();
  invalidations.clear();
}
