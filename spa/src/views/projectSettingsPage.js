import { App, go } from "../app.js";
import { $ } from "../dom.js";
import { esc } from "../core/text.js";
import { DEVICES_ADDRESS } from "../core/localCache.js";
import { environmentsAddress } from "../core/environmentCache.js";
import { environmentSupportAddress } from "../core/environmentSupport.js";
import { projectIsArchived } from "../core/archivedProjectModel.js";
import { mountProjectRail } from "../core/projectRail.js";
import { projectReturnRoute } from "../core/projectRailState.js";
import { PROJECT_SETTINGS_SECTIONS, projectSettingsSection } from "../core/projectSettingsRoute.js";
import {
  focusProjectSettingsHeading, focusProjectSettingsSection, leaveProjectSettings, projectSettingsOrigin, returnToSettingsIndex,
} from "../core/projectSettingsHistory.js";
import {
  deviceProjectsAddress, projectSettingsAddress, pullProjectSettings, watchSettingsRecord,
} from "../core/settingsRecords.js";
import { hashFromRoute } from "../core/router.js";
import { retainMarkup } from "../core/retainedMarkup.js";
import { openEnvironmentSettings } from "../sheets/environmentSettings.js";
import { projectNameHtml, renameProject } from "../sheets/projectGeneral.js";
import "../styles/projectSettingsPage.css";

const settingsLink = (route, section) => hashFromRoute({ ...route, section });
const defaultReturn = (route) => hashFromRoute({
  name: "project", projectId: route.projectId, deviceId: route.deviceId, tab: "tasks",
});

function sectionLinks(route, selected) {
  return Array.from(PROJECT_SETTINGS_SECTIONS, ([id, label]) => `
    <a href="${esc(settingsLink(route, id))}" data-settings-section="${id}" data-patch-key="${id}"${selected === id ? ' aria-current="page"' : ""}>${label}</a>`).join("");
}

function frameHtml(route, selected, { projectName, returnHash, content }) {
  const title = PROJECT_SETTINGS_SECTIONS.get(selected);
  return `<nav class="project-settings-breadcrumb" aria-label="Project breadcrumb">
      <a href="${esc(returnHash)}" data-settings-return>${esc(projectName)}</a>
      <span aria-hidden="true">/</span><span aria-current="page">Settings</span>
    </nav>
    <div class="project-settings-layout" data-settings-mode="${route.section ? "detail" : "index"}">
      <div class="project-settings-index">
        <h1 tabindex="-1">Project settings</h1>
        <nav aria-label="Settings sections">${sectionLinks(route, selected)}</nav>
      </div>
      <section class="project-settings-detail" data-settings-detail data-patch-key="${selected}" aria-labelledby="project-settings-heading">
        <a class="project-settings-index-link" href="${esc(settingsLink(route))}" data-settings-index>Settings sections</a>
        <h1 id="project-settings-heading" tabindex="-1">${title}</h1>
        <div data-settings-content>${content}</div>
      </section>
    </div>`;
}

// The page owns the layout and its scrollers, including any later section's
// nested lists. The overlay is a sibling and is never part of this snapshot.
function retainSettingsPage(host) {
  return retainMarkup(host, update => {
    const scroll = [host, ...host.querySelectorAll("*")]
      .filter(node => node.scrollTop || node.scrollLeft)
      .map(node => [node, node.scrollLeft, node.scrollTop]);
    update();
    for (const [node, left, top] of scroll) {
      if (node.scrollLeft !== left) node.scrollLeft = left;
      if (node.scrollTop !== top) node.scrollTop = top;
    }
  });
}

const rowId = row => row.project_id || row.id;
function projectOf(state) {
  const matches = row => rowId(row) === state.projectId;
  return state.project || state.projects?.find(matches) || state.boardProjects?.find(matches);
}

function environmentHtml(project, environments) {
  if (!project.environment_id) return "";
  const environment = environments?.find(row => (row.environment_id || row.id) === project.environment_id);
  const name = environment?.name || project.environment_name || project.environment_id;
  return `<div><dt>Environment</dt><dd><button class="btn mini" type="button" data-settings-environment>${esc(name)}</button></dd></div>`;
}

function missingProjectHtml({ projectRead, refreshError }) {
  if (!projectRead) return "";
  return `<p class="dim">${esc(refreshError || "No saved project settings yet.")}</p>`;
}

function generalHtml(project, state, rename) {
  if (!project) return missingProjectHtml(state);
  const label = (state.devices ?? App.devices)?.find(device => device.id === state.deviceId)?.name || state.deviceId;
  return `<section class="project-settings-general" data-patch-key="general" aria-label="Project details">
    ${projectNameHtml(project, state.support?.projectRename === true, rename.pending)}
    <p role="status" class="warn">${esc(rename.conflict(project) || "")}</p>
    <div class="adderr" id="psrenameerr" role="alert">${esc(rename.error)}</div>
    <dl>
      ${environmentHtml(project, state.environments)}
      <div><dt>Device</dt><dd>${esc(label)}</dd></div>
      <div><dt>Status</dt><dd>${projectIsArchived(project) ? "Archived" : "Active"}</dd></div>
    </dl>
  </section>`;
}

