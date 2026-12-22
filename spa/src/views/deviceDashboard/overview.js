// The dashboard's own facts, as markup: the machine's readings, its drives, and
// the work on it. Everything here is said from cached records.

import { deviceProjectRoute } from "../../core/deviceDashboardRoute.js";
import { projectRoute } from "../../core/projectModel.js";
import { hashFromRoute } from "../../core/router.js";
import { esc } from "../../core/text.js";

const noteHtml = (note) => (note ? `<span class="device-reading-note">${esc(note)}</span>` : "");

const barHtml = (percent) =>
  percent === null ? "" : `<span class="device-reading-bar" aria-hidden="true"><i style="inline-size:${percent}%"></i></span>`;

function readingHtml(key, name, { percent, text, detail, note }) {
  return `<li data-reading="${esc(key)}">
    <span class="device-reading-name">${esc(name)}</span>
    <strong>${esc(text ?? "—")}</strong>
    ${barHtml(percent)}
    ${detail ? `<span class="device-reading-detail">${esc(detail)}</span>` : ""}
    ${noteHtml(note)}
  </li>`;
}

const UNITS = "Readings cover the whole machine, not only Build. Memory counts 1 GB as 1,024 MB and drives as 1,000 MB, the way each is sold.";

export function readingsHtml(readings) {
  if (readings.message) return `<h2>Machine</h2><p>${esc(readings.message)}</p>`;
  const { cpu, memory, drives, drivesNote, updated, stale, outdated } = readings;
  return `<h2>Machine</h2>
    <p class="device-reading-age" data-stale="${stale}">${esc(updated)}${outdated ? ` · ${esc(outdated)}` : ""}</p>
    <ul class="device-readings">${readingHtml("cpu", "CPU", cpu)}${readingHtml("memory", "Memory", memory)}</ul>
    <h2>Drives</h2>
    ${drives.length ? `<ul class="device-readings">${drives.map((drive) => readingHtml(drive.id, drive.label, drive)).join("")}</ul>` : ""}
    ${drivesNote ? `<p class="device-reading-note">${esc(drivesNote)}</p>` : ""}
    <p class="device-reading-units">${esc(UNITS)}</p>`;
}

const counted = (count, one, many) => `${count} ${count === 1 ? one : many}`;
const agentsText = (count) => `${counted(count, "agent", "agents")} running`;
const workspacesText = (count) => counted(count, "workspace", "workspaces");

/** `ownPage` says a project has a page on the dashboard; without one the row
 *  goes to the project itself. */
function projectRowHtml(project, deviceId, ownPage) {
  const route = ownPage ? deviceProjectRoute(deviceId, project.id) : projectRoute({ ...project, deviceId });
  return `<li><a href="${esc(hashFromRoute(route))}" data-dashboard-project="${esc(project.id)}">
    <span>${esc(project.name)}</span>
    <small>${esc(agentsText(project.runningAgents))} · ${esc(workspacesText(project.workspaces))}</small>
  </a></li>`;
}

export function workHtml(work, deviceId, { ownPage }) {
  if (!work.known) return "<h2>Work</h2><p>This device’s work hasn’t been read in this browser yet.</p>";
  const projects = work.projects.length
    ? `<ul class="device-projects">${work.projects.map((project) => projectRowHtml(project, deviceId, ownPage)).join("")}</ul>`
    : "<p>No projects on this device.</p>";
  return `<h2>Work</h2>
    <p data-device-work>${esc(agentsText(work.runningAgents))} · ${esc(workspacesText(work.workspaces))}</p>
    <h2>Projects</h2>${projects}`;
}
