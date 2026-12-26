// The task comments on their way (#417): drawn the moment they are sent.
//
// A send used to appear only once the bridge had answered. Here the accepted
// send is an entry in memory, shared by every surface showing the task, and
// the timeline draws it as a pending row at once. An entry is one operation:
//
//   - its row is `pending:<operation id>` until the comment is in the rows a
//     surface reads. A surface's `view` then answers which row
//     became which comment, so the surface can keep the element it already drew;
//   - the words and files it took are its `hold`: they are out of every reply
//     box at once, and out of the saved draft once the write is admitted;
//   - the write queue's journal is the durable half. An operation it holds
//     with no entry here (a reload, a retry, a recording) becomes one, and an
//     operation it could not land leaves, because the recovery notice has it.

import { App } from "../appState.js";
import { deviceContextIdentity } from "./deviceContexts.js";
import { timelineRows } from "./trackerTimeline.js";

const NO_ROWS = Object.freeze([]);
/// A comment's time is the bridge's, and its clock may run behind this one.
const CLOCK_SLACK_MS = 60_000;

const outboxes = new Map();

const attention = (operation) => operation.dismissed || operation.unresolved
  || ["failed", "outcome_unknown", "result_expired"].includes(operation.state);

const pendingRow = (operationId, params, at) => timelineRows([{
  ...params, type: "comment", id: `pending:${operationId}`, pending: true, author: { kind: "user" },
  created_at: new Date(at).toISOString(),
}]);

const createdComment = (operation) => operation.reservedIds?.comment_id
  || operation.confirmation?.result?.comment?.id || null;

function createEntry(operationId, params, { at = Date.now(), known = null, hold = null } = {}) {
  return { operationId, at, known, hold, commentId: null, landed: false, gone: false, rows: pendingRow(operationId, params, at) };
}

/** Whether a comment the bridge sent is this entry's, before its answer said so. */
function saysTheSame(entry, row) {
  const [sent] = entry.rows;
  if (row.type !== "comment" || row.pending || row.actor?.kind !== "user") return false;
  if (row.replyTo !== sent.replyTo) return false;
  if (row.body.trim() !== sent.body.trim() || row.attachments.length !== sent.attachments.length) return false;
  return entry.known ? !entry.known.has(row.key) : Date.parse(row.at) >= entry.at - CLOCK_SLACK_MS;
}

function matchComments(entries, rows) {
  const claimed = new Set(entries.map((entry) => entry.commentId).filter(Boolean));
  const keys = new Set(rows.map((row) => row.key));
  const landed = new Map();
  for (const entry of entries) {
    const found = entry.commentId
      ? keys.has(entry.commentId) && entry.commentId
      : rows.find((row) => !claimed.has(row.key) && saysTheSame(entry, row))?.key;
    if (!found) continue;
    claimed.add(found);
    landed.set(entry, found);
  }
  return landed;
}

