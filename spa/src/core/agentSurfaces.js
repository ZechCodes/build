import { el } from "../dom.js";
import { EXPANDED_ATTRIBUTE, patchElement } from "./domPatch.js";
import { hide, motionHooks, reveal } from "./motion.js";
import { EXITING_ATTRIBUTE, patchList } from "./patchList.js";
import { elapsedClock } from "./agentRailModel.js";
import { checklistObservationModel } from "./agentObservationModel.js";
import { openModal } from "./modal.js";
import { uiAddress, watchUiState } from "./localUiState.js";
import {
  AGENT_ENTRY_KIND,
  CHECKLIST_ENTRY_KIND,
  TASKS_ENTRY_KIND,
  SHELL_ENTRY_KIND,
  WORKFLOW_ENTRY_KIND,
  buildAgentRows,
  openWorkflow,
  runningAndCompletedRows,
  surfaceKindLabel,
  surfaceRows,
  workflowPhases,
} from "./agentSurfacesModel.js";
import {
  PRESSABLE_CLIP_SELECTOR,
  CHECKLIST_CONTEXT_SELECTOR,
  COMPLETED_FOLD_HEAD_SELECTOR,
  COMPLETED_FOLD_SELECTOR,
  SURFACE_OVERLAY_BODY_SELECTOR,
  SURFACE_SELECTOR,
  TICKING_CLOCK_SELECTOR,
  WORKFLOW_HEAD_SELECTOR,
  agentRowHtml,
  agentsViewerHtml,
  buildAgentRowHtml,
  checklistItemHtml,
  taskSurfaceRowHtml,
  taskViewerHtml,
  TASK_ACTIVITY_STATES,
  checklistContextHtml,
  checklistViewerHtml,
  completedFoldHeadHtml,
  completedFoldHtml,
  phaseSectionHtml,
  runningAndCompletedViewerHtml,
  shellRowHtml,
  surfaceOverlayHtml,
  workflowChoiceHtml,
  workflowHeadHtml,
  workflowViewerHtml,
} from "./agentSurfacesRender.js";

const ROW_CLOCK_TICK_MS = 1000;

const nothingToRender = () => "";

const VIEWER_ROW_MOTION = motionHooks({ axis: "height" });

const runningAboveWhatFinished = (kind, renderRow) => ({
  frameHtmlWithEmptyLists: () => runningAndCompletedViewerHtml(kind, { running: [], completed: [] }, nothingToRender),
  lists: ({ surfaces, reading, rowOptions }) => {
    const render = (row) => renderRow(row, rowOptions);
    const { running, completed } = runningAndCompletedRows(surfaceRows(kind, surfaces, reading));
    return [
      { selector: SURFACE_SELECTOR.running, rows: running, render },
      { selector: SURFACE_SELECTOR.completed, rows: completed, render, folded: true },
    ];
  },
});

/** The Agents viewer (#216): the sub-agents as every running-above-finished
 *  kind draws them, their history folded inside their own group, then the
 *  Build agents this agent made. A group with nothing in it hides its
 *  heading. */
const subagentLists = runningAboveWhatFinished(AGENT_ENTRY_KIND, agentRowHtml).lists;

const AGENTS_VIEWER_PLAN = {
  frameHtmlWithEmptyLists: agentsViewerHtml,
  foldHostSelector: SURFACE_SELECTOR.subagentsGroup,
  lists: (paintContext) => [
    ...subagentLists(paintContext),
    { selector: SURFACE_SELECTOR.buildAgents, rows: buildAgentRows(paintContext.surfaces, paintContext.reading), render: buildAgentRowHtml },
  ],
  groups: ({ surfaces, reading }) => {
    const { running, completed } = runningAndCompletedRows(surfaceRows(AGENT_ENTRY_KIND, surfaces, reading));
    return [
      { selector: SURFACE_SELECTOR.subagentsGroup,
        shown: running.length > 0 || completed.length > 0 },
      { selector: SURFACE_SELECTOR.buildAgentsGroup, shown: buildAgentRows(surfaces, reading).length > 0 },
    ];
  },
};

const openNewlyRunningPhase = (opened, section, phase) => {
  if (!phase.open || opened.has(phase.key)) return;
  opened.add(phase.key);
  section.open = true;
};

