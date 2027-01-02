import { isProvisionalItem, latestItemSequence, mergeThreadItems } from "./thread.js";

const isCursor = (value) => typeof value === "string" && value.length > 0 && value.length <= 1024;
const sequence = (value) => Number(value);
const MAX_RECOVERY_PAGES = 128;
const HISTORY_RETRY_MS = 750;

/** One active thread view owns a saved message cursor in the same cache
 * record as its rows. The old watch remains until the caller retires it. */
export function followThreadEvents(options) {
  return new ThreadWatch(options);
}

class ThreadWatch {
  constructor({ watch, threadId, active, bootstrap, subscribe, current, write, clear, definition, apply, onFailure }) {
    this.watch = watch;
    this.definition = definition || threadDefinition(threadId);
    this.apply = apply || ((held, data, _cursor, _databaseId, replace, snapshot) => threadPatch(held, data, threadId, replace, snapshot));
    this.active = active;
    this.bootstrap = bootstrap;
    this.current = current;
    this.write = write;
    this.clear = clear;
    this.onFailure = onFailure;
    this.id = crypto.randomUUID();
    this.route = `/v2/subscriptions/${this.id}`;
    this.resource = this.definition.resource;
    this.options = { binding: watch.binding };
    this.serial = Promise.resolve();
    this.dirty = true;
    this.recovering = true;
    this.abort = new AbortController();
    this.unlisten = subscribe((event) => this.accept(event));
    this.ready = this.install();
  }

  stands() { return !this.abort.signal.aborted && this.active(); }

  async install() {
    try {
      const held = await this.watch.request(this.route, "PUT", this.definition.target, { ...this.options, createOnly: true });
      if (!this.stands()) { this.remove(); return false; }
      if (!threadResourceMatches(held?.read, this.resource)) throw new Error("Unexpected thread resource");
      await this.drain();
      return this.stands();
    } catch (error) {
      this.fail(error);
      return false;
    }
  }

  accept(event) {
    if (!this.stands() || event?.type !== "changed" || event.subscription !== this.id || !threadResourceMatches(event.resource, this.resource)) return;
    if (this.recovering) { this.dirty = true; return; }
    this.serial = this.serial.then(async () => {
      if (!this.stands()) return;
      if (await this.carried(event)) return;
      this.dirty = true;
      await this.drain();
    }).catch((error) => this.fail(error));
    return this.serial;
  }

  carried(event) {
    if (!isCursor(event.before) || !isCursor(event.after) || !this.definition.validData(event.data)) return false;
    return this.write((held) => {
      if (!this.stands() || this.storedCursor(held) !== event.before) return null;
      return this.patch(held, event.data, event.after);
    });
  }

  async drain() {
    this.recovering = true;
    while (this.dirty && this.stands()) {
      this.dirty = false;
      await this.recover();
    }
    this.recovering = false;
  }

  async recover() {
    const held = await this.current();
    const before = this.storedCursor(held);
    const { data, cursor, reset } = await this.readRecovery(before);
    const applied = await this.write((current) => {
      if (!this.stands() || this.storedCursor(current) !== before) return null;
      const saved = current?.[this.definition.field];
      const replace = reset || saved?.databaseId && saved.databaseId !== this.watch.databaseId;
      return this.patch(current, data, cursor, replace, true);
    });
    if (!applied && this.stands()) {
      if (this.storedCursor(await this.current()) === before) throw new Error("Could not save the application view");
      this.dirty = true;
    }
    if (applied && this.definition.changedSince) await this.repairFullHistory();
  }

  storedCursor(held) {
    return this.savedView(held)?.cursor ?? null;
  }

  savedView(held) {
    const saved = held?.[this.definition.field];
    return saved?.databaseId === this.watch.databaseId && saved.resource === this.resource ? saved : null;
  }

  async repairFullHistory() {
    if (!this.stands()) return;
    if (this.historyReading) { this.retryFullHistory(); return; }
    this.historyReading = true;
    try {
      const pending = this.savedView(await this.current())?.pendingTail;
      if (!pending || !this.stands()) return;
      if (!await this.bootstrap() || !await this.clearHistoryRepair(pending)) this.retryFullHistory();
    } finally {
      this.historyReading = false;
    }
  }

  clearHistoryRepair(pending) {
    return this.write((held) => {
      const view = this.savedView(held);
      if (!this.stands() || view?.pendingTail !== pending) return null;
      const { pendingTail: _pending, ...ready } = view;
      return { ...held, [this.definition.field]: ready };
    });
  }

  retryFullHistory() {
    if (!this.stands() || this.historyTimer) return;
    this.historyTimer = setTimeout(() => {
      this.historyTimer = undefined;
      void this.repairFullHistory().catch((error) => this.fail(error));
    }, HISTORY_RETRY_MS);
  }

  patch(held, data, cursor, replace, snapshot) {
    const next = this.apply(held, data, cursor, this.watch.databaseId, replace, snapshot);
    if (!next) return null;
    const pendingTail = snapshot && data.tail ? cursor : this.savedView(held)?.pendingTail;
    return { ...next, [this.definition.field]: { databaseId: this.watch.databaseId, resource: this.resource, cursor,
      ...(pendingTail && { pendingTail }) } };
  }

