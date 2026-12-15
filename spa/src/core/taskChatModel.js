// The task conversation's model (#1665, under #1661).
//
// A task's timeline read as a chat: comments are messages, an agent's
// adjacent actions fold into one collapsible run, and everything else is a
// quiet line. Two rules decide what is here at all.
//
// PROVENANCE. An action is drawn only when the record says whose it is: the
// record is this project's task, the entry is an event filed under this task's
// id, and it names the agent that did it. Nothing is inferred from who the
// task is assigned to or from two things happening close together; an entry
// that does not say is left to the full task page, which shows the timeline
// as the bridge answered it.
//
// ORDER. Rows stay in the order the bridge answered them
// (core/trackerTimeline.js). A run never crosses a comment, another actor, the
// Unread divider or a date divider, so opening one cannot move a message to
// the other side of a line the reader is using to find their place.
//
// Pure: no DOM, no clock but the one passed in.

import { timelineRows } from "./trackerTimeline.js";
import { taskUnreadKey } from "./trackerUnread.js";

const HEAD_GAP_MS = 10 * 60 * 1000;

const agentIdOf = (actor) => (actor?.kind === "agent" ? String(actor.agent_id || "").trim() : "");
const filedElsewhere = (entry, taskId) => entry.task_id != null && entry.task_id !== taskId;
const isAgentEvent = (entry) => entry.type === "event" && entry.actor?.kind === "agent";
const provenAgentEvent = (entry, taskId) => entry.task_id === taskId && Boolean(agentIdOf(entry.actor));

function withoutRepeats(entries) {
  const seen = new Set();
  return entries.filter((entry) => {
    if (!entry.id) return true;
    if (seen.has(entry.id)) return false;
    seen.add(entry.id);
    return true;
  });
}

/** An event that only says a comment was written, beside that comment: the
 *  comment is the action, drawn once. */
function withoutRestatedComments(entries) {
  const comments = new Set(entries.filter((entry) => entry.type === "comment").map((entry) => entry.id));
  return entries.filter((entry) => !(entry.type === "event" && comments.has(entry.payload?.comment_id)));
}

/** Whether a cached record is this project's copy of this task. */
export const ownsTaskChatRecord = (record, { taskId, projectId }) =>
  Boolean(record?.task) && record.task.id === taskId && record.task.project_id === projectId;

/** The read cursor covers a prefix of the whole task. An unattributed
 *  event is absent from the transcript but still blocks that prefix until
 *  the full task page reports it read. A foreign task never contributes. */
export function taskChatTimeline(record, owner) {
  if (!ownsTaskChatRecord(record, owner)) return { visible: [], all: [] };
  const own = (record.timeline || []).filter((entry) => entry && !filedElsewhere(entry, owner.taskId));
  const entries = withoutRestatedComments(withoutRepeats(own));
  const all = timelineRows(entries);
  const shown = entries.filter((entry) => !isAgentEvent(entry) || provenAgentEvent(entry, owner.taskId));
  return { visible: shown.length === entries.length ? all : timelineRows(shown), all };
}

const stampMs = (row) => {
  const ms = Date.parse(row.at || "");
  return Number.isFinite(ms) ? ms : null;
};
const pad = (value) => String(value).padStart(2, "0");
const dayKeyOf = (ms) => {
  if (ms == null) return "";
  const date = new Date(ms);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
};
const localDay = (key) => {
  const [year, month, day] = key.split("-").map(Number);
  return new Date(year, month - 1, day);
};
const DAY_MS = 24 * 60 * 60 * 1000;
const daysBefore = (day, now) =>
  Math.round((new Date(now.getFullYear(), now.getMonth(), now.getDate()) - day) / DAY_MS);

/** A day as a reader says it: Today, Yesterday, then `Mon, Dec 14`, with the
 *  year once it is not this one. The words agent chat uses (#1664). */
export function dayLabel(key, now = new Date()) {
  const day = localDay(key);
  const near = ["Today", "Yesterday"][daysBefore(day, now)];
  if (near) return near;
  const year = day.getFullYear() === now.getFullYear() ? {} : { year: "numeric" };
  return day.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", ...year });
}

