// The part of voice's directory about requests: finding one, listing them, and
// knowing which of them the user has heard.
import { requestEnding } from "./alertRequests.js";
import { isRequest } from "./pendingRequests.js";
import { fitsWhole, lacksOriginal } from "./requestText.js";
import { resolveVoiceTarget } from "./resolve.js";

const about = (code, rows = []) => ({ code, kinds: ["requests"], choices: rows });

/** Requests kept as comments: a reply clears every one on its task. So the user
 * has to have heard them all, and when the one that was named is gone, what its
 * task asks now is offered instead. */
const COMMENTS = {
  toHear: ({ waiting }) => waiting,
  unheard: (rows) => ({ ...about(rows.every(fitsWhole) ? "request_changed" : "request_too_long", rows), whole: true }),
  gone: (row, rows) => rows.length ? COMMENTS.unheard(rows) : about("request_unavailable"),
};

function whyUnheard(row) {
  if (lacksOriginal(row)) return "request_cut_short";
  return fitsWhole(row) ? "request_not_heard" : "request_too_long";
}

/** Requests kept as alerts: an answer ends the one it names and no other. */
const ALERTS = {
  toHear: ({ row }) => [row],
  unheard: ([row]) => ({ ...about(whyUnheard(row), [row]), whole: true }),
  gone: (row) => ({ ...about("request_ended"), fact: requestEnding(row) }),
};

const keptAs = ({ answeredBy }) => answeredBy === "alert" ? ALERTS : COMMENTS;

export function requestDirectory({ pending, resolve, isShared, isAsking, ids, memory, lifetime, scope }) {
  async function byId(id) {
    const named = ids.rowOf(id);
    // Not even its outcome is told of a device the user has stopped sharing.
    if (!isShared(named)) return about("request_unavailable");
    const { rows, unread } = await pending.of(named);
    if (unread.length) return about("request_not_read");
    const found = resolveVoiceTarget(id, { rows, kinds: ["requests"], ids });
    return found.code === "stale" ? keptAs(named).gone(named, rows) : { ...found, kinds: ["requests"], waiting: rows };
  }

  /** The task a request is on, or the agent whose chat it is in. Agents are
   * among them only while one is asking. */
  function sourceNamed(value, options) {
    if (!isAsking) return resolve(value, ["tasks"], options);
    const within = (row) => row.kind !== "agent" || row.waiting;
    const found = resolve(value, ["tasks", "agents"], { ...options, within });
    return found.row ? found : { ...found, kinds: ["requests"] };
  }

  async function bySource(value, options) {
    const source = sourceNamed(value, options);
    if (!source.row) return source;
    const { rows, unread } = await pending.of(source.row);
    if (unread.length) return about("request_not_read");
    if (rows.length === 1) return { row: rows[0], waiting: rows };
    return about(rows.length ? "ambiguous" : "request_unavailable", rows);
  }

  const namesRequest = (value) => ids.issued(value) && ids.kindOf(value) === "request";

  /** A request is named by its ID, its task or its agent. Where several are
   * pending, none is picked. */
  function request(value, options) {
    return namesRequest(value) ? byId(value) : bySource(value, options);
  }

  /** The request to answer. What the user has not heard of it is given to voice
   * instead. */
  async function heardRequest(value) {
    const found = await request(value);
    if (!found.row) return found;
    const { toHear, unheard } = keptAs(found.row);
    const missed = toHear(found).filter((row) => !memory.heard(row, lifetime.heardAt));
    return missed.length ? unheard(missed) : found;
  }

  /** What to read: a task, or a request by ID. */
  const taskOrRequest = (value) => namesRequest(value) ? byId(value) : resolve(value, ["tasks"], { orOpen: true });

  /** The requests to read out with it, as `{ rows, unread }`. */
  const requestsOf = (row) => isRequest(row) ? { rows: [row], unread: [] } : pending.of(row);

  /** The whole list, as `{ entries, gaps }`. Later pages come from the list
   * the first came from, so nothing moves between them. */
  const listing = async (at, gaps) => (at ? memory.listing(scope) : null)
    ?? { scope, gaps, entries: await pending.all() };

  return { request, heardRequest, taskOrRequest, requestsOf, requestListing: listing, keepRequestListing: memory.keepListing,
    newestRequests: pending.newest, giveRequests: memory.give };
}
