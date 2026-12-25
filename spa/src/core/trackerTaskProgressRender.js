import { ICON_FLAG_CHECKERED, ICON_STOP_SIGN, ICON_TASK } from "./icons.js";

// Progress rows use the bounded state lists and uncapped counts held on a
// cached task. Older rows can still report the counts they carry.
const DASH_LIMIT = 50; // Matches the bridge's relationship progress state limit.
const count = (value) => Number.isSafeInteger(value) && value > 0 ? value : 0;

// In the order they are drawn. The labels are these rows' own short names: the
// rest of the app says Prerequisites and Sub-tasks.
const progressRows = {
  blockers: { label: "Waiting on", icon: ICON_STOP_SIGN },
  subtasks: { label: "Tasks", icon: ICON_TASK },
  dependents: { label: "Blocking", icon: ICON_FLAG_CHECKERED },
};

// What a dash can say, in the order a row shows them. `state` is its colour:
// several things to say share one.
const dashes = {
  done: { state: "done", label: "Done" },
  inProgress: { state: "under-way", label: "In progress" },
  inReview: { state: "under-way", label: "In review" },
  waitingHere: { state: "not-started", label: "Waiting on this task" },
  waitingElsewhere: { state: "not-started", label: "Waiting on other prerequisites" },
  notStarted: { state: "not-started", label: "Not started" },
  unknown: { state: "unknown", label: "Status unavailable" },
};
const dashOrder = Object.values(dashes);

const statusDashes = new Map([
  ["done", dashes.done], ["in_progress", dashes.inProgress], ["in_review", dashes.inReview], ["open", dashes.notStarted],
]);
const blockedDashes = new Map([["this", dashes.waitingHere], ["other", dashes.waitingElsewhere]]);

const dashOf = (state) => (state?.status !== "done" && blockedDashes.get(state?.blocked))
  || statusDashes.get(state?.status) || dashes.unknown;

function dashesHtml(states, visible) {
  const known = (Array.isArray(states) ? states : []).slice(0, visible).map(dashOf);
  const unavailable = Array(visible - known.length).fill(dashes.unknown);
  return [...known, ...unavailable]
    .sort((a, b) => dashOrder.indexOf(a) - dashOrder.indexOf(b))
    .map(({ state, label }) => `<span class="task-progress-dash" data-progress-state="${state}" title="${label}"></span>`)
    .join("");
}

/** The dashes that fit are the stylesheet's choice (styles/taskProgress.css),
 *  which also counts the rest into the overflow mark from `--progress-total`. */
function progressRowHtml(kind, row) {
  const total = count(row?.total);
  if (!total) return "";
  const done = Math.min(count(row.done), total);
  const { label, icon } = progressRows[kind];
  const words = `${label}: ${done} of ${total} done`;
  const visible = Math.min(total, DASH_LIMIT);
  return `<div class="task-progress" data-progress-kind="${kind}" title="${words}">
    <span class="task-progress-icon" aria-hidden="true">${icon}</span>
    <span class="task-progress-count" aria-hidden="true">${done}/${total}</span>
    <span class="task-progress-dashes" role="progressbar" aria-label="${label}" aria-valuemin="0" aria-valuemax="${total}"
      aria-valuenow="${done}" aria-valuetext="${words}" style="--progress-total:${total}">${dashesHtml(row.states, visible)}<span
      class="task-progress-overflow"${total > visible ? " data-past-limit" : ""}></span></span>
    <span class="task-progress-label" aria-hidden="true">${label}</span></div>`;
}

function legacyDependencyRow(total, entries) {
  const edges = Array.isArray(entries) ? entries : [];
  return { total: Math.max(count(total), edges.length), done: edges.filter((edge) => edge.status === "done").length };
}

function legacyProgress(task, subtaskCounts) {
  const dependencies = task?.dependencies;
  return {
    subtasks: { total: subtaskCounts?.required, done: subtaskCounts?.done },
    dependents: legacyDependencyRow(dependencies?.blocks_count, dependencies?.blocks),
    blockers: legacyDependencyRow(dependencies?.waiting_on_count, dependencies?.waiting_on),
  };
}

export function taskProgressRowsHtml(task, subtaskCounts) {
  const progress = task?.progress ?? legacyProgress(task, subtaskCounts);
  const rows = Object.keys(progressRows).map((kind) => progressRowHtml(kind, progress[kind])).join("");
  return rows && `<div class="task-progress-rows">${rows}</div>`;
}
