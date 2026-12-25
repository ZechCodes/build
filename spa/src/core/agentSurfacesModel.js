import { elapsedClock, runningClock } from "./agentRailModel.js";
import { buildAgentChatKind } from "./agentLineageModel.js";
import { shortModelNameOr } from "./agentChoice.js";
import { agentWorkLabel } from "./agentRunning.js";

export const WORKFLOW_ENTRY_KIND = "workflows";
export const AGENT_ENTRY_KIND = "subagents";
export const SHELL_ENTRY_KIND = "shells";
export const CHECKLIST_ENTRY_KIND = "checklist";
/** The tasks this agent holds and follows (#34). A surface like the others:
 *  behind a pill, opened when the reader wants it, with what the agent is
 *  finished with folded away. */
export const TASKS_ENTRY_KIND = "tasks";
/** The Build agents this agent made through the Build MCP (#216). Not a kind
 *  of its own: they share the Agents pill and viewer with the harness's
 *  sub-agents, grouped apart from them. */
export const BUILD_AGENTS_KEY = "build_agents";

/** In the order the reader sees them, in the pill and in the … menu (#212). */
export const SURFACE_KINDS = [
  AGENT_ENTRY_KIND,
  SHELL_ENTRY_KIND,
  TASKS_ENTRY_KIND,
  WORKFLOW_ENTRY_KIND,
  CHECKLIST_ENTRY_KIND,
];

const KIND_LABELS = {
  [WORKFLOW_ENTRY_KIND]: "Workflows",
  [AGENT_ENTRY_KIND]: "Agents",
  [SHELL_ENTRY_KIND]: "Shells",
  [CHECKLIST_ENTRY_KIND]: "Todos",
  [TASKS_ENTRY_KIND]: "Tasks",
};

const PENDING_STATE = "pending";
const RUNNING_STATE = "running";
const DONE_STATE = "done";

const RUNNING_MARK = "running";
const DONE_MARK = "ok";
const FAILED_MARK = "error";
const FINISHED_MARKS = [DONE_MARK, FAILED_MARK];

const RUN_STATE_MARKS = {
  running: { mark: RUNNING_MARK, label: "Running" },
  done: { mark: DONE_MARK, label: "Done" },
  failed: { mark: FAILED_MARK, label: "Failed" },
};

const AGENT_STATE_MARKS = {
  queued: { mark: "pending", label: "Queued" },
  ...RUN_STATE_MARKS,
};

/** What a task's standing means to the fold. Working (or legacy In progress)
 *  counts as running — it is the only one the agent is actually doing —
 *  and the three it is finished with carry the done mark, which is what puts
 *  them under the fold. In review is among them: the agent has said the work
 *  is ready to be looked at and has nothing more to do with it. */
const TASK_STATE_MARKS = {
  working: { mark: RUNNING_MARK, label: "Working" },
  in_progress: { mark: RUNNING_MARK, label: "In progress" },
  assigned: { mark: PENDING_STATE, label: "Assigned" },
  blocked: { mark: "blocked", label: "Blocked" },
  tracked: { mark: PENDING_STATE, label: "Tracking" },
  in_review: { mark: DONE_MARK, label: "In review" },
  done: { mark: DONE_MARK, label: "Done" },
  closed: { mark: DONE_MARK, label: "Closed" },
};

/** Where a Build agent stands, as its row says it: working (itself or through
 *  an agent it made), waiting, or never started. */
const BUILD_AGENT_STATE_MARKS = {
  running: { mark: RUNNING_MARK, label: "Working" },
  idle: { mark: PENDING_STATE, label: "Idle" },
  failed: { mark: FAILED_MARK, label: "Failed to start" },
};

const STATE_MARKS_BY_KIND = {
  [WORKFLOW_ENTRY_KIND]: RUN_STATE_MARKS,
  [AGENT_ENTRY_KIND]: AGENT_STATE_MARKS,
  [SHELL_ENTRY_KIND]: RUN_STATE_MARKS,
  [CHECKLIST_ENTRY_KIND]: {
    pending: { mark: "pending", label: "Pending" },
    in_progress: { mark: RUNNING_MARK, label: "In progress" },
    completed: { mark: DONE_MARK, label: "Completed" },
    blocked: { mark: "blocked", label: "Blocked" },
  },
  [TASKS_ENTRY_KIND]: TASK_STATE_MARKS,
};

const OPEN_SURFACE_KEY_PREFIX = "build.agentSurfaces.open.";

export const SURFACE_PILL_GRACE_MS = 60000;

