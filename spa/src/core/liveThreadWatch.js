import { isDismissedPost, isProvisionalItem, latestItemSequence, mergeThreadItems, threadPageFloor } from "./thread.js";

const RETRY_MS = 750;
const CHANGE_PAGE_LIMIT = 8;
const cursor = (value) => typeof value === "string" && value.length > 0 && value.length <= 1024;
const refused = (error) => [401, 403].includes(error?.httpStatus);

class ResumeLegacy extends Error {}
const needsLegacy = (error) => error instanceof ResumeLegacy || error?.httpStatus === 410 || error?.code === "invalid_cursor";

export function followThreadEvents(options) {
  return new ThreadWatch(options);
}

class ThreadWatch {
  constructor({ watch, threadId, active, bootstrap, subscribe, observe, current, write, clear }) {
    Object.assign(this, { watch, threadId, active, bootstrap, current, write, clear });
    this.id = crypto.randomUUID();
    this.resource = `/v2/threads/${encodeURIComponent(threadId)}/messages`;
    this.route = `/v2/subscriptions/${this.id}`;
    this.binding = { binding: watch.binding };
    this.unlisten = subscribe((event) => this.accept(event));
    this.unobserve = observe(() => this.windowChanged());
    this.ready = this.install();
  }

  stands(epoch) {
    return !this.disposed && this.active() && (!epoch || this.epoch === epoch);
  }

  async install() {
    try {
      const target = { topic: "thread", thread_id: this.threadId, kinds: ["messages", "delivery"] };
      this.registration = this.watch.request(this.route, "PUT", target, { ...this.binding, createOnly: true });
      const watch = await this.registration;
      if (!this.stands()) { void this.dispose(); return false; }
      if (!matchesResource(watch?.read, this.resource)) throw new Error("Unexpected thread resource");
      await this.start();
      return this.stands();
    } catch (error) {
      this.fail(error);
      return false;
    }
  }

  start(revalidate = false, delayed = false) {
    const previous = this.epoch;
    previous?.aborted.abort();
    clearTimeout(previous?.timer);
    const epoch = { aborted: new AbortController(), dirty: true, revalidate };
    this.epoch = epoch;
    epoch.ready = revalidate ? this.forget(epoch) : Promise.resolve();
    if (delayed) { this.retry(epoch); return; }
    return this.run(epoch);
  }

  accept(event) {
    const epoch = this.epoch;
    if (!epoch || !this.stands(epoch) || !this.matches(event)) return;
    // Two notifications can overlap a read. Their authoritative change cursor
    // still comes from the last committed transaction.
    epoch.event = epoch.dirty ? null : event;
    epoch.dirty = true;
    return this.run(epoch);
  }

  matches(event) {
    return event?.type === "changed" && event.subscription === this.id && matchesResource(event.resource, this.resource);
  }

  async windowChanged() {
    const epoch = this.epoch;
    if (!epoch?.cursor || !this.stands(epoch)) return;
    const { value } = await this.current();
    if (!this.stands(epoch) || this.usable(value)) return;
    void this.start(true);
  }

  run(epoch) {
    if (epoch.running || epoch.timer) return epoch.running;
    epoch.running = this.drain(epoch).finally(() => {
      epoch.running = undefined;
      if (this.stands(epoch) && epoch.dirty && !epoch.timer) void this.run(epoch);
    });
    return epoch.running;
  }

  async drain(epoch) {
    try {
      await epoch.ready;
      if (!this.stands(epoch)) return;
      if (!epoch.baseline) await this.pointBeforeWalk(epoch);
      if (!epoch.walked && !await this.walk(epoch)) return;
      await this.drainChanges(epoch);
    } catch (error) {
      await this.recoverFrom(epoch, error);
    }
  }

  async drainChanges(epoch) {
    while (this.stands(epoch) && epoch.dirty && !epoch.timer) {
      const event = epoch.event;
      epoch.event = null;
      epoch.dirty = false;
      await this.refresh(epoch, event);
    }
  }

