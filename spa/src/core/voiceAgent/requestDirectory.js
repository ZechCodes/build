// The part of voice's directory about requests: finding one, listing them, and
// knowing which of them the user has heard.
import { isRequest } from "./pendingRequests.js";
import { fitsWhole } from "./requestText.js";
import { resolveVoiceTarget } from "./resolve.js";

const about = (code, rows = []) => ({ code, kinds: ["requests"], choices: rows });
/** The user has not heard these, so voice is given them whole. A reply clears every
 * request on its task, so one that voice can't read out has to be answered in Build. */
const unheard = (rows) => ({ ...about(rows.every(({ text }) => fitsWhole(text)) ? "request_changed" : "request_too_long", rows), whole: true });
/** The request that was named is gone, and `rows` are what its task asks now. */
const replacedBy = (rows) => rows.length ? unheard(rows) : about("request_unavailable");

export function requestDirectory({ pending, resolve, ids, memory, lifetime, scope }) {
  async function byId(id) {
    const { rows, unread } = await pending.of(ids.rowOf(id));
    if (unread.length) return about("request_not_read");
    const found = resolveVoiceTarget(id, { rows, kinds: ["requests"], ids });
    return found.code === "stale" ? replacedBy(rows) : { ...found, kinds: ["requests"], waiting: rows };
  }

  async function byTask(value, options) {
    const task = resolve(value, ["tasks"], options);
    if (!task.row) return task;
    const { rows, unread } = await pending.of(task.row);
    if (unread.length) return about("request_not_read");
    if (rows.length === 1) return { row: rows[0], waiting: rows };
    return about(rows.length ? "ambiguous" : "request_unavailable", rows);
  }

  const namesRequest = (value) => ids.issued(value) && ids.kindOf(value) === "request";

  /** A request is named by its ID or its task. A task with several
   * pending requests never picks one. */
  function request(value, options) {
    return namesRequest(value) ? byId(value) : byTask(value, options);
  }

  /** The request to answer. A reply clears all that wait on its task, so any of
   * them the user has not heard is given to voice instead. */
  async function heardRequest(value) {
    const found = await request(value);
    if (!found.row) return found;
    const missed = found.waiting.filter((row) => !memory.heard(row, lifetime.heardAt));
    return missed.length ? unheard(missed) : found;
  }

  /** What to read: a task, or one of its requests by ID. */
  const taskOrRequest = (value) => namesRequest(value) ? byId(value) : resolve(value, ["tasks"], { orOpen: true });

  /** The requests to read out with it, as `{ rows, unread }`. */
  const requestsOf = (row) => isRequest(row) ? { rows: [row], unread: [] } : pending.of(row);

  /** The whole list, as `{ entries, gaps }`. Later pages come from the list
   * the first came from, so nothing moves between them. */
  const listing = async (at, gaps) => (at ? memory.listing(scope) : null)
    ?? { scope, gaps, entries: await pending.all() };

  return { request, heardRequest, taskOrRequest, requestsOf, requestListing: listing, keepRequestListing: memory.keepListing, giveRequests: memory.give };
}
