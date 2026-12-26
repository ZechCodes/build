// Local interaction state uses the same address → write → announcement → read
// path as bridge records, in its own store (core/localUiStore.js) that no
// replica schema bump, sweep or eviction reaches. A view owns its address and
// decides how to paint it. The helper never hands a proposed value straight
// to the painter.

import {
  conversationUiRecordBelongsTo, conversationUiRecordIsRetired, deleteConversationUiRecords,
  readUiRecord, subscribeConversationUiRetirements, subscribeUiRecords, updateUiRecord, writeUiRecord, writeUiRecordIfNewer,
} from "./localUiStore.js";

// IndexedDB cannot finish a new transaction once the document is torn down.
// A page exit puts only its unfinished draft in this tab's synchronous journal;
// the next mount commits that entry to IndexedDB before its first paint.
const PENDING_PREFIX = "build.ui.pending:";
export const UI_JOURNAL_ENTRY_MAX_BYTES = 64 * 1024;
export const UI_JOURNAL_TOTAL_MAX_BYTES = 256 * 1024;
const TAB_PREFIX = "build.ui.tab:";
const storageKey = (prefix, address) => `${prefix}${JSON.stringify([
  address.deviceId || "", address.entityId || "", address.kind || "", address.sub || "",
])}`;
const pendingKey = (address) => storageKey(PENDING_PREFIX, address);
const bytes = (text) => new TextEncoder().encode(text).length;
const storageEntries = (storage, prefix) => Array.from({ length: storage.length }, (_, index) => storage.key(index))
  .filter((key) => key?.startsWith(prefix));
const pendingEntries = (storage) => storageEntries(storage, PENDING_PREFIX);
const clearJournal = (storage) => pendingEntries(storage).forEach((key) => storage.removeItem(key));
const isBinary = (value) => value instanceof ArrayBuffer || ArrayBuffer.isView(value)
  || (globalThis.Blob && value instanceof Blob);
const isBodyKey = (key) => /^(content_b64|content_base64|data_url|dataurl|patch|diff|hunks|file_body|file_content|filecontent)$/i.test(key);
// This small journal is only for interaction state. Neither a file/diff body
// nor a live binary resource belongs in session storage, even briefly.
const hasBody = (value) => {
  const stack = [value];
  const seen = new Set();
  while (stack.length) {
    const item = stack.pop();
    if (!item || typeof item !== "object") continue;
    if (isBinary(item)) return true;
    if (seen.has(item)) continue;
    seen.add(item);
    for (const [key, nested] of Object.entries(item)) {
      if (isBodyKey(key)) return true;
      stack.push(nested);
    }
  }
  return false;
};
const journalTotalBytes = (storage) => pendingEntries(storage).reduce((sum, entryKey) => {
  const held = storage.getItem(entryKey) || "";
  return sum + bytes(entryKey) + (held.length > UI_JOURNAL_TOTAL_MAX_BYTES ? UI_JOURNAL_TOTAL_MAX_BYTES + 1 : bytes(held));
}, 0);
const validEntry = (entry) => entry && Number.isFinite(entry.at) && entry.source
  && Number.isFinite(entry.sequence) && !hasBody(entry.value);