  async readRecovery(before) {
    if (!this.definition.changedSince) {
      const data = await this.watch.request(this.resource, "GET", undefined, { signal: this.abort.signal });
      if (!this.definition.validData(data) || !isCursor(data.sync_cursor)) throw new Error("Unexpected application view");
      return { data, cursor: data.sync_cursor };
    }
    try { return await this.readPages(before); }
    catch (error) {
      if (!before || error.httpStatus !== 410) throw error;
      const tail = await this.readPages(null);
      return { ...tail, reset: true };
    }
  }

  async readPages(before) {
    const data = { items: [], removed: [] };
    let query = before && `changed_since=${encodeURIComponent(before)}`;
    for (let i = 0; i < MAX_RECOVERY_PAGES && this.stands(); i += 1) {
      const page = await this.watch.request(this.resource + (query ? `?${query}` : ""), "GET", undefined, { signal: this.abort.signal });
      if (!validChanges(page)) throw new Error("Unexpected message page");
      data.items.push(...page.items);
      data.removed.push(...(page.removed || []));
      if (isCursor(page.change_cursor)) {
        return { data: before ? data : { ...data, tail: tailBounds(page) }, cursor: page.change_cursor };
      }
      if (!isCursor(page.next_cursor)) throw new Error("Missing message continuation");
      query = `cursor=${encodeURIComponent(page.next_cursor)}`;
    }
    throw new Error("Thread recovery exceeded its page limit");
  }

  fail(error) {
    if (this.stands()) {
      if ([401, 403].includes(error?.httpStatus)) void this.clear();
      else this.onFailure?.();
    }
    this.dispose();
  }

  remove() {
    void Promise.resolve().then(() => this.watch.request(this.route, "DELETE", undefined, this.options)).catch(() => {});
  }

  dispose() {
    if (this.abort.signal.aborted) return;
    this.abort.abort();
    clearTimeout(this.historyTimer);
    this.unlisten();
    this.remove();
  }
}

function threadResourceMatches(resource, expected) {
  if (typeof resource !== "string") return false;
  try { return decodeURIComponent(resource) === decodeURIComponent(expected); }
  catch { return false; }
}

const threadDefinition = (threadId) => ({
  resource: `/v2/threads/${encodeURIComponent(threadId)}/messages`, field: "v2Messages", changedSince: true,
  target: { topic: "thread", thread_id: threadId, kinds: ["messages", "delivery"] }, validData: validChanges,
});

const validChanges = (data) => Array.isArray(data?.items) && data.items.every(validMessage)
  && (data.removed === undefined || Array.isArray(data.removed) && data.removed.every((id) => typeof id === "string"));
const validMessage = (item) => typeof item?.id === "string" && Number.isSafeInteger(sequence(item.position))
  && sequence(item.position) > 0 && ["agent", "user"].includes(item.author) && typeof item.body === "string";

const tailBounds = (page) => ({
  olderItemsRemain: isCursor(page.next_cursor),
  historyStartSequence: Number(page.history_start_sequence) || undefined,
  thread_generation_revision: Number(page.thread_generation_revision) || 0,
});

function replaceThreadBounds(bounds) {
  return {
    ...bounds,
    // History paging and activity still belong to the full thread. The
    // message-only tail does not certify its delivery watermark.
    activityDigests: [], deliveredSequence: 0, knownTotalItems: null,
    historyCheckedFrom: undefined, userMarks: undefined, repairThrough: 0,
    catchingUpThrough: undefined, forwardFrom: undefined,
  };
}

const heldThreadWindow = (items) => items.some((item) => !isProvisionalItem(item));

function threadPatch(held, data, threadId, replace, snapshot) {
  if (held?.thread_id && held.thread_id !== threadId) return null;
  const previous = held?.items || [];
  const removed = new Set(data.removed || []);
  const kept = previous.filter((item) => keepItem(item, removed, replace));
  const existing = new Map(kept.filter((item) => !isProvisionalItem(item)).map((item) => [item.data?.id, item]));
  const messages = data.items.filter((item) => !removed.has(item.id)).map((item) => liveMessage(item, existing.get(item.id)));
  return {
    ...held, thread_id: threadId, items: mergeThreadItems(kept, messages),
    ...threadTailMetadata(data, previous, replace, snapshot),
  };
}

function threadTailMetadata(data, previous, replace, snapshot) {
  return snapshot && data.tail && (replace || !heldThreadWindow(previous)) ? replaceThreadBounds(data.tail) : {};
}

const keepItem = (item, removed, replace) => isProvisionalItem(item) || !replace && !removed.has(item.data?.id);

function liveMessage(item, previous) {
  const updated = sequence(item.updated_position || item.position);
  if (latestItemSequence(previous) > updated) return previous;
  return { type: "message", data: { ...previous?.data, id: item.id, sequence: sequence(item.position), updated_sequence: updated,
    role: item.author, body: item.body, created_at: item.created_at, seen_at: item.seen_at,
    delivery_status: item.delivery, operation_id: item.operation_id ?? previous?.data?.operation_id } };
}