const KINDS_THAT_LINGER = [AGENT_ENTRY_KIND, SHELL_ENTRY_KIND];

export function surfaceStateMark(kind, state) {
  const marks = STATE_MARKS_BY_KIND[kind];
  if (!marks) return null;
  return marks[state] || null;
}

function entriesOfKind(surfaces, kind) {
  if (!surfaces || !SURFACE_KINDS.includes(kind)) return [];
  const entries = surfaces[kind];
  return Array.isArray(entries) ? entries : [];
}

/** What rides beside a kind's own entries and counts toward its pill: the
 *  Agents pill counts the Build agents with the sub-agents. */
const COMPANION_ENTRIES = {
  [AGENT_ENTRY_KIND]: (surfaces) => {
    const entries = surfaces && surfaces[BUILD_AGENTS_KEY];
    return Array.isArray(entries) ? entries : [];
  },
};

const companionsOf = (surfaces, kind) => (COMPANION_ENTRIES[kind] ? COMPANION_ENTRIES[kind](surfaces) : []);

const companionIsRunning = (entry) => BUILD_AGENT_STATE_MARKS[entry?.state]?.mark === RUNNING_MARK;

function stateMarkIs(kind, entry, mark) {
  const stateMark = surfaceStateMark(kind, entry && entry.state);
  return !!stateMark && stateMark.mark === mark;
}

export function emptySurfaceVisibility() {
  return { openKind: null, kinds: {} };
}

function kindVisibility(visibility, kind) {
  const kinds = (visibility && visibility.kinds) || {};
  return kinds[kind] || {};
}

export function advanceSurfaceVisibility(visibility, surfaces, nowMs) {
  const kinds = { ...((visibility && visibility.kinds) || {}) };
  for (const kind of KINDS_THAT_LINGER) {
    if (!runningEntryCount(surfaces, kind)) continue;
    kinds[kind] = { ...kindVisibility(visibility, kind), lastRunningSeenAt: nowMs };
  }
  return { openKind: (visibility && visibility.openKind) || null, kinds };
}

export function openedSurfaceVisibility(visibility, kind, nowMs) {
  const wasOpen = (visibility && visibility.openKind) || null;
  const opening = kind || null;
  if (wasOpen === opening) return visibility || emptySurfaceVisibility();
  const kinds = { ...((visibility && visibility.kinds) || {}) };
  if (wasOpen) kinds[wasOpen] = { ...kindVisibility(visibility, wasOpen), closedAt: nowMs };
  return { openKind: opening, kinds };
}

function runningEntryCount(surfaces, kind) {
  return entriesOfKind(surfaces, kind).filter((entry) => stateMarkIs(kind, entry, RUNNING_MARK)).length
    + companionsOf(surfaces, kind).filter(companionIsRunning).length;
}

function checklistProgress(surfaces) {
  const entries = entriesOfKind(surfaces, CHECKLIST_ENTRY_KIND);
  const completed = entries.filter((entry) => entry?.state === "completed").length;
  return `${completed}/${entries.length}`;
}

function graceExpiryFor(visibility, kind, nowMs) {
  const { lastRunningSeenAt, closedAt } = kindVisibility(visibility, kind);
  const ends = [lastRunningSeenAt, closedAt]
    .filter((at) => Number.isFinite(at))
    .map((at) => at + SURFACE_PILL_GRACE_MS)
    .filter((end) => end > nowMs);
  return ends.length ? Math.max(...ends) : null;
}

function pillIsShown(kind, runningCount, visibility, nowMs) {
  if (!KINDS_THAT_LINGER.includes(kind)) return true;
  if (runningCount > 0) return true;
  if (visibility && visibility.openKind === kind) return true;
  return graceExpiryFor(visibility, kind, nowMs) !== null;
}

export function surfacesAfterGrace(surfaces, seenAtMs, nowMs) {
  if (!surfaces || seenAtMs + SURFACE_PILL_GRACE_MS >= nowMs) return surfaces;
  const kept = { ...surfaces };
  for (const kind of KINDS_THAT_LINGER) delete kept[kind];
  return kept;
}

export function surfaceKindLabel(kind) {
  return KIND_LABELS[kind] || "";
}

function kindsWithContent(surfaces) {
  return SURFACE_KINDS.filter(
    (kind) =>
      entriesOfKind(surfaces, kind).length > 0 || companionsOf(surfaces, kind).length > 0,
  ).map((kind) => ({
    kind,
    label: surfaceKindLabel(kind),
    count: runningEntryCount(surfaces, kind),
    ...(kind === CHECKLIST_ENTRY_KIND ? { progress: checklistProgress(surfaces) } : {}),
  }));
}

