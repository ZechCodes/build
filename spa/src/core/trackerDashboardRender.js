// The project tracker at a glance. Each section owns a keyed list of links;
// cache announcements repaint the entries without replacing stable rows.

import { KEYED_LIST_ATTRIBUTE, patchInnerHtml } from "./domPatch.js";
import { patchList } from "./patchList.js";
import { laterSectionHtml, paintLaterList } from "./trackerLaterRender.js";
import { subtaskAskRowsHtml } from "./taskSubtaskAskRender.js";
import { subtaskProgressHtml } from "./trackerSubtaskProgressRender.js";
import { taskWaitingHtml } from "./trackerTaskReadinessRender.js";
import { taskAvatarHtml } from "./taskAvatar.js";
import { esc } from "./text.js";
import { taskBubbleHtml, unreadBubbleHtml } from "./taskUnread.js";

const SECTIONS = [
  { id: "needsYou", title: "Needs you", empty: "Nothing needs your look right now." },
  { id: "active", title: "Active", empty: "No one holds a task right now." },
  { id: "backlog", title: "Backlog", empty: "No unassigned tasks." },
  { id: "done", title: "Done", empty: "Nothing moved to Done in the last 24 hours." },
];
/** Done on a bridge that knows when the user was last here. */
const DONE_SINCE_LEFT = {
  id: "done",
  title: "Done",
  empty: "Nothing has moved to Done since you left.",
};
const sectionsFor = (context) =>
  context.doneSinceLeft ? SECTIONS.map((section) => (section.id === "done" ? DONE_SINCE_LEFT : section)) : SECTIONS;
export const DEFAULT_DASHBOARD_TAB = SECTIONS[0].id;
export const dashboardTabIds = SECTIONS.map((section) => section.id);

function holderHtml({ actor, holder, provider }, context) {
  if (!actor) return esc(holder);
  const avatar = taskAvatarHtml(actor, { ...context, agentProviders: { [actor.agent_id]: provider } });
  const role = /^Agent( |$)/.test(holder) ? "" : '<span class="sr-only">Agent </span>';
  return `${avatar}${role}<span class="task-dashboard-name">${esc(holder)}</span>`;
}

function activeDetailHtml(entry, context) {
  const { childNumber, state, workspaceName, activity, columnName } = entry;
  const child = childNumber == null ? "" : `Sub-task #${esc(childNumber)} · `;
  const who = holderHtml(entry, context);
  const tail = [workspaceName && `Workspace ${workspaceName}`, activity || columnName].filter(Boolean).join(" · ");
  const lead = `<span>${child}<strong>${esc(state)}</strong>${who ? " · " : ""}</span>`;
  const note = tail ? `<span class="task-dashboard-note"><span> · </span>${esc(tail)}</span>` : "";
  return `<span class="task-dashboard-detail task-dashboard-work"><span class="task-dashboard-holder">${lead}${who}</span>${note}</span>`;
}

const secondaryText = {
  needsYou: (entry) => (entry.reasonLabels || []).join(" · "),
  backlog: (entry) => entry.columnName,
  done: (entry) => entry.sha ? `Commit ${entry.sha.slice(0, 12)}` : "Moved to Done",
};

const textDetailHtml = (detail) => detail ? `<span class="task-dashboard-detail">${esc(detail)}</span>` : "";

/** The sections drawn as titled groups, each with the attribute its group
 *  blocks are keyed by. */
const GROUP_ATTRIBUTES = { backlog: "data-backlog-group", active: "data-active-group", done: "data-done-group" };

function progressHtml(task, progress) {
  const content = subtaskProgressHtml(task, progress);
  return content ? `<div class="task-dashboard-progress">${content}</div>` : "";
}

/** A row: the number and title, what the section says of it under them, and
 *  a watched task's unread bubble at the right (#104). */
const dashboardRowHtml = (entry, context, section) => {
  const task = entry.task;
  const unread = entry.unread === undefined ? taskBubbleHtml(task, context.unreadOf, context.alertsOf, section)
    : unreadBubbleHtml(entry.unread, {
      key: `${section}:${task.id}`,
      showUnit: section === "needsYou" && entry.childAttention?.length > 0, alerts: context.alertsOf?.(task),
    });
  const detail = section === "active" ? activeDetailHtml(entry, context) : textDetailHtml(secondaryText[section](entry));
  return `<li class="task-dashboard-row" data-task="${esc(task.id)}">
    <a href="${esc(context.href(task))}" class="task-dashboard-link">
      <span class="task-dashboard-number">#${esc(String(task.number ?? ""))}</span>
      <span class="task-dashboard-title">${esc(task.title)}</span>${unread}
      ${detail}${progressHtml(task, entry.progress)}
    </a>
    ${section === "needsYou" ? subtaskAskRowsHtml(entry.childAttention, context.href) : ""}${taskWaitingHtml(task, context)}
  </li>`;
};

