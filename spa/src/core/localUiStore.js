// The local UI store: unsent drafts, folds, menus and the other `ui-*` state a
// view keeps on this browser (core/localUiState.js is its only writer).
//
// It is its own IndexedDB database, versioned apart from the replica cache
// (core/localCache.js). The replica is disposable — a schema bump rebuilds it,
// the lifetime sweeps and evictions trim it, and an older tab that meets a
// newer replica version deletes the whole replica database — and none of that
// can reach this one. Nothing here is a copy of anything the bridge holds, so
// nothing here may be dropped to be refilled.
// Confirmed owner deletion is separate: core/uiDraftLifetime.js retires only
// captured drafts whose workspace or conversation no longer exists.
//
// Builds before this store kept `ui-*` records in the replica store. They are
// carried here, each only while it is newer than what this store holds, and
// then removed from the replica store: once at the first use in a page, and
// again whenever another tab — one still running such a build — announces a
// `ui-*` write there. The replica upgrade keeps them until they are carried.

import { abortForError, createIdbDatabase, putOrAbort } from "./idbDatabase.js";
import { addressOfParts, createAnnouncer, partsOfKey, prefixRange, recordKey, writeStamp } from "./idbRecords.js";
import { cachedUiRecords, deleteCachedIfUnwritten, recordWriteOf, subscribeCache } from "./localCache.js";

const DB_NAME = "build-ui";
// v1: one store of records keyed as the replica keys them. A later format
// migrates what is here; it never starts this store cold.
const DB_VERSION = 1;
const STORE = "records";
const RETIRED_UI_KIND = "retired-conversation-ui";
const retirementPrefix = "||retired-conversation-ui|";

export const UI_STORE_DIAGNOSTIC = "local-ui-store";

function upgrade(request) {
  const db = request.result;
  if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
}

const database = createIdbDatabase({
  name: DB_NAME, version: DB_VERSION, store: STORE, upgrade, diagnostic: UI_STORE_DIAGNOSTIC, label: "local UI store",
});
const { announce, subscribe } = createAnnouncer("build-ui");

const oldOrLegacySub = (sub, legacy, threadId) => sub === legacy || sub === `${legacy}:${threadId}`;

const conversationDraft = (address, scope) => address.deviceId === scope.deviceId
  && address.entityId === scope.conversationId && address.kind === "ui-draft"
  && (address.sub === `chat:agent:${scope.entityId}:${scope.agentId}`
    || (address.sub?.startsWith("chat:agent:") && address.sub.endsWith(`:${scope.threadId}`)));

const conversationRuns = (address, scope) => address.deviceId === scope.deviceId
  && address.entityId === scope.entityId && address.kind === "ui-fold"
  && oldOrLegacySub(address.sub, `thread:${scope.agentId}`, scope.threadId);

const conversationMenu = (address, scope) => {
  const owner = `${scope.entityId}:${scope.agentId}`;
  if (address.deviceId !== "" && address.deviceId !== scope.deviceId) return false;
  if (address.entityId !== owner && address.entityId !== `${owner}:${scope.threadId}`) return false;
  return (address.kind === "ui-menu" && ["agent-surfaces:", "composer:model"].includes(address.sub))
    || (address.kind === "ui-fold" && address.sub?.startsWith("surface-viewer:"));
};

/** Only transient records of the retired generation. Detail/filter preferences
 * belong to the retained agent and survive a cleared conversation. */
export const conversationUiRecordBelongsTo = (address, scope) => conversationDraft(address, scope)
  || conversationRuns(address, scope) || conversationMenu(address, scope);

const retirementAddress = (scope) => ({
  deviceId: "", entityId: "", kind: RETIRED_UI_KIND, sub: JSON.stringify(scope),
});

/** The retirement check and write share a transaction. A late writer in another
 * tab cannot race the notification and recreate a deleted draft. The markers
 * contain identities only and leave with the account reset. */
