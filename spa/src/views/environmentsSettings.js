// M1 settings observes environments and their project boards on every device.
// Cache records own paint; pulls merely refresh those records.
import { visibleProjects } from "../core/spaceView.js";
import { visibleEnvironments } from "../core/spaceEnvironments.js";
import { openCreateWorkspaceWizard } from "../core/createWorkspaceWizard.js";
import { openCreatedProject } from "../core/inboxView.js";
import { openNewRepo } from "../sheets/newRepo.js";
import { App } from "../app.js";
import { onDevicesChanged, readCachedDevices } from "../devices.js";
import { deviceCall } from "../core/inboxDevices.js";
import { bridgeCapabilities } from "../core/changeEvents.js";
import { environmentSupportAddress, environmentWizardSupported } from "../core/environmentSupport.js";
import { admitEnvironmentListWrite, environmentsAddress, writeCachedEnvironments } from "../core/environmentCache.js";
import { watchSettingsRecord } from "../core/settingsRecords.js";
import { watchEnvironmentSettingsProjects } from "../core/environmentSettingsProjects.js";
import { projectWithDeviceHtml } from "../core/deviceChip.js";
import { rowIdentityBadgeHtml } from "../core/environmentIdentity.js";
import { projectDeviceName } from "../core/projectDevice.js";
import { taskCountText } from "../core/taskCountText.js";
import { esc } from "../core/text.js";
import { retainMarkup } from "../core/retainedMarkup.js";
import { projectSettingsLinkId, projectSettingsRoute } from "../core/projectSettingsRoute.js";
import { hashFromRoute } from "../core/router.js";

import { openEnvironmentSettings } from "../sheets/environmentSettings.js";
import { projectIsArchived, restoreEnvironmentProject } from "../core/environmentWrites.js";

const projectsAddress = deviceId => ({ deviceId, entityId: "", kind: "projects" });
const knownCount = value => Number.isSafeInteger(value) && value >= 0;

function projectCountText(project) {
  const counts = [];
  if (knownCount(project.workspaces)) counts.push(`${project.workspaces} workspaces`);
  if (knownCount(project.open_tasks) && project.open_tasks > 0) counts.push(taskCountText(project.open_tasks, project.total_tasks));
  else if (knownCount(project.total_tasks)) counts.push(taskCountText(0, project.total_tasks));
  return counts.join(" · ");
}

function environmentWorkspaceText(projects) {
  const counts = projects.map(project => project.workspaces).filter(knownCount);
  return counts.length ? `${counts.reduce((total, count) => total + count, 0)} workspaces` : "";
}

/** A project's or environment's name on this device, with the device's chip. */
const namedHtml = (nameHtml, device) =>
  projectWithDeviceHtml(nameHtml, projectDeviceName({ deviceId: device.id }, App.devices));
const offlineHtml = device => (device.status === "offline" ? ' <span class="dim inbox-away">Offline</span>' : "");

function projectSettingsLink(projectId, deviceId) {
  const hash = hashFromRoute(projectSettingsRoute(deviceId, projectId));
  return `<a class="btn mini projsettings" data-environment-project="${esc(projectId)}" id="${esc(projectSettingsLinkId(deviceId, projectId))}" href="${esc(hash)}">Settings…</a>`;
}

function projectHtml(project, device, countsKnown) {
  const folders = countsKnown && Array.isArray(project.added_sources) ? `+${project.added_sources.length} folders` : "";
  return `<div class="projrow" data-patch-key="${esc(project.project_id)}"><span class="pname">${rowIdentityBadgeHtml({ ...project, deviceId: device.id }, "project")} ${namedHtml(esc(project.name), device)}${offlineHtml(device)}</span>
    <span class="dim">${folders}</span>
    <span class="dim">${countsKnown ? esc(projectCountText(project)) : ""}</span>
    ${projectSettingsLink(project.project_id, device.id)}</div>`;
}

/** Count fields are authoritative only in the settings-owned project.list.
 * Journal replicas may retain legacy enrichment, so fallback rows are identity. */
function projectListing(settingsProjects, journalProjects) {
  if (Array.isArray(settingsProjects)) return { rows: settingsProjects, countsKnown: true };
  return { rows: Array.isArray(journalProjects) ? journalProjects : null, countsKnown: false };
}

function listStatusHtml(error) {
  return `<p class="${error ? "adderr" : "dim"}">${esc(error || "loading…")}</p>`;
}

function environmentTotalsText(environment, members, countsKnown) {
  const parts = [];
  if (Array.isArray(environment.sources)) parts.push(`${environment.sources.length} sources`);
  if (countsKnown) parts.push(`${members.length} projects`);
  const workspaceText = countsKnown ? environmentWorkspaceText(members) : "";
  if (workspaceText) parts.push(workspaceText);
  return parts.join(" · ");
}

