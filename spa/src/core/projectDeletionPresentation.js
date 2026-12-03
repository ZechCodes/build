import { projectIsArchived } from "./archivedProjectModel.js";
import { esc } from "./text.js";

export function projectDangerHtml(support, { pending = false, message = "", routed = false } = {}) {
  if (!support.deleteProject && !support.archive) return "";
  const heading = routed ? "h2" : "h4";
  const content = support.deleteProject
    ? `<p class="sub">Delete this project, its tasks and all of its workspaces from Build. Files and unsaved changes in Build-managed workspaces will be permanently removed. Original project folders and external checkouts are kept.</p>
      <button class="btn danger" id="psdelete"${pending ? ' aria-disabled="true"' : ""}>Delete project…</button><div class="adderr" id="pserr" role="alert">${esc(message)}</div>`
    : '<p class="sub">Archive keeps this project’s history. Permanent deletion is unavailable on this device.</p>';
  return `<section class="ps-section ps-danger" data-patch-key="danger" aria-labelledby="ps-danger-h"><${heading} id="ps-danger-h">Danger zone</${heading}>${content}</section>`;
}

export function projectDeleteConfirmation(project, params, archiveAvailable) {
  const deletesTasks = params.tasks === "delete";
  return {
    title: `Delete ${project.name || "project"}?`,
    intro: projectDeleteIntro(project, archiveAvailable),
    warnings: ["This cannot be undone. Files and unsaved changes in Build-managed workspaces will be permanently removed."],
    actions: [
      ...(deletesTasks ? [deleteCount(project.total_tasks, "tasks")] : []),
      deleteCount(project.workspaces, "workspaces"),
      "Remove the project from Build. Original project folders and external checkouts are kept.",
    ],
    confirmLabel: deletesTasks ? "Delete project, tasks and workspaces" : "Delete project and workspaces",
    danger: true,
  };
}

function projectDeleteIntro(project, archiveAvailable) {
  if (projectIsArchived(project)) return "This project is already archived. Keep it to retain its history.";
  if (!archiveAvailable) return "Keep this project to retain its history.";
  return "Archive is recommended to keep this project's history. Cancel and choose Archive project in settings to keep it.";
}

const deleteCount = (count, noun) => Number.isSafeInteger(count) && count >= 0
  ? `Delete ${count} ${count === 1 ? noun.slice(0, -1) : noun} belonging to this project.`
  : `Delete all ${noun} belonging to this project (count unavailable).`;