function unlessRetired(store, address, write, retired = () => {}) {
  const request = store.openCursor(prefixRange(retirementPrefix));
  request.onsuccess = () => {
    const cursor = request.result;
    if (!cursor) { write(); return; }
    if (conversationUiRecordBelongsTo(address, cursor.value.value)) { retired(); return; }
    cursor.continue();
  };
}

export function conversationUiRecordIsRetired(address) {
  let retired = false;
  return database.read("readonly", (store) => {
    retired = false;
    unlessRetired(store, address, () => {}, () => { retired = true; });
    return null;
  }).then(() => retired);
}

/** A marker announcement identifies the retired scope; listeners retire their
 * local writers and journals before any ordinary deletion announcement. */
export function subscribeConversationUiRetirements(listener) {
  return subscribe({ deviceId: "", entityId: "", kind: RETIRED_UI_KIND }, (address) => {
    if (!address.sub) return;
    try { listener(JSON.parse(address.sub)); } catch { /* Ignore an invalid announcement. */ }
  });
}

export async function deleteConversationUiRecords(scope, { preserveDraft = false } = {}) {
  const marker = retirementAddress(scope);
  let removed = [];
  const wrote = await database.write((store) => {
    removed = [];
    store.put({ ...writeStamp(), value: scope }, recordKey(marker));
    const request = store.openCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      const address = addressOfParts(partsOfKey(cursor.key));
      if (conversationUiRecordBelongsTo(address, scope) && !(preserveDraft && conversationDraft(address, scope))) {
        cursor.delete();
        removed.push(cursor.key);
      }
      cursor.continue();
    };
    return null;
  });
  if (!wrote) return;
  announce(partsOfKey(recordKey(marker)));
  for (const key of removed) announce(partsOfKey(key));
}

/** For tests: a faster recovery schedule. Answers the one it replaced. */
export const setUiStoreRecoveryTiming = (next) => database.setRecoveryTiming(next);

// ─── Carrying the replica store's `ui-*` records across ──────────────────────

let adopting = Promise.resolve(0);
let firstAdoption = null;
/** Raised by every wipe. A carry pass that read the replica store before a
 *  wipe holds the last account's records, and writes none of them after. */
let wipes = 0;

/** How long a read waits for the page's first carry pass. A mount that read
 *  before a carried draft arrived would paint an empty composer, and the
 *  first keystroke typed into it is newer than the draft it replaces. The
 *  wait is bounded because the replica may be away (a resume, a stand-down):
 *  past it the read goes ahead, and a draft carried later is announced. */
const FIRST_ADOPTION_WAIT_MS = 1500;

/** Whether `candidate` is newer than `current`: the same writer by its edit
 *  sequence, any other by the time it was written, ties left alone. */
const isNewer = (candidate, current) => !current || (current.source && current.source === candidate.source
  ? (Number(current.sequence) || 0) < (Number(candidate.sequence) || 0)
  : (Number(current.at) || 0) < (Number(candidate.at) || 0));

/** Put each carried record that is newer than what is here, in one
 *  transaction, unless a wipe came after `wipedAt`. Answers the keys it put,
 *  or null when nothing committed. */
function putNewer(entries, wipedAt) {
  const put = [];
  return database.write((store) => {
    put.length = 0;
    // A wipe's transaction is created when it is asked for, so one asked for
    // before this callback runs clears after nothing this pass puts.
    if (wipes !== wipedAt) return null;
    for (const { address, record } of entries) {
      const key = recordKey(address);
      const current = store.get(key);
      current.onsuccess = () => {
        if (!isNewer(record, current.result)) return;
        unlessRetired(store, address, () => {
          if (putOrAbort(store, record, key)) put.push(key);
        });
      };
    }
    return null;
  }, true).then((committed) => (committed ? put : null));
}

