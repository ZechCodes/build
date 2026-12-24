// The part of voice's directory about requests: finding one, listing them, and
// knowing which of them the user has heard.
import { PAGE_SIZE } from "./context.js";
import { resolveVoiceTarget } from "./resolve.js";

const about = (code, rows = []) => ({ code, kinds: ["requests"], choices: rows.slice(0, PAGE_SIZE) });
/** The request that was named is gone, and `rows` are what its task asks now. */
const replacedBy = (rows) => about(rows.length ? "request_changed" : "request_unavailable", rows);

export function requestDirectory({ pending, resolve, handles, memory, lifetime, scope }) {
  const { revision, heardAt } = lifetime;

  async function byHandle(handle, issued) {
    const { rows, unread } = await pending.of(issued);
    if (unread.length) return about("request_not_read");
    const found = resolveVoiceTarget(handle, { rows, handles, revision });
    return found.code === "stale" ? replacedBy(rows) : { ...found, kinds: ["requests"] };
  }

  async function byTask(value, options) {
    const task = resolve(value, ["tasks"], options);
    if (!task.row) return task.code === "stale" ? { ...task, kinds: ["requests"] } : task;
    const { rows, unread } = await pending.of(task.row);
    if (unread.length) return about("request_not_read");
    if (rows.length === 1) return { row: rows[0] };
    return about(rows.length ? "ambiguous" : "request_unavailable", rows);
  }

  /** A request is named by its handle or its task. A task with several
   * pending requests never picks one. */
  function request(value, options) {
    const issued = handles.issued(value) && handles.read(value, revision);
    return issued?.kind === "request" ? byHandle(value, issued) : byTask(value, options);
  }

  /** The request to answer. One the user has not heard is given to voice instead. */
  async function heardRequest(value) {
    const found = await request(value);
    return !found.row || memory.heard(found.row, heardAt) ? found : replacedBy([found.row]);
  }

  /** The whole list, as `{ entries, covered }`. Later pages come from the list
   * the first came from, so nothing moves between them. */
  const listing = async (at, covered) => (at ? memory.listing(scope) : null)
    ?? { scope, covered, entries: await pending.all() };

  return { request, heardRequest, requestListing: listing, keepRequestListing: memory.keepListing, giveRequests: memory.give };
}
