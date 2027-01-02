import { ICON_FLAG_CHECKERED, ICON_STOP_SIGN, ICON_TASK } from "./icons.js";

// Progress rows use the bounded state lists and uncapped counts held on a
// cached task. Older rows can still report the counts they carry.
const DASH_LIMIT = 50; // Matches the bridge's relationship progress state limit.
const SUBTASK_LINE_LIMIT = 200; // Enough to fill a line 1,200px long.
const count = (value) => Number.isSafeInteger(value) && value > 0 ? value : 0;

// In the order they are drawn. The labels are these rows' own short names: the
// rest of the app says Prerequisites and Sub-tasks.
const progressRows = {
  blockers: { label: "Waiting on", icon: ICON_STOP_SIGN, lines: wholeRow },
  subtasks: { label: "Tasks", icon: ICON_TASK, lines: byStatus },
  dependents: { label: "Blocking", icon: ICON_FLAG_CHECKERED, lines: wholeRow },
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

const inDrawnOrder = (drawn) => [...drawn].sort((a, b) => dashOrder.indexOf(a) - dashOrder.indexOf(b));
const knownDashes = (states) => (Array.isArray(states) ? states : []).map(dashOf);
const repeated = (dash, number) => Array(Math.max(0, number)).fill(dash);

/** One line for the whole row, as the states were sent. */
function wholeRow({ states }, { total }) {
  const visible = Math.min(total, DASH_LIMIT);
  const known = knownDashes(states).slice(0, visible);
  return [{ total, drawn: inDrawnOrder([...known, ...repeated(dashes.unknown, visible - known.length)]) }];
}

/** A line each for done, under way and waiting. The counts are exact and the
 *  states can be cut short, so done comes from its count, and an unfinished task
 *  with no state waits as unknown. */
function byStatus({ states }, { done, total }) {
  const unfinished = inDrawnOrder(knownDashes(states).filter((dash) => dash !== dashes.done)).slice(0, total - done);
  const underWay = unfinished.filter((dash) => dash.state === "under-way");
  const waiting = unfinished.filter((dash) => dash.state !== "under-way");
  const unsaid = repeated(dashes.unknown, total - done - unfinished.length);
  return [repeated(dashes.done, done), underWay, [...waiting, ...unsaid]]
    .filter((line) => line.length)
    .map((line) => ({ total: line.length, drawn: line.slice(0, SUBTASK_LINE_LIMIT) }));
}

const dashHtml = ({ state, label }) => `<span class="task-progress-dash" data-progress-state="${state}" title="${label}"></span>`;
const lineHtml = ({ total, drawn }) => `<span class="task-progress-line" style="--line-total:${total};--line-drawn:${drawn.length}"><span
  class="task-progress-fit">${drawn.map(dashHtml).join("")}</span><span class="task-progress-overflow"></span></span>`;

/** Whether the lines share one, which dashes fit and what each mark counts are
 *  the stylesheet's to work out (styles/taskProgress.css). */
function progressRowHtml(kind, row) {
  const total = count(row?.total);
  if (!total) return "";
  const done = Math.min(count(row.done), total);
  const { label, icon, lines } = progressRows[kind];
  const words = `${label}: ${done} of ${total} done`;
  const drawn = lines(row, { done, total });
  const cut = total - drawn.reduce((sum, line) => sum + line.drawn.length, 0);
  return `<div class="task-progress" data-progress-kind="${kind}" title="${words}">
    <span class="task-progress-icon" aria-hidden="true">${icon}</span>
    <span class="task-progress-count" aria-hidden="true">${done}/${total}</span>
    <span class="task-progress-dashes" role="progressbar" aria-label="${label}" aria-valuemin="0" aria-valuemax="${total}"
      aria-valuenow="${done}" aria-valuetext="${words}" style="--progress-total:${total};--progress-cut:${cut}"><span
      class="task-progress-lines">${drawn.map(lineHtml).join("")}</span></span>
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