async function adoptOnce() {
  const wipedAt = wipes;
  const entries = (await cachedUiRecords()).filter((entry) => entry.record);
  if (!entries.length || wipes !== wipedAt) return 0;
  const put = await putNewer(entries, wipedAt);
  // Nothing leaves the replica store until this store has committed it.
  if (!put) return 0;
  for (const key of put) announce(partsOfKey(key));
  await deleteCachedIfUnwritten(entries);
  return put.length;
}

/** Carry every `ui-*` record the replica store holds into this store, where
 *  it is newer, and out of the replica store. One pass at a time. Answers how
 *  many it put here. */
export function adoptCachedUiRecords() {
  const next = adopting.then(adoptOnce, adoptOnce);
  adopting = next.catch(() => 0);
  return next;
}

/** Start carrying: now, and on every `ui-*` write another tab announces on
 *  the replica's channel. Answers the page's first pass, which reads wait on
 *  (bounded); a later pass is announced, and the view watching that address
 *  repaints from here. */
function watchReplica() {
  if (firstAdoption) return firstAdoption;
  subscribeCache({}, (address) => {
    if (address.kind?.startsWith("ui-")) void adoptCachedUiRecords();
  });
  const adopted = adoptCachedUiRecords().catch(() => 0);
  firstAdoption = Promise.race([adopted, new Promise((resolve) => {
    const timer = setTimeout(resolve, FIRST_ADOPTION_WAIT_MS);
    timer?.unref?.();
  })]);
  return firstAdoption;
}

// ─── Records ─────────────────────────────────────────────────────────────────

/** Read one record: `{ at, value, … }`, or undefined. */
export async function readUiRecord(address, { strict = false, waitForRecovery = false } = {}) {
  await watchReplica();
  const get = (store) => store.get(recordKey(address));
  if (!strict) return database.read("readonly", get);
  const outcome = await database.transact("readonly", get, waitForRecovery);
  if (outcome.committed) return outcome.result;
  const error = new Error("Local settings could not be read.");
  // Exhausting one round of retries still leaves the database recoverable.
  if (outcome.unavailable && !outcome.exhausted) error.code = "storage_unavailable";
  throw error;
}

/** Read related settings in one snapshot, with the same failure semantics as a strict read. */
export async function readUiValues(addresses) {
  await watchReplica();
  let values;
  const outcome = await database.transact("readonly", (store) => {
    withValues(store, addresses, (held) => { values = held; });
    return null;
  }, false);
  if (!outcome.committed) throw new Error("Local settings could not be read.");
  return values;
}

/** Capture this device's drafts before asking for their owners. Never infer
 * deletion from the absence of a replica: only the sync layer's successful
 * ownership lists may decide which of these candidates can go. */
export async function uiDraftRecords(deviceId) {
  await watchReplica();
  let entries = [];
  await database.read("readonly", (store) => {
    entries = [];
    const request = store.openCursor(prefixRange(`${encodeURIComponent(deviceId)}|`));
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      const address = addressOfParts(partsOfKey(cursor.key));
      if (address.kind === "ui-draft") entries.push({ address, record: cursor.value });
      cursor.continue();
    };
    return null;
  });
  return entries;
}

/** Remove only the captured writes whose owners were confirmed gone. A newer
 * edit in any tab wins, including one with the same timestamp. The guard is
 * checked in the transaction, after any wait for database recovery. */
export async function deleteUiDraftsIfUnwritten(entries, active) {
  if (!entries.length) return;
  let removed = [];
  const wrote = await database.write((store) => {
    removed = [];
    for (const { address, record } of entries) {
      if (address.kind !== "ui-draft") continue;
      const key = recordKey(address);
      const request = store.get(key);
      request.onsuccess = () => {
        if (!active() || recordWriteOf(request.result) !== recordWriteOf(record)) return;
        store.delete(key);
        removed.push(key);
      };
    }
    return null;
  });
  if (wrote) for (const key of removed) announce(partsOfKey(key));
}

