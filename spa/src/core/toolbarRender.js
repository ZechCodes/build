// Cache supplies names; URL supplies ancestry. Every segment has its own target.
import { workspaceLockHtml } from "./workspaceLock.js";
import { esc } from "./text.js";
import { toolbarBreadcrumbs } from "./toolbarBreadcrumbs.js";
import { ICON_CHEVRON_DOWN, ICON_ELLIPSIS, ICON_SEARCH } from "./icons.js";
import { identityBadgeHtml, projectIdentityText } from "./environmentIdentity.js";
import { deviceKey } from "./deviceKey.js";
import { patchElement } from "./domPatch.js";

const selectorHtml = (name, label, current = false) =>
  `<button class="tb-sel tb-workspace" data-select="workspace" type="button" aria-haspopup="dialog" aria-expanded="false"
     aria-label="${esc(label)}" title="${esc(label)}"${current ? ' aria-current="page"' : ""}>
     <span class="tb-name">${esc(name)}</span><span class="tb-caret" aria-hidden="true">${ICON_CHEVRON_DOWN}</span>
   </button>`;

function jumpHtml(platform = globalThis.navigator?.userAgentData?.platform ?? globalThis.navigator?.platform) {
  const mac = /^mac/i.test(platform);
  const shortcut = mac ? "⌘K" : "Ctrl+K";
  return `<button class="tb-jump" data-select="project" type="button" aria-haspopup="dialog" aria-expanded="false"
    aria-label="Jump" aria-keyshortcuts="${mac ? "Meta+K" : "Control+K"}" title="Jump (${shortcut})">
    <span class="tb-control-icon" aria-hidden="true">${ICON_SEARCH}</span><span class="tb-jump-label">Jump</span><kbd>${shortcut}</kbd></button>`;
}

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
  const items = [itemHtml(projectCrumbHtml(project, shown), "tb-project-item", false)];
  if (workspace) items.push(itemHtml(selectorHtml(workspace.label,
    `Switch workspace in ${shown.project}; current: ${workspace.label}`, workspace.current), "tb-workspace-item"));
  if (leaf && !tasks) items.push(itemHtml(linkHtml(leaf, `tb-leaf${shown.kind === "branch" ? " mono" : ""}`), "tb-leaf-item"));
  return `<nav class="tb-breadcrumbs" aria-label="Breadcrumb"><ol>${items.join("")}</ol></nav>`;
}

export function toolbarTaskAncestryHtml(shown) {
  const { tasks } = toolbarBreadcrumbs(shown);
  if (!tasks) return "";
  return `<nav class="tb-task-ancestry" aria-label="Task breadcrumb">${linkHtml(tasks, "tb-tasks", "data-tasks-parent")}${separator}</nav>`;
}

function projectCrumbHtml(project, { environmentIdentity, deviceTag }) {
  const { deviceId, projectId } = project.route;
  const identity = environmentIdentity || { key: deviceKey(deviceId, projectId), projectName: project.label };
  const name = deviceTag && !environmentIdentity ? `${project.label} · ${deviceTag}` : project.label;
  const label = environmentIdentity ? projectIdentityText(identity) : name;
  const environment = identity.showEnvironment
    ? `<span class="tb-environment dim">${esc(identity.environmentName)}</span><span class="tb-environment-sep dim"> › </span>` : "";
  return `<a class="tb-project${environmentIdentity ? " tb-environment-project" : ""}" href="${esc(project.hash || "#/inbox")}" data-project-return
    aria-label="${esc(`Open project workspace ${label}`)}" title="${esc(label)}"${project.current ? ' aria-current="page"' : ""}>
    ${identityBadgeHtml({ key: identity.key, name: identity.projectName })}${environment}<span class="tb-name">${esc(name)}</span></a>`;
}

/** Capability and environment changes only patch the existing project link.
 * The badge and control nodes stay mounted while the cached labels change. */
export function patchToolbarProjectIdentity(host, shown) {
  const link = host.querySelector("[data-project-return]");
  if (!link) return;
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
  const localShortcut = shown.kind && route.name !== "workspace"
    ? selectorHtml("Workspaces", `Switch workspace in ${shown.project}`) : "";
  const actions = route.name === "workspace" ? workspaceActionsHtml()
    : '<div class="tb-right"><span class="tb-verb" id="tb-verb"></span></div>';
  return `<div class="toolbar">${identity}${localShortcut}${workspaceLockHtml(shown.workspaceLock)}${actions}${jumpHtml(shown.platform)}</div>`;
}

/** Shared badge vocabulary, quiet when there is nothing unread. */
export function unreadBadgeHtml(count, what) {
  if (!count) return "";
  return `<span class="badge" title="${count} unread in ${esc(what)}">${count}</span>`;
}
