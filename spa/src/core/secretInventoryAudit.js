import { mergeCachedRecordsTogether, readCached, recordWriteOf } from "./localCache.js";
import { inventoryAddress } from "./secretInventoryRecords.js";
import { watchSettingsRecord } from "./settingsRecords.js";

const limit = 100;
const isCursor = token => typeof token === "string" && /^[A-Za-z0-9_-]{1,1024}$/u.test(token);
const text = value => typeof value === "string" && value.length <= 256 ? value : null;
const integer = value => Number.isSafeInteger(value) ? value : null;

function auditEvent(row) {
  return {
    sequence: integer(row.sequence), secret_id: text(row.secret_id), outcome: text(row.outcome),
    actor_kind: text(row.actor_kind), actor_id: text(row.actor_id), occurred_at: integer(row.occurred_at),
    last_occurred_at: integer(row.last_occurred_at), attempt_count: integer(row.attempt_count),
  };
}

function orderedEvents(events, secretId, after) {
  if (!Array.isArray(events)) throw new Error("Invalid secret audit");
  const safe = events.map(auditEvent);
  for (const event of safe) {
    if (event.secret_id !== secretId || event.sequence <= after || !event.outcome) throw new Error("Invalid secret audit");
    after = event.sequence;
  }
  return safe;
}

function auditPage(answer, secretId, last) {
  const events = orderedEvents(answer.events, secretId, last);
  const { next } = answer;
  if (events.length > limit || next !== null && !(isCursor(next) && events.length)) throw new Error("Invalid secret audit page");
  return { events, next };
}

function savedAudit(record, secretId) {
  if (!record) return null;
  try {
    return { events: orderedEvents(record.events, secretId, 0), next: isCursor(record.next) ? record.next : null };
  } catch {
    return null;
  }
}

const identity = row => JSON.stringify([row.source, row.secret_id]);

export function createSecretInventoryAudit({ namespace, call, active, signal, paint, failure }) {
  let selection;
  const owned = target => active() && selection === target;
  const view = rows => {
    const row = selection && rows.find(row => identity(row) === selection.key);
    return row ? { row, record: selection.record, busy: selection.busy } : {};
  };
  const clear = () => {
    selection?.watch.dispose();
    selection = null;
  };

  async function load(target, after) {
    if (!owned(target) || target.busy) return;
    target.busy = true;
    paint();
    const last = after === null ? 0 : target.record.events.at(-1).sequence;
    const assertCurrent = () => {
      if (!owned(target)) throw new Error("Secret audit scope ended");
    };
    try {
      const { row, address } = target;
      const before = recordWriteOf(await readCached(address));
      assertCurrent();
      const answer = await call("secrets.audit", { scope: row.source, secret_id: row.secret_id, after, limit }, { assertCurrent, signal });
      const page = auditPage(answer, row.secret_id, last);
      if (after !== null && after === page.next) throw new Error("Repeated secret audit cursor");
      await mergeCachedRecordsTogether([address], ([held]) => {
        if (!owned(target) || recordWriteOf(held) !== before) return null;
        if (after === null) return [page];
        const currentPage = held?.value;
        if (currentPage?.next !== after || currentPage.events.at(-1)?.sequence !== last) return null;
        return [{ events: [...currentPage.events, ...page.events], next: page.next }];
      });
    } catch {
      if (owned(target)) failure("The audit could not be refreshed.");
    } finally {
      target.busy = false;
      if (owned(target)) paint();
    }
  }

  function open(row) {
    const key = identity(row);
    if (selection?.key === key) {
      clear();
      paint();
      return;
    }
    clear();
    const address = inventoryAddress(namespace, "secret-management-audit", [row.source, row.secret_id]);
    const target = { key, row, address, record: null, busy: false };
    selection = target;
    target.watch = watchSettingsRecord(address, record => {
      if (!owned(target)) return;
      target.record = savedAudit(record, row.secret_id);
      paint();
    });
    paint();
    return target.watch.whenPainted().then(() => load(target, null));
  }

  return {
    view, open, clear,
    reconcile(rows) { if (selection && !view(rows).row) clear(); },
    more() {
      if (selection?.record?.next) return load(selection, selection.record.next);
    },
  };
}
