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

const categoryOf = ({ kind, label, count, progress }) => ({ id: kind, label, icon: ICONS[kind], count: progress ?? count });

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

// Leave room for one speaker above the pill. Ease into that space over
// the first few pixels of history, then leave the overlay still even as
// one speaker pushes out another. The transcript never changes size.
const SPEAKER_ROOM = 36;

const speakerOf = (row) => row.querySelector(":scope > .thread-speaker");

// A single hit test finds the row at a height without scanning the
// transcript. Look through any open menus in the same spot.
function signedRowAt(scroller, y) {
  const { left, width } = scroller.getBoundingClientRect();
  return scroller.ownerDocument.elementsFromPoint(left + width / 2, y)
    .find(el => scroller.contains(el) && speakerOf(el)) ?? null;
}

/** The speaker to pin under the head, and whether the activity layer leaves
 *  room for one. The bare pill always does, so it stands still as rows pass.
 *  An open panel does through the gap between two messages, but not over a row
 *  nobody signs, such as a notice, where the room would show as a gap. */
function speakerAtEdge(scroller, panelOpen) {
  const head = scroller.parentElement.querySelector(".rail-head");
  const { width, top } = scroller.getBoundingClientRect();
  if (!head || !width) return { speaker: null, room: false };
  const edge = Math.max(top, head.getBoundingClientRect().bottom);
  const row = signedRowAt(scroller, edge + 1);
  // A grouped row starts with words. Let its first line scroll past before
  // revealing the repeated name over the body. An open panel covers those
  // words anyway, so there the name fills the room at once.
  const waits = row?.matches(".thread-continues") && !panelOpen && row.getBoundingClientRect().top > edge - SPEAKER_ROOM;
  return { speaker: row && !waits ? speakerOf(row) : null, room: !panelOpen || !!(row || signedRowAt(scroller, edge + SPEAKER_ROOM)) };
}

function trackActivity(host) {
  const scroller = host.parentElement.querySelector(".rail-body");
  if (!scroller || typeof ResizeObserver !== "function") return null;
  const layer = host.querySelector(".floating-panels-layer");
  let pinned = null;
  function sync() {
    const { speaker, room } = scroller.hasAttribute("data-short-phone-chat")
      ? { speaker: null, room: false }
      : speakerAtEdge(scroller, host.hasAttribute("data-open"));
    if (speaker !== pinned) {
      pinned?.removeAttribute("data-pinned");
      pinned = speaker;
      pinned?.setAttribute("data-pinned", "");
    }
    if (!host.hidden) layer.style.top = `${room ? Math.min(SPEAKER_ROOM, Math.max(0, scroller.scrollTop)) : 0}px`;
  }
  const observer = new ResizeObserver(entries => {
    const activity = entries.find(entry => entry.target === layer);
    if (activity) {
      const height = activity.contentRect.height;
      scroller.style.setProperty("--rail-activity-height", `${height ? height + SPEAKER_ROOM : 0}px`);
    }
    sync();
  });
  observer.observe(layer);
  observer.observe(scroller);
  scroller.addEventListener("scroll", sync);
  return {
    sync,
    dispose() {
      observer.disconnect();
      scroller.removeEventListener("scroll", sync);
      pinned?.removeAttribute("data-pinned");
      scroller.style.removeProperty("--rail-activity-height");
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
