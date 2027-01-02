// A project's workspaces, managed: which there are, what each weighs, and the
// Done and Reclaim that put one away. It is the Workspaces section of Project
// settings (views/projectSettingsPage.js, #403).
//
// It paints from the cached feed and keeps its own subscriptions, so the frame
// around it can repaint for its settings records without touching a row.
// Moving between workspaces is the Agents menu's; this is where they are kept.

import { go } from "../app.js";
import { alertsAt, bubbleHtml } from "../core/attentionBubble.js";
import { mountArchivedProjectView } from "../core/archivedProjectView.js";
import { routeProjectKey } from "../core/deviceKey.js";
import { mountDeviceStrip } from "../core/deviceNotice.js";
import { workspaceDoneHtml } from "../core/inbox.js";
import { statusDotHtml } from "../core/inboxStatusDot.js";
import { subscribeCache } from "../core/localCache.js";
import {
  ALL_WORKSPACES,
  RECLAIMABLE_WORKSPACES,
  projectPageModel,
  workspaceListing,
} from "../core/projectPageModel.js";
import { hashFromRoute } from "../core/router.js";
import { refreshFeed, subscribeFeed } from "../core/taskFeed.js";
import { esc } from "../core/text.js";
import { askForWorkspaceSizes, projectNeedsWorkspaceSizes } from "../core/workspaceSizes.js";
import { changeWorkspaceSuspension, suspensionButtonHtml, suspensionErrorHtml, suspensionSpaceHtml } from "../core/workspaceSuspension.js";
import { readWorkspaceSizeSupport, readWorkspaceSuspensionSupport, WORKSPACE_SIZE_SUPPORT_KIND } from "../core/workspaceSizeSupport.js";
import "../styles/tasks.css";
import "../styles/surfaces.css";

/** Line two of a workspace row: what it is standing on, what its checkout is
 *  doing when that is not simply "ready", and what the work weighs. The same
 *  three facts the rail's rows carry, with the room this page has for them. A
 *  workspace in trouble gives the same answer for the last two, said once. */
const factsLine = (row) =>
  [...new Set([row.branch, row.status === "ready" ? "" : row.statusText, row.facts])].filter(Boolean).join(" · ");

const lifecycleHtml = (row) => row.lifecycle
  ? `<div class="inbox-facts project-lifecycle">${esc(row.lifecycle.text)}</div>` : "";

function workspaceActionError(row, ui) {
  const error = ui.workspaceErrors.get(row.workspaceKey);
  if (!error) return "";
  const attribute = error.action === "finish" ? "data-done-error" : "data-reclaim-error";
  return `<span class="warn" ${attribute} role="alert">${esc(error.message)}</span>`;
}

const RECLAIM_PENDING_LABEL = "Reclaiming…";

/** Reclaim, where nothing holds the workspace. It removes the workspace, whose
 *  work is already pushed and whose tasks are finished, so it asks nothing
 *  first: the bridge measures again and refuses if that stopped being true. */
const reclaimHtml = (row, ui) => {
  if ((!row.locked && !row.lifecycle?.reclaimable) || row.status === "suspended") return "";
  const pending = ui.reclaiming.has(row.workspaceKey);
  const busy = pending || ui.finishingWorkspaces.has(row.key);
  const hint = row.locked ? ' title="Unlock the workspace to delete it"' : "";
  return `<button class="btn mini" type="button" data-workspace-reclaim="${esc(row.workspaceKey)}" aria-label="Reclaim workspace ${esc(row.name)}" data-pending-label="${RECLAIM_PENDING_LABEL}"${hint}${busy || row.locked ? " disabled" : ""}><span>${pending ? RECLAIM_PENDING_LABEL : "Reclaim"}</span></button>`;
};

/** What the workspace weighs, or the quiet placeholder for a size its machine
 *  is still to send (#273). */
