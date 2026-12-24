// The agents running and workspaces open in one project, off the cached feed.

import { deviceWork } from "../../core/deviceWork.js";
import { retainMarkup } from "../../core/retainedMarkup.js";
import { subscribeFeed } from "../../core/taskFeed.js";

const figureHtml = (count, one, many) =>
  `<li><strong>${count}</strong> <span>${count === 1 ? one : many}</span></li>`;

export function projectWorkHtml(work, projectId) {
  if (!work.known) return "<h2>Work</h2><p>This device’s work hasn’t been read in this browser yet.</p>";
  const project = work.projects.find((candidate) => candidate.id === projectId);
  if (!project) return "<h2>Work</h2><p>This project isn’t on the device any more.</p>";
  return `<h2>Work</h2><ul class="pa-figures">
    ${figureHtml(project.runningAgents, "agent running", "agents running")}
    ${figureHtml(project.workspaces, "open workspace", "open workspaces")}
  </ul>`;
}

export function mountProjectWork(host, { deviceId, projectId }) {
  const paint = retainMarkup(host);
  const repaint = (feed) => paint(projectWorkHtml(deviceWork(feed, deviceId), projectId));
  repaint(null);
  return { dispose: subscribeFeed(repaint) };
}
