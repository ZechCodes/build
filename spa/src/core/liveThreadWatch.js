import { isProvisionalItem, latestItemSequence, mergeThreadItems, sameThreadWindow, threadWindowCoverage } from "./thread.js";
import { trimThreadHistory } from "./threadRetention.js";

const isCursor = (value) => typeof value === "string" && value.length > 0 && value.length <= 1024;
const sequence = (value) => Number(value);
const MAX_RECOVERY_PAGES = 128;
const HISTORY_RETRY_MS = 750;
const HISTORY_FAILURE_LIMIT = 3;
const NEWEST_WAIT_MS = 2_000;
const PROGRESS_CHECK_MS = 200;

/** One active thread view owns a saved message cursor in the same cache
 * record as its rows. The old watch remains until the caller retires it. */
export function followThreadEvents(options) {
  return new ThreadWatch(options);
}

class ThreadWatch {
  constructor({ watch, threadId, unreadAfter, active, bootstrap, subscribe, current, write, clear, definition, apply, onFailure }) {
    this.watch = watch;
    this.definition = definition || threadDefinition(threadId);
    this.apply = apply || ((held, data, _cursor, databaseId, replace, snapshot, staged) =>
      threadPatch(held, data, { threadId, databaseId, replace, snapshot, staged }));
    this.unreadAfter = unreadAfter;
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
    this.noteNewestChange();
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
      if (this.savedView(held)?.deferredThrough !== undefined) return null;
      return this.patch(held, event.data, event.after);
    });
  }

  async drain() {
    this.recovering = true;
    while (this.dirty && this.stands()) {
      this.dirty = false;
      if (!await this.recover()) break;
    }
    this.recovering = false;
  }

  async recover() {
    const held = await this.current();
    if (this.savedView(held)?.deferredThrough !== undefined) {
      this.startHistoryRepair();
      return false;
    }
    const before = this.storedCursor(held);
    const coverage = this.definition.changedSince && threadWindowCoverage(held);
    const { data, cursor, reset } = await this.readRecovery(this.recoveryCursor(held, before));
    let stale = false;
    const applied = await this.write((current) => {
      if (!this.stands() || this.storedCursor(current) !== before) return null;
      stale = coverage && !sameThreadWindow(current, coverage, true);
      if (stale) return null;
      const saved = current?.[this.definition.field];
      const replace = reset || saved?.databaseId && saved.databaseId !== this.watch.databaseId;
      return this.patch(current, data, cursor, replace, true);
    });
    if (!applied && this.stands()) {
      if (!stale && this.storedCursor(await this.current()) === before) throw new Error("Could not save the application view");
      this.dirty = true;
    }
    if (applied && this.definition.changedSince) this.startHistoryRepair();
    return true;
  }

  storedCursor(held) {
    return this.savedView(held)?.cursor ?? null;
  }

  recoveryCursor(held, before) {
    return this.definition.changedSince && this.savedView(held)?.historyMode !== "newest" && !coversUnreadStart(held, this.unreadAfter)
      ? null : before;
  }

  savedView(held) {
    const saved = held?.[this.definition.field];
    return saved?.databaseId === this.watch.databaseId && saved.resource === this.resource ? saved : null;
  }

  startHistoryRepair() {
    if (!this.historyReading && !this.historyTimer) void this.repairFullHistory().catch((error) => this.fail(error));
  }

  async repairFullHistory() {
    if (!this.stands()) return;
    this.historyReading = true;
    try {
      const pending = this.savedView(await this.current());
      if (!pending?.pendingTail || !this.stands()) return;
      const forward = pending.deferredThrough !== undefined;
      if (await this.bootstrap() && await this.clearHistoryRepair(pending)) {
        this.historyFailures = undefined;
        if (forward) this.resumeAfterFullHistory();
        return;
      }
      if (forward) await this.handleHistoryFailure(pending);
      this.retryFullHistory();
    } finally {
      this.historyReading = false;
    }
  }

  async handleHistoryFailure(pending) {
    const held = await this.current();
    if (!this.stands() || this.savedView(held)?.historyFence !== pending.historyFence) return;
    const previous = this.historyFailures;
    const { through: covered } = threadWindowCoverage(held);
    const count = sameProgress(previous, pending, covered) ? previous.count + 1 : 1;
    this.historyFailures = { fence: pending.historyFence, covered, count };
    if (this.newestWaiting && count >= HISTORY_FAILURE_LIMIT) await this.switchToNewest(pending, held);
  }

  noteNewestChange() {
    if (!this.definition.changedSince) return;
    this.newestWaiting = Symbol();
    this.scheduleProgressCheck(0);
  }

  scheduleProgressCheck(delay) {
    if (!this.stands() || !this.newestWaiting || this.progressTimer !== undefined) return;
    this.progressTimer = setTimeout(() => {
      this.progressTimer = undefined;
      void this.checkNewestProgress().catch((error) => this.fail(error));
    }, delay);
  }

  async checkNewestProgress() {
    const held = await this.current();
    const pending = this.savedView(held);
    if (!this.stands()) return;
    if (pending?.deferredThrough === undefined) {
      if (this.recovering) this.scheduleProgressCheck(PROGRESS_CHECK_MS);
      else this.newestWaiting = false;
      return;
    }
    const { through: covered } = threadWindowCoverage(held);
    const now = performance.now();
    if (!sameProgress(this.newestProgress, pending, covered)) {
      this.newestProgress = { fence: pending.historyFence, covered, at: now };
    } else if (now - this.newestProgress.at >= NEWEST_WAIT_MS) {
      await this.switchToNewest(pending, held);
    }
    this.scheduleProgressCheck(PROGRESS_CHECK_MS);
  }

  async switchToNewest(pending, held) {
    if (this.switchingNewest || !this.stands()) return;
    const waiting = this.newestWaiting;
    const coverage = threadWindowCoverage(held);
    this.switchingNewest = true;
    try {
      const { data, cursor } = await this.readPages(null);
      if (!data.items.some((item) => item.author === "agent" && sequence(item.position) > Math.max(coverage.last, pending.deferredThrough))) {
        if (this.newestWaiting === waiting) {
          this.newestWaiting = false;
          this.newestProgress = undefined;
        }
        return;
      }
      const changed = await this.write((current) => {
        if (!this.stands() || !samePendingWindow(this.savedView(current), pending) || !sameThreadWindow(current, coverage)) return null;
        return this.patch(current, data, cursor, true, true, "newest");
      });
      if (!changed) return;
      this.newestWaiting = false;
      this.historyFailures = undefined;
      this.resumeAfterFullHistory();
    } catch (error) {
      if (permissionRefused(error)) throw error;
    } finally {
      this.switchingNewest = false;
    }
  }

  clearHistoryRepair(pending) {
    return this.write((held) => {
      const view = this.savedView(held);
      if (!this.stands() || !finishedHistory(held, view, pending)) return null;
      const { pendingTail: _pending, deferredThrough: _deferred, ...ready } = view;
      return { ...held, [this.definition.field]: ready };
    });
  }

  resumeAfterFullHistory() {
    this.dirty = true;
    this.serial = this.serial.then(async () => {
      if (!this.recovering) await this.drain();
    }).catch((error) => this.fail(error));
  }

  retryFullHistory() {
    if (!this.stands() || this.historyTimer) return;
    this.historyTimer = setTimeout(() => {
      this.historyTimer = undefined;
      this.startHistoryRepair();
    }, HISTORY_RETRY_MS);
  }

  patch(held, data, cursor, replace, snapshot, historyMode = this.savedView(held)?.historyMode) {
    const tail = snapshot && data.tail;
    const staged = historyMode !== "newest" && stageTail(held, tail, replace, this.unreadAfter);
    const selected = staged ? { ...data, tail: { ...tail, unreadAfter: this.unreadAfter } } : data;
    const next = this.apply(held, selected, cursor, this.watch.databaseId, replace, snapshot, staged);
    if (!next) return null;
    return { ...next, [this.definition.field]: {
      ...this.savedView(held), databaseId: this.watch.databaseId, resource: this.resource, cursor,
      ...freshTailState(tail, cursor, staged, historyMode),
    } };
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
    let query = before ? `?changed_since=${encodeURIComponent(before)}` : "";
    for (let i = 0; i < MAX_RECOVERY_PAGES && this.stands(); i += 1) {
      const page = await this.watch.request(this.resource + query, "GET", undefined, { signal: this.abort.signal });
      if (!validChanges(page)) throw new Error("Unexpected message page");
      data.items.push(...page.items);
      data.removed.push(...(page.removed || []));
      if (isCursor(page.change_cursor)) {
        return { data: before ? data : { ...data, tail: freshTail(page) }, cursor: page.change_cursor };
      }
      if (!isCursor(page.next_cursor)) throw new Error("Missing message continuation");
      query = `?cursor=${encodeURIComponent(page.next_cursor)}`;
    }
    throw new Error("Thread recovery exceeded its page limit");
  }

  fail(error) {
    if (this.stands()) {
      if (permissionRefused(error)) void this.clear();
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
    clearTimeout(this.progressTimer);
    this.unlisten();
    this.remove();
  }
}

