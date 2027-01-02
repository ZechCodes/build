// Cache supplies names; URL supplies ancestry. Every segment has its own target.
import { alertsAt, bubbleHtml } from "./attentionBubble.js";
import { workspaceLockHtml } from "./workspaceLock.js";
import { esc } from "./text.js";
import { toolbarBreadcrumbs } from "./toolbarBreadcrumbs.js";
import { ICON_AGENT, ICON_CHEVRON_DOWN, ICON_ELLIPSIS } from "./icons.js";
import { identityBadgeHtml, projectIdentityText } from "./environmentIdentity.js";
import { deviceKey } from "./deviceKey.js";
import { patchElement } from "./domPatch.js";
import { deviceChipHtml, syncDeviceChip } from "./deviceChip.js";

const agentsControlHtml = (project) => {
  const label = `Agents in ${project}`;
  return `<button class="tb-sel" id="tb-agents" data-select="agents" type="button" aria-haspopup="dialog" aria-expanded="false"
     aria-label="${esc(label)}" title="${esc(label)}">
     <span class="tb-control-icon" aria-hidden="true">${ICON_AGENT}</span><span class="tb-caret" aria-hidden="true">${ICON_CHEVRON_DOWN}</span>
   </button>`;
};

const workspaceActionsHtml = () =>
  `<button class="tb-workspace-actions" data-select="workspace-actions" type="button" aria-haspopup="menu" aria-expanded="false"
    aria-label="Workspace actions" title="Workspace actions"><span class="tb-control-icon" aria-hidden="true">${ICON_ELLIPSIS}</span></button>`;

const linkHtml = (entry, className, attribute = "") =>
  `<a class="${className}" href="${esc(entry.hash || "#/inbox")}" ${attribute}${entry.current ? ' aria-current="page"' : ""}
     title="${esc(entry.label)}"><span class="tb-name">${esc(entry.label)}</span></a>`;
const separator = '<span class="tb-sep" aria-hidden="true">/</span>';
const itemHtml = (html, className, separated = true) =>
  `<li class="${className}">${separated ? separator : ""}${html}</li>`;

function ancestryHtml(shown) {
  const { project, workspace, tasks, leaf } = toolbarBreadcrumbs(shown);
  const items = [itemHtml(projectCrumbHtml(project, shown) + deviceChipHtml(shown.deviceName, { spoken: false }), "tb-project-item", false)];
  if (workspace) items.push(itemHtml(linkHtml(workspace, "tb-workspace-link"), "tb-workspace-item"));
  if (leaf && !tasks) items.push(itemHtml(linkHtml(leaf, `tb-leaf${shown.kind === "branch" ? " mono" : ""}`), "tb-leaf-item"));
  return `<nav class="tb-breadcrumbs" aria-label="Breadcrumb"><ol>${items.join("")}</ol></nav>`;
}

export function toolbarTaskAncestryHtml(shown) {
  const { tasks } = toolbarBreadcrumbs(shown);
  if (!tasks) return "";
  return `<nav class="tb-task-ancestry" aria-label="Task breadcrumb">${linkHtml(tasks, "tb-tasks", "data-tasks-parent")}${separator}</nav>`;
}

function projectCrumbHtml(project, { environmentIdentity, projectBadge, deviceName }) {
  const { deviceId, projectId } = project.route;
  const identity = environmentIdentity || { key: deviceKey(deviceId, projectId), projectName: project.label };
  const label = [projectIdentityText(identity), deviceName].filter(Boolean).join(" · ");
  const environment = identity.showEnvironment
    ? `<span class="tb-environment dim">${esc(identity.environmentName)}</span><span class="tb-environment-sep dim"> › </span>` : "";
  return `<a class="tb-project${environmentIdentity ? " tb-environment-project" : ""}" href="${esc(project.hash || "#/inbox")}" data-project-return
    aria-label="${esc(`Open project ${label}`)}" title="${esc(label)}"${project.current ? ' aria-current="page"' : ""}>
    ${identityBadgeHtml(projectBadge || { deviceId, projectId, key: identity.key, name: identity.projectName })}${environment}<span class="tb-name">${esc(project.label)}</span></a>`;
}

/** Keep the existing link, badge, and chip mounted while cached labels change. */
export function patchToolbarProjectIdentity(host, shown) {
  const link = host.querySelector("[data-project-return]");
  if (!link) return;
  syncDeviceChip(link.parentElement, shown.deviceName || "");
  const template = host.ownerDocument.createElement("template");
  template.innerHTML = projectCrumbHtml(toolbarBreadcrumbs(shown).project, shown);
  const next = template.content.firstElementChild;
  for (const attribute of ["class", "title", "aria-label"]) {
    if (link.getAttribute(attribute) !== next.getAttribute(attribute)) link.setAttribute(attribute, next.getAttribute(attribute));
  }
  const name = link.querySelector(".tb-name");
  patchElement(name, next.querySelector(".tb-name"));
  patchElement(link.querySelector(".identity-kind"), next.querySelector(".identity-kind"));
  for (const selector of [".tb-environment", ".tb-environment-sep"]) {
    patchCrumbPrefix(link, next, selector, name);
  }
}

function patchCrumbPrefix(link, next, selector, name) {
  const live = link.querySelector(selector);
  const wanted = next.querySelector(selector);
  if (!wanted) { live?.remove(); return; }
  if (live) patchElement(live, wanted);
  else link.insertBefore(wanted, name);
}

const surfaceName = (name) => ({ inbox: "Inbox", account: "Settings", device: "Device settings", settings: "Settings" }[name] || "Build");

/** Existing renderer-only fixtures may supply kind without a complete route. */
export function toolbarHtml(shown) {
  const route = shown.route || { name: shown.kind };
  const identity = shown.kind ? ancestryHtml({ ...shown, route })
    : `<span class="tb-surface-title">${surfaceName(route.name)}</span>`;
  const agents = shown.kind ? agentsControlHtml(shown.project) : "";
  const actions = route.name === "workspace" ? workspaceActionsHtml()
    : '<div class="tb-right"><span class="tb-verb" id="tb-verb"></span></div>';
  return `<div class="toolbar">${identity}${agents}${workspaceLockHtml(shown.workspaceLock)}${actions}</div>`;
}

/** Shared badge vocabulary, quiet when there is nothing unread or open.
 *  `place` is where the row stands, for the alerts it counts (#422). */
export function unreadBadgeHtml(count, what, { deviceId, kind, id, compact } = {}) {
  return bubbleHtml({ ...alertsAt(deviceId, kind, id), unread: count },
    { className: "badge", compact, key: `menu:${deviceId}:${kind}:${id}`, describe: (label) => `${label} in ${what}` });
}