const actorKey = (actor) => (actor?.kind === "agent" ? `agent:${agentIdOf(actor)}` : String(actor?.kind || ""));
const isAction = (row) => row.type === "event" && Boolean(agentIdOf(row.actor));
const kindOf = (row) => {
  if (row.type === "comment") return "message";
  return isAction(row) ? "actions" : "event";
};

/** How long a run took, when its events establish it: two or more of them,
 *  every stamp readable, and at least a second between first and last. */
function runDuration(rows) {
  if (rows.length < 2) return null;
  const stamps = rows.map(stampMs);
  if (stamps.includes(null)) return null;
  const span = Math.max(...stamps) - Math.min(...stamps);
  return span >= 1000 ? span : null;
}

const durationParts = (ms) => {
  const seconds = Math.floor(ms / 1000);
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (hours) return [`${hours}h`, minutes ? `${minutes}m` : ""];
  return [minutes ? `${minutes}m` : "", seconds % 60 ? `${seconds % 60}s` : ""];
};

/** `6 actions · 1m 42s`, or the count alone when no duration is known. */
export function actionRunLabel({ count, durationMs }) {
  const counted = `${count} ${count === 1 ? "action" : "actions"}`;
  return durationMs ? `${counted} · ${durationParts(durationMs).filter(Boolean).join(" ")}` : counted;
}

const sameGroup = (last, actor) =>
  Boolean(last) && (last.type === "message" || last.type === "actions") && actorKey(last.actor) === actorKey(actor);
const withinGap = (last, ms) => last.endMs == null || ms == null || ms - last.endMs < HEAD_GAP_MS;
const needsHead = (last, row, ms) => !sameGroup(last, row.actor) || !withinGap(last, ms);

const runItem = (row, ms, head) => ({
  type: "actions", key: `run:${row.key}`, actor: row.actor, rows: [row], count: 1, durationMs: null, head, endMs: ms,
});
const messageItem = (row, ms, head) => ({
  type: "message", key: row.key, actor: row.actor, row, head, question: row.askPending === true, endMs: ms,
});
const eventItem = (row, ms) => ({ type: "event", key: row.key, actor: row.actor, row, endMs: ms });
const ITEM_OF = Object.freeze({ actions: runItem, message: messageItem, event: eventItem });

function extendRun(run, row, ms) {
  run.rows.push(row);
  run.count = run.rows.length;
  run.durationMs = runDuration(run.rows);
  run.endMs = ms ?? run.endMs;
}

const continuesRun = (last, row) => last?.type === "actions" && isAction(row) && actorKey(last.actor) === actorKey(row.actor);

/** The dividers a row opens with: its day, when the day turned, and the
 *  Unread line, when this is the first row the reader has not read. */
function dividersBefore(row, ms, reading) {
  const dividers = [];
  const day = dayKeyOf(ms);
  if (day && day !== reading.day) {
    reading.day = day;
    dividers.push({ type: "day", key: day, label: dayLabel(day, reading.now) });
  }
  if (reading.boundary != null && taskUnreadKey(row.key) === reading.boundary) {
    dividers.push({ type: "unread", key: "unread", before: row.key });
  }
  return dividers;
}

/**
 * The transcript, top to bottom.
 *
 * `boundary` is the visit's read boundary (core/taskTimelineReading.js): the
 * unread key of the first row the reader had not read when they opened the
 * task, fixed for as long as they stay.
 */
export function taskChatItems(rows, { boundary = null, now = new Date() } = {}) {
  const items = [];
  const reading = { day: "", boundary, now };
  for (const row of rows || []) {
    const ms = stampMs(row);
    const dividers = dividersBefore(row, ms, reading);
    items.push(...dividers);
    const last = items.at(-1);
    if (continuesRun(last, row)) extendRun(last, row, ms);
    else items.push(ITEM_OF[kindOf(row)](row, ms, needsHead(last, row, ms)));
  }
  return items;
}

/** Every row an item stands for: what the viewport reader counts as seen when
 *  the item is on screen, a collapsed run's actions included. */
export const itemRowKeys = (item) => {
  if (item.type === "actions") return item.rows.map((row) => row.key);
  return item.row ? [item.row.key] : [];
};