function environmentProjectsHtml(members, listing, device, error) {
  if (!members?.length && !listing.countsKnown) return listStatusHtml(error);
  return members.map(project => projectHtml(project, device, listing.countsKnown)).join("")
    || '<p class="dim">no projects yet</p>';
}

function environmentHtml(environment, listing, device, error, support) {
  const members = listing.rows?.filter(project => project.environment_id === environment.environment_id);
  return `<article class="panel" data-environment="${esc(environment.environment_id)}" data-patch-key="${esc(environment.environment_id)}">
    <h3>${rowIdentityBadgeHtml({ ...environment, deviceId: device.id }, "environment")} ${namedHtml(esc(environment.name), device)}${offlineHtml(device)}</h3>
    ${support?.environmentRename ? `<button class="btn mini" data-environment-settings="${esc(environment.environment_id)}">Settings…</button>` : ""}
    <p class="ppath">${esc(environment.home_path)}</p>
    <p class="dim">${environmentTotalsText(environment, members, listing.countsKnown)}</p>
    ${environmentProjectsHtml(members?.filter(project => !projectIsArchived(project)), listing, device, error)}${archivedProjectsHtml(members, device, support)}${environmentShortcuts(environment,members,listing,support)}</article>`;
}


function archivedProjectsHtml(members = [], device, support) {
  const archived = members?.filter(projectIsArchived) || [];
  if (!archived.length || !support?.archive) return "";
  return `<details data-archived-projects><summary>Archived (${archived.length})</summary>${archived.map(project =>
    `<div class="projrow" data-patch-key="${esc(project.project_id)}">${namedHtml(`<a href="#/device/${encodeURIComponent(device.id)}/project/${encodeURIComponent(project.project_id)}">${esc(project.name)}</a>`, device)}
    <span class="dim">Archived</span>${projectSettingsLink(project.project_id, device.id)}<button class="btn mini" data-restore-project="${esc(project.project_id)}">Restore</button><span class="adderr" role="alert"></span></div>`).join("")}</details>`;
}

const newProjectShortcut = action => action==='project' || action==='advanced';
function creationButton(action, label, environmentId = '', support) {
  const note=newProjectShortcut(action) && support?.projectOnly ? '' : '<br><span class="sub">Creates a workspace</span>';
  return `<button class="btn" type="button" data-environment-create="${action}" data-environment-id="${esc(environmentId)}">${esc(label)}${note}</button>`;
}
function environmentShortcuts(environment,members,listing,support) {
  if (!support?.create || !support.createProject) return '';
  const id=environment.environment_id, name=environment.name;
  const resume=listing.countsKnown && !members.length ? creationButton('resume','Resume…',id) : '';
  const advanced=support.addedSources ? creationButton('advanced',`New project with extra folders in ${name}…`,id,support) : '';
  return `<div class="row create-row">${creationButton('project',`New project in ${name}…`,id,support)}${advanced}${resume}</div>`;
}
function deviceCreationHtml(support) {
  return environmentWizardSupported(support) && support.create ? creationButton('new','New environment…') : '<button class="btn" type="button" data-legacy-add-project>Add project…</button>';
}
function legacyProjectsHtml(listing, device, error) {
  return `<div class="panel"><h3>Projects (this device needs an update to use environments)</h3>
    ${environmentProjectsHtml(listing.rows, listing, device, error)}</div>`;
}

function listErrors(projectList, environmentError) {
  if (projectList?.pending) return { project: null, empty: null };
  return { project: projectList?.error, empty: projectList?.error || environmentError };
}

function deviceListHtml({ support, environments, projects: settingsProjects, journalProjects, error, projectList }, device) {
  const raw = projectListing(settingsProjects, journalProjects);
  const listing = raw.rows ? { ...raw, rows: visibleProjects(raw.rows, device.id) } : raw;
  const errors = listErrors(projectList, error);
  const rows = support?.list ? environments : listing.rows;
  if (!Array.isArray(rows)) return listStatusHtml(errors.empty);
  if (!support?.list) return legacyProjectsHtml(listing, device, errors.project);
  return visibleEnvironments(environments, raw.rows, device.id)
    .map(environment => environmentHtml(environment, listing, device, errors.project, support)).join("")
    || '<p class="dim">No environments on this device yet</p>';
}

