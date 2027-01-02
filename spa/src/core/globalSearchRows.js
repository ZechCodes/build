// The result list of the global search as keyed entries: headings, rows, the
// way to the rows held back, and the line for an empty list. Pure, no DOM.

import { deviceLineHtml, projectWithDeviceHtml } from "./deviceChip.js";
import { ALL_TAB } from "./globalSearchModel.js";
import { ICON_AGENT, ICON_PROJECT, ICON_TASK, ICON_WORKSPACE } from "./icons.js";
import { agentIconHtml } from "./harnessIcon.js";
import { projectMarkHtml } from "./environmentIdentity.js";
import { esc } from "./text.js";
import { unreadBadgeHtml } from "./toolbarRender.js";

const KINDS = {
  agent: { label: "Agent", icon: ICON_AGENT },
  task: { label: "Task", icon: ICON_TASK },
  project: { label: "Project", icon: ICON_PROJECT },
  workspace: { label: "Workspace", icon: ICON_WORKSPACE },
};

export const optionId = (key) => `global-search-option-${encodeURIComponent(key)}`;

function headingHtml({ label }) {
  return `<div class="global-search-heading" role="presentation">${esc(label)}</div>`;
}

const PLACE_ID = { agent: "agentId", task: "taskId", project: "projectId", workspace: "workspaceId" };
const placeOf = ({ kind, target }) => ({ deviceId: target?.deviceId, kind, id: target?.[PLACE_ID[kind]] });

/** The device follows the project's name: on the first line of a project's own
 *  row, and on the second line of a row that is in a project. */
function rowTextHtml(row, kind) {
  const number = row.number == null ? "" : `<span class="global-search-number">#${esc(row.number)}</span> `;
  const name = row.project ? esc(row.name) : projectWithDeviceHtml(esc(row.name), row.device);
  const place = row.project ? { lead: row.project, deviceName: row.device, rest: row.context } : { lead: row.context };
  return `<span class="global-search-name"><span class="sr-only">${kind.label}: </span>${number}${name}</span>
      <span class="global-search-context">${deviceLineHtml(place)}</span>`;
}

function searchIcon({ kind, target }) {
  if (kind === "agent" && target) return agentIconHtml(target, "robot");
  if (kind === "project" && target) return projectMarkHtml(target, "folder");
  return KINDS[kind].icon;
}

function rowHtml({ key, row }, active) {
  const kind = KINDS[row.kind];
  return `<a class="global-search-row${row.finished ? " is-finished" : ""}" role="option" tabindex="-1" id="${esc(optionId(key))}"
      data-search-row aria-selected="${active}" href="${esc(row.hash)}" title="${esc(row.name)}">
    <span class="global-search-icon" aria-hidden="true">${searchIcon(row)}</span>
    <span class="global-search-text">${rowTextHtml(row, kind)}</span>
    ${unreadBadgeHtml(row.unreadCount, row.name, placeOf(row))}<span class="global-search-status">${esc(row.status)}</span></a>`;
}

const moreHtml = ({ key, section }, active) => `<div class="global-search-row global-search-more" role="option"
  id="${esc(optionId(key))}" data-search-more="${section.id}" aria-selected="${active}">Show all ${section.total} ${section.label.toLowerCase()}</div>`;

const emptyHtml = ({ text }) => `<div class="global-search-empty" role="presentation">${esc(text)}</div>`;

const ENTRY_HTML = { heading: headingHtml, row: rowHtml, more: moreHtml, empty: emptyHtml };
/** `active` marks the entry the arrow keys stand on. */
export const entryHtml = (entry, active = false) => ENTRY_HTML[entry.type](entry, active);

/** A section as the entries of the flat list: heading, rows, and the way to
 *  the rows held back. */
function sectionEntries(section, tab) {
  const groupKey = section.id;
  const rows = section.rows.map((row) => ({ type: "row", key: `${section.id}/${row.key}`, groupKey, row }));
  const heading = { type: "heading", key: `${section.id}:heading`, groupKey, label: section.label };
  const more = { type: "more", key: `${section.id}:more`, groupKey, section };
  return [
    ...(tab === ALL_TAB ? [heading] : []), ...rows,
    ...(tab === ALL_TAB && section.total > rows.length ? [more] : []),
  ];
}

/** Rows may move up a kept order; the way to more stays below them. */
export const moreLast = (entries) => [...new Set(entries.map((entry) => entry.groupKey))].flatMap((groupKey) => {
  const group = entries.filter((entry) => entry.groupKey === groupKey);
  return [...group.filter(({ type }) => type !== "more"), ...group.filter(({ type }) => type === "more")];
});

function emptyText(query, tab) {
  const what = tab === ALL_TAB ? "Nothing" : `No ${tab}`;
  return query.trim() ? `${what} found for “${query.trim()}”.` : `${what} here yet.`;
}

/** The whole list for what `searchResults` found, or the one line that says it
 *  found nothing. */
export function resultEntries(sections, { query, tab }) {
  if (!sections.length) return [{ type: "empty", key: "empty", groupKey: "empty", text: emptyText(query, tab) }];
  return sections.flatMap((section) => sectionEntries(section, tab));
}

/** What a cut list says about the rows it leaves out. */
export const cutText = (sections, tab) => {
  const [section] = sections;
  return tab !== ALL_TAB && section?.total > section?.rows.length
    ? `Showing ${section.rows.length} of ${section.total}. Keep typing to narrow them.` : "";
};