  async pointBeforeWalk(epoch) {
    const { value, stamp } = await this.current();
    const saved = !epoch.revalidate && this.saved(value);
    if (saved) {
      epoch.baseline = saved.cursor;
      epoch.generation = saved.generation;
      epoch.revalidate = saved.recheck === true;
      return;
    }
    const page = await this.get(epoch, "?limit=1");
    if (!cursor(page?.change_cursor)) throw new Error("Missing thread change cursor");
    const baseline = { databaseId: this.watch.databaseId, resource: this.resource, cursor: page.change_cursor,
      generation: Number(page.thread_generation_revision || 0), pending: true };
    const stored = await this.write((held) => {
      if (!this.stands(epoch) || (stamp === undefined && held?.v2Messages)) return null;
      epoch.revalidate ||= recheckRetainedRows(held);
      return { ...held, v2Messages: { ...baseline, recheck: epoch.revalidate } };
    }, stamp);
    if (!stored) throw new Error("Could not save the start of thread recovery");
    epoch.baseline = page.change_cursor;
    epoch.generation = baseline.generation;
  }

  forget(epoch) {
    return this.write((held) => {
      if (!this.stands(epoch) || !held?.v2Messages) return null;
      const { cursor: _retired, ...view } = held.v2Messages;
      return { ...held, v2Messages: { ...view, pending: true, recheck: true } };
    });
  }

  async walk(epoch) {
    if (!this.stands(epoch)) return false;
    if (!await this.bootstrap({ revalidate: epoch.revalidate, active: () => this.stands(epoch) })) {
      if (this.stands(epoch)) this.retry(epoch);
      return false;
    }
    epoch.walked = true;
    epoch.dirty = true;
    epoch.event = null;
    return this.stands(epoch);
  }

  async refresh(epoch, event) {
    const record = await this.current();
    const held = record.value;
    const before = this.changeBasis(epoch, held);
    if (event?.after === before) return;
    const { data, after } = carried(event, before) || await this.readPages(before, epoch);
    if (!this.stands(epoch)) return;
    const patch = patchThread(held, data);
    if (!patch) throw new ResumeLegacy();
    const saved = { databaseId: this.watch.databaseId, resource: this.resource, cursor: after, generation: epoch.generation };
    const written = await this.save(epoch, record.stamp, { ...patch, v2Messages: saved });
    if (written) epoch.cursor = after;
    else await this.retrySave(epoch, record.stamp);
  }

  changeBasis(epoch, held) {
    if (!readyWindow(held, this.threadId, epoch.generation)) throw new ResumeLegacy();
    if (!epoch.cursor) return epoch.baseline;
    const saved = this.saved(held);
    if (!saved) throw new ResumeLegacy();
    return saved.cursor;
  }

  save(epoch, stamp, value) {
    if (stamp === undefined) return false;
    return this.write(() => this.stands(epoch) ? value : null, stamp);
  }

  async retrySave(epoch, stamp) {
    if (!epoch.cursor && (await this.current()).stamp !== stamp) epoch.walked = false;
    if (this.stands(epoch)) this.retry(epoch);
  }

  saved(held) {
    const view = held?.v2Messages;
    return view?.databaseId === this.watch.databaseId && view.resource === this.resource && cursor(view.cursor)
      && matchesGeneration(held, this.threadId, view.generation) ? view : null;
  }

  usable(held) {
    const saved = this.saved(held);
    return saved && !saved.pending && readyWindow(held, this.threadId, saved.generation);
  }

  async readPages(before, epoch) {
    const data = { items: [], removed: [] };
    let query = `?changed_since=${encodeURIComponent(before)}`;
    for (let pageNumber = 0; pageNumber < CHANGE_PAGE_LIMIT && this.stands(epoch); pageNumber += 1) {
      const page = await this.get(epoch, query);
      if (!validChanges(page) || Number(page.thread_generation_revision || 0) !== epoch.generation) throw new ResumeLegacy();
      data.items.push(...page.items);
      data.removed.push(...(page.removed || []));
      if (cursor(page.change_cursor)) return { data, after: page.change_cursor };
      if (!cursor(page.next_cursor)) break;
      query = `?cursor=${encodeURIComponent(page.next_cursor)}`;
    }
    throw new ResumeLegacy();
  }

