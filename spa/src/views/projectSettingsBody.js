// One page of a project's settings, without the frame around it. The same pages
// stand in the project itself (projectSettingsPage.js) and in its device's
// settings (deviceSettings/openProject.js).
//
// A page paints from the settings records and repaints whenever one is written.
// The sections that keep nodes of their own are mounted once, inside it.
import { App, go } from "../app.js";
import { DEVICES_ADDRESS } from "../core/localCache.js";
import { deviceKey } from "../core/deviceKey.js";
import { environmentsAddress } from "../core/environmentCache.js";
import { environmentSupportAddress } from "../core/environmentSupport.js";
import { mountIconPicker } from "../core/iconPicker.js";
import { forgetInboxFold } from "../core/inboxFolds.js";
import { spaceErrorNotice } from "../core/spaceNotices.js";
import { hideProject } from "../core/projectHide.js";
import { focusSettingsHeading } from "../core/projectSettingsHistory.js";
import { retainMarkup } from "../core/retainedMarkup.js";
import {
  deviceProjectsAddress, projectSettingsAddress, pullProjectSettings, watchSettingsRecord,
} from "../core/settingsRecords.js";
import { refreshFeed } from "../core/taskFeed.js";
import { esc } from "../core/text.js";
import { webhookSupportAddress } from "../core/webhookCache.js";
import { mountWebhookSettings } from "../core/webhookPanel.js";
import { openEnvironmentSettings } from "../sheets/environmentSettings.js";
import { mountProjectAgentDefaults, projectAgentDefaultsHtml } from "./projectAgentDefaults.js";
import { mountProjectLifecycle } from "./projectLifecycle.js";
import { manageProjectName, mountProjectSpace, projectGeneralHtml } from "./projectSettingsGeneral.js";
import { mountProjectSettingsInventory } from "./projectSettingsInventory.js";
import { mountProjectSettingsSources } from "./projectSettingsSources.js";
import { mountProjectWorkspaces } from "./projectWorkspaces.js";
import "../styles/projectSettingsPage.css";
import "../styles/projectSettingsSections.css";

/** Repaint `host` around what is focused and typed there, with every scroller
 *  in `scrollRoot` left where it was. */
