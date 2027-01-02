import { isProvisionalItem, latestItemSequence, mergeThreadItems, threadPageFloor } from "./thread.js";

const RETRY_MS = 750;
const CHANGE_PAGE_LIMIT = 8;
const cursor = (value) => typeof value === "string" && value.length > 0 && value.length <= 1024;
const refused = (error) => [401, 403].includes(error?.httpStatus);

class ResumeLegacy extends Error {}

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
      const watch = await this.watch.request(this.route, "PUT", target, { ...this.binding, createOnly: true });
      if (!this.stands()) { this.remove(); return false; }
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
    const { value } = await this.current();
    const saved = !epoch.revalidate && this.saved(value);
    if (saved) {
      epoch.baseline = saved.cursor;
      epoch.generation = saved.generation;
      return;
    }
    const page = await this.get(epoch, "?limit=1");
    if (!cursor(page?.change_cursor)) throw new Error("Missing thread change cursor");
    if (value?.v2Messages) {
      epoch.revalidate = true;
      await this.forget(epoch);
    }
    epoch.baseline = page.change_cursor;
    epoch.generation = Number(page.thread_generation_revision || 0);
  }

  forget(epoch) {
    return this.write((held) => {
      if (!this.stands(epoch) || !held?.v2Messages) return null;
      const { v2Messages: _retired, ...window } = held;
      return window;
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
      && held.thread_id === this.threadId && Number(held.thread_generation_revision || 0) === view.generation ? view : null;
  }

  usable(held) {
    const saved = this.saved(held);
    return saved && readyWindow(held, this.threadId, saved.generation);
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
    if (error instanceof ResumeLegacy || status === 410) {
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

  remove() {
    void this.watch.request(this.route, "DELETE", undefined, this.binding).catch(() => {});
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.epoch?.aborted.abort();
    clearTimeout(this.epoch?.timer);
    this.unlisten();
    this.unobserve();
    this.remove();
  }
}

export function matchesResource(resource, expected) {
  if (typeof resource !== "string") return false;
  try { return decodeURIComponent(resource) === decodeURIComponent(expected); }
  catch { return false; }
}

const readyWindow = (held, threadId, generation) => held?.thread_id === threadId
  && Number(held.thread_generation_revision || 0) === generation && !held.catchingUpThrough && !held.repairThrough;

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
  const removed = new Set(data.removed || []);
  const updates = data.items.filter((item) => !removed.has(item.id) && Number(item.position) >= floor);
  if (updates.some((item) => Number(item.position) <= held.deliveredSequence && !existing.has(item.id))) return null;
  const kept = previous.filter((item) => isProvisionalItem(item) || !removed.has(item.data?.id));
  return { ...held, items: mergeThreadItems(kept, updates.map((item) => liveMessage(item, existing.get(item.id)))) };
}

function liveMessage(item, previous) {
  const updated = Number(item.updated_position || item.position);
  if (latestItemSequence(previous) > updated) return previous;
  return { type: "message", data: { ...previous?.data, id: item.id, sequence: Number(item.position), updated_sequence: updated,
    role: item.author, body: item.body, created_at: item.created_at, seen_at: item.seen_at,
    delivery_status: item.delivery, operation_id: item.operation_id ?? previous?.data?.operation_id } };
}