const sizeHtml = (row) =>
  row.sizePending
    ? `<span class="project-size project-size-pending" title="Size not measured yet" aria-label="Size not measured yet">${esc(row.sizeText)}</span>`
    : `<span class="project-size">${esc(row.sizeText)}</span>`;

/** One workspace, in the rail's own row shape: a project page and the rail are
 *  two views of the same list, so they read as the same list. */
const rowHtml = (row, ui) => `<div class="srow inbox-entry project-row${row.muted ? " inbox-muted" : ""}" data-workspace="${esc(row.workspaceKey)}">
    <a class="inbox-body project-workspace-link" href="${esc(hashFromRoute(row.route))}">
      <div class="inbox-line inbox-name">${statusDotHtml({ running: row.working || row.state === "working" })}<span class="stitle">${esc(row.name)}</span>
        ${bubbleHtml({ ...row.alerts, unread: row.unreadCount }, { key: `workspace:${row.workspaceKey}` })}</div>
      <div class="inbox-facts">${esc(factsLine(row))}</div>
      ${lifecycleHtml(row)}
      ${suspensionSpaceHtml(row)}
      ${workspaceActionError(row, ui)}
    </a>
    ${sizeHtml(row)}
    <div class="project-workspace-actions">${workspaceDoneHtml(row, ui)}${reclaimHtml(row, ui)}${suspensionButtonHtml(row, ui.supportsSuspension, ui.suspending.get(row.workspaceKey))}</div>
    ${suspensionErrorHtml(ui.suspensionErrors.get(row.workspaceKey))}
  </div>`;

/** A project nobody has cut a workspace in yet. That is the first state of
 *  every project, not a broken one, so the page says what to do about it and
 *  names the control that does it: the Agents menu in the project's bar. */
const emptyHtml = () => `<div class="empty project-empty">
    <h2>No workspaces yet</h2>
    <p>Create one from the project’s Agents menu: each is a separate checkout of the project sources.</p>
  </div>`;

/** One of the two filters (#167), as first stood up; `paintFilters` says
 *  which is chosen and how many can be reclaimed. */
const filterButtonHtml = (filter, label) =>
  `<button class="btn mini project-filter" type="button" data-workspace-filter="${filter}" aria-pressed="false">${esc(label)}</button>`;

const filtersHtml = () => `<div class="project-filters" role="group" aria-label="Which workspaces to show">
    ${filterButtonHtml(ALL_WORKSPACES, "All")}
    ${filterButtonHtml(RECLAIMABLE_WORKSPACES, "Reclaimable")}
  </div>`;

const listingHtml = (listing, ui) =>
  listing.empty
    ? `<p class="project-filter-empty">No workspace can be reclaimed right now.</p>`
    : `<div class="project-rows">${listing.rows.map((row) => rowHtml(row, ui)).join("")}</div>`;

/** The filters stay the nodes they were across repaints: a press or a feed
 *  move must not take the focused one away (review 1). Only what they say
 *  changes. The reclaimable one says how many there are, so the press is not a
 *  guess. */
function paintFilters(pane, listing) {
  for (const button of pane.querySelectorAll("[data-workspace-filter]")) {
    const active = button.dataset.workspaceFilter === listing.filter;
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", String(active));
    if (button.dataset.workspaceFilter === RECLAIMABLE_WORKSPACES) {
      button.textContent = `Reclaimable (${listing.reclaimableCount})`;
    }
  }
}

/** Restore focus to the same control when a cached workspace is repainted. */
function paintListing(host, listing, ui) {
  const focused = document.activeElement;
  const row = host.contains(focused) && focused.closest("[data-workspace]");
  const controls = ["[data-workspace-reclaim]", "[data-workspace-done]", "[data-workspace-suspension]", ".project-workspace-link"];
  const control = controls.find(selector => focused.matches(selector));
  host.innerHTML = listingHtml(listing, ui);
  if (!row || !control) return;
  [...host.querySelectorAll("[data-workspace]")]
    .find((candidate) => candidate.dataset.workspace === row.dataset.workspace)
    ?.querySelector(control)?.focus({ preventScroll: true });
}

