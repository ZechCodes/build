// The dashboard's own facts, as markup: the machine's connection, its
// readings, its drives and the work on it. Everything here is said from cached records.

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

export const connectionHtml = (label) =>
  `<p class="device-dashboard-connection">Connection <strong data-device-connection>${esc(label)}</strong></p>`;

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

/** What a project's row says beside its own facts. `ownPage` says a project has
 *  a page on the dashboard; without one the row goes to the project itself. */
export function projectWork(work, deviceId, projectId, { ownPage }) {
  const route = ownPage ? deviceProjectRoute(deviceId, projectId) : projectRoute({ id: projectId, deviceId });
  const known = work.projects.find((project) => project.id === projectId);
  return {
    href: hashFromRoute(route),
    text: known ? `${agentsText(known.runningAgents)} · ${workspacesText(known.workspaces)}` : "",
  };
}

export const workHtml = (work) => `<h2>Work</h2>${work.known
  ? `<p data-device-work>${esc(agentsText(work.runningAgents))} · ${esc(workspacesText(work.workspaces))}</p>`
  : "<p>This device’s work hasn’t been read in this browser yet.</p>"}`;
