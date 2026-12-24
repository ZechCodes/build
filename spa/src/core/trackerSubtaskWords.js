// What the sub-task events say on a timeline (#1228): `placed` on the task
// that moved, `subtask_added` and `subtask_finished` on its parent (Sub-tasks
// Plan §2). Build writes the parent's two. An addition says only that it
// happened, with no actor (#385); the other says what Build noted rather than
// claim it did the work.
//
// A `placed` payload names its parent by id alone. The page's cached detail
// carries its parent's digest, so that parent is named by number; any other
// is "another task".
//
// Pure: no DOM, no app imports.

const numbered = (number) => (Number.isSafeInteger(number) && number > 0 ? `#${number}` : "");

/** The parent a `placed` event put the task under, when the reading knows it. */
const knownParent = (payload, reading) => {
  const parent = reading?.parent;
  return parent && parent.id === payload.parent_task_id ? numbered(parent.number) : "";
};

const parentClause = (payload, reading) => {
  if (!Object.hasOwn(payload, "parent_task_id")) return "";
  if (!payload.parent_task_id) return "made this a top-level task";
  return `made this a sub-task of ${knownParent(payload, reading) || "another task"}`;
};

const laterClause = (later, subject) => {
  if (later === true) return `marked ${subject} for later`;
  return later === false ? `promoted ${subject} from later` : "";
};

// Why Build placed it, when Build did: the one-time boot triage (#1232).
const placedBy = (payload) => (payload.by === "triage" ? " in a one-time tidy-up" : "");

export function placedSentence(payload, _columns, reading) {
  const parent = parentClause(payload, reading);
  const later = laterClause(payload.later, parent ? "it" : "this");
  const placed = [parent, later].filter(Boolean).join(" and ");
  return placed ? `${placed}${placedBy(payload)}` : "placed this";
}

/** The `#N` an addition names its subtask by, or nothing. */
export const numberedSubtask = (payload) => numbered(payload?.number);

const namedSubtask = (payload) => ({
  text: numberedSubtask(payload),
  ...(payload.task_id ? { taskId: String(payload.task_id) } : {}),
});

/** What stands before the name at `index` of `count`: "a and b", "a, b, and c". */
const joinBefore = (index, count) => {
  if (index === 0) return "";
  if (index < count - 1) return ", ";
  return count === 2 ? " and " : ", and ";
};

/** An addition's whole sentence, in pieces: each `#N` with the task it opens,
 *  and the words between. `payload.additions` holds every addition a grouped
 *  row stands for (core/subtaskAdditionGroups.js). */
export function subtaskAddedParts(payload) {
  const later = payload.later === true ? " for later" : "";
  const children = (payload.additions ?? [payload]).map(namedSubtask).filter((child) => child.text);
  if (!children.length) return [{ text: `Subtask added${later}` }];
  const named = children.flatMap((child, index) => [{ text: joinBefore(index, children.length) }, child]);
  return [...named, { text: ` added as ${children.length === 1 ? "subtask" : "subtasks"}${later}` }].filter((part) => part.text);
}

export const subtaskAddedSentence = (payload) => subtaskAddedParts(payload).map((part) => part.text).join("");

export function subtaskFinishedSentence(payload) {
  const child = numbered(payload.number) || "a sub-task";
  const subject = child.startsWith("#") ? `sub-task ${child}` : child;
  return payload.outcome === "closed" ? `noted ${subject} was closed` : `noted ${subject} is done`;
}

const childLink = (payload) => (payload.task_id && numbered(payload.number)
  ? { taskId: String(payload.task_id), text: numbered(payload.number) } : null);

const parentLink = (payload, reading) => {
  const text = payload.parent_task_id ? knownParent(payload, reading) : "";
  return text ? { taskId: String(payload.parent_task_id), text } : null;
};

const LINKS = Object.freeze({
  placed: parentLink,
  subtask_finished: childLink,
});

/** The one task a sub-task sentence names, as the `#N` its sentence says it by
 *  and the task that opens: null when the sentence names none by number.
 *  An addition can name several, and links them itself (`subtaskAddedParts`). */
export function eventTaskLink(row, reading = {}) {
  const link = LINKS[row?.kind];
  return link ? link(row.payload || {}, reading) : null;
}
