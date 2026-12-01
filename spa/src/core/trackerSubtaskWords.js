// What the sub-task events say on a timeline (#1228): `placed` on the task
// that moved, `subtask_added` and `subtask_finished` on its parent (Sub-tasks
// Plan §2). Build writes the parent's two, so their sentences say what it
// noted rather than claim it did the work.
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

export function subtaskAddedSentence(payload) {
  const child = numbered(payload.number);
  if (!child) return "noted a sub-task was added";
  return `noted ${child} was added as a sub-task${payload.later === true ? " for later" : ""}`;
}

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
  subtask_added: childLink,
  subtask_finished: childLink,
});

/** The task a sub-task sentence names, as the `#N` its sentence says it by
 *  and the task that opens: null when the sentence names none by number. */
export function eventTaskLink(row, reading = {}) {
  const link = LINKS[row?.kind];
  return link ? link(row.payload || {}, reading) : null;
}
