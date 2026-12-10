import { hashFromRoute } from "./router.js";
import { waitingOnEdges } from "./taskWaitingOnModel.js";
import { esc } from "./text.js";

function taskLinkHtml(row) {
  return row.route
    ? `<a href="${esc(hashFromRoute(row.route))}">${esc(row.label)}</a>`
    : `<code title="${esc(row.title || row.label)}">${esc(row.label)}</code>`;
}

export function taskInfoLinksHtml(rows = []) {
  return rows.length
    ? `<ul class="task-links">${rows.map((row) => `<li class="task-link">${taskLinkHtml(row)}</li>`).join("")}</ul>`
    : '<p class="sub">Nothing linked yet.</p>';
}

function prerequisitesHtml(edges, place) {
  const visible = edges.slice(0, 3).map(({ task_id, number, title }) => {
    const href = hashFromRoute({ name: "trackerTask", ...place, taskId: task_id });
    return `<a href="${esc(href)}" title="${esc(title)}">#${esc(number)}</a>`;
  });
  const rest = edges.length - visible.length;
  if (rest) visible.push(`<span aria-label="${rest} more prerequisites">+${rest}</span>`);
  return `<span class="task-page-prerequisites">Waiting on ${visible.join(" ")}</span>`;
}

export function taskHeaderLinksHtml(task, { deviceId, projectId, links = [] }) {
  const edges = waitingOnEdges(task);
  const count = task.dependencies?.blocks_count ?? task.dependencies?.blocks?.length ?? 0;
  const rows = links.filter((row) => row.kind === "workspace" || row.kind === "conversation");
  const contents = [
    edges.length ? prerequisitesHtml(edges, { deviceId, projectId }) : "",
    count ? `<span>Blocks ${Number(count)}</span>` : "",
    ...rows.map((row) => `<span class="task-header-link">${taskLinkHtml(row)}</span>`),
  ].join("");
  return contents ? `<div class="task-page-links">${contents}</div>` : "";
}