/** Continue with the values held at `addresses`, read in this transaction. */
function withValues(store, addresses, next, values = []) {
  if (values.length === addresses.length) { next(values); return; }
  const request = store.get(recordKey(addresses[values.length]));
  request.onsuccess = () => withValues(store, addresses, next, [...values, request.result?.value]);
}

/** Write one record, stamped with when — and, for a UI writer, its owner and
 *  edit sequence, which order the page-exit journal's replay. `merge` also
 *  gets the values held at `related`, so what another tab committed there
 *  cannot be missed between a check and this write. */
export function writeUiRecord(address, value, { source, sequence, active = () => true, merge, related = [] } = {}) {
  watchReplica();
  const key = recordKey(address);
  const record = { ...writeStamp(), value, ...(source ? { source, sequence } : {}) };
  return database.write((store) => {
    unlessRetired(store, address, () => {
      if (!merge) {
        if (active()) store.put(record, key);
        return;
      }
      withValues(store, [address, ...related], ([held, ...relatedValues]) => {
        if (active()) store.put({ ...record, value: merge(held, value, relatedValues) }, key);
      });
    });
    return null;
  }).then((wrote) => {
    if (wrote) announce(partsOfKey(key));
    return wrote;
  });
}

/** Merge interaction state in one transaction so concurrent tabs cannot
 * replace each other's edits. An account reset fences queued updates. */
export async function updateUiRecord(address, update, active = () => true) {
  const started = wipes;
  await watchReplica();
  const key = recordKey(address);
  let applied = false;
  const committed = await database.write((store) => {
    applied = false;
    const current = store.get(key);
    current.onsuccess = () => {
      if (started !== wipes || !active()) return;
      const value = update(current.result?.value);
      applied = putOrAbort(store, { ...writeStamp(), value }, key);
    };
    return null;
  });
  if (committed && applied) announce(partsOfKey(key));
  return Boolean(committed && applied);
}

/** Update related settings atomically. An undefined entry keeps its record. */
export async function updateUiRecords(addresses, update, active) {
  const started = wipes;
  await watchReplica();
  const keys = addresses.map(recordKey);
  let updated = [];
  const committed = await database.write((store) => {
    updated = [];
    withValues(store, addresses, (values) => {
      if (started !== wipes || !active()) return;
      try {
        const changes = update(values) ?? [];
        for (const [index, value] of changes.entries()) {
          if (value === undefined) continue;
          const key = keys[index];
          if (!putOrAbort(store, { ...writeStamp(), value }, key)) return;
          updated.push(key);
        }
      } catch (error) {
        abortForError(store, error);
      }
    });
    return null;
  });
  if (committed) for (const key of updated) announce(partsOfKey(key));
  return Boolean(committed && updated.length);
}

/** Clear a sent draft only while the write captured before sending is still
 * current. Another tab's edit is protected by the comparison in this same
 * readwrite transaction. */
export function writeUiRecordIfUnwritten(address, captured, value, active = () => true) {
  if (!captured) return Promise.resolve(false);
  const key = recordKey(address);
  let applied = false;
  return database.write((store) => {
    applied = false;
    const current = store.get(key);
    current.onsuccess = () => {
      if (recordWriteOf(current.result) !== recordWriteOf(captured)) return;
      unlessRetired(store, address, () => {
        if (active()) applied = putOrAbort(store, { ...writeStamp(), value }, key);
      });
    };
    return null;
  }).then((committed) => {
    if (committed && applied) announce(partsOfKey(key));
    return Boolean(committed && applied);
  });
}

/** Remove a completed interaction only if the captured record is still current.
 * A newer attempt in another tab must survive an older completion. */
export function deleteUiRecordIfUnwritten(address, captured) {
  if (!captured) return Promise.resolve(false);
  const key = recordKey(address);
  let applied = false;
  return database.write((store) => {
    applied = false;
    const current = store.get(key);
    current.onsuccess = () => {
      if (recordWriteOf(current.result) !== recordWriteOf(captured)) return;
      store.delete(key);
      applied = true;
    };
    return null;
  }).then((committed) => {
    if (committed && applied) announce(partsOfKey(key));
    return Boolean(committed && applied);
  });
}

