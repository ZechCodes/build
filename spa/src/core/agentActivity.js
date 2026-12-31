// What an agent is doing, in the floating panels under its conversation's
// header (#212): its agents, shells, tasks, workflows and todos.
//
// The categories, their counts and how long a finished one lingers are the
// model's (core/agentSurfacesModel.js), and the rows are the viewer the …
// menu's overlay also shows (core/agentSurfaces.js). This decides only which
// category stands open: the one the reader last chose here, for as long as
// the agent has it.
import { mountSurfaceViewer } from "./agentSurfaces.js";
import {
  advanceSurfaceVisibility,
  AGENT_ENTRY_KIND,
  CHECKLIST_ENTRY_KIND,
  emptySurfaceVisibility,
  nextSurfacePillExpiry,
  openedSurfaceVisibility,
  openSurfaceKind,
  SHELL_ENTRY_KIND,
  surfacePills,
  TASKS_ENTRY_KIND,
  WORKFLOW_ENTRY_KIND,
} from "./agentSurfacesModel.js";
import { trackPanelEdge } from "./floatingPanelsMotion.js";
import { mountFloatingPanels } from "./floatingPanels.js";
import { ICON_AGENT, ICON_LIST_CHECKS, ICON_TASK, ICON_TERMINAL, ICON_WORKFLOW } from "./icons.js";
import { uiAddress, watchUiState } from "./localUiState.js";

const ICONS = {
  [AGENT_ENTRY_KIND]: ICON_AGENT,
  [SHELL_ENTRY_KIND]: ICON_TERMINAL,
  [TASKS_ENTRY_KIND]: ICON_TASK,
  [WORKFLOW_ENTRY_KIND]: ICON_WORKFLOW,
  [CHECKLIST_ENTRY_KIND]: ICON_LIST_CHECKS,
};

function categoryOf({ kind, label, count, progress }) {
  const noun = count === 1 && !progress ? label.slice(0, -1) : label;
  const running = count > 0 && !progress && kind !== TASKS_ENTRY_KIND;
  const words = noun.toLowerCase() + (running ? " running" : "");
  return { id: kind, label, icon: ICONS[kind], count: progress ?? count, words };
}

/** Resolves when the panel holding `body` has finished closing. A close the
 *  reader turned round part way counts as finished too. */
const closed = (body) => Promise.allSettled(
  (body.closest("[data-floating-panels-clip]")?.getAnimations?.() || []).map(({ finished }) => finished),
);

/** The reader's choice of category, kept for this conversation. The record
 *  announces nothing older than the reader's last press. */
function rememberChoice(key, onChange) {
  let kind = null;
  let saved = Promise.resolve();
  const record = watchUiState(uiAddress({ entityId: key, view: "agent-surfaces", kind: "menu" }), (value) => {
    kind = typeof value?.kind === "string" ? value.kind : null;
    onChange();
  });
  return {
    ready: record.ready,
    kind: () => kind,
    choose(next) {
      kind = next;
      saved = record.write({ kind });
    },
    settled: () => saved,
    dispose: () => record.dispose({ flushPending: false }),
  };
}

// Hit-test once through the overlay. The row, rather than its author line,
// also finds a continuation whose repeated name is hidden in the flow.
function speakerAtEdge(scroller, edge) {
  if (scroller.hasAttribute("data-short-phone-chat")) return null;
  const { left, width } = scroller.getBoundingClientRect();
  const stack = scroller.ownerDocument.elementsFromPoint(left + width / 2, edge + 0.5);
  const row = stack.find(el => scroller.contains(el) && el.querySelector(":scope > .thread-speaker"));
  return row?.querySelector(":scope > .thread-speaker");
}

// A grouped message begins with text. Let its first line pass before
// showing the repeated name, without changing the height of the row.
function pinnedSpeaker(speaker, edge) {
  const row = speaker?.parentElement;
  if (row?.matches(".thread-continues") && row.getBoundingClientRect().top > edge - 36) return null;
  return speaker;
}

