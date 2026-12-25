// What voice is given of one task: the requests waiting on the user in full,
// then as much of its description and latest comments as still fits.
import { displayText } from "./displayText.js";
import { ANSWER_BYTES, mostThatFit } from "./listAnswers.js";
import { wholeRequest } from "./requestText.js";

const LATEST = 5;
const BODY_BYTES = 640;
const COMMENT_BYTES = 180;

const latestComments = (timeline, requestIds) => timeline
  .filter((entry) => entry.type === "comment" && entry.body && !entry.dismissed && !requestIds.has(entry.id)).slice(-LATEST);
const spokenComment = ({ author, body }) => ({ role: author?.kind === "user" ? "user" : "other", text: displayText(body, COMMENT_BYTES) });

const part = (name) => (value) => ({ name, value });
const valuesOf = (parts, wanted) => parts.filter(({ name }) => name === wanted).map(({ value }) => value);

function notesOn({ requests, waiting, unread, shortened, crowded }) {
  const left = waiting - requests.length;
  return [
    unread && "Build could not read what this task is asking the user just now.",
    left && `${left} more requests are not shown. Get their IDs from list_requests, then use read_task with each ID.`,
    requests.some(({ request_cut }) => request_cut) && "A request marked request_cut is too long for voice to read out whole. The user has to open it in Build to answer it.",
    shortened && "Some of the description or comments did not fit.",
    shortened && crowded && "Read this task again on its own to get more.",
  ].filter(Boolean).join(" ");
}

/** `asked` has the task's pending requests as `rows`, and in `unread` the task
 * itself when Build could not read them. */
export function taskReading({ task, timeline = [] }, asked, ids, limit) {
  const comments = latestComments(timeline, new Set(asked.rows.map(({ requestId }) => requestId)));
  const parts = [
    ...asked.rows.map((row) => ({ id: ids.of(row), ...wholeRequest(row.text) })).map(part("requests")),
    part("body")(displayText(task.body, BODY_BYTES)),
    ...comments.toReversed().map(spokenComment).map(part("comments")),
  ];
  return mostThatFit(parts, (shown) => {
    const requests = valuesOf(shown, "requests");
    const [body = ""] = valuesOf(shown, "body");
    const waiting = asked.rows.length;
    const note = notesOn({ requests, waiting, unread: asked.unread.length > 0, shortened: shown.length < parts.length, crowded: limit < ANSWER_BYTES });
    return { status: "looked_up", number: task.number, title: displayText(task.title), task_status: task.status,
      ...(waiting && { requests }), body, comments: valuesOf(shown, "comments").toReversed(), ...(note && { note }) };
  }, limit);
}
