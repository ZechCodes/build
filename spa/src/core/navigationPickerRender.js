import { esc } from "./text.js";
import { unreadBadgeHtml } from "./toolbarRender.js";
import { destinationIdentity } from "./navigationPickerModel.js";
import { identityBadgeHtml } from "./environmentIdentity.js";
import { ICON_CHEVRON_RIGHT } from "./icons.js";

const SECTION_HEADINGS = {
  recent: { label: "Recent", detail: "Last 24 hours" },
  other: { label: "Other projects", detail: "A–Z" },
};

function sectionHeading(groupKey, { label, detail }) {
  return {
    key: groupKey, groupKey,
    html: `<div class="tb-group tb-jump-section tb-jump-section-${groupKey}"><span>${label}</span><span class="dim">${detail}</span></div>`,
  };
}

function destinationLink(option, details) {
  const { current, kind, name } = option;
  const key = esc(option.key);
  return `<a class="mi${current ? " current" : ""}" data-destination-kind="${kind}" data-destination="${key}"
    data-${kind}="${key}" href="${esc(option.hash)}"${current ? ' aria-current="page"' : ""}>
    <span class="mi-line identity-line">${identityBadgeHtml({ key: option.badgeKey, name }, kind)}<span class="mt">${esc(name)}</span>${unreadBadgeHtml(option.unreadCount, name)}</span>
    ${details}</a>`;
}

const contextHtml = (text) => text ? `<span class="md tb-jump-context">${esc(text)}</span>` : "";

function projectRow(option) {
  const label = [option.name, option.projectContext].filter(Boolean).join(" · ");
  const folders = option.addedFolders ? `+${option.addedFolders} ${option.addedFolders === 1 ? "folder" : "folders"}` : "";
  const details = [option.projectContext, option.currentProject ? "Current project" : "", option.archived ? "Archived" : "", folders];
  return `<div class="tb-project-row">
    ${destinationLink(option, contextHtml(details.filter(Boolean).join(" · ")))}
    <button class="tb-browse-project" type="button" data-navigation-browse-project="${esc(option.key)}"
      aria-label="Browse workspaces in ${esc(label)}"><span aria-hidden="true">${ICON_CHEVRON_RIGHT}</span></button>
  </div>`;
}

function workspaceRow(option) {
  const parent = [option.projectName, option.projectContext].filter(Boolean).join(" · ");
  const status = option.current ? "Current" : option.statusText;
  const context = contextHtml(`${parent} / Workspace`);
  const statusHtml = status === "ready" ? "" : contextHtml(status);
  return destinationLink(option, context + statusHtml);
}

export function globalPickerEntries(picker) {
  if (!picker.sections.length) return [{ key: "none", html: '<div class="tb-none dim">No matching projects or workspaces</div>' }];
  return picker.sections.flatMap(({ key, destinations }) => {
    const rows = destinations.map(option => ({
      key: `destination:${destinationIdentity(option)}`, groupKey: key,
      html: option.kind === "project" ? projectRow(option) : workspaceRow(option),
    }));
    const heading = SECTION_HEADINGS[key];
    return heading ? [sectionHeading(key, heading), ...rows] : rows;
  });
}
