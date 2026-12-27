// What voice is given of one task: the requests waiting on the user in full,
// then as much of its description and latest comments as still fits.
import { voiceRowName } from "./voiceRows.js";
import { displayText } from "./displayText.js";
import { ANSWER_BYTES, leftOut, mostThatFit } from "./listAnswers.js";
import { commentIn, threadMessage, taskDetail } from "./dataReads.js";
import { lacksOriginal, notesOnCut, wholeRequest } from "./requestText.js";

const LATEST = 5;
const BODY_BYTES = 640;
const COMMENT_BYTES = 180;

const latestComments = (timeline, requestIds) => timeline
  .filter((entry) => entry.type === "comment" && entry.body && !entry.dismissed && !requestIds.has(entry.id)).slice(-LATEST);
const spokenComment = ({ author, body }) => ({ role: author?.kind === "user" ? "user" : "other", text: displayText(body, COMMENT_BYTES) });

const part = (name) => (value) => ({ name, value });
const valuesOf = (parts, wanted) => parts.filter(({ name }) => name === wanted).map(({ value }) => value);

function notesOn({ asked: { rows, unread }, given, shortened, crowded }) {
  const left = rows.length - given;
  return [
    unread.length > 0 && "Build could not read what this task is asking the user just now.",
    left && `${left} more requests are not shown. Get their IDs from list_requests, then use read_task with each ID.`,
    ...notesOnCut(rows.slice(0, given)),
    shortened && "Some of the description or comments did not fit.",
    shortened && crowded && "Read this task again on its own to get more.",
  ].filter(Boolean).join(" ");
}

/** Each of a task's alerts with the whole comment it was raised in, for what
 * its one line leaves out. The saved task may be older than its newest alert. */
export async function withComments(read, asked, target, lifetime, commit) {
  const filledFrom = ({ value }) => asked.rows.map((row) => lacksOriginal(row) ? { ...row, body: commentIn(value, row.sourceId) } : row);
  const lacking = read.cached && filledFrom(read).some(lacksOriginal);
  const latest = lacking && await taskDetail(target, lifetime, commit, { live: true }) || read;
  const rows = filledFrom(latest);
  return { detail: latest.value, asked: { ...asked, rows } };
}

/** An alert raised in an agent's own chat, with the message it was raised in,
 * as a function that gives it within so many bytes or says it did not fit. */
export async function chatRequestReading(row, ids, lifetime, commit) {
  const body = row.body ?? (row.chat && await threadMessage(row.chat, row.sourceId, lifetime, commit));
  const known = { ...row, body };
  const cut = notesOnCut([known]).join(" ");
  return (limit) => mostThatFit([{ id: ids.of(row), ...wholeRequest(known) }], (requests) => {
    const { note } = requests.length ? { note: cut } : leftOut(1);
    return { status: "looked_up", agent: voiceRowName(row), requests, ...(note && { note }) };
  }, limit);
}

/** `asked` has the task's pending requests as `rows`, and in `unread` the task
 * itself when Build could not read them. */
export function taskReading({ task, timeline = [] }, asked, ids, limit) {
  const comments = latestComments(timeline, new Set(asked.rows.map(({ requestId, sourceId = requestId }) => sourceId)));
  const parts = [
    ...asked.rows.map((row) => ({ id: ids.of(row), ...wholeRequest(row) })).map(part("requests")),
    part("body")(displayText(task.body, BODY_BYTES)),
    ...comments.toReversed().map(spokenComment).map(part("comments")),
  ];
  return mostThatFit(parts, (shown) => {
    const requests = valuesOf(shown, "requests");
    const [body = ""] = valuesOf(shown, "body");
    const note = notesOn({ asked, given: requests.length, shortened: shown.length < parts.length, crowded: limit < ANSWER_BYTES });
    return { status: "looked_up", number: task.number, title: displayText(task.title), task_status: task.status,
      ...(asked.rows.length && { requests }), body, comments: valuesOf(shown, "comments").toReversed(), ...(note && { note }) };
  }, limit);
}