export function surfacePills(surfaces, visibility = null, nowMs = 0) {
  return kindsWithContent(surfaces).filter(({ kind, count }) => pillIsShown(kind, count, visibility, nowMs));
}

/** What the … menu says under a surface's name. A task is not "running" —
 *  an agent is working on it — so that one kind says what it is doing. */
const runningWord = (kind, count) =>
  kind === TASKS_ENTRY_KIND ? `${count} in progress` : `${count} running`;

export function surfaceMenuOptions(surfaces) {
  return kindsWithContent(surfaces).map(({ kind, label, count, progress }) => ({
    id: kind,
    label,
    description: progress ? `${progress} completed` : count ? runningWord(kind, count) : "",
  }));
}

/** The …'s group of what the agent opened — things to open, each with how
 *  much of it is going on — or null when it has opened nothing. The group is
 *  absent rather than empty: the menu stands on the conversation's settings
 *  alone (core/agentRail.js `surfaceMenuGroupsInFocus`). */
export function surfaceMenuGroup(surfaces) {
  const options = surfaceMenuOptions(surfaces);
  return options.length ? { id: "show", label: "Show", options } : null;
}

export function nextSurfacePillExpiry(surfaces, visibility, nowMs) {
  const expiries = KINDS_THAT_LINGER.filter(
    (kind) =>
      (entriesOfKind(surfaces, kind).length > 0 || companionsOf(surfaces, kind).length > 0) &&
      !runningEntryCount(surfaces, kind) &&
      !(visibility && visibility.openKind === kind),
  )
    .map((kind) => graceExpiryFor(visibility, kind, nowMs))
    .filter((end) => end !== null);
  return expiries.length ? Math.min(...expiries) : null;
}

export function openSurfaceKind(surfaces, wanted, visibility = null, nowMs = 0) {
  return surfacePills(surfaces, visibility, nowMs).some((pill) => pill.kind === wanted) ? wanted : null;
}

function claimKey(kind, id, index, claimed) {
  if (id && !claimed.has(id)) return id;
  let fallbackIndex = index;
  while (claimed.has(`${kind}-${fallbackIndex}`)) fallbackIndex += 1;
  return `${kind}-${fallbackIndex}`;
}

function keyedBy(keyPrefix, entries, shape) {
  const claimed = new Set();
  return entries.map((given, index) => {
    const entry = given || {};
    const key = claimKey(keyPrefix, entry.id ? String(entry.id) : "", index, claimed);
    claimed.add(key);
    return { key, ...shape(entry, index) };
  });
}

export function entryClock(startedAt, durationMs, running, nowMs) {
  if (running && Number.isFinite(startedAt)) {
    return { clock: elapsedClock(startedAt, nowMs), runningSince: startedAt };
  }
  if (Number.isFinite(durationMs)) return { clock: runningClock(durationMs / 1000), runningSince: null };
  return { clock: "", runningSince: null };
}

function keyedRows(keyPrefix, entryKind, entries, normalise, { nowMs = 0 } = {}) {
  return keyedBy(keyPrefix, entries, (entry, index) => ({
    id: entry.id || null,
    state: entry.state || "",
    stateMark: surfaceStateMark(entryKind, entry.state),
    subject: rowSubject(entryKind, entry),
    ...entryClock(entry.started_at, entry.duration_ms, stateMarkIs(entryKind, entry, RUNNING_MARK), nowMs),
    ...normalise(entry, index),
  }));
}

function phasesOf(workflow) {
  return workflow && Array.isArray(workflow.phases) ? workflow.phases : [];
}

function agentsOf(phase) {
  return phase && Array.isArray(phase.agents) ? phase.agents : [];
}

function lastToolText(lastTool) {
  if (!lastTool) return "";
  return [lastTool.name, lastTool.summary].filter(Boolean).join(" ");
}

/** An entry's short model name for the badge and its full label for expanded
 *  details, using the entry's harness or the focused agent's as a fallback. */
function modelNamesOf(entry, modelLabel) {
  if (!entry.model) return { model: "", modelName: "" };
  const modelName = modelLabel(entry.model, entry.provider);
  return {
    model: shortModelNameOr(entry.model, modelName),
    modelName,
  };
}

