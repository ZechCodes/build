// Progress rows use the bounded state lists and uncapped counts held on a
// cached task. Older rows can still report the counts they carry.
const DASH_LIMIT = 50; // Matches the bridge's relationship progress state limit.
const count = (value) => Number.isSafeInteger(value) && value > 0 ? value : 0;

const rowNames = {
  subtasks: "Sub-tasks",
  dependents: "Dependent tasks",
  blockers: "Prerequisites",
};

const dashLabels = {
  done: "Done",
  "in-progress": "In progress",
  "blocked-here": "Waiting on this task",
  "blocked-elsewhere": "Waiting on other prerequisites",
  incomplete: "Incomplete",
  unknown: "Status unavailable",
};

const dashRank = Object.fromEntries(Object.keys(dashLabels).map((state, rank) => [state, rank]));

function dashState(state) {
  if (!state) return "unknown";
  if (state.status === "done") return "done";
  if (state.blocked === "other") return "blocked-elsewhere";
  if (state.blocked === "this") return "blocked-here";
  return state.status === "in_progress" ? "in-progress" : "incomplete";
}

function progressRowHtml(kind, row) {
  const total = count(row?.total);
  if (!total) return "";
  const done = Math.min(count(row.done), total);
  const states = Array.isArray(row.states) ? row.states : [];
  const name = rowNames[kind];
  const visible = Math.min(total, DASH_LIMIT);
  const orderedStates = states.slice(0, visible).map(dashState).sort((a, b) => dashRank[a] - dashRank[b]);
  const dashes = Array.from({ length: visible }, (_value, index) => {
    const state = orderedStates[index] ?? "unknown";
    return `<span class="task-progress-dash" data-progress-state="${state}" title="${dashLabels[state]}"></span>`;
  }).join("");
  const overflow = total - visible;
  const overflowMark = overflow ? `<span class="task-progress-overflow">+${overflow}</span>` : "";
  return `<div class="task-progress" data-progress-kind="${kind}">
    <span class="task-progress-count" title="${name}" aria-hidden="true">${done}/${total}</span><span
      class="task-progress-dashes" role="progressbar" aria-label="${name}" aria-valuemin="0" aria-valuemax="${total}"
      aria-valuenow="${done}" aria-valuetext="${done} of ${total} ${name.toLowerCase()} done">${dashes}${overflowMark}</span></div>`;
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
  return Object.keys(rowNames).map((kind) => progressRowHtml(kind, progress[kind])).join("");
}