function threadResourceMatches(resource, expected) {
  if (typeof resource !== "string") return false;
  try { return decodeURIComponent(resource) === decodeURIComponent(expected); }
  catch { return false; }
}

const permissionRefused = (error) => [401, 403].includes(error?.httpStatus);
const sameProgress = (previous, pending, covered) => previous?.fence === pending.historyFence && previous?.covered === covered;
const samePendingWindow = (view, pending) => view && view.pendingTail === pending.pendingTail && view.historyFence === pending.historyFence;

function finishedHistory(held, view, pending) {
  return samePendingWindow(view, pending)
    && (view.deferredThrough === undefined || Number(held?.deliveredSequence || 0) >= view.deferredThrough);
}

function freshTailState(tail, cursor, staged, historyMode) {
  if (!tail) return {};
  const mode = historyMode === "newest" ? historyMode : undefined;
  return { pendingTail: cursor, historyFence: tail.fence, historyMode: staged ? "unread" : mode,
    deferredThrough: staged ? tail.through : undefined };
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

function freshTail(page) {
  const first = sequence(page.items[0]?.position);
  const through = page.items.reduce((head, item) => Math.max(head, sequence(item.updated_position || item.position)), 0);
  return { bounds: tailBounds(page), fence: crypto.randomUUID(), first, through };
}

function stageTail(held, tail, replace, unreadAfter) {
  if (!tail) return false;
  if (Number.isFinite(unreadAfter)) return true;
  const covered = Number(held?.deliveredSequence || 0);
  return !replace && covered > 0 && tail.first > covered + 1;
}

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

function threadPatch(held, data, { threadId, databaseId, replace, snapshot, staged }) {
  if (held?.thread_id && held.thread_id !== threadId) return null;
  const tail = snapshot ? data.tail : null;
  if (staged) return stageThreadTail(held, threadId, databaseId, tail);
  const previous = held?.items || [];
  const removed = new Set(data.removed || []);
  const kept = previous.filter((item) => keepItem(item, removed, replace));
  const floor = tail ? 0 : threadWindowCoverage(held).floor;
  const messages = liveMessageArrivals(kept, data.items, removed, floor);
  return {
    ...held, thread_id: threadId, items: mergeThreadItems(kept, messages),
    ...threadTailMetadata(tail, previous, replace),
  };
}

function liveMessageArrivals(kept, items, removed, floor = 0) {
  const existing = new Map(kept.filter((item) => !isProvisionalItem(item)).map((item) => [item.data?.id, item]));
  return items.filter((item) => !removed.has(item.id) && sequence(item.position) >= floor)
    .map((item) => liveMessage(item, existing.get(item.id)));
}

function stageThreadTail(held, threadId, databaseId, tail) {
  const sequenceHeld = Number(held?.deliveredSequence || 0);
  if (sequenceHeld > 0 && sequenceHeld >= (tail.unreadAfter ?? 0) && sameTailGeneration(held, databaseId, tail.bounds)
      && coversUnreadStart(held, tail.unreadAfter)) {
    return trimThreadHistory(held, { thread_id: threadId, history_start_sequence: tail.bounds.historyStartSequence });
  }
  return {
    ...held, thread_id: threadId, items: (held?.items || []).filter(isProvisionalItem),
    ...replaceThreadBounds(tail.bounds),
  };
}

function coversUnreadStart(held, unreadAfter) {
  if (!Number.isFinite(unreadAfter)) return true;
  if (!held) return false;
  const first = threadWindowCoverage(held).floor;
  const lower = Math.min(first ?? Infinity, Number.isFinite(held.forwardFrom) ? held.forwardFrom + 1 : Infinity);
  return lower <= Math.max(unreadAfter + 1, Number(held.historyStartSequence || 0));
}

function sameTailGeneration(held, databaseId, bounds) {
  return (held.v2Messages?.databaseId ?? databaseId) === databaseId
    && Number(held.thread_generation_revision || 0) === bounds.thread_generation_revision;
}

function threadTailMetadata(tail, previous, replace) {
  return tail && (replace || !heldThreadWindow(previous)) ? replaceThreadBounds(tail.bounds) : {};
}

const keepItem = (item, removed, replace) => isProvisionalItem(item) || !replace && !removed.has(item.data?.id);

function liveMessage(item, previous) {
  const updated = sequence(item.updated_position || item.position);
  if (latestItemSequence(previous) > updated) return previous;
  return { type: "message", data: { ...previous?.data, id: item.id, sequence: sequence(item.position), updated_sequence: updated,
    role: item.author, body: item.body, created_at: item.created_at, seen_at: item.seen_at,
    delivery_status: item.delivery, operation_id: item.operation_id ?? previous?.data?.operation_id } };
}