function workflowView(surfaces, reading, selectedKey, wasRunning) {
  const rows = surfaceRows(WORKFLOW_ENTRY_KIND, surfaces, reading);
  const groups = runningAndCompletedRows(rows);
  const workflow = rows.find((row) => row.key === selectedKey) || groups.running[0] || groups.completed[0];
  const isCompleted = groups.completed.includes(workflow);
  return {
    rows, groups, workflow, isCompleted,
    selectedIndex: rows.indexOf(workflow),
    selectedKey: workflow?.key ?? null,
    isRunning: !!workflow && !isCompleted,
    justFinished: workflow?.key === selectedKey && wasRunning && isCompleted,
  };
}

function taskViewerLists({ surfaces, reading }) {
  const { running, completed } = runningAndCompletedRows(surfaceRows(TASKS_ENTRY_KIND, surfaces, reading));
  const grouped = running.some((row) => row.readinessAware);
  return [
    { selector: ".surface-task-legacy", rows: grouped ? [] : running, render: taskSurfaceRowHtml },
    ...TASK_ACTIVITY_STATES.map((state) => ({
      selector: `.surface-task-${state}-rows`,
      rows: grouped ? running.filter((row) => row.state === state || (state === "working" && row.state === "in_progress")) : [],
      render: taskSurfaceRowHtml,
    })),
    { selector: ".surface-task-tracked-rows", rows: grouped ? running.filter((row) => row.state === "tracked") : [], render: taskSurfaceRowHtml },
    { selector: SURFACE_SELECTOR.completed, rows: completed, render: taskSurfaceRowHtml, folded: true },
  ];
}

const TASKS_VIEWER_PLAN = {
  frameHtmlWithEmptyLists: taskViewerHtml,
  lists: taskViewerLists,
  groups: ({ surfaces }) => {
    const lists = taskViewerLists({ surfaces });
    return TASK_ACTIVITY_STATES.map((state) => ({
      selector: `.surface-task-${state}`,
      shown: lists.find((list) => list.selector === `.surface-task-${state}-rows`).rows.length > 0,
    }));
  },
};

const VIEWER_PLANS = {
  [WORKFLOW_ENTRY_KIND]: {
    frameHtmlWithEmptyLists: () => workflowViewerHtml({}, []),
  },
  [AGENT_ENTRY_KIND]: AGENTS_VIEWER_PLAN,
  [SHELL_ENTRY_KIND]: runningAboveWhatFinished(SHELL_ENTRY_KIND, shellRowHtml),
  [TASKS_ENTRY_KIND]: TASKS_VIEWER_PLAN,
  [CHECKLIST_ENTRY_KIND]: {
    frameHtmlWithEmptyLists: () => checklistViewerHtml(),
    headSelector: CHECKLIST_CONTEXT_SELECTOR,
    headHtml: ({ surfaces }) => checklistContextHtml(checklistObservationModel(surfaces)),
    lists: ({ surfaces, reading }) => [{
      selector: SURFACE_SELECTOR.checklistRows,
      rows: surfaceRows(CHECKLIST_ENTRY_KIND, surfaces, reading),
      render: checklistItemHtml,
    }],
  },
};

function expandClippedText(event) {
  const clipped = event.target.closest(PRESSABLE_CLIP_SELECTOR);
  if (!clipped) return false;
  event.preventDefault();
  clipped.setAttribute("aria-expanded", String(clipped.toggleAttribute(EXPANDED_ATTRIBUTE)));
  return true;
}

const CLIP_KEYS = ["Enter", " "];

function openBuildAgentFrom(event, onOpenBuildAgent) {
  const row = event.target.closest("[data-build-agent]");
  if (!row || !onOpenBuildAgent) return false;
  event.preventDefault();
  onOpenBuildAgent({
    agentId: row.dataset.buildAgent,
    entityId: row.dataset.entityId || null,
    workspaceId: row.dataset.workspaceId || null,
    kind: row.dataset.kind || null,
  });
  return true;
}

/** The entity the rail showing this viewer is on, read at each paint: a
 *  Build agent there opens in place (#223). None for a viewer off any rail. */
const railEntityOf = (hereEntityId) => (hereEntityId ? hereEntityId() : null);

function paintGroups(host, plan, paintContext) {
  for (const group of plan.groups ? plan.groups(paintContext) : []) {
    const section = host.querySelector(group.selector);
    if (section) section.hidden = !group.shown;
  }
}

