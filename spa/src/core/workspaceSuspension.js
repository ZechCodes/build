import { confirmAction } from "./confirm.js";
import { esc } from "./text.js";
import { humanBytes } from "./workspaceLifecycle.js";
import { workspaceSuspending } from "./workspaceModel.js";

export function suspensionButtonHtml(workspace, support, pending) {
  if (!support || workspace.adopted || workspace.managed === false) return "";
  const labels = { ready: "Suspend", suspended: "Resume", suspending: "Suspending…", resuming: "Resuming…" };
  const label = labels[workspace.status];
  if (!label) return "";
  const unavailable = pending || (workspaceSuspending(workspace) && workspace.status !== "suspended");
  return `<button class="btn mini" type="button" data-workspace-suspension${unavailable ? " disabled" : ""}>${esc(pending || label)}</button>`;
}

export function suspensionSpaceHtml(workspace) {
  if (workspace.status !== "suspended" || !workspace.suspensionSize) return "";
  const { freed_bytes: freed, retained_bytes: retained } = workspace.suspensionSize;
  return `<div class="inbox-facts workspace-suspension-space">${humanBytes(freed)} freed · ${humanBytes(retained)} kept</div>`;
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
  const confirmed = await confirmAction({
    title: "Suspend workspace",
    intro: `${workspace.name ? `“${workspace.name}”` : "This workspace"} uses ${humanBytes(preview.before_bytes)} on disk. Build will keep ${humanBytes(preview.retained_bytes)}.`,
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
