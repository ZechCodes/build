import { App, go, returnAfterProjectDeletion } from "../app.js";
import { $ } from "../dom.js";
import { esc } from "../core/text.js";
import { DEVICES_ADDRESS } from "../core/localCache.js";
import { environmentsAddress } from "../core/environmentCache.js";
import { environmentSupportAddress } from "../core/environmentSupport.js";
import { projectIsArchived } from "../core/archivedProjectModel.js";
import { placeOfTab } from "../core/projectPages/route.js";
import { mountProjectRail } from "../core/projectRail.js";
import { projectWithDeviceHtml } from "../core/deviceChip.js";
import { projectDeviceName } from "../core/projectDevice.js";
import { projectReturnRoute } from "../core/projectRailState.js";
import { PROJECT_SETTINGS_SECTIONS, projectSettingsSection } from "../core/projectSettingsRoute.js";
import {
  focusSettingsHeading, focusSettingsSection, leaveProjectSettings, projectSettingsOrigin, returnToSettingsIndex, sameProjectSettings,
} from "../core/projectSettingsHistory.js";
import {
  deviceProjectsAddress, projectSettingsAddress, pullProjectSettings, watchSettingsRecord,
} from "../core/settingsRecords.js";
import { deviceKey } from "../core/deviceKey.js";
import { forgetInboxFold } from "../core/inboxFolds.js";
import { hideProject } from "../core/projectHide.js";
import { refreshFeed } from "../core/taskFeed.js";
import { notifyError } from "../core/notify.js";
import { hashFromRoute } from "../core/router.js";
import { retainMarkup } from "../core/retainedMarkup.js";
import { openEnvironmentSettings } from "../sheets/environmentSettings.js";
import { projectNameHtml, renameProject } from "../sheets/projectGeneral.js";
import { mountProjectAgentDefaults, projectAgentDefaultsHtml } from "./projectAgentDefaults.js";
import { mountProjectLifecycle } from "./projectLifecycle.js";
import { mountProjectSettingsInventory } from "./projectSettingsInventory.js";
import { mountProjectSettingsSources } from "./projectSettingsSources.js";
import { mountProjectWorkspaces } from "./projectWorkspaces.js";
import { mountWebhookSettings } from "../core/webhookPanel.js";
import { webhookSupportAddress } from "../core/webhookCache.js";
import "../styles/projectSettingsPage.css";
import "../styles/projectSettingsSections.css";

const settingsLink = (route, section) => hashFromRoute({ ...route, section });
const defaultReturn = (route) => hashFromRoute({
  name: "project", projectId: route.projectId, deviceId: route.deviceId, tab: "tasks",
});

// A section for a feature the device's bridge has not advertised is not offered.
const offered = (id, selected, supports) => id === selected || id !== "webhooks" || supports.webhooks;

function sectionLinks(route, selected, supports) {
  return Array.from(PROJECT_SETTINGS_SECTIONS).filter(([id]) => offered(id, selected, supports)).map(([id, label]) => `
    <a href="${esc(settingsLink(route, id))}" data-settings-section="${id}" data-patch-key="${id}"${selected === id ? ' aria-current="page"' : ""}>${label}</a>`).join("");
}