/** One group of a grouped section (Done's ages, Active's work states): its title
 *  above and outside its own panel, and a keyed list of its rows inside. The
 *  list is patched by `paintGroups`, so the block's markup leaves it empty. */
const groupHtml = (group, attribute) => `<div class="task-dashboard-group" ${attribute}="${esc(group.id)}">
    <h3 class="task-dashboard-group-title">${esc(group.title)}</h3>
    <div class="task-dashboard-group-panel"><ul class="task-dashboard-list" ${KEYED_LIST_ATTRIBUTE}></ul></div>
  </div>`;

/** A grouped section: one block per group, keyed by group id, each holding
 *  its own keyed list, so a row keeps its element while it stays in its group. */
function paintGroups(container, groups, context, section) {
  const attribute = GROUP_ATTRIBUTES[section];
  patchList(container, groups, { keyOf: (group) => group.id, render: (group) => groupHtml(group, attribute) });
  const blocks = [...container.children];
  for (const group of groups) {
    const block = blocks.find((element) => element.getAttribute(attribute) === group.id);
    paintTaskRows(block.querySelector(".task-dashboard-list"), group.entries, { context, section });
  }
}

function paintTaskRows(list, entries, { context, section }) {
  const rows = entries.map((entry) => ({ id: entry.task.id, html: dashboardRowHtml(entry, context, section) }));
  patchList(list, rows, { keyOf: (row) => row.id, render: (row) => row.html, signatureOf: (row) => row.html });
}

function wireDashboardTabs(body, context) {
  body.querySelectorAll("[data-dashboard-tab]").forEach((tab) => {
    tab.onclick = () => context.onDashboardTab(tab.dataset.dashboardTab);
    tab.onkeydown = (event) => {
      const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
      if (!step) return;
      event.preventDefault();
      const index = dashboardTabIds.indexOf(tab.dataset.dashboardTab);
      const next = dashboardTabIds[(index + step + dashboardTabIds.length) % dashboardTabIds.length];
      context.onDashboardTab(next);
      body.querySelector(`[data-dashboard-tab="${next}"]`)?.focus();
    };
  });
}

function frameHtml({ shown, selected, sections, grouped, later }) {
  const tabs = shown.map((section) => `<button type="button" class="task-dashboard-tab" role="tab"
    id="task-dashboard-tab-${section.id}" data-dashboard-tab="${section.id}"
    aria-controls="task-dashboard-panel" aria-selected="${section.id === selected.id}"
    tabindex="${section.id === selected.id ? 0 : -1}"><span>${section.title}</span><span class="task-dashboard-count">${(sections[section.id] || []).length}</span></button>`).join("");
  return `<div class="task-dashboard">
    <div class="task-dashboard-tabs" role="tablist" aria-label="Task dashboard sections">${tabs}</div>
    <section class="task-dashboard-section${grouped ? " is-grouped" : ""}" id="task-dashboard-panel" role="tabpanel"
      data-dashboard-section="${selected.id}" aria-labelledby="task-dashboard-tab-${selected.id}">
      ${grouped ? `<div class="task-dashboard-groups" ${KEYED_LIST_ATTRIBUTE}></div>` : `<ul class="task-dashboard-list" ${KEYED_LIST_ATTRIBUTE}></ul>`}
      ${sections[selected.id]?.length ? "<p hidden></p>" : `<p class="task-dashboard-empty">${selected.empty}</p>`}
      ${later ? laterSectionHtml(later.error) : ""}
    </section>
  </div>`;
}

/** A workspace uses the same dashboard but leaves Later to the project. */
function backlogLater(selected, sections, context) {
  if (selected.id !== "backlog" || !sections.later?.length) return null;
  return context.later?.available() ? context.later : null;
}

export function paintTaskDashboard(body, sections, context) {
  const shown = sectionsFor(context);
  const selected = shown.find((section) => section.id === context.dashboardTab) || shown[0];
  const entries = sections[selected.id] || [];
  const groups = sections[`${selected.id}Groups`];
  const grouped = Array.isArray(groups) && groups.length > 0 && entries.length > 0;
  const later = backlogLater(selected, sections, context);
  patchInnerHtml(body, frameHtml({ shown, selected, sections, grouped, later }));
  if (later) paintLaterList(body.querySelector(".task-later-rows"), sections.later, context);
  wireDashboardTabs(body, context);
  if (grouped) {
    paintGroups(body.querySelector(".task-dashboard-groups"), groups, context, selected.id);
    return;
  }
  const list = body.querySelector(".task-dashboard-list");
  const paintRows = (selected.id === DEFAULT_DASHBOARD_TAB && context.needsYouRows?.paint) || paintTaskRows;
  paintRows(list, entries, { context, section: selected.id });
}
