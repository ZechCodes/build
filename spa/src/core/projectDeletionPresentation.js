import { projectIsArchived } from "./archivedProjectModel.js";
import { esc } from "./text.js";
import { workspaceDisplayName } from "./workspaceModel.js";

export function legacyWarning(workspaces, projectId) {
  const unfinished = workspaces.filter(row => (!projectId || row.project_id === projectId) && (row.status !== "finished" || row.locked));
  if (!unfinished.length) return "";
  const names = unfinished.map(row => workspaceDisplayName(row) || row.id).join(", ");
  return `To delete this project, finish ${names} or update Build on this device. Unlock any locked workspaces first.`;
}

export function projectDangerHtml(support, options = {}) {
  if (!support.deleteProject && !support.archive) return "";
  const heading = options.routed ? "h2" : "h4";
  const content = support.deleteProject
    ? deletionControl(options)
    : '<p class="sub">Archive keeps this project’s history. Permanent deletion is unavailable on this device.</p>';
  return `<section class="ps-section ps-danger" data-patch-key="danger" aria-labelledby="ps-danger-h"><${heading} id="ps-danger-h">Danger zone</${heading}>${content}</section>`;
}

function deletionControl({ warning = "", pending, message }) {
  const prompt = warning ? `<p class="sub">${esc(warning)}</p>` : "";
  return `<p class="sub">Delete this project, its tasks and all of its workspaces from Build. Files and unsaved changes in Build-managed workspaces will be permanently removed. Original project folders and external checkouts are kept.</p>
      ${prompt}<button class="btn${warning ? "" : " danger"}" id="psdelete"${pending ? ' aria-disabled="true"' : ""}>${warning ? "Check workspaces…" : "Delete project…"}</button><div class="adderr" id="pserr" role="alert">${esc(message)}</div>`;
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

// Keep a warning even when the device could only count part of a workspace.
const count = (number, noun, plural = noun + "s") => `${number} ${number === 1 ? noun : plural}`;
const validCount = value => Number.isSafeInteger(value) && value >= 0;
const unchecked = row => row.unchecked !== false || ![row.unsaved_files, row.unique_commits, row.stashes ?? 0, row.open_reviews].every(validCount);

function workspaceLoss(row) {
  const details = [];
  if (row.unsaved_files) details.push(count(row.unsaved_files, "unsaved file"));
  if (row.unique_commits) details.push(`${count(row.unique_commits, "commit")} only in this workspace`);
  if (row.stashes) details.push(count(row.stashes, "stash", "stashes"));
  if (row.open_reviews) details.push(count(row.open_reviews, "open review"));
  if (unchecked(row)) details.push("Build couldn’t check all files and commits. Work may be lost.");
  return details;
}

function lossButton(workspaces) {
  if (workspaces.some(unchecked)) return "Delete project and lose unchecked work";
  const total = key => workspaces.reduce((sum, row) => sum + (row[key] ?? 0), 0);
  const files = total("unsaved_files"), commits = total("unique_commits"), stashes = total("stashes"), reviews = total("open_reviews");
  const losses = [];
  if (files) losses.push(count(files, commits || stashes || reviews ? "file" : "unsaved file"));
  if (commits) losses.push(count(commits, "commit"));
  if (stashes) losses.push(count(stashes, "stash", "stashes"));
  if (reviews) losses.push(count(reviews, "open review"));
  return losses.length ? `Delete project and lose ${losses.join(", ")}` : "Delete project";
}

function keptCommits(row) {
  return (row.kept_commits || []).map(({ branch, count: amount }) =>
    `<p class="deletion-note">${esc(count(amount, "commit"))} ${amount === 1 ? "stays" : "stay"} on branch ${esc(branch)} in the original repository.</p>`
  ).join("");
}

function workspaceSummary(workspaces, hasIgnored) {
  const warnings = [], saved = [], clean = [];
  for (const row of workspaces) {
    const details = workspaceLoss(row);
    const name = esc(row.name || row.id);
    const lock = row.locked ? ' <span class="deletion-lock">Locked</span><div>Build will unlock this workspace to delete it.</div>' : "";
    const kept = keptCommits(row);
    if (details.length || lock) warnings.push(`<li><strong>${name}</strong>${lock}<div>${esc(details.join(" · "))}</div>${kept}</li>`);
    else if (kept) saved.push(`<section><strong>${name}</strong>${kept}</section>`);
    else clean.push(name);
  }
  const losses = warnings.length ? `<section class="deletion-risk"><h4>Workspaces to review</h4><ul>${warnings.join("")}</ul></section>` : "";
  const cleanLabel = hasIgnored ? "" : " with no work to lose";
  const summary = clean.length ? `<p>${count(clean.length, "workspace")}${cleanLabel} · ${clean.join(", ")}</p>` : "";
  return losses + saved.join("") + summary;
}

function retainedHistory(project, archive) {
  if (projectIsArchived(project)) return "Leave this project archived to keep its history.";
  if (archive) return "To keep the history, cancel and choose Archive project.";
  return "Keep this project to retain its history.";
}

function blockersHtml(blockers, provisioning) {
  if (!blockers.length) return "";
  const reasons = blockers.map(reason => `<p>${esc(reason)}</p>`).join("");
  if (provisioning) return `<section class="deletion-wait" role="status">${reasons}</section>`;
  return `<section class="deletion-blocked" role="alert"><h4>Deletion blocked</h4>${reasons}</section>`;
}

function interruptedCreations(amount) {
  return validCount(amount) && amount > 0 ? `<p>Build will cancel ${count(amount, "interrupted creation")}.</p>` : "";
}

export function projectDeletionDetails(project, archive, snapshot) {
  const { workspaces, agents, tasks, conversations, kept_paths: paths, blockers, confirmation } = snapshot;
  if (![tasks, conversations].every(validCount)) throw new Error("Couldn’t check tasks and conversations. Try again.");
  const checked = workspaces.filter(row => !row.provisioning);
  const provisioning = checked.length < workspaces.length;
  const hasIgnored = checked.some(row => row.ignored_files);
  const stops = agents.length
    ? `<section><h4>Build will stop ${count(agents.length, "running agent")}</h4><p>${agents.map(row => esc(row.name || row.id)).join(", ")}</p></section>`
    : "";
  const kept = paths.length
    ? `<section><h4>Folders and checkouts you’ll keep</h4>${paths.map(path => `<code>${esc(path)}</code>`).join("")}</section>`
    : "";
  const summary = `<p>Build will permanently delete ${count(tasks, "task")}, ${count(conversations, "conversation")} and ${count(workspaces.length, "workspace")}, including all files in Build-managed workspaces.</p>`;
  const details = `${blockersHtml(blockers, provisioning)}
    ${workspaceSummary(checked, hasIgnored)}
    ${stops}
    ${interruptedCreations(snapshot.cancelled_creations)}
    ${summary}
    ${hasIgnored ? "<p>Ignored files, such as .env and build output, will also be deleted.</p>" : ""}
    ${kept}
    <p class="deletion-note"><strong>This can’t be undone.</strong> ${retainedHistory(project, archive)}</p>`;
  const confirmed = typeof confirmation === "string" && confirmation && !blockers.length;
  return { details, provisioning, label: confirmed || provisioning ? lossButton(checked) : null };
}

const progress = {
  checking: "Checking for changes…",
  stopping: "Stopping agents and closing terminals…",
  removing_files: "Removing workspace files…",
  removing_history: "Deleting tasks and conversations…",
  finalizing: "Finishing project deletion…",
  complete: "Project deleted.",
};
const removed = {
  checking: "Nothing has been deleted.",
  stopping: "Workspace files and history are still on the device.",
  removing_files: "The project was removed from Build. Some workspace files may already be gone.",
  removing_history: "The project and workspace files were removed. History cleanup is incomplete.",
  finalizing: "The project, workspace files and task history were removed. Cleanup is incomplete.",
  complete: "The project was deleted. Retry to finish updating Build.",
};

export function deletionProgress(phase, active) {
  const copy = active ? progress[phase] : removed[phase];
  return `<p role="status">${esc(copy || "Checking the deletion status…")}</p>`;
}
