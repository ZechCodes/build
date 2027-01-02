// Only cached workspace facts select the icon; RPC answers never repaint it.
import { ICON_LOCK, ICON_LOCK_OPEN } from "./icons.js";
import { contextFor, whenGreeted } from "./deviceContexts.js";
import { spaceErrorNotice } from "./spaceNotices.js";
import { workspaceCheckoutUnavailable } from "./workspaceModel.js";
const pending = new Set();
const pendingFocus = new WeakSet();
const keyOf = (state) => `${state.deviceId}/${state.workspaceId}`;
/** Null where there is no lock to offer, which includes a workspace held for
 * manual recovery: the bridge refuses to write its record. */
export function workspaceLockState(workspace, supported) {
  if (!workspace || !supported || workspaceCheckoutUnavailable(workspace)) return null;
  const state = { deviceId: workspace.deviceId, workspaceId: workspace.id, locked: workspace.locked === true };
  return { ...state, pending: pending.has(keyOf(state)) };
}
export function workspaceLockHtml(state) {
  if (!state) return "";
  const label = state.locked ? "Unlock workspace" : "Lock workspace";
  return `<button class="workspace-lock-toggle" type="button" data-workspace-lock aria-label="${label}" title="${label}" aria-pressed="${state.locked}"${state.pending ? " disabled" : ""}>${state.locked ? ICON_LOCK : ICON_LOCK_OPEN}</button>`;
}
async function sendLock(state) {
  const context = contextFor(state.deviceId);
  if (!context) throw new Error("Workspace unavailable");
  const request = await whenGreeted(context, () => {
    if (context.adapter?.capabilities?.workspaces?.setLocked !== true) {
      throw new Error("Update the bridge to lock workspaces.");
    }
    return context.rpc("workspace.set_locked", { workspace_id: state.workspaceId, locked: !state.locked });
  });
  if (!request) throw new Error("This machine is unavailable.");
  await request.sent;
}
/** Turn the lock over. `changed` hears the press being sent and settled. */
export async function toggleWorkspaceLock(state, changed) {
  const notifyError = spaceErrorNotice();
  const key = keyOf(state);
  if (pending.has(key)) return;
  pending.add(key);
  changed();
  try {
    await sendLock(state);
  } catch (error) {
    notifyError(error?.code === "busy" ? "Try again in a moment" : error?.message || String(error));
  } finally {
    pending.delete(key);
    changed();
  }
}
function updateButton(button, state) {
  if (state.pending && document.activeElement === button) pendingFocus.add(button);
  const label = state.locked ? "Unlock workspace" : "Lock workspace";
  button.setAttribute("aria-label", label);
  button.title = label;
  button.setAttribute("aria-pressed", String(state.locked));
  const icon = state.locked ? ICON_LOCK : ICON_LOCK_OPEN;
  if (button.innerHTML !== icon) button.innerHTML = icon;
  button.disabled = state.pending;
  if (!state.pending && pendingFocus.has(button)) {
    pendingFocus.delete(button);
    // Disabling a focused native button blurs it. Restore only if the user
    // has not moved to another control while the request was pending.
    if (document.activeElement === document.body) button.focus({ preventScroll: true });
  }
}
// Lock/cache updates leave the toolbar and its focused control in place.
export function paintWorkspaceLock(host, state, changed) {
  let button = host.querySelector("[data-workspace-lock]");
  if (!state) { button?.remove(); return; }
  if (!button) {
    const actions = host.querySelector('[data-select="workspace-actions"]');
    const anchor = actions || host.querySelector(".toolbar");
    anchor.insertAdjacentHTML(actions ? "beforebegin" : "beforeend", workspaceLockHtml(state));
    button = host.querySelector("[data-workspace-lock]");
  }
  updateButton(button, state);
  button.onclick = () => void toggleWorkspaceLock(state, changed);
}