function frameHtml(route, selected, { projectName, deviceName, returnHash, content, supports }) {
  const title = PROJECT_SETTINGS_SECTIONS.get(selected);
  return `<nav class="project-settings-breadcrumb" aria-label="Project breadcrumb">
      ${projectWithDeviceHtml(`<a href="${esc(returnHash)}" data-settings-return>${esc(projectName)}</a>`, deviceName)}
      <span aria-hidden="true">/</span><span aria-current="page">Settings</span>
    </nav>
    <div class="project-settings-layout" data-settings-mode="${route.section ? "detail" : "index"}">
      <div class="project-settings-index">
        <h1 tabindex="-1">Project settings</h1>
        <nav aria-label="Settings sections">${sectionLinks(route, selected, supports)}</nav>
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
function retainSettingsPage(host, scrollRoot = host) {
  return retainMarkup(host, update => {
    const scroll = [scrollRoot, ...scrollRoot.querySelectorAll("*")]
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
  const project = state.project || state.projects?.find(matches) || state.boardProjects?.find(matches);
  return project && (project.project_id ? project : { ...project, project_id: state.projectId });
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

function wireFrame(host, route, state, rename, openEnvironment) {
  host.addEventListener("click", event => {
    const control = event.target.closest("a, button");
    if (!control) return;
    if (control.id === "psrename") void rename.save();
    if (control.matches("[data-settings-environment]")) {
      openEnvironment(projectOf(state).environment_id, control);
    }
    followSettingsLink(event, control, route);
  });
}

function openSettingsEnvironment(host, route, context, environmentId, trigger, onEdit) {
  openEnvironmentSettings(environmentId, {
    deviceId: context.deviceId,
    callRpc: context.rpc,
    onEdit,
    onDismiss: () => {
      if (!host.isConnected || App.route !== route) return;
      if (trigger.isConnected) trigger.focus({ preventScroll: true });
      else focusSettingsHeading();
    },
  });
}

const isPlainClick = event => event.button === 0 && !(event.metaKey || event.ctrlKey || event.shiftKey || event.altKey);

function followSettingsLink(event, control, route) {
  if (!isPlainClick(event)) return;
  const section = control.dataset.settingsSection;
  if (section) {
    event.preventDefault();
    const { agentView } = App.route;
    void go({ ...App.route, section, agentView: agentView === "secrets" ? undefined : agentView });
    return;
  }
  if (control.matches("[data-settings-return]") && leaveProjectSettings()) event.preventDefault();
  if (!control.matches("[data-settings-index]")) return;
  event.preventDefault();
  if (returnToSettingsIndex()) return;
  void Promise.resolve(go({ ...route, section: undefined })).then(opened => {
    if (opened) focusSettingsSection(route.section);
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
    watch("webhookSupport", webhookSupportAddress(deviceId)),
    watch("devices", DEVICES_ADDRESS),
  ];
}

/** The sections that are only a place for their own mount to fill. */
const SECTION_HOSTS = Object.freeze({
  sources: '<div class="project-settings-sources" data-settings-sources></div>',
  webhooks: '<div data-settings-webhooks></div>',
  workspaces: '<div data-settings-workspaces></div>',
});

function sectionHtml(section, project, state, rename, lifecycle) {
  if (section === "secrets") {
    return `<div data-settings-inventory></div>${project ? "" : missingProjectHtml(state)}`;
  }
  if (SECTION_HOSTS[section]) return SECTION_HOSTS[section];
  if (section === "lifecycle") return `${project ? "" : missingProjectHtml(state)}${lifecycle.html(project, state.support)}`;
  if (!project) return missingProjectHtml(state);
  if (section === "general") return generalHtml(project, state, rename);
  if (section === "agent-defaults") return projectAgentDefaultsHtml();
  return '<p class="dim">This section is coming soon.</p>';
}

async function finishProjectDeletion(route, context) {
  if (!context.active()) return;
  await returnAfterProjectDeletion(route);
  try { await refreshFeed(context.deviceId); }
  catch (error) { notifyError("Project deleted, but refreshing the project list failed", error.message); }
}

/** The Inbox is where Hide leads: the project's own pages have nothing left to
 *  show. It leaves first, so none of them reads the records on their way out. */
async function hideAndLeave({ deviceId, projectId }) {
  if (!await go({ name: "inbox" })) return;
  const projectKey = deviceKey(deviceId, projectId);
  await Promise.all([forgetInboxFold(projectKey), hideProject({ deviceId, projectKey })]);
}

export function renderProjectSettings(root, route, context, { onEdit } = {}) {
  root.className = "surface";
  root.innerHTML = '<div class="project-settings-frame" data-settings-frame></div><div data-settings-overlay></div>';
  const host = root.querySelector("[data-settings-frame]");
  const overlay = root.querySelector("[data-settings-overlay]");
  const retain = retainSettingsPage(host);
  const section = projectSettingsSection(route.section);
  const { projectId, deviceId } = route;
  const openEnvironment = (environmentId, trigger) => openSettingsEnvironment(host, route, context, environmentId, trigger, onEdit);
  const origin = projectSettingsOrigin();
  const state = { deviceId, projectId, devices: App.devices, returnHash: origin === null ? defaultReturn(route) : origin || "#/inbox" };
  let active = true;
  let defaults, inventory, webhooks, workspaces;
  const current = () => active && context.active();
  let sources;
  const projectRecord = () => records[0];
  const refresh = () => pullProjectSettings(projectId, { deviceId, callRpc: context.rpc, record: projectRecord() });
  const paint = () => {
    if (!current()) return;
    const project = projectOf(state);
    const content = sectionHtml(section, project, state, rename, lifecycle);
    const projectName = project?.name || (state.projectRead ? projectId : "Project");
    const supports = { webhooks: state.webhookSupport?.supported === true };
    retain(frameHtml(route, section, { projectName, deviceName: projectDeviceName(state, state.devices ?? App.devices), returnHash: state.returnHash, content, supports }));
    sectionMounts[section]?.(project);
    sources?.paint(state.project, missingProjectHtml(state));
  };
  function mountDefaults(project) {
    if (!project) {
      defaults?.dispose();
      defaults = null;
      return;
    }
    defaults ??= mountProjectAgentDefaults(host, { context, project, environments: () => state.environments, current });
    defaults.repaint();
  }
  function mountInventory(project) {
    if (!project) {
      inventory?.dispose();
      inventory = null;
      return;
    }
    const target = host.querySelector("[data-settings-inventory]");
    inventory ??= mountProjectSettingsInventory(target, {
      context, projectId, overlay, onEdit, retain: retainSettingsPage(target, host),
      current: () => current() && sameProjectSettings(App.route, route) && App.route.section === route.section,
      project: () => projectOf(state),
      ownerId: () => {
        const row = state.boardProjects?.find(row => rowId(row) === projectId);
        return projectOf(state)?.entity_id || row?.entity_id;
      },
      environments: () => state.environments,
    });
    inventory.repaint();
  }
  function mountWebhooks() {
    const target = host.querySelector("[data-settings-webhooks]");
    webhooks ??= mountWebhookSettings(target, {
      context, projectId, overlay, retain: retainSettingsPage(target, host),
      unsupportedHtml: '<p class="dim">This device\'s bridge does not offer webhooks yet.</p>',
      current: () => current() && sameProjectSettings(App.route, route) && App.route.section === route.section,
    });
    webhooks.repaint();
  }
  function mountWorkspaces() {
    workspaces ??= mountProjectWorkspaces(host.querySelector("[data-settings-workspaces]"), { route, context });
  }
  // The sections that keep their own nodes and state inside the frame.
  const sectionMounts = {
    "agent-defaults": mountDefaults, secrets: mountInventory, webhooks: mountWebhooks, workspaces: mountWorkspaces,
  };
  const rename = manageName(host, context, state, paint, current);
  const lifecycle = section === "lifecycle" ? mountProjectLifecycle(host, overlay, {
    context, paint, current: () => current() && sameProjectSettings(App.route, route) && App.route.section === route.section,
    project: () => projectOf(state), support: () => state.support,
    onDeleted: () => finishProjectDeletion(route, context),
    onHide: () => hideAndLeave(route),
  }) : null;
  wireFrame(host, route, state, rename, openEnvironment);
  paint();
  const records = settingsRecords(state, paint);
  if (section === "sources") {
    const sourceHost = host.querySelector("[data-settings-sources]");
    sources = mountProjectSettingsSources(sourceHost, overlay, {
      state, callRpc: context.rpc, current, retain: retainSettingsPage(sourceHost),
      read: () => projectRecord().read(), refresh,
      openEnvironment,
    });
  }
  void Promise.all(records.map(record => record.whenPainted())).then(() => {
    if (!current()) return;
    state.projectRead = true;
    paint();
    return refresh();
  }).catch(error => {
    state.refreshError = error.message;
    paint();
  });
  if (origin === null) void projectReturnRoute({ id: projectId, deviceId }).then(returned => {
    state.returnHash = hashFromRoute(returned);
    paint();
  });
  const rail = mountProjectRail($("#dir-rail"), {
    route, context, navigate: go, onSelect: tab => go({ ...route, ...placeOfTab(tab), section: undefined }),
  });
  rail.paint(route.tab);
  App.viewDispose = () => {
    active = false;
    defaults?.dispose();
    lifecycle?.dispose();
    sources?.dispose();
    inventory?.dispose();
    webhooks?.dispose();
    workspaces?.dispose();
    for (const record of records) record.dispose();
    rail.dispose();
    overlay.replaceChildren();
  };
}