function retainSettingsPage(host, scrollRoot) {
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

function missingProjectHtml({ projectRead, refreshError }) {
  if (!projectRead) return "";
  return `<p class="dim">${esc(refreshError || "No saved project settings yet.")}</p>`;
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
  if (section === "general") return projectGeneralHtml(project, state, rename);
  if (section === "agent-defaults") return projectAgentDefaultsHtml();
  return '<p class="dim">This section is coming soon.</p>';
}

/** The Inbox is where Hide leads: the project's own pages have nothing left to
 *  show. It leaves first, so none of them reads the records on their way out. */
async function hideAndLeave({ deviceId, projectId }) {
  if (!await go({ name: "inbox" })) return;
  const projectKey = deviceKey(deviceId, projectId);
  await Promise.all([forgetInboxFold(projectKey), hideProject({ deviceId, projectKey })]);
}

/** The mount of each section that keeps its own nodes and state. `page` is the
 *  settings page they stand in; each answers with a `repaint` and `dispose`. */
function sectionMounts(page) {
  const { host, overlay, scrollRoot, context, route, state, current, isShowing, onEdit } = page;
  const { projectId } = route;
  const target = name => host.querySelector(`[data-settings-${name}]`);
  let mounted = null;
  const dispose = () => {
    mounted?.dispose();
    mounted = null;
  };
  /** A section about a project stands only while there is one to describe. */
  const whileKnown = mount => project => {
    if (!project) return dispose();
    mounted ??= mount(project);
    mounted.repaint();
  };
  const general = project => {
    const picker = mountIconPicker(target("icon"), { deviceId: route.deviceId, project });
    const space = mountProjectSpace(target("space"), route, () => projectOf(state));
    return {
      repaint() { picker.repaint(projectOf(state)); space.repaint(); },
      dispose() { picker.dispose(); space.dispose(); },
    };
  };
  const defaults = project => mountProjectAgentDefaults(host, { context, project, environments: () => state.environments, current });
  const inventory = () => mountProjectSettingsInventory(target("inventory"), {
    context, projectId, overlay, onEdit, retain: retainSettingsPage(target("inventory"), scrollRoot),
    current: isShowing,
    project: () => projectOf(state),
    ownerId: () => {
      const row = state.boardProjects?.find(each => rowId(each) === projectId);
      return projectOf(state)?.entity_id || row?.entity_id;
    },
    environments: () => state.environments,
  });
  const webhooks = () => {
    mounted ??= mountWebhookSettings(target("webhooks"), {
      context, projectId, overlay, retain: retainSettingsPage(target("webhooks"), scrollRoot),
      unsupportedHtml: '<p class="dim">This device\'s bridge does not offer webhooks yet.</p>',
      current: isShowing,
    });
    mounted.repaint();
  };
  const workspaces = () => { mounted ??= mountProjectWorkspaces(target("workspaces"), { route, context }); };
  const sections = { general: whileKnown(general), "agent-defaults": whileKnown(defaults), secrets: whileKnown(inventory), webhooks, workspaces };
  return { paint: (section, project) => sections[section]?.(project), dispose };
}

/**
 * Stand `section` of the project `route` names in `host`; dialogs open in
 * `overlay`. Answers with `dispose` and `repaint`.
 *
 * `route` is the project's own settings route, whichever page this stands in.
 * `layout({ projectName, content, supports, devices })` is the markup
 * around the section, and `scrollRoot` the element that scrolls it. `isShown()`
 * says whether a late answer may still act on what the reader sees. `onDeleted`
 * leaves the page of a project this page has just deleted.
 */
export function mountProjectSettingsBody({
  host, overlay, route, section, context, layout, isShown, onDeleted, onEdit, scrollRoot = host,
}) {
  const { projectId, deviceId } = route;
  const retain = retainSettingsPage(host, scrollRoot);
  const state = { deviceId, projectId, devices: App.devices };
  let active = true;
  let records = [];
  let sources;
  const current = () => active && context.active();
  const isShowing = () => current() && isShown();
  const project = () => projectOf(state);
  const refresh = () => pullProjectSettings(projectId, { deviceId, callRpc: context.rpc, record: records[0] });

  const openEnvironment = (environmentId, trigger) => openEnvironmentSettings(environmentId, {
    deviceId, callRpc: context.rpc, onEdit,
    onDismiss: () => {
      if (!host.isConnected || !isShown()) return;
      if (trigger.isConnected) trigger.focus({ preventScroll: true });
      else focusSettingsHeading();
    },
  });
  const mounts = sectionMounts({ host, overlay, scrollRoot, context, route, state, current, isShowing, onEdit });
  const paint = () => {
    if (!current()) return;
    const held = project();
    retain(layout({
      projectName: held?.name || (state.projectRead ? projectId : "Project"),
      devices: state.devices ?? App.devices,
      supports: { webhooks: state.webhookSupport?.supported === true },
      content: sectionHtml(section, held, state, rename, lifecycle),
    }));
    mounts.paint(section, held);
    sources?.paint(state.project, missingProjectHtml(state));
  };
  const notifyError = spaceErrorNotice();
  const finishDeletion = async () => {
    if (!context.active()) return;
    await onDeleted();
    try { await refreshFeed(deviceId); }
    catch (error) { notifyError("Project deleted, but refreshing the project list failed", error.message); }
  };
  const rename = manageProjectName(host, { context, state, project, paint, current });
  const lifecycle = section === "lifecycle" ? mountProjectLifecycle(host, overlay, {
    context, paint, current: isShowing, project, support: () => state.support,
    onDeleted: finishDeletion,
    onHide: () => hideAndLeave(route),
  }) : null;
  host.addEventListener("click", event => {
    const control = event.target.closest("a, button");
    if (control?.id === "psrename") void rename.save();
    if (control?.matches("[data-settings-environment]")) openEnvironment(project().environment_id, control);
  });
  paint();
  records = settingsRecords(state, paint);
  if (section === "sources") {
    const sourceHost = host.querySelector("[data-settings-sources]");
    sources = mountProjectSettingsSources(sourceHost, overlay, {
      state, callRpc: context.rpc, current, retain: retainSettingsPage(sourceHost, sourceHost),
      read: () => records[0].read(), refresh,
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
  return {
    repaint: paint,
    dispose() {
      active = false;
      mounts.dispose();
      lifecycle?.dispose();
      sources?.dispose();
      for (const record of records) record.dispose();
      overlay.replaceChildren();
    },
  };
}