function agentRow(entry, modelLabel) {
  return {
    label: entry.label || "",
    description: entry.description,
    ...modelNamesOf(entry, modelLabel),
    reasoningEffort: entry.reasoning_effort,
    tokens: Number.isFinite(entry.tokens) ? entry.tokens : null,
    toolCalls: Number.isFinite(entry.tool_calls) ? entry.tool_calls : null,
    lastTool: lastToolText(entry.last_tool),
    result: entry.result || "",
    error: entry.error || "",
    attempt: Number.isFinite(entry.attempt) ? entry.attempt : null,
    callSequence: Number.isFinite(entry.call_sequence) ? entry.call_sequence : null,
  };
}

const rawModelId = (modelId) => modelId;

export function agentRows(agents, reading = {}) {
  const { modelLabel = rawModelId } = reading;
  const entries = Array.isArray(agents) ? agents : [];
  return keyedRows("agent", AGENT_ENTRY_KIND, entries, (entry) => agentRow(entry, modelLabel), reading);
}

const startedAtMs = (entry) => (Number.isFinite(entry.started_at) ? entry.started_at : null);

/** Where a Build agent's chat opens: its own page, or — for one with none,
 *  such as a branch's (#223) — here, when this rail is the entity it is on. */
const chatKindOf = (entry, hereEntityId) => buildAgentChatKind({ kind: entry.kind, workspaceId: entry.workspace_id })
  || (entry.entity_id && entry.entity_id === hereEntityId ? "here" : null);

function buildAgentWork(entry) {
  const stateMark = BUILD_AGENT_STATE_MARKS[entry.state] || null;
  if (!companionIsRunning(entry)) return { workMode: "", stateMark };
  const workMode = entry.work_mode || "own";
  return { workMode, stateMark: { mark: RUNNING_MARK, label: agentWorkLabel(workMode) } };
}

/** The Build agents this agent made, as the Agents viewer's second group
 *  draws them: running first, and each carrying where its chat is, for the
 *  press that opens it — or no page at all, for a row nothing opens. */
export function buildAgentRows(surfaces, { nowMs = 0, hereEntityId = null, modelLabel = rawModelId } = {}) {
  const entries = companionsOf(surfaces, AGENT_ENTRY_KIND);
  const rows = keyedBy("build-agent", entries, (entry) => {
    const running = companionIsRunning(entry);
    return {
      id: entry.id || null,
      state: entry.state || "",
      ...buildAgentWork(entry),
      subject: entry.name || entry.id || "",
      ...modelNamesOf(entry, modelLabel),
      kind: entry.kind || "",
      workspaceName: entry.workspace_name || "",
      entityId: entry.entity_id || null,
      workspaceId: entry.workspace_id || null,
      chatKind: chatKindOf(entry, hereEntityId),
      ...entryClock(startedAtMs(entry), null, running, nowMs),
    };
  });
  return [...rows.filter((row) => row.state === "running"), ...rows.filter((row) => row.state !== "running")];
}

const ROW_NORMALISERS = {
  [WORKFLOW_ENTRY_KIND]: (entry) => ({
    name: entry.name || "",
    description: entry.description || "",
    phaseCount: phasesOf(entry).length,
  }),
  [SHELL_ENTRY_KIND]: (entry) => ({
    description: entry.description || "",
    exitCode: Number.isFinite(entry.exit_code) ? entry.exit_code : null,
    tail: Array.isArray(entry.tail) ? entry.tail : [],
  }),
  [CHECKLIST_ENTRY_KIND]: (entry) => ({
    description: entry.description || "",
  }),
  [TASKS_ENTRY_KIND]: (entry) => ({
    number: Number.isFinite(entry.number) ? entry.number : null,
    title: entry.title || "",
    movedAt: entry.updated_at || null,
    blockers: entry.blockers || [],
    readinessAware: entry.readinessAware === true,
    projectId: entry.projectId || null,
    deviceId: entry.deviceId || null,
  }),
};

export function surfaceRows(kind, surfaces, reading = {}) {
  const entries = entriesOfKind(surfaces, kind);
  if (kind === AGENT_ENTRY_KIND) return agentRows(entries, reading);
  const normalise = ROW_NORMALISERS[kind];
  if (!normalise) return [];
  const rows = keyedRows(kind, kind, entries, normalise, reading);
  // The tasks arrive already in the order they read in — Working, Assigned, Blocked, then
  // tracked, then the three the agent is finished with — and
  // reordering them here would fight the model that built them.
  if (kind !== CHECKLIST_ENTRY_KIND) return rows;
  return [
    ...rows.filter((row) => row.state !== "completed"),
    ...rows.filter((row) => row.state === "completed"),
  ];
}

function rowHasFinished(row) {
  return !!row.stateMark && FINISHED_MARKS.includes(row.stateMark.mark);
}