const readPendingFromStorage = (storage, key) => {
  const raw = storage?.getItem(key);
  if (raw === null || raw === undefined) return undefined;
  if (journalTotalBytes(storage) > UI_JOURNAL_TOTAL_MAX_BYTES) {
    clearJournal(storage);
    return undefined;
  }
  if (raw.length > UI_JOURNAL_ENTRY_MAX_BYTES || bytes(raw) > UI_JOURNAL_ENTRY_MAX_BYTES) {
    storage.removeItem(key);
    return undefined;
  }
  const entry = JSON.parse(raw);
  if (validEntry(entry)) return entry;
  storage.removeItem(key);
  return undefined;
};
const readPending = (address) => {
  if (!address.kind?.startsWith("ui-")) return undefined;
  const key = pendingKey(address);
  try {
    return readPendingFromStorage(globalThis.sessionStorage, key);
  } catch {
    try { globalThis.sessionStorage?.removeItem(key); } catch { /* Storage may be refused. */ }
    return undefined;
  }
};
const uiWriterId = () => globalThis.crypto?.randomUUID?.() || `${Date.now()}:${Math.random()}`;
const journalFor = (address, debounceMs, enabled = debounceMs > 0) => ({
  enabled, pending: enabled ? readPending(address) : undefined,
});
const journalFits = (storage, key, raw) => {
  if (raw.length > UI_JOURNAL_ENTRY_MAX_BYTES || bytes(raw) > UI_JOURNAL_ENTRY_MAX_BYTES) return false;
  const otherBytes = pendingEntries(storage).filter((entryKey) => entryKey !== key)
    .reduce((sum, entryKey) => sum + bytes(entryKey) + bytes(storage.getItem(entryKey) || ""), 0);
  return otherBytes + bytes(key) + bytes(raw) <= UI_JOURNAL_TOTAL_MAX_BYTES;
};
const holdPending = (address, value, source, sequence, at) => {
  const key = pendingKey(address);
  try {
    if (!address.kind?.startsWith("ui-") || hasBody(value)) {
      globalThis.sessionStorage?.removeItem(key);
      return;
    }
    const storage = globalThis.sessionStorage;
    const raw = JSON.stringify({ at, source, sequence, value });
    if (!journalFits(storage, key, raw)) {
      storage.removeItem(key);
      return;
    }
    storage.setItem(key, raw);
  } catch {
    try { globalThis.sessionStorage?.removeItem(key); } catch { /* Storage may be refused. */ }
  }
};
const releasePending = (address) => {
  try { globalThis.sessionStorage?.removeItem(pendingKey(address)); } catch { /* Storage may be refused. */ }
};

// Like the previous destination in navigationVisits, a tab's own place
// survives a reload without following another tab's navigation. Only compact
// UI choices and IDs belong here. The browser default stays in build-ui.
export function readTabUiState(address) {
  try {
    const raw = globalThis.sessionStorage?.getItem(storageKey(TAB_PREFIX, address));
    return raw ? JSON.parse(raw) : undefined;
  } catch { return undefined; }
}

export function writeTabUiState(address, value) {
  try {
    const raw = JSON.stringify(value);
    if (hasBody(value) || bytes(raw) > UI_JOURNAL_ENTRY_MAX_BYTES) return;
    globalThis.sessionStorage?.setItem(storageKey(TAB_PREFIX, address), raw);
  } catch { /* Storage may be refused. */ }
}

// A newly opened window can inherit its opener's sessionStorage. As in
// navigationVisits, only a returning document owns that copy.
export async function initialUiState(address) {
  const fresh = globalThis.performance?.getEntriesByType?.("navigation")?.[0]?.type === "navigate";
  const tab = fresh ? undefined : readTabUiState(address);
  return { value: tab ?? (await readUiRecord(address))?.value, fromTab: tab != null };
}

const liveWriters = new Set();

/** Account reset retires pending writers before the UI store is wiped. A
 * journal already saved for page exit belongs to that account too. */
export function resetUiWriters() {
  for (const writer of [...liveWriters]) writer.discard();
  try {
    const storage = globalThis.sessionStorage;
    clearJournal(storage);
    for (const key of storageEntries(storage, TAB_PREFIX)) storage.removeItem(key);
  } catch { /* Storage may be refused. */ }
}

const pendingAddress = (key) => {
  try {
    const [deviceId, entityId, kind, sub] = JSON.parse(key.slice(PENDING_PREFIX.length));
    return { deviceId, entityId, kind, sub };
  } catch { return null; }
};

