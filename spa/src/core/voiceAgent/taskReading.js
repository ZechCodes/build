// What voice is given of one task: the requests waiting on the user in full,
// then as much of its description and latest comments as still fits.
import { displayText } from "./displayText.js";
import { mostThatFit } from "./listAnswers.js";
import { threadMessage, taskDetail } from "./dataReads.js";
import { wholeRequest } from "./requestText.js";

const LATEST = 5;
const BODY_BYTES = 640;
const COMMENT_BYTES = 180;

const latestComments = (timeline, requestIds) => timeline
  .filter((entry) => entry.type === "comment" && entry.body && !entry.dismissed && !requestIds.has(entry.id)).slice(-LATEST);
const spokenComment = ({ author, body }) => ({ role: author?.kind === "user" ? "user" : "other", text: displayText(body, COMMENT_BYTES) });

const CUT_WHOLE = "A request marked request_cut is too long for voice to read out whole. The user has to open it in Build to answer it.";

const part = (name) => (value) => ({ name, value });
const valuesOf = (parts, wanted) => parts.filter(({ name }) => name === wanted).map(({ value }) => value);

function notesOn({ requests, waiting, unread, shortened }) {
  const left = waiting - requests.length;
  return [
    unread && "Build could not read what this task is asking the user just now.",
    left && `${left} more requests are not shown. Get their IDs from list_requests, then use read_task with each ID.`,
    requests.some(({ request_cut }) => request_cut) && CUT_WHOLE,
    shortened && "Some of the description or comments did not fit.",
  ].filter(Boolean).join(" ");
}

const commentBody = ({ timeline = [] }, { sourceId }) => timeline.find(({ id }) => id === sourceId)?.body;

/** Each of a task's alerts with the whole comment it was raised in, for what
 * its one line leaves out. The saved task may be older than its newest alert. */
export async function withComments(read, asked, target, lifetime, commit) {
  const lacking = read.cached && asked.rows.some((row) => row.alert && !row.body && !commentBody(read.value, row));
  const latest = lacking && await taskDetail(target, lifetime, commit, { live: true }) || read;
  const rows = asked.rows.map((row) => row.alert && !row.body ? { ...row, body: commentBody(latest.value, row) } : row);
  return { detail: latest.value, asked: { ...asked, rows } };
}

/** An alert raised in an agent's own chat, with the message it was raised in. */
export async function chatRequestReading(row, ids, lifetime, commit) {
  const body = row.body ?? (row.chat && await threadMessage(row.chat, row.sourceId, lifetime, commit));
  const request = { id: ids.of(row), ...wholeRequest({ ...row, body }) };
  return { status: "looked_up", agent: displayText(row.spokenName ?? row.name), requests: [request],
    ...(request.request_cut && { note: CUT_WHOLE }) };
}

/** `asked` has the task's pending requests as `rows`, and in `unread` the task
 * itself when Build could not read them. */
export function taskReading({ task, timeline = [] }, asked, ids) {
  const comments = latestComments(timeline, new Set(asked.rows.map(({ requestId, sourceId = requestId }) => sourceId)));
  const parts = [
    ...asked.rows.map((row) => ({ id: ids.of(row), ...wholeRequest(row) })).map(part("requests")),
    part("body")(displayText(task.body, BODY_BYTES)),
    ...comments.toReversed().map(spokenComment).map(part("comments")),
  ];
  return mostThatFit(parts, (shown) => {
    const requests = valuesOf(shown, "requests");
    const [body = ""] = valuesOf(shown, "body");
    const waiting = asked.rows.length;
    const note = notesOn({ requests, waiting, unread: asked.unread.length > 0, shortened: shown.length < parts.length });
    return { status: "looked_up", number: task.number, title: displayText(task.title), task_status: task.status,
      ...(waiting && { requests }), body, comments: valuesOf(shown, "comments").toReversed(), ...(note && { note }) };
  });
}