function manageName(host, context, state, paint, current) {
  let draftBase;
  const rename = {
    pending: false,
    error: "",
    save,
    conflict: project => draftBase !== undefined && draftBase !== project.name
      ? "The saved name changed while you were editing." : "",
  };
  host.addEventListener("input", event => {
    const field = event.target;
    if (field.id !== "psproject") return;
    draftBase = field.value === field.defaultValue ? undefined : draftBase ?? field.defaultValue;
    paint();
  });
  async function save() {
    const project = projectOf(state);
    if (rename.pending || !state.support?.projectRename || !project || projectIsArchived(project)) return;
    const field = host.querySelector("#psproject");
    const draft = field.value;
    rename.pending = true;
    rename.error = "";
    paint();
    try {
      await renameProject(project, draft.trim(), { deviceId: context.deviceId, callRpc: context.rpc, current });
      if (field.value === draft) {
        draftBase = undefined;
        field.value = draft.trim();
      }
    } catch (error) {
      rename.error = error.message;
    } finally {
      rename.pending = false;
      if (current()) paint();
    }
  }
  return rename;
}

function wireFrame(host, route, state, context, rename) {
  host.addEventListener("click", event => {
    const control = event.target.closest("a, button");
    if (!control) return;
    if (control.id === "psrename") void rename.save();
    if (control.matches("[data-settings-environment]")) {
      openEnvironmentFromGeneral(host, route, state, context);
    }
    followSettingsReturn(event, control, route);
  });
}

function openEnvironmentFromGeneral(host, route, state, context) {
  openEnvironmentSettings(projectOf(state).environment_id, {
    deviceId: context.deviceId,
    callRpc: context.rpc,
    onDismiss: () => {
      if (!host.isConnected || App.route !== route) return;
      const trigger = host.querySelector("[data-settings-environment]");
      if (trigger) trigger.focus({ preventScroll: true });
      else focusProjectSettingsHeading();
    },
  });
}

function followSettingsReturn(event, control, route) {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  if (control.matches("[data-settings-return]") && leaveProjectSettings()) event.preventDefault();
  if (!control.matches("[data-settings-index]")) return;
  event.preventDefault();
  if (returnToSettingsIndex()) return;
  void Promise.resolve(go({ ...route, section: undefined })).then(opened => {
    if (opened) focusProjectSettingsSection(route.section);
  });
}

function settingsRecords(state, paint) {
  const { deviceId, projectId } = state;
  const watch = (key, address) => watchSettingsRecord(address, value => {
    state[key] = value;
    paint();
  });
  return [
    watch("project", projectSettingsAddress(deviceId, projectId)),
    watch("projects", deviceProjectsAddress(deviceId)),
    watch("boardProjects", { deviceId, entityId: "", kind: "projects" }),
    watch("environments", environmentsAddress(deviceId)),
    watch("support", environmentSupportAddress(deviceId)),
    watch("devices", DEVICES_ADDRESS),
  ];
}

export function renderProjectSettings(root, route, context) {
  root.className = "surface";
  root.innerHTML = '<div class="project-settings-frame" data-settings-frame></div><div data-settings-overlay></div>';
  const host = root.querySelector("[data-settings-frame]");
  const overlay = root.querySelector("[data-settings-overlay]");
  const retain = retainSettingsPage(host);
  const section = projectSettingsSection(route.section);
  const { projectId, deviceId } = route;
  const origin = projectSettingsOrigin();
  const state = { deviceId, projectId, devices: App.devices, returnHash: origin === null ? defaultReturn(route) : origin || "#/inbox" };
  let active = true;
  const current = () => active && context.active();
  const paint = () => {
    if (!current()) return;
    const project = projectOf(state);
    const content = section === "general" ? generalHtml(project, state, rename)
      : '<p class="dim">This section is coming soon.</p>';
    const projectName = project?.name || (state.projectRead ? projectId : "Project");
    retain(frameHtml(route, section, { projectName, returnHash: state.returnHash, content }));
  };
  const rename = manageName(host, context, state, paint, current);
  wireFrame(host, route, state, context, rename);
  paint();
  const records = settingsRecords(state, paint);
  void Promise.all(records.map(record => record.whenPainted())).then(() => {
    if (!current()) return;
    state.projectRead = true;
    paint();
    return pullProjectSettings(projectId, { deviceId, callRpc: context.rpc, record: records[0] });
  }).catch(error => {
    state.refreshError = error.message;
    paint();
  });
  if (origin === null) void projectReturnRoute({ id: projectId, deviceId }).then(returned => {
    state.returnHash = hashFromRoute(returned);
    paint();
  });
  const rail = mountProjectRail($("#dir-rail"), {
    route, context, navigate: go, onSelect: tab => go({ ...route, tab, section: undefined }),
  });
  rail.paint(route.tab);
  App.viewDispose = () => {
    active = false;
    for (const record of records) record.dispose();
    rail.dispose();
    overlay.replaceChildren();
  };
}
