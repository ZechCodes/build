import { confirmAction } from "./confirm.js";
import { esc } from "./text.js";
import { diskSpaceText, humanBytes } from "./workspaceLifecycle.js";
import { workspaceSuspending } from "./workspaceModel.js";

export function suspensionButtonHtml(workspace, support, pending) {
  if (!support || workspace.adopted || workspace.managed === false) return "";
  const labels = { ready: "Suspend", suspended: "Resume", suspending: "Suspending…", resuming: "Resuming…" };
  const label = labels[workspace.status];
  if (!label) return "";
  const unavailable = pending || (workspaceSuspending(workspace) && workspace.status !== "suspended");
  return `<button class="btn mini" type="button" data-workspace-suspension${unavailable ? " disabled" : ""}>${esc(pending || label)}</button>`;
}

export function autoSuspendWorkspaceHtml(workspace, supported, pending) {
  if (!supported || typeof workspace.auto_suspend !== "boolean") return "";
  const canChange = workspace.status === "ready" || workspace.status === "suspended";
  return `<label style="display:flex;gap:8px;align-items:center;margin-top:8px">
    <input type="checkbox" style="width:auto;margin:0" data-workspace-auto-suspend${workspace.auto_suspend ? " checked" : ""}${pending || !canChange ? " disabled" : ""} />
    <span>Suspend automatically when quiet</span>
  </label>`;
}

export function setWorkspaceAutoSuspension(call, workspace, enabled) {
  return call("workspace.set_auto_suspend", { workspace_id: workspace.workspaceId || workspace.id, enabled });
}

export function suspensionSpaceHtml(workspace) {
  if (workspace.status !== "suspended" || !workspace.suspensionSize) return "";
  const { freed_bytes: freed, retained_bytes: retained, upper_limit: upperLimit } = workspace.suspensionSize;
  return `<div class="inbox-facts workspace-suspension-space">${diskSpaceText(freed, upperLimit !== false)} freed · ${humanBytes(retained)} kept</div>`;
}

export function suspensionErrorHtml(error) {
  if (!error) return "";
  const blockers = error.details?.blockers;
  if (!Array.isArray(blockers) || !blockers.length) {
    return `<div class="warn workspace-suspension-error" role="alert">${esc(error.message || String(error))}</div>`;
  }
  return `<div class="warn workspace-suspension-error" role="alert"><p>Cannot suspend this workspace</p>
    <ul>${blockers.map(({ directory, reason }) => `<li>${directory ? `<strong>${esc(directory)}</strong> ` : ""}${esc(reason)}</li>`).join("")}</ul></div>`;
}

export async function changeWorkspaceSuspension(call, workspace, showProgress, signal) {
  const params = { workspace_id: workspace.workspaceId || workspace.id };
  if (workspace.status === "suspended") {
    showProgress("Resuming…");
    return call("workspace.resume", params);
  }
  showProgress("Checking…");
  const preview = await call("workspace.suspend", { ...params, preview: true });
  const freed = preview.upper_limit === undefined && !preview.freed_bytes
    ? Math.max(0, preview.before_bytes - preview.retained_bytes)
    : preview.freed_bytes;
  const confirmed = await confirmAction({
    title: "Suspend workspace",
    intro: `${workspace.name ? `“${workspace.name}”` : "This workspace"} can free ${diskSpaceText(freed, preview.upper_limit !== false)}. Build will keep ${humanBytes(preview.retained_bytes)}.`,
    actions: [
      "Stop this workspace’s agents and terminals.",
      "Remove recoverable checkouts and build output. Keep local files, settings and conversations.",
    ],
    confirmLabel: "Suspend",
  }, { signal });
  if (!confirmed) return null;
  showProgress("Suspending…");
  return call("workspace.suspend", params);
}