/** The empty state, or the filters over the rows. */
function paintWorkspaces(pane, ui) {
  if (ui.page.empty) {
    pane.innerHTML = emptyHtml();
    return;
  }
  if (!pane.querySelector("[data-project-listing]")) {
    pane.innerHTML = `${filtersHtml()}<div data-project-listing></div>`;
  }
  const listing = workspaceListing(ui.page, ui.filter);
  paintFilters(pane, listing);
  paintListing(pane.querySelector("[data-project-listing]"), listing, ui);
}

/** Repaint only when something the rows say moved. */
function paint(state) {
  const shown = JSON.stringify([state.page.rows, state.filter, [...state.reclaiming],
    [...state.finishingWorkspaces], [...state.workspaceErrors], state.supportsSuspension, [...state.suspending],
    [...state.suspensionErrors].map(([key, error]) => [key, error.message, error.details])]);
  if (state.shown === shown) return;
  state.shown = shown;
  paintWorkspaces(state.pane, state);
}

/** Check the whole scoped roster after paint, including workspaces hidden by
 *  the selected filter. Leaving the section ends any pending greeting wait. */
function updateWorkspaceSizeAsk(state) {
  const needsSizes = () => projectNeedsWorkspaceSizes(state.feed?.workspaces, routeProjectKey(state.route));
  if (!needsSizes()) {
    state.sizeAsk?.stop();
    state.sizeAsk = null;
    return;
  }
  state.sizeAsk ??= askForWorkspaceSizes(state.context.deviceId, state.context.rpc, state.route.projectId, needsSizes);
}

/** The page as the feed and the cached size support have it. */
function rebuildPage(state) {
  const page = projectPageModel(state.feed, state.route, { measuresSizes: state.measuresSizes });
  const rows = page.rows.filter(row => !state.finishedWorkspaces.has(row.workspaceKey))
    .map(row => ({ ...row, alerts: alertsAt(state.context.deviceId, "workspace", row.workspaceId) }));
  state.page = { ...page, rows, empty: !rows.length };
}

/** Whether a row with no size yet shows the placeholder is a fact a greeting
 *  writes to the cache; the rows repaint when it lands. */
function watchSizeSupport(state) {
  const read = async () => {
    const [measuresSizes, supportsSuspension] = await Promise.all([
      readWorkspaceSizeSupport(state.context.deviceId), readWorkspaceSuspensionSupport(state.context.deviceId),
    ]);
    if (state.disposed) return;
    state.measuresSizes = measuresSizes;
    state.supportsSuspension = supportsSuspension;
    rebuildPage(state);
    paint(state);
  };
  void read();
  return subscribeCache({ deviceId: state.context.deviceId }, (address) => {
    if (address?.kind === WORKSPACE_SIZE_SUPPORT_KIND) void read();
  });
}

function finishApplied(state, row, result) {
  if (result?.pending) return;
  state.finishedWorkspaces.add(row.workspaceKey);
  rebuildPage(state);
}

const DISPOSITIONS = Object.freeze({
  finish: {
    pending: state => state.finishingWorkspaces,
    key: row => row.key,
    allowed: row => row.canFinish && row.ready && !row.adopted && !row.locked,
    applied: finishApplied,
  },
  reclaim: {
    pending: state => state.reclaiming,
    key: row => row.workspaceKey,
    allowed: row => row.lifecycle?.reclaimable && !row.locked,
  },
});

const workspaceBusy = (state, row) => state.reclaiming.has(row.workspaceKey) || state.finishingWorkspaces.has(row.key);