const retireConversationWriters = (scope) => {
  for (const writer of [...liveWriters]) {
    if (conversationUiRecordBelongsTo(writer.address, scope)) writer.discard();
  }
  try {
    const storage = globalThis.sessionStorage;
    for (const key of pendingEntries(storage)) {
      const address = pendingAddress(key);
      if (address && conversationUiRecordBelongsTo(address, scope)) storage.removeItem(key);
    }
  } catch { /* Storage may be refused. */ }
};
subscribeConversationUiRetirements(retireConversationWriters);

/** Called after an authoritative conversation generation switch. Retire local
 * writers and persist the cross-tab write fence. Automatic repair keeps the
 * old saved draft available for migration. */
export async function purgeConversationUiRecords(scope, options) {
  if (![scope?.deviceId, scope?.entityId, scope?.agentId, scope?.conversationId, scope?.threadId]
    .every((value) => typeof value === "string" && value.length > 0)) return;
  retireConversationWriters(scope);
  await deleteConversationUiRecords(scope, options);
}

export const uiAddress = ({ deviceId = "", entityId = "", view, kind, sub = "" }) => ({
  deviceId,
  entityId,
  kind: `ui-${kind}`,
  sub: `${view}:${sub}`,
});

export const updateUiState = (address, update, active) => updateUiRecord(address, update, active);

/** How a watched record is saved: a commit, and the replay of one that a page
 * exit left in the journal. */
const NEWEST_WINS = Object.freeze({
  write: (...edit) => writeUiRecord(...edit),
  replay: (...edit) => writeUiRecordIfNewer(...edit),
});

/** Watch one local record. `ready` is the mount's cache read; `write` waits for
 * the committed write and its announced readback. Drafts use `schedule`, then
 * `flush` on send or teardown so the last keystroke cannot be stranded.
 * `active` fences reads, queued writes and page-exit replay after ownership
 * changes, without altering the persisted address. `store` replaces the way
 * values are saved. Patch writers may also combine pending edits. Enable
 * `journal` for immediate writes that must survive a reload before commit. */