  get(epoch, query) {
    return this.watch.request(this.resource + query, "GET", undefined, { signal: epoch.aborted.signal });
  }

  retry(epoch) {
    epoch.dirty = true;
    epoch.timer = setTimeout(() => {
      epoch.timer = undefined;
      if (this.stands(epoch)) void this.run(epoch);
    }, RETRY_MS);
  }

  async recoverFrom(epoch, error) {
    if (!this.stands(epoch)) return;
    const status = error?.httpStatus;
    if (refused(error) || [404, 405, 501].includes(status)) { this.fail(error); return; }
    if (needsLegacy(error)) {
      void this.start(true, epoch.revalidate && !epoch.cursor);
      return;
    }
    if (!epoch.baseline) {
      await this.bootstrap({ active: () => this.stands(epoch) });
      epoch.revalidate = true;
    }
    if (this.stands(epoch)) this.retry(epoch);
  }

  fail(error) {
    if (refused(error) && this.stands()) void this.clear();
    this.dispose();
  }

  dispose() {
    if (this.disposed) return this.closed;
    this.disposed = true;
    this.epoch?.aborted.abort();
    clearTimeout(this.epoch?.timer);
    this.unlisten();
    this.unobserve();
    this.closed = Promise.resolve(this.registration).catch(() => {})
      .then(() => this.watch.request(this.route, "DELETE", undefined, this.binding)).catch(() => {});
    return this.closed;
  }
}

export function matchesResource(resource, expected) {
  if (typeof resource !== "string") return false;
  try { return decodeURIComponent(resource) === decodeURIComponent(expected); }
  catch { return false; }
}

const readyWindow = (held, threadId, generation) => held?.thread_id === threadId
  && Number(held.thread_generation_revision || 0) === generation && !held.catchingUpThrough && !held.repairThrough;
const matchesGeneration = (held, threadId, generation) => !held.thread_id
  || held.thread_id === threadId && Number(held.thread_generation_revision || 0) === generation;
const recheckRetainedRows = (held) => Boolean(held?.v2Messages || held?.items?.some((item) => !isProvisionalItem(item)));

const validChanges = (data) => Array.isArray(data?.items) && data.items.every(validMessage)
  && (data.removed === undefined || Array.isArray(data.removed) && data.removed.every((id) => typeof id === "string"));
const validMessage = (item) => typeof item?.id === "string" && Number.isSafeInteger(Number(item.position))
  && Number(item.position) > 0 && ["agent", "user"].includes(item.author) && typeof item.body === "string";

function carried(event, before) {
  return event?.before === before && cursor(event.after) && validChanges(event.data)
    ? { data: event.data, after: event.after } : null;
}

function patchThread(held, data) {
  const previous = held.items || [];
  const first = previous.find((item) => !isProvisionalItem(item));
  const floor = first ? threadPageFloor([first], held.activityDigests) : 0;
  const existing = new Map(previous.filter((item) => !isProvisionalItem(item)).map((item) => [item.data?.id, item]));
  const dismissed = new Set(previous.filter(isDismissedPost).map(({ data: item }) => item.id));
  const removed = new Set(data.removed || []);
  // A versioned v1 dismissal must still win over an older page on the wire.
  if ([...removed].some((id) => existing.has(id) && !dismissed.has(id))) return null;
  const updates = data.items.filter((item) => !removed.has(item.id) && !dismissed.has(item.id) && Number(item.position) >= floor);
  if (updates.some((item) => Number(item.position) <= held.deliveredSequence && !existing.has(item.id))) return null;
  return { ...held, items: mergeThreadItems(previous, updates.map((item) => liveMessage(item, existing.get(item.id)))) };
}

function liveMessage(item, previous) {
  const updated = Number(item.updated_position || item.position);
  if (latestItemSequence(previous) > updated) return previous;
  return { type: "message", data: { ...previous?.data, id: item.id, sequence: Number(item.position), updated_sequence: updated,
    role: item.author, body: item.body, created_at: item.created_at, seen_at: item.seen_at,
    delivery_status: item.delivery, operation_id: item.operation_id ?? previous?.data?.operation_id } };
}