/** Use the action's cached verdict and let the bridge recheck it on execution. */
async function settleWorkspace(state, row, action) {
  const disposition = DISPOSITIONS[action];
  if (!row || !disposition.allowed(row) || workspaceBusy(state, row)) return;
  const pending = disposition.pending(state);
  const key = disposition.key(row);
  pending.add(key);
  state.workspaceErrors.delete(row.workspaceKey);
  paint(state);
  try {
    const result = await state.archiveView.callRpc(`workspace.${action}`, { workspace_id: row.workspaceId });
    disposition.applied?.(state, row, result);
  } catch (error) {
    state.workspaceErrors.set(row.workspaceKey, { action, message: error?.message || String(error) });
  } finally {
    pending.delete(key);
    if (!state.disposed) paint(state);
  }
  await refreshFeed(state.context.deviceId);
}

/** Filters and workspace actions use their own controls. The rest of a row opens its workspace. */
function pressList(state, event) {
  const filter = event.target.closest("[data-workspace-filter]");
  if (filter) {
    state.filter = filter.dataset.workspaceFilter;
    paint(state);
    return;
  }
  const workspaceKey = event.target.closest("[data-workspace]")?.dataset.workspace;
  if (!workspaceKey) return;
  const row = state.page.rows.find(candidate => candidate.workspaceKey === workspaceKey);
  if (event.target.closest("[data-workspace-done]")) return void settleWorkspace(state, row, "finish");
  if (event.target.closest("[data-workspace-reclaim]")) return void settleWorkspace(state, row, "reclaim");
  if (event.target.closest("[data-workspace-suspension]")) return void settleSuspension(state, row);
  if (!event.target.closest(".project-workspace-link") && row?.route) go(row.route);
}

/**
 * mountProjectWorkspaces(host, { route, context }) — the management list for the
 * project `route` names, on its machine (core/surfaceContext.js). Returns
 * { dispose }. The host's own markup may be repainted around what is mounted:
 * the archive notice, the machine's strip and the list all live in one node.
 */
export function mountProjectWorkspaces(host, { route, context }) {
  const root = document.createElement("div");
  root.className = "project-workspaces";
  const pane = document.createElement("div");
  root.append(pane);
  host.append(root);
  const archiveView = mountArchivedProjectView(root, { deviceId: context.deviceId, projectId: route.projectId, callRpc: context.rpc });
  const state = {
    route, context, pane, archiveView, disposed: false, shown: null,
    feed: null, page: projectPageModel(null, route), filter: ALL_WORKSPACES,
    reclaiming: new Set(), finishingWorkspaces: new Set(), finishedWorkspaces: new Set(), workspaceErrors: new Map(),
    measuresSizes: false, sizeAsk: null, supportsSuspension: false,
    suspending: new Map(), suspensionErrors: new Map(), suspensionAbort: new AbortController(),
  };
  pane.addEventListener("click", (event) => pressList(state, event));
  const deviceStrip = mountDeviceStrip(root, context, { hasContent: () => !state.page.empty });
  const unsubscribe = subscribeFeed((feed) => {
    if (state.disposed) return;
    state.feed = feed;
    rebuildPage(state);
    paint(state);
    updateWorkspaceSizeAsk(state);
  });
  const unwatchSizeSupport = watchSizeSupport(state);
  paint(state);
  return {
    dispose() {
      state.disposed = true;
      state.suspensionAbort.abort();
      archiveView.dispose();
      unsubscribe();
      unwatchSizeSupport();
      state.sizeAsk?.stop();
      deviceStrip();
      root.remove();
    },
  };
}

async function settleSuspension(state, row) {
  if (!row || state.suspending.has(row.workspaceKey) || workspaceBusy(state, row)) return;
  state.suspensionErrors.delete(row.workspaceKey);
  const paintProgress = (label) => {
    state.suspending.set(row.workspaceKey, label);
    if (!state.disposed) paint(state);
  };
  try {
    const outcome = await changeWorkspaceSuspension(state.archiveView.callRpc, row, paintProgress, state.suspensionAbort.signal);
    if (outcome) await refreshFeed(state.context.deviceId);
  } catch (error) {
    state.suspensionErrors.set(row.workspaceKey, error);
  } finally {
    state.suspending.delete(row.workspaceKey);
    if (!state.disposed) paint(state);
  }
}