export function runningAndCompletedRows(rows) {
  return {
    running: rows.filter((row) => !rowHasFinished(row)),
    completed: rows.filter(rowHasFinished),
  };
}

function chosenIndex(count, wantedIndex) {
  return wantedIndex >= 0 && wantedIndex < count ? wantedIndex : 0;
}

function selectedWorkflowEntry(surfaces, selectedWorkflowIndex) {
  const entries = entriesOfKind(surfaces, WORKFLOW_ENTRY_KIND);
  if (!entries.length) return null;
  return entries[chosenIndex(entries.length, selectedWorkflowIndex)];
}

export function openWorkflow(surfaces, selectedWorkflowIndex = 0, reading = {}) {
  const rows = surfaceRows(WORKFLOW_ENTRY_KIND, surfaces, reading);
  if (!rows.length) return null;
  return rows[chosenIndex(rows.length, selectedWorkflowIndex)];
}

export function workflowChoicesWorthOffering(surfaces, selectedWorkflowIndex, reading = {}) {
  const rows = surfaceRows(WORKFLOW_ENTRY_KIND, surfaces, reading);
  if (rows.length < 2) return [];
  const selected = chosenIndex(rows.length, selectedWorkflowIndex);
  return rows.map((row, index) => ({ ...row, index, selected: index === selected }));
}

export function phaseClock(agents, running, nowMs) {
  const { startedAt, endedAt } = phaseSpan(agents);
  return entryClock(startedAt, startedAt === null ? null : endedAt - startedAt, running, nowMs);
}

function phaseSpan(agents) {
  return agents.reduce(
    (span, agent) => {
      if (!Number.isFinite(agent.started_at)) return span;
      const endedAt = agent.started_at + (Number.isFinite(agent.duration_ms) ? agent.duration_ms : 0);
      if (span.startedAt === null) return { startedAt: agent.started_at, endedAt };
      return { startedAt: Math.min(span.startedAt, agent.started_at), endedAt: Math.max(span.endedAt, endedAt) };
    },
    { startedAt: null, endedAt: null },
  );
}

const rowMarkIs = (row, mark) => !!row.stateMark && row.stateMark.mark === mark;

function phaseState(rows, running) {
  if (running) return RUNNING_STATE;
  return rows.length && rows.every(rowHasFinished) ? DONE_STATE : PENDING_STATE;
}

export function workflowPhases(surfaces, selectedWorkflowIndex = 0, reading = {}) {
  const phases = phasesOf(selectedWorkflowEntry(surfaces, selectedWorkflowIndex));
  return keyedBy("phase", phases, (phase) => {
    const agents = agentsOf(phase);
    const rows = agentRows(agents, reading);
    const running = rows.some((row) => rowMarkIs(row, RUNNING_MARK));
    return {
      title: phase.title || "",
      total: rows.length,
      done: rows.filter((row) => rowMarkIs(row, DONE_MARK)).length,
      state: phaseState(rows, running),
      open: running,
      ...phaseClock(agents, running, reading.nowMs || 0),
      rows,
    };
  });
}

const ROW_SUBJECTS = {
  [WORKFLOW_ENTRY_KIND]: (entry) => entry.name || entry.description || entry.id || "",
  [AGENT_ENTRY_KIND]: (entry) => entry.label || entry.id || "",
  [SHELL_ENTRY_KIND]: (entry) => entry.description || entry.id || "",
  [CHECKLIST_ENTRY_KIND]: (entry) => entry.subject || entry.description || entry.id || "",
  // How a person says a task out loud: the number, then what it is about.
  [TASKS_ENTRY_KIND]: (entry) =>
    [entry.number ? `#${entry.number}` : "", entry.title || ""].filter(Boolean).join(" ") || entry.id || "",
};

export function rowSubject(kind, entry) {
  const subjectOf = ROW_SUBJECTS[kind];
  if (!subjectOf || !entry) return "";
  return subjectOf(entry);
}

export function readOpenSurface(key, storage = globalThis.localStorage) {
  try {
    const stored = storage.getItem(OPEN_SURFACE_KEY_PREFIX + key);
    return SURFACE_KINDS.includes(stored) ? stored : null;
  } catch {
    return null;
  }
}

export function writeOpenSurface(key, kind, storage = globalThis.localStorage) {
  try {
    if (kind) storage.setItem(OPEN_SURFACE_KEY_PREFIX + key, kind);
    else storage.removeItem(OPEN_SURFACE_KEY_PREFIX + key);
  } catch {
    return;
  }
}