function trackActivity(host) {
  const scroller = host.parentElement.querySelector(".rail-body");
  if (!scroller || typeof ResizeObserver !== "function") return null;
  let pinned = null, clock = null;

  function showTime(name, time) {
    if (!clock && !time) return;
    if (clock && clock.previousElementSibling === name && clock.dateTime === time?.dateTime) return;
    clock?.remove();
    clock = time?.cloneNode(true);
    if (clock) name.after(clock);
  }

  function sync(edge) {
    const head = host.parentElement.querySelector(".rail-head");
    edge = Math.max(edge, head?.getBoundingClientRect().bottom ?? 0);
    const speaker = speakerAtEdge(scroller, edge);
    const name = head?.querySelector(".rail-who-name");
    const own = name && speaker?.matches(".thread-comment.agent > .thread-speaker");
    showTime(name, own ? speaker.querySelector("time") : null);
    const next = own ? null : pinnedSpeaker(speaker, edge);
    pin(next);
  }

  function pin(next) {
    if (next === pinned) return;
    pinned?.removeAttribute("data-pinned");
    pinned = next;
    pinned?.setAttribute("data-pinned", "");
  }

  const tracking = trackPanelEdge(host, scroller, sync);
  return {
    sync: tracking.sync,
    dispose() {
      tracking.dispose();
      pinned?.removeAttribute("data-pinned");
      clock?.remove();
    },
  };
}

/** `viewerOptions` are the viewer's own callbacks: `onOpenThreadItem`,
 *  `onOpenBuildAgent`, `hereEntityId` and `modelLabel`. */
export function mountAgentActivity(host, { key, ...viewerOptions }) {
  let surfaces = null;
  let paintedSurfaces = null;
  let visibility = emptySurfaceVisibility();
  let viewer = null; // { body, view }: the open category's rows
  let hidingTimer = null;
  let painting = false;
  let disposed = false;

  const panels = mountFloatingPanels(host, { label: "Agent activity", paintPanel, onOpenChange });
  const tracking = trackActivity(host);

  function release() {
    viewer?.view.dispose();
    viewer = null;
  }

  function paintPanel(body, kind) {
    if (viewer?.body !== body) {
      release();
      viewer = { body, view: mountSurfaceViewer(body, kind, { ...viewerOptions, compact: true, cacheKey: key }) };
    }
    viewer.view.set(surfaces);
  }

  /** The rows stay until the panel is out of sight. */
  function releaseOnceClosed() {
    const leaving = viewer;
    if (leaving) void closed(leaving.body).then(() => { if (viewer === leaving && !panels.openId()) release(); });
  }

  function onOpenChange(kind) {
    if (!kind) releaseOnceClosed();
    if (painting) return;
    visibility = openedSurfaceVisibility(visibility, kind, Date.now());
    choice.choose(kind);
    hideWhenDue(Date.now());
  }

  function hideWhenDue(nowMs) {
    clearTimeout(hidingTimer);
    const expiry = nextSurfacePillExpiry(surfaces, visibility, nowMs);
    hidingTimer = expiry === null ? null : setTimeout(paint, expiry - nowMs);
  }

  function paint() {
    if (disposed) return;
    const nowMs = Date.now();
    const wanted = openSurfaceKind(surfaces, choice.kind(), visibility, nowMs);
    visibility = openedSurfaceVisibility(visibility, wanted, nowMs);
    painting = true;
    panels.sync(surfacePills(surfaces, visibility, nowMs).map(categoryOf));
    if (wanted) panels.open(wanted);
    else panels.close();
    painting = false;
    hideWhenDue(nowMs);
  }

  const choice = rememberChoice(key, paint);

  return {
    ready: choice.ready,
    settled: choice.settled,
    set(next, seenAtMs = Date.now()) {
      if (disposed) return;
      tracking?.sync();
      surfaces = next || null;
      visibility = advanceSurfaceVisibility(visibility, surfaces, seenAtMs);
      const arriving = JSON.stringify(surfaces);
      if (arriving === paintedSurfaces) return;
      paintedSurfaces = arriving;
      paint();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      clearTimeout(hidingTimer);
      choice.dispose();
      release();
      tracking?.dispose();
      panels.dispose();
    },
  };
}