export function watchUiState(address, paint, {
  debounceMs = 0, journal: onExit, active = () => true, store = NEWEST_WINS, combine = (_, value) => value, observe,
} = {}) {
  const source = uiWriterId();
  let disposed = false;
  let discarded = false;
  let pending;
  let pendingAt;
  let timer;
  let writes = Promise.resolve();
  let reads = Promise.resolve();
  let revision = 0;
  let dirty = false;
  let unresolved;
  let unresolvedAt;
  let retry;
  let painted;
  const writerActive = () => !discarded && active();
  const render = (value) => { painted = value; paint(value); };
  const renderUnstored = (value) => render(store.unstored ? store.unstored(painted, value) : value);

  const read = (mountedRevision = revision) => {
    const next = reads.then(async () => {
      const record = await readUiRecord(address);
      if (!disposed && active() && record) {
        observe?.(record.value);
        if (!dirty && mountedRevision === revision) render(record.value);
      }
      return record?.value;
    });
    reads = next.catch(() => {});
    return next;
  };
  const unwatch = subscribeUiRecords(address, () => { void read(); });
  const { enabled: journal, pending: journaled } = journalFor(address, debounceMs, onExit);

  const persist = async (value, sequence) => {
    const edit = retry === undefined ? value : combine(retry, value);
    if (store.retryEdits) retry = edit;
    const wrote = await store.write(address, edit, { source, sequence, active: writerActive });
    if (wrote !== false) retry = undefined;
    return { edit, wrote };
  };

  const newestEdit = (committedRevision) => committedRevision === revision && pending === undefined;
  const paintCommittedEdit = async ({ edit, wrote }, committedRevision) => {
    if (!newestEdit(committedRevision)) return;
    if (wrote === false && store.retryEdits) {
      if (!disposed) renderUnstored(edit);
      return;
    }
    dirty = false;
    const cached = await read();
    if (!newestEdit(committedRevision)) return;
    if (cached !== undefined) {
      unresolved = undefined;
      unresolvedAt = undefined;
      releasePending(address);
    } else if (!disposed) {
      // IndexedDB may be unavailable. Keep the composer usable on this mount.
      renderUnstored(edit);
    }
  };

  const commit = (value, editAt = Date.now()) => {
    if (!writerActive()) return Promise.resolve();
    revision += 1;
    dirty = true;
    unresolved = store.retryEdits ? combine(unresolved, value) : value;
    unresolvedAt = editAt;
    const committedRevision = revision;
    const next = writes.then(async () => {
      if (!writerActive()) return;
      const result = await persist(value, committedRevision);
      if (!writerActive()) return;
      await reads;
      // Announcements from earlier writes can arrive after a newer local edit.
      // Only the newest committed value may repaint the active control.
      await paintCommittedEdit(result, committedRevision);
    });
    writes = next.catch(() => {});
    return next;
  };
  const flush = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    if (pending === undefined) return writes;
    const value = pending;
    const editAt = pendingAt;
    pending = undefined;
    pendingAt = undefined;
    return commit(value, editAt);
  };
  const schedule = (value) => {
    if (!writerActive()) return;
    pending = combine(pending, value);
    pendingAt = Date.now();
    revision += 1; // an in-flight mount read must not erase active typing
    dirty = true;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { void flush().catch(() => {}); }, debounceMs);
  };
  /** Give up an edit that is not saved yet, once a write already under way has
   *  settled. Answers whether there was one. */
  const cancel = async () => {
    const waiting = pending !== undefined;
    if (timer) clearTimeout(timer);
    timer = null;
    pending = undefined;
    pendingAt = undefined;
    await writes;
    if (pending !== undefined) return waiting;
    const unfinished = unresolved !== undefined;
    unresolved = undefined;
    unresolvedAt = undefined;
    retry = undefined;
    dirty = false;
    releasePending(address);
    return waiting || unfinished;
  };
  const flushOnPageExit = () => {
    if (!active()) return;
    const unfinished = pending === undefined ? unresolved : combine(unresolved, pending);
    const editAt = pending === undefined ? unresolvedAt : pendingAt;
    if (unfinished !== undefined) holdPending(address, unfinished, source, revision, editAt);
    if (pending !== undefined) void flush().catch(() => {});
  };
  const flushWhenHidden = () => {
    if (globalThis.document?.visibilityState === "hidden") flushOnPageExit();
  };
  if (journal) {
    globalThis.addEventListener?.("pagehide", flushOnPageExit);
    globalThis.document?.addEventListener?.("visibilitychange", flushWhenHidden);
  }
  const dispose = ({ flushPending = true } = {}) => {
    if (journal) {
      globalThis.removeEventListener?.("pagehide", flushOnPageExit);
      globalThis.document?.removeEventListener?.("visibilitychange", flushWhenHidden);
    }
    if (flushPending) void flush().catch(() => {});
    else {
      discarded = true;
      pending = undefined;
      unresolved = undefined;
      retry = undefined;
      if (timer) clearTimeout(timer);
      releasePending(address);
    }
    disposed = true;
    unwatch();
    liveWriters.delete(writer);
  };
  const writer = { address, discard: () => dispose({ flushPending: false }) };
  liveWriters.add(writer);
  const ready = (async () => {
    if (await conversationUiRecordIsRetired(address)) {
      writer.discard();
      return undefined;
    }
    if (journaled !== undefined && !discarded && active()) {
      await store.replay(address, journaled.value, { ...journaled, active: writerActive });
      releasePending(address);
    }
    return discarded ? undefined : read();
  })();

  return {
    ready,
    refresh: read,
    write(value, { includePending = false } = {}) {
      if (includePending) value = combine(pending, value);
      pending = undefined;
      pendingAt = undefined;
      if (timer) clearTimeout(timer);
      timer = null;
      return commit(value);
    },
    schedule,
    flush,
    cancel,
    settled: () => reads,
    dispose,
  };
}
