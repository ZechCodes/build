// Match supported selectors against the cached list while tasks.list is in
// flight. A single label or assignee can narrow that read. Multiple choices,
// search text and Later are handled locally.
import { UNASSIGNED, assigneeFromKey, assigneeKey, columnsOf, isFinished, isLaterItem, supportsClosedStatus, taskStatus } from "./trackerModel.js";
import { taskHasUndeliveredAssignment } from "./trackerTaskReadiness.js";
import { canonicalSummaryFilters } from "./taskSummaryQuery.js";

/**
 * What one filter holds, always as a list.
 *
 * A menu answers a list; the default and every older caller answer a string;
 * "nothing chosen" is the empty list, the empty string and absent alike. One
 * reading of all of them, here, so nothing downstream has to ask.
 */
export const chosenOf = (value) =>
  Array.isArray(value) ? value.filter((one) => one !== "" && one != null) : value ? [String(value)] : [];

/** The one value a param can carry, or nothing. `tasks.list` narrows on ONE
 *  label and ONE assignee, so two chosen is not a narrower read — it is a
 *  wider one, narrowed here afterwards. */
const onlyOne = (value) => {
  const chosen = chosenOf(value);
  return chosen.length === 1 ? chosen[0] : undefined;
};

/** Nothing narrowed: every task of the project, open and closed. What the
 *  WHOLE list is read with — the menus are built from it, and a menu offering
 *  only what the current narrowing left could not offer Closed at all. */
export const NO_FILTERS = Object.freeze({ state: "", status: "", assignee: "", label: "" });

/** The word that means "held by somebody, no matter who", including a saved
 *  pending delivery. `tasks.list` takes it beside actor shapes and `"none"`. */
export const ANY_ASSIGNEE = "any";

/** The assignee param a filter value becomes: the two words ride as words, an
 *  actor key rides as the tagged shape, and an empty filter sends nothing —
 *  absent means "both" for state and "anyone" here. */
function assigneeParam(value) {
  if (!value) return undefined;
  if (value === ANY_ASSIGNEE || value === UNASSIGNED) return value;
  return assigneeFromKey(value) || undefined;
}

function statusParams(filters, advertisedColumns) {
  const status = onlyOne(filters.status);
  const state = onlyOne(filters.state);
  const canonical = supportsClosedStatus(advertisedColumns);
  // An older bridge filters raw state and columns. Read broad pages so the
  // SPA can classify old ordinary tasks and PR outcomes after caching.
  if (status === "closed" || status === "done") return canonical ? { status } : {};
  if (!canonical && !status && state) return {};
  return { ...(status ? { status } : {}), ...(state ? { state } : {}) };
}

/** The filters as `tasks.list` params. Omit unrestricted selections. */
export function taskListParams(projectId, filters = {}, advertisedColumns) {
  const params = statusParams(filters, advertisedColumns);
  const label = onlyOne(filters.label);
  if (label) params.label = label;
  const assignee = assigneeParam(onlyOne(filters.assignee));
  if (assignee !== undefined) params.assignee = assignee;
  return { project_id: projectId, ...params };
}

/** Equivalent wire selectors share a cache query, while RPCs retain the
 * representative spelling selected by the user. Keep the scalar shape used
 * by legacy query readers and mutations. */
export function taskListCacheParams(params) {
  const { project_id: projectId, ...filters } = params;
  const canonical = canonicalSummaryFilters(filters);
  const selected = { project_id: projectId };
  for (const [scalar, plural] of [["state", "states"], ["status", "statuses"], ["label", "labels"], ["assignee", "assignees"]]) {
    if (canonical[plural]?.length) selected[scalar] = canonical[plural][0];
  }
  return selected;
}

function assigneeMatches(task, want) {
  // AssigneeFilter::matches tests Option presence. An active intent supplies
  // Some(target), even for null or a target without a truthy kind.
  const assigned = Boolean(task.assignee) || taskHasUndeliveredAssignment(task);
  if (want === ANY_ASSIGNEE) return assigned;
  if (want === UNASSIGNED) return !assigned;
  // Pending presence satisfies any, but its target is not an exact assignee.
  return assigneeKey(task.assignee) === want;
}

/** Any of them, or none chosen at all. Any-of and not all-of: a reader ticking
 *  a second label is widening what they will accept, which is what a list of
 *  checkboxes reads as everywhere else. */
const anyOf = (value, wants) => {
  const chosen = chosenOf(value);
  return !chosen.length || chosen.some((want) => wants(want));
};

// Match the bridge's eq_ignore_ascii_case: opaque bytes, whitespace and
// non-ASCII letters retain their identity.
const asciiLabel = (label) => label.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
const labelMatches = (labels, want) => (labels || []).some((label) => asciiLabel(label) === asciiLabel(want));

const matches = (task, filters) =>
  anyOf(filters.state, (want) => (taskStatus(task) === "closed" ? "closed" : "open") === want) &&
  anyOf(filters.status, (want) => taskStatus(task) === want) &&
  anyOf(filters.label, (want) => labelMatches(task.labels, want)) &&
  anyOf(filters.assignee, (want) => assigneeMatches(task, want));