/** Replay one page-exit edit only if it is still the newest edit. The get
 * and conditional put share a readwrite transaction, so another tab cannot
 * insert a newer record between the comparison and the write. A same-owner
 * in-flight write made just before page exit is ordered by edit sequence;
 * other writers are ordered by timestamp, with ties left untouched. */
export function writeUiRecordIfNewer(address, value, { at, source, sequence, active = () => true, merge }) {
  if (!Number.isFinite(at) || !source || !Number.isFinite(sequence)) return Promise.resolve(false);
  watchReplica();
  const key = recordKey(address);
  let applied = false;
  return database.write((store) => {
    applied = false;
    const current = store.get(key);
    current.onsuccess = () => {
      if (!isNewer({ at, source, sequence }, current.result)) return;
      unlessRetired(store, address, () => {
        if (!active()) return;
        applied = putOrAbort(store, { ...writeStamp(), value: merge ? merge(current.result?.value, value) : value, source, sequence }, key);
      });
    };
    return null;
  }).then((committed) => {
    if (committed && applied) announce(partsOfKey(key));
    return Boolean(committed && applied);
  });
}

/** Hear every write at or under `prefixAddress`, from this tab and the
 *  others. Answers the way to stop listening. */
export function subscribeUiRecords(prefixAddress, listener) {
  watchReplica();
  return subscribe(prefixAddress, listener);
}

/** Account reset erases UI state and HTTPS grant hints. Only the account-keyed
 *  device address, paired fingerprint, transport choice, disclosure and voice preferences survive. */
export function wipeUiRecords() {
  wipes += 1;
  return database.write((store) => {
    const scan = store.openCursor();
    scan.onsuccess = () => {
      const cursor = scan.result;
      if (!cursor) return;
      const settings = retainedHttpSettings(cursor) || retainedConnectionChoices(cursor) || retainedHostedNotice(cursor) || retainedVoiceSettings(cursor);
      if (settings) cursor.update(settings);
      else cursor.delete();
      cursor.continue();
    };
    return null;
  }).then((wrote) => {
    if (wrote) announce([]);
  });
}

function retainedConnectionChoices(cursor) {
  const [device, account, kind, sub] = partsOfKey(cursor.key);
  if (!device && account && kind === "ui-connection-choices" && sub === "account%3A") return cursor.value;
  return null;
}

function retainedHostedNotice(cursor) {
  const [device, account, kind, sub] = partsOfKey(cursor.key);
  if (!device && account && kind === "ui-hosted-https-notice" && /^account%3A[1-9]\d*$/.test(sub)
    && cursor.value?.value === true) return cursor.value;
  return null;
}

function retainedHttpSettings(cursor) {
  const [device, entity, kind, sub] = partsOfKey(cursor.key);
  const value = cursor.value?.value;
  if (device !== "" || kind !== "ui-http-connections" || sub !== "account%3A" || !entity || value?.accountId !== entity
    || !Array.isArray(value.connections)) return null;
  const connections = value.connections.slice(0, 16).filter(validRetainedAddress).map(({ deviceId, origin, selected, fingerprint }) => ({
    deviceId, origin, selected, ...(fingerprint && { fingerprint }),
  }));
  return { ...writeStamp(), value: { accountId: entity, connections } };
}

function validRetainedAddress(value) {
  return value && typeof value.deviceId === "string" && value.deviceId.length <= 128
    && typeof value.origin === "string" && value.origin.length <= 2048 && ["http", "webrtc"].includes(value.selected)
    && (value.fingerprint === undefined || typeof value.fingerprint === "string" && value.fingerprint.length <= 128);
}

function retainedVoiceSettings(cursor) {
  const [device, account, kind, sub] = partsOfKey(cursor.key);
  if (!device && account && kind === "ui-voice-agent" && sub === "account%3A") return cursor.value;
  return null;
}
