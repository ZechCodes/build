// The part of voice's directory about requests: finding one, listing them, and
// knowing which of them the user has heard.
import { resolveVoiceTarget } from "./resolve.js";

const about = (code, rows = []) => ({ code, kinds: ["requests"], choices: rows });
/** The request that was named is gone, and `rows` are what its task asks now. */
const replacedBy = (rows) => about(rows.length ? "request_changed" : "request_unavailable", rows);

export function requestDirectory({ pending, resolve, ids, memory, lifetime, scope }) {
  async function byId(id) {
    const { rows, unread } = await pending.of(ids.rowOf(id));
    if (unread.length) return about("request_not_read");
    const found = resolveVoiceTarget(id, { rows, kinds: ["requests"], ids });
    return found.code === "stale" ? replacedBy(rows) : { ...found, kinds: ["requests"] };
  }

  async function byTask(value, options) {
    const task = resolve(value, ["tasks"], options);
    if (!task.row) return task;
    const { rows, unread } = await pending.of(task.row);
    if (unread.length) return about("request_not_read");
    if (rows.length === 1) return { row: rows[0] };
    return about(rows.length ? "ambiguous" : "request_unavailable", rows);
  }

  /** A request is named by its ID or its task. A task with several
   * pending requests never picks one. */
  function request(value, options) {
    return ids.issued(value) && ids.kindOf(value) === "request" ? byId(value) : byTask(value, options);
  }

  /** The request to answer. One the user has not heard is given to voice instead. */
  async function heardRequest(value) {
    const found = await request(value);
    return !found.row || memory.heard(found.row, lifetime.heardAt) ? found : replacedBy([found.row]);
  }

  /** The whole list, as `{ entries, gaps }`. Later pages come from the list
   * the first came from, so nothing moves between them. */
  const listing = async (at, gaps) => (at ? memory.listing(scope) : null)
    ?? { scope, gaps, entries: await pending.all() };

  return { request, heardRequest, requestListing: listing, keepRequestListing: memory.keepListing, giveRequests: memory.give };
}