async function mountDeviceEnvironments(host, device, active) {
  const callRpc = deviceCall(device.id);
  const state = {};
  const retain = retainMarkup(host);
  const paint = () => {
    if (!active()) return;
    retain(`<h2>${esc(device.name)}</h2>${deviceListHtml(state, device)}${deviceCreationHtml(state.support)}`);
    wireCreation();
    host.querySelectorAll("[data-environment-settings]").forEach(button => {
      button.onclick = () => openEnvironmentSettings(button.dataset.environmentSettings, { callRpc, deviceId: device.id });
    });
    host.querySelectorAll("[data-restore-project]").forEach(button => {
      button.onclick = async () => {
        button.disabled = true;
        try { await restoreEnvironmentProject(device.id, button.dataset.restoreProject, callRpc); }
        catch (error) { button.nextElementSibling.textContent = error.message; button.disabled = false; }
      };
    });
  };
  function wireCreation() {
    host.querySelectorAll('[data-environment-create]').forEach(button => { button.onclick=()=> {
      const action=button.dataset.environmentCreate;
      openCreateWorkspaceWizard({deviceId:device.id,fixedProject:false,
        ...(newProjectShortcut(action) ? {projectOnly:true,navigate:openCreatedProject} : {}),
        ...(action==='new' ? {newEnvironment:true}:{environmentId:button.dataset.environmentId}),advancedExpanded:action==='advanced'});
    }; });
    const legacy=host.querySelector('[data-legacy-add-project]');
    if(legacy)legacy.onclick=()=>openNewRepo(()=>{void refresh();},{callRpc,deviceId:device.id,deviceName:device.name});
  }
  const entries = [["support", environmentSupportAddress(device.id)], ["environments", environmentsAddress(device.id)], ["journalProjects", projectsAddress(device.id)]];
  const records = Object.fromEntries(entries.map(([kind, address]) => [kind, watchSettingsRecord(address, value => {
    const wasSupported = state.support?.list;
    state[kind] = value;
    paint();
    if (kind === "support" && value?.list && wasSupported === false) void refresh();
  })]));
  const reportError = error => { state.error = error.message; paint(); };
  records.projects = watchEnvironmentSettingsProjects({ deviceId: device.id, callRpc, active,
    onState: projectList => { state.projectList = projectList; paint(); },
    paint: value => { state.projects = value; paint(); } });
  const supported = () => active() && bridgeCapabilities(device.id).environments?.list === true;
  async function refreshEnvironments() {
    if (!supported()) return;
    const admission = await admitEnvironmentListWrite(device.id, supported);
    if (!admission || !supported()) return;
    const answer = await callRpc("environment.list");
    if (Array.isArray(answer?.environments)) await writeCachedEnvironments(device.id, answer.environments, admission, supported);
  }
  async function refresh() {
    await Promise.allSettled([
      records.projects.refresh(),
      refreshEnvironments().catch(reportError),
    ]);
    await Promise.all(Object.values(records).map(record => record.read()));
    paint();
  }
  await Promise.all(Object.values(records).map(record => record.whenPainted()));
  void refresh();
  return Object.assign(() => Object.values(records).forEach(record => record.dispose()), {
    update: next => { device = next; paint(); },
  });
}

export async function renderEnvironmentsSettings({ root = document.querySelector("#root"), embedded = false, registerDispose = dispose => { App.viewDispose = dispose; } } = {}) {
  let active = true;
  const mounts = new Map();
  root.innerHTML = `${embedded ? "" : '<div class="board-head"><h1>Environments</h1></div>'}<div data-environments-list></div>`;
  const list = root.querySelector("[data-environments-list]");
  const pruneDevices = () => {
    for (const [id, mount] of mounts) {
      if (App.devices.some(device => device.id === id)) continue;
      mounts.delete(id); mount.dispose?.(); mount.host.remove();
    }
    if (!mounts.size) list.replaceChildren();
  };
  const mountDevice = async device => {
    const held = mounts.get(device.id);
    if (held) { held.device = device; held.dispose?.update(device); return; }
    const host = document.createElement("section");
    host.dataset.environmentsDevice = device.id;
    list.append(host);
    const mount = { host, device };
    mounts.set(device.id, mount);
    const dispose = await mountDeviceEnvironments(host, device, () => active && mounts.get(device.id) === mount);
    if (active && mounts.get(device.id) === mount) { mount.dispose = dispose; dispose.update(mount.device); }
    else dispose();
  };
  const update = async () => {
    if (!active) return;
    pruneDevices();
    await Promise.all(App.devices.map(mountDevice));
    if (active && !App.devices.length) list.textContent = "No paired devices";
  };
  const unsubscribe = onDevicesChanged(() => { void update(); });
  registerDispose(() => { active = false; unsubscribe(); for (const mount of mounts.values()) mount.dispose?.(); });
  await readCachedDevices();
  await update();
}
