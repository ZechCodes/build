import { loadWorkspaceReview } from "./appChunks.js";
import { ChunkUnavailable } from "./loadChunk.js";
import { App, go } from "../app.js";
import { notifyError } from "./notify.js";
import { reviewSupportFor } from "./taskReviewSupport.js";
import { workspaceCheckoutUnavailable } from "./workspaceModel.js";
import { positionToolbarPopup, watchToolbarPopup } from "./toolbarPopup.js";

let popup = null;

function workspaceReviewAction(workspace, capability) {
  if (!workspace) return null;
  const support = reviewSupportFor(null, capability);
  const review = workspace.active_review;
  if (review?.task_id && review.workspace_id === workspace.id) {
    return support.pullRequests && support.get ? { label: "View review", taskId: review.task_id } : null;
  }
  // The bridge opens no review of a workspace held for manual recovery.
  if (workspaceCheckoutUnavailable(workspace)) return null;
  if (support.open) return { label: "Request review" };
  return support.pullRequests ? null : { label: "Update the bridge to request reviews", unavailable: true };
}

export function closeWorkspaceActions(restoreFocus = false) {
  if (!popup) return;
  const { anchor, element, dismiss } = popup;
  popup = null;
  dismiss();
  element.remove();
  anchor.setAttribute("aria-expanded", "false");
  if (restoreFocus && anchor.isConnected) anchor.focus();
}

function activateReview(action, route) {
  closeWorkspaceActions(true);
  if (route !== App.route || action.unavailable) return;
  const { deviceId, projectId, workspaceId } = route;
  if (action.taskId) {
    go({ name: "trackerTask", deviceId, projectId, taskId: action.taskId });
    return;
  }
  void loadWorkspaceReview()
    .then(({ openWorkspaceReview }) => {
      if (App.route === route) return openWorkspaceReview({ deviceId, projectId, workspaceId, navigate: go });
    })
    .catch((error) => {
      if (!(error instanceof ChunkUnavailable)) notifyError("Could not open review", error?.message || String(error));
    });
}

function paintReviewAction(action, route) {
  const button = popup.element.querySelector("[data-workspace-review]");
  const focusLost = document.activeElement === button && action.unavailable;
  button.textContent = action.label;
  button.disabled = !!action.unavailable;
  button.onclick = () => activateReview(action, route);
  if (focusLost) popup.element.focus();
}

function openWorkspaceActions(anchor, action, route) {
  const element = document.createElement("div");
  element.className = "tbmenu tb-actions-menu";
  element.setAttribute("role", "menu");
  element.setAttribute("aria-label", "Workspace actions");
  element.tabIndex = -1;
  element.innerHTML = '<button class="mi" type="button" role="menuitem" data-workspace-review></button>';
  document.body.append(element);
  popup = { element, anchor, dismiss: watchToolbarPopup(element, () => popup?.anchor || anchor, closeWorkspaceActions) };
  anchor.setAttribute("aria-expanded", "true");
  paintReviewAction(action, route);
  element.onkeydown = (event) => {
    if (event.key === "Tab") closeWorkspaceActions(true);
  };
  (element.querySelector("button:not(:disabled)") || element).focus();
}

export function paintWorkspaceActions(host, workspace, capability, closePicker) {
  const anchor = host.querySelector('[data-select="workspace-actions"]');
  const action = workspaceReviewAction(workspace, capability);
  if (anchor) anchor.hidden = !action;
  if (!anchor || !action) return closeWorkspaceActions();
  const route = App.route;
  anchor.onclick = () => {
    if (popup) return closeWorkspaceActions(true);
    closePicker();
    openWorkspaceActions(anchor, action, route);
  };
  if (!popup) return;
  popup.anchor = anchor;
  anchor.setAttribute("aria-expanded", "true");
  paintReviewAction(action, route);
  positionToolbarPopup(popup.element, anchor);
}