/** The same narrowing, applied here — what the cached list is painted through
 *  until the bridge's own answer lands. */
export const filterTasks = (tasks, filters = {}) => (tasks || []).filter((task) => matches(task, filters));

/** Keep local selections out of the query shared with other readers. */
export const queryFilters = (filters) => ({
  ...filters,
  status: filters.status === "later" ? "" : filters.status,
  label: onlyOne(filters.label),
  assignee: onlyOne(filters.assignee),
});

function matchesSearchStatus(task, status) {
  if (status === "later") return isLaterItem(task);
  if (isLaterItem(task)) return false;
  return status ? taskStatus(task) === status : !isFinished(task);
}

export function searchResults(tasks, filters, term) {
  const needle = term.trim().toLowerCase();
  const number = needle.replace(/^#/, "");
  // Multiple choices share the broad cache record. Apply them on every
  // paint, including a newer answer that supersedes the initial preview.
  const local = {};
  for (const name of ["label", "assignee"]) {
    if (chosenOf(filters[name]).length > 1) local[name] = filters[name];
  }
  return tasks.filter((task) => {
    if (!matchesSearchStatus(task, filters.status) || !matches(task, local)) return false;
    if (!needle || String(task.number) === number) return true;
    return [task.title, ...(task.labels || []), task.body]
      .some((text) => typeof text === "string" && text.toLowerCase().includes(needle));
  });
}

export const narrowsTheRead = (filters = {}) =>
  Object.keys(NO_FILTERS).some((name) => chosenOf(filters[name]).length > 0);

/** Newest first, by number descending — the order `tasks.list` answers in, so
 *  a task inserted optimistically lands where the next read will put it. */
export const sortTasks = (tasks) =>
  [...(tasks || [])].sort((left, right) => Number(right.number || 0) - Number(left.number || 0));

/** Every label any of these tasks wears, alphabetically — the label filter's
 *  offer. Built from the project's whole list rather than from the narrowed
 *  one, so choosing a label never empties the menu it was chosen from.
 *
 *  A blank label is dropped: it is nothing a reader can ask for, and the empty
 *  string is reserved for clearing the selection — two offers with one value is
 *  a menu whose second entry can never be reached. */
export const labelsOf = (tasks) =>
  [...new Set((tasks || []).flatMap((task) => task.labels || []).filter(Boolean))].sort();

/** Every assignee any of these tasks has, as filter values. The caller names
 *  them (core/trackerAssignee.js knows the project's agents); this only says
 *  which ones are worth offering. */
export const assigneesOf = (tasks) => {
  const seen = new Map();
  for (const task of tasks || []) {
    if (!task.assignee || !task.assignee.kind) continue;
    seen.set(assigneeKey(task.assignee), task.assignee);
  }
  return [...seen.entries()].map(([value, assignee]) => ({ value, assignee }));
};

/**
 * Who the Tasks tab can narrow by.
 *
 * The three standing answers, then You, then every agent of the project
 * grouped by the workspace it stands on — the same grouping the assignee
 * picker uses (core/trackerAssignee.js), because one agent should be found the
 * same way wherever it is chosen. Then anybody a task actually names who is
 * none of those: an agent that has left the project still holds tasks, and a
 * filter that cannot name it cannot find them.
 *
 * `groups` is optional: a caller with no feed to hand still gets the standing
 * answers and everybody the tasks name.
 */
const STANDING_ASSIGNEES = Object.freeze([
  { value: "", label: "Assignee" },
  { value: ANY_ASSIGNEE, label: "Anyone assigned" },
  { value: UNASSIGNED, label: "Unassigned" },
  { value: "user", label: "You" },
]);

/** The project's agents, under the workspace each stands on. */
const agentAssignees = (groups) =>
  (groups || []).flatMap((group) =>
    (group.agents || []).map((agent) => ({ value: `agent:${agent.id}`, label: agent.label, group: group.name })),
  );

/** Anybody a task names who is none of the above. An agent that has left the
 *  project still holds tasks, and a filter that cannot name it cannot find
 *  them. */
const strandedAssignees = (tasks, labelFor) =>
  assigneesOf(tasks).map(({ value, assignee }) => ({
    value,
    label: labelFor(assignee) || value,
    group: "No longer in this project",
  }));

/** The first of each value and none of the repeats — an agent standing on a
 *  workspace is the same agent as the one holding a task. */
const firstOfEach = (rows) => {
  const named = new Set();
  return rows.filter((row) => !named.has(row.value) && named.add(row.value));
};

export function assigneeFilterOptions(tasks, labelFor = () => "", groups = []) {
  return firstOfEach([...STANDING_ASSIGNEES, ...agentAssignees(groups), ...strandedAssignees(tasks, labelFor)]);
}

export function filterOptions(tasks, columns, labelFor = () => "", groups = []) {
  return {
    statuses: [
      { value: "", label: "Status" },
      { value: "open", label: "Open" },
      ...columnsOf(columns).map((column) => ({ value: column.id, label: column.name })),
    ],
    assignees: assigneeFilterOptions(tasks, labelFor, groups),
    labels: [{ value: "", label: "Labels" }, ...labelsOf(tasks).map((label) => ({ value: label, label }))],
  };
}
