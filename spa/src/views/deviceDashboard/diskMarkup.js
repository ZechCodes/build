// A project's measured disk usage, as markup.

import { esc, humanAge } from "../../core/text.js";
import { humanBytes } from "../../core/workspaceLifecycle.js";

const KINDS = Object.freeze({
  source: "Source folder",
  workspace: "Workspace",
  git_data: "Git history",
  reviews: "Copies of commits under review",
  scratch: "Files agents made outside a workspace",
});

const STATUS_NOTES = Object.freeze({
  partial: "Some files couldn’t be read",
  unfinished: "Not finished",
  unavailable: "Folder unavailable",
  drive_unavailable: "Drive unavailable",
});

const age = (at) => humanAge((Date.now() - Date.parse(at)) / 1000);
const sizeText = (item) => (item.bytes === null ? "Not measured" : humanBytes(item.bytes));

/** Why a size is missing or old, when it is. */
function noteOf(item) {
  const note = STATUS_NOTES[item.status];
  if (!note) return "";
  const kept = item.status !== "partial" && item.bytes !== null && item.measured_at;
  return kept ? `${note}. Size from ${age(item.measured_at)}` : note;
}

const bySize = (one, other) => (other.bytes ?? -1) - (one.bytes ?? -1);

function rowHtml(item, largest, usedBy) {
  const share = largest && item.bytes ? Math.max(1, Math.round((item.bytes / largest) * 100)) : 0;
  const details = [KINDS[item.kind] || item.kind, usedBy, noteOf(item)].filter(Boolean);
  return `<tr data-patch-key="${esc(item.id)}" data-status="${esc(item.status)}"><th scope="row"><span>${esc(item.name)}</span>
      <small>${details.map(esc).join(" · ")}</small>
      <span class="pa-size-bar" aria-hidden="true"><i style="inline-size:${share}%"></i></span></th>
    <td>${esc(sizeText(item))}</td></tr>`;
}

function tableHtml(caption, items, largest, usedBy = () => "") {
  return `<table class="pa-sizes"><caption>${esc(caption)}</caption><colgroup><col><col class="pa-size-column"></colgroup><thead class="pa-hidden"><tr><th scope="col">Name</th><th scope="col">Allocated</th></tr></thead>
    <tbody>${[...items].sort(bySize).map((item) => rowHtml(item, largest, usedBy(item))).join("")}</tbody></table>`;
}

const usedBy = (projectId) => (item) => {
  const others = item.projects.filter((project) => project.id !== projectId).map((project) => project.name);
  return others.length ? `Also used by ${others.join(", ")}` : "";
};

/** Both tables draw their bars to one scale, so they compare with each other. */
function tablesHtml({ items, shared }, projectId) {
  const largest = Math.max(0, ...[...items, ...shared].map((item) => item.bytes || 0));
  const own = items.length ? tableHtml("Sources and workspaces", items, largest) : "";
  const apart = shared.length ? tableHtml("Shared storage, not in the total", shared, largest, usedBy(projectId)) : "";
  return own + apart;
}

function measurementHtml(measurement, projectId) {
  const why = measurement.drive_unavailable ? "<p>A drive this project uses is unavailable, so workspaces on it may be missing.</p>" : "";
  return `<p class="pa-total"><strong>${esc(humanBytes(measurement.total_bytes))}</strong>${
    measurement.partial ? ' <span class="pa-flag">Partial</span>' : ""}<br>
      <small>Allocated, may include shared blocks · Measured ${esc(age(measurement.measured_at))}</small></p>${why}
    ${tablesHtml(measurement, projectId)}`;
}

const LIMITS = `<details class="pa-about"><summary>What is measured</summary><ul>
  <li>Space given to files on the drive, not their length. A file with several links counts once, and a folder inside another counts only under its own name.</li>
  <li>On some drives files share blocks. Deleting a folder can then free less than its size here.</li>
  <li>Build output kept outside workspaces isn’t included, and neither are worktrees made outside Build.</li>
  <li>Shared storage is listed once and never added to a project’s total.</li></ul></details>`;

function buttonHtml({ measuring, queued }, measured) {
  const idle = measured ? "Measure again" : "Measure disk usage";
  const label = !measuring ? idle : queued ? "Waiting for another measurement…" : "Measuring…";
  return `<button type="button" class="btn" data-measure aria-disabled="${measuring}">${label}</button>`;
}

export function diskHtml(measurement, state) {
  const outdated = state.supported === false;
  const body = measurement ? measurementHtml(measurement, state.projectId) : outdated ? "" : "<p>No reading yet</p>";
  return `<h2 id="pa-disk-title">Disk usage</h2>${body}
    ${outdated ? "<p>Update the bridge to see usage.</p>" : `<p class="pa-measure">${buttonHtml(state, measurement)}</p>`}
    <p role="status" class="pa-hidden">${state.measuring ? "Measuring disk usage" : ""}</p>
    ${state.error ? `<p role="alert">${esc(state.error)}</p>` : ""}${LIMITS}`;
}