export function mountSurfaceViewer(host, kind, {
  onOpenThreadItem, onOpenBuildAgent = null, hereEntityId, compact = false, modelLabel, cacheKey = null,
}) {
  const plan = VIEWER_PLANS[kind];
  if (!plan) throw new Error(`agentSurfaces: no viewer for kind "${kind}"`);

  const openedAgentKeys = new Set();
  const rowOptions = { compact, openedAgentKeys };
  const openedPhases = new Set();
  let surfaces = null;
  let selectedWorkflowKey = null;
  let selectedWorkflowWasRunning = false;
  let ticker = null;
  let historyOpen = false;
  let foldState = {};
  let foldKnown = !cacheKey;
  let foldRecord = null;
  let disposed = false;
  let foldPainted = false;
  let autoHistoryPending = false;

  const syncGroupVisibility = () => paintGroups(host, plan, { surfaces });

  const foldKey = (element) => {
    if (element.matches(COMPLETED_FOLD_SELECTOR)) return "history";
    if (element.matches(".surface-agent[data-key]")) return `agent:${element.dataset.key}`;
    if (element.matches(".surface-phase[data-key]")) return `phase:${element.dataset.key}`;
    if (element.matches(".surface-shell-tail")) return `tail:${element.closest(".surface-row[data-key]")?.dataset.key || ""}`;
    return null;
  };
  const writeFold = (key, open, extra = {}) => {
    if (!foldRecord || !key || foldState[key] === open) return;
    foldState = { ...foldState, [key]: open, ...extra };
    void foldRecord.write(foldState);
  };
  /** Closing the history closes the rows open inside it, in the same write: a
   *  row left open there opens the history again. */
  const rowsClosedWithHistory = (completed) => {
    const keys = [...completed.querySelectorAll("details.surface-agent[open]")].map((row) => row.dataset.key);
    for (const key of keys) openedAgentKeys.delete(key);
    return Object.fromEntries(keys.map((key) => [`agent:${key}`, false]));
  };
  /** Saved on the press: the browser says a fold moved a moment after it has,
   *  and a snapshot painted in between would put the old state back. */
  const recordPressedFold = (event) => {
    const fold = event.target.closest("summary")?.parentElement;
    const key = fold && foldKey(fold);
    if (!key) return;
    const closesHistory = key === "history" && fold.open;
    writeFold(key, !fold.open, closesHistory ? rowsClosedWithHistory(fold) : {});
  };
  const setHistoryOpen = (next, animate = false) => {
    const completed = host.querySelector(COMPLETED_FOLD_SELECTOR);
    historyOpen = next;
    if (!completed) return;
    if (next) {
      completed.open = true;
      if (animate) {
        completed.hidden = true;
        reveal(completed, { axis: "height" });
      }
    } else if (animate) {
      for (const row of completed.querySelectorAll("details.surface-agent[open]")) {
        openedAgentKeys.delete(row.dataset.key);
        row.open = false;
      }
      hide(completed, { axis: "height" }).then(() => {
        if (historyOpen || !completed.isConnected) return;
        completed.open = false;
        completed.hidden = false;
      });
    } else {
      completed.open = false;
    }
    syncGroupVisibility();
  };
  const applyCachedFolds = () => {
    if (!foldRecord) return;
    for (const detail of host.querySelectorAll("details")) {
      const key = foldKey(detail);
      if (key && key !== "history" && Object.hasOwn(foldState, key)) detail.open = foldState[key];
    }
    setHistoryOpen(Boolean(foldState.history), foldPainted && historyOpen !== Boolean(foldState.history));
    foldPainted = true;
  };

  const paintRowClocks = () => {
    const nowMs = Date.now();
    const spans = [...host.querySelectorAll(TICKING_CLOCK_SELECTOR)].filter(
      (span) => !span.closest(`[${EXITING_ATTRIBUTE}]`),
    );
    for (const span of spans) {
      span.textContent = elapsedClock(Number(span.dataset.runningSince), nowMs);
    }
    return spans.length;
  };

  const stopTicking = () => {
    if (ticker === null) return;
    clearInterval(ticker);
    ticker = null;
  };

  const tickWhileAnyRowIsRunning = () => {
    if (!paintRowClocks()) return stopTicking();
    if (ticker === null) ticker = setInterval(paintRowClocks, ROW_CLOCK_TICK_MS);
  };

  const completedFoldContainer = (count) => {
    const standing = host.querySelector(COMPLETED_FOLD_SELECTOR);
    if (!count) {
      if (standing) standing.remove();
      historyOpen = false;
      return null;
    }
    if (!standing) {
      host.querySelector(plan.foldHostSelector || SURFACE_SELECTOR.viewer).appendChild(el(completedFoldHtml(count)));
    } else {
      patchElement(standing.querySelector(COMPLETED_FOLD_HEAD_SELECTOR), el(completedFoldHeadHtml(count)));
    }
    const completed = host.querySelector(COMPLETED_FOLD_SELECTOR);
    return completed.querySelector(SURFACE_SELECTOR.completed);
  };

  const paintList = (container, list) => {
    const painted = patchList(container, list.rows, {
      keyOf: (row) => row.key,
      render: list.render,
      ...VIEWER_ROW_MOTION,
    });
    painted.forEach((element, index) => {
      const row = list.rows[index];
      if (list.onPainted) list.onPainted(element, row);
      if (!list.nested) return;
      const inner = list.nested(row);
      paintList(element.querySelector(inner.selector), inner);
    });
    if (list.folded && list.rows.some((row) => openedAgentKeys.has(row.key))) {
      if (foldRecord) {
        if (!autoHistoryPending && foldState.history !== true) {
          autoHistoryPending = true;
          void foldRecord.write({ ...foldState, history: true }).finally(() => { autoHistoryPending = false; });
        }
      } else {
        historyOpen = true;
        container.closest(COMPLETED_FOLD_SELECTOR).open = true;
      }
    }
  };

  const paintWorkflow = (reading) => {
    const view = workflowView(surfaces, reading, selectedWorkflowKey, selectedWorkflowWasRunning);
    const { rows, groups, workflow, isCompleted, selectedIndex, justFinished } = view;
    selectedWorkflowKey = view.selectedKey;
    selectedWorkflowWasRunning = view.isRunning;

    const detail = host.querySelector(SURFACE_SELECTOR.workflowDetail);
    const viewer = host.querySelector(SURFACE_SELECTOR.viewer);
    // Rescue restarted or removed workflow details before removing an empty history fold.
    if (!isCompleted && detail.parentElement !== viewer) {
      viewer.insertBefore(detail, host.querySelector(COMPLETED_FOLD_SELECTOR));
    }
    const completed = completedFoldContainer(groups.completed.length);
    const choices = (group) => group.map((row) => ({
      ...row,
      index: rows.indexOf(row),
      selected: row === workflow,
    }));
    paintList(host.querySelector(SURFACE_SELECTOR.workflowChoices), {
      rows: rows.length > 1 ? choices(groups.running) : [],
      render: workflowChoiceHtml,
    });
    if (completed) paintList(completed, { rows: choices(groups.completed), render: workflowChoiceHtml });

    const container = isCompleted ? completed.parentElement : viewer;
    if (detail.parentElement !== container) container.appendChild(detail);
    detail.hidden = !workflow;
    patchElement(detail.querySelector(WORKFLOW_HEAD_SELECTOR), el(workflowHeadHtml(workflow || {})));
    paintList(detail.querySelector(SURFACE_SELECTOR.workflowPhases), {
      rows: workflow ? workflowPhases(surfaces, selectedIndex, reading)
        .map((phase) => ({ ...phase, key: `${workflow.key}:${phase.key}` })) : [],
      render: phaseSectionHtml,
      onPainted: (section, phase) => openNewlyRunningPhase(openedPhases, section, phase),
      nested: (phase) => ({
        selector: SURFACE_SELECTOR.workflowAgents,
        rows: phase.rows,
        render: (row) => agentRowHtml(row, rowOptions),
      }),
    });
    if (justFinished) {
      historyOpen = true;
      completed.parentElement.open = true;
    }
  };

  const paint = () => {
    if (disposed || !foldKnown) return;
    const reading = { nowMs: Date.now(), modelLabel, hereEntityId: railEntityOf(hereEntityId) };
    const paintContext = { surfaces, reading, rowOptions, openedPhases };
    if (kind === WORKFLOW_ENTRY_KIND) {
      paintWorkflow(reading);
    } else {
      if (plan.headSelector) {
        patchElement(host.querySelector(plan.headSelector), el(plan.headHtml(paintContext)));
      }
      for (const list of plan.lists(paintContext)) {
        const container = list.folded ? completedFoldContainer(list.rows.length) : host.querySelector(list.selector);
        if (!container) continue;
        paintList(container, list);
      }
    }
    applyCachedFolds();
    syncGroupVisibility();
    tickWhileAnyRowIsRunning();
  };

  const onViewerPress = (event) => {
    if (expandClippedText(event) || openBuildAgentFrom(event, onOpenBuildAgent)) return;
    const workflow = event.target.closest("[data-workflow-index]");
    if (workflow) {
      const chosen = openWorkflow(surfaces, Number(workflow.dataset.workflowIndex))?.key ?? null;
      if (foldRecord) {
        void foldRecord.write({ ...foldState, selectedWorkflowKey: chosen });
        return;
      }
      selectedWorkflowKey = chosen;
      selectedWorkflowWasRunning = false;
      paint();
      return;
    }
    const spawned = event.target.closest("[data-call-sequence]");
    if (spawned && onOpenThreadItem) {
      event.preventDefault();
      onOpenThreadItem(Number(spawned.dataset.callSequence));
      return;
    }
    if (foldRecord) recordPressedFold(event);
  };

  const onViewerKey = (event) => {
    if (CLIP_KEYS.includes(event.key)) expandClippedText(event);
  };

  const onViewerToggle = (event) => {
    const key = foldKey(event.target);
    if (foldRecord && key) writeFold(key, event.target.open);
    const agent = event.target.closest("details.surface-agent");
    if (agent) {
      if (agent.open) openedAgentKeys.add(agent.dataset.key);
      else openedAgentKeys.delete(agent.dataset.key);
      return;
    }
    const completed = event.target.closest(COMPLETED_FOLD_SELECTOR);
    if (completed) {
      historyOpen = completed.open;
      if (!completed.open) {
        for (const row of completed.querySelectorAll("details.surface-agent[open]")) {
          openedAgentKeys.delete(row.dataset.key);
          row.open = false;
        }
      }
    }
  };

  host.innerHTML = plan.frameHtmlWithEmptyLists();
  host.addEventListener("click", onViewerPress);
  host.addEventListener("keydown", onViewerKey);
  host.addEventListener("toggle", onViewerToggle, true);
  if (cacheKey) {
    foldRecord = watchUiState(uiAddress({ entityId: cacheKey, view: "surface-viewer", kind: "fold", sub: kind }), (saved) => {
      foldState = saved && typeof saved === "object" ? saved : {};
      autoHistoryPending = false;
      selectedWorkflowKey = typeof foldState.selectedWorkflowKey === "string" ? foldState.selectedWorkflowKey : null;
      openedAgentKeys.clear();
      openedPhases.clear();
      for (const [name, open] of Object.entries(foldState)) {
        if (name.startsWith("agent:") && open) openedAgentKeys.add(name.slice(6));
        if (name.startsWith("phase:")) openedPhases.add(name.slice(6));
      }
      foldKnown = true;
      paint();
    });
    void foldRecord.ready.then(() => {
      if (disposed || foldKnown) return;
      foldKnown = true;
      paint();
    });
  }

  return {
    kind,
    ready: foldRecord?.ready || Promise.resolve(),
    set(nextSurfaces) {
      surfaces = nextSurfaces || null;
      paint();
    },
    dispose() {
      disposed = true;
      stopTicking();
      foldRecord?.dispose({ flushPending: false });
      host.removeEventListener("click", onViewerPress);
      host.removeEventListener("keydown", onViewerKey);
      host.removeEventListener("toggle", onViewerToggle, true);
      host.innerHTML = "";
    },
  };
}

export function openSurfaceOverlay(kind, {
  onOpenThreadItem, onOpenBuildAgent = null, hereEntityId, modelLabel, cacheKey = null, onClose = null, host = document.body,
}) {
  let viewer = null;
  const { body, close } = openModal({
    dialogHtml: surfaceOverlayHtml(surfaceKindLabel(kind)),
    host,
    onClose: () => {
      viewer.dispose();
      if (onClose) onClose();
    },
  });
  viewer = mountSurfaceViewer(body.querySelector(SURFACE_OVERLAY_BODY_SELECTOR), kind, {
    onOpenThreadItem, onOpenBuildAgent: onOpenBuildAgent && ((where) => { close(); onOpenBuildAgent(where); }), hereEntityId, modelLabel, cacheKey,
  });
  return {
    kind,
    set(surfaces) {
      viewer.set(surfaces);
    },
    close,
  };
}