function createOutbox({ taskId, projectId }, forget) {
  let entries = [];
  let settledIds = [];
  let work = Promise.resolve();
  const listeners = new Set();
  const find = (operationId) => entries.find((entry) => entry.operationId === operationId);
  const owns = ({ owner }) => owner?.kind === "task-comment" && owner.taskId === taskId && owner.projectId === projectId;
  const announce = (returned = null) => { for (const listener of [...listeners]) listener(returned); };
  const holds = () => entries.map((entry) => entry.hold).filter(Boolean);

  function forgetLanded() {
    if (!entries.every((entry) => entry.landed && !entry.hold)) return;
    settledIds = entries.map((entry) => entry.commentId).filter(Boolean);
    entries = [];
  }

  function remove(entry) {
    entries = entries.filter((held) => held !== entry);
  }

  /** Whether the journal's row changed what is drawn. */
  function follow(operation) {
    const entry = find(operation.operationId);
    if (attention(operation)) return entry ? drop(entry) : false;
    if (entry) {
      entry.commentId = createdComment(operation) || entry.commentId;
      return false;
    }
    if (operation.acknowledged) return false;
    const { body = "", attachments, reply } = operation.draft || {};
    entries = [...entries, createEntry(operation.operationId, { body, attachments, reply_to: reply?.message_id, reply_quote: reply }, { at: operation.createdAt })];
    return true;
  }

  /** An entry leaves the timeline now, and its hold when the draft is settled. */
  function drop(entry) {
    if (entry.gone) return false;
    entry.gone = true;
    if (!entry.hold) remove(entry);
    return true;
  }

  return {
    /** Told of each change, with the hold a withdrawn send gives back. */
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (!listeners.size && entries.every((entry) => entry.landed)) forget();
      };
    },
    /** A send the reader just made. `hold` is what it takes from the draft and
     *  `rows` the timeline it was made under. */
    add(operationId, params, hold, rows) {
      forgetLanded();
      const known = new Set([...settledIds, ...rows.map((row) => row.key)]);
      entries = [...entries, createEntry(operationId, { ...params, reply_quote: hold.reply }, { known, hold })];
      announce();
    },
    /** The send never left: its words and files go back to the draft. */
    withdraw(operationId) {
      const entry = find(operationId);
      if (!entry) return;
      remove(entry);
      announce(entry.hold);
    },
    /** The saved draft no longer has what this send took. */
    settle(operationId) {
      const entry = find(operationId);
      if (!entry?.hold) return;
      entry.hold = null;
      if (entry.gone) remove(entry);
      announce();
    },
    /** The bridge answered. With no comment named, the reading that followed
     *  the answer is what the timeline has. */
    answered(operationId, commentId) {
      const entry = find(operationId);
      if (!entry) return;
      if (commentId) entry.commentId = commentId;
      else if (!entry.commentId) remove(entry);
      announce();
    },
    observe(operations) {
      const changes = operations.filter(owns).map(follow);
      if (changes.some(Boolean)) announce();
    },
    holds: (operationId) => Boolean(find(operationId)?.hold),
    holding: () => holds().length > 0,
    holdsReply: reply => Boolean(reply && holds().some(hold => hold.reply?.selection === reply.selection)),
    held: () => ({ parts: holds().flatMap((hold) => hold.parts), files: holds().flatMap((hold) => hold.files || []) }),
    /** One surface's reading of the entries: the rows still pending, the same
     *  array until they change, and which pending row each comment replaced. */
    view() {
      let drawn = NO_ROWS;
      return (rows) => {
        const shown = entries.filter((entry) => !entry.gone);
        const landed = matchComments(shown, rows);
        const replaced = [...landed].map(([entry, commentId]) => {
          entry.landed = true;
          return [entry.rows[0].key, commentId];
        });
        const next = shown.filter((entry) => !landed.has(entry)).flatMap((entry) => entry.rows);
        if (next.length !== drawn.length || next.some((row, index) => row !== drawn[index])) drawn = next.length ? next : NO_ROWS;
        return { rows: drawn, replaced };
      };
    },
    /** Sends leave in the order they were made. `task` is given `handOver`,
     *  which lets the next one start before this one is answered. */
    inOrder(task) {
      const turn = work;
      const done = new Promise((handOver) => {
        void turn.then(() => task(handOver)).catch(() => {}).finally(handOver);
      });
      work = done;
      return done;
    },
    idle: () => work,
  };
}

/** The one outbox for a task on this account, whichever surface asks. */
export function taskCommentOutbox({ deviceId, projectId, taskId }) {
  const key = JSON.stringify([App.accountEpoch, deviceContextIdentity(deviceId), deviceId, projectId, taskId]);
  if (!outboxes.has(key)) outboxes.set(key, createOutbox({ taskId, projectId }, () => outboxes.delete(key)));
  return outboxes.get(key);
}

/** The pending rows for one surface. `onChange` follows the draft's own
 *  subscription, so a box is already empty when its row is drawn. */
export function watchTaskCommentOutbox(state, onChange) {
  const outbox = taskCommentOutbox(state);
  const read = outbox.view();
  const service = state.writeOperations;
  const observe = () => outbox.observe(service.readOperations());
  const stops = [outbox.subscribe(() => { if (!state.disposed) onChange(); })];
  if (service) stops.push(service.subscribe?.(observe) || (() => {}));
  return {
    /** Before the task is read there is no timeline to be pending in. */
    read: () => (state.task ? read(state.rows) : { rows: NO_ROWS, replaced: [] }),
    observe() { if (service) observe(); },
    dispose: () => stops.forEach((stop) => stop()),
  };
}
