// The projects one machine holds: what is registered there, the folders each
// is cut from, and adding another. A project has no remote of its own; each of
// its sources has one, shown and edited in the project's settings (#228).
//
// A project is a fact of the daemon that registered it — its path, its base
// branch, the bare id that daemon minted — so every read and write here is that
// machine's own. The panel is handed one caller and the account's name for the
// machine behind it, and asks nothing else about devices.

import { visibleProjects } from "../core/spaceView.js";
import { pullDeviceProjection } from "../core/scopedDeviceReads.js";
import { deviceScopedSyncOwns } from "../core/scopedSyncRuntime.js";
import { projectMarkHtml } from "../core/environmentIdentity.js";
import { esc } from "../core/text.js";
import { retainMarkup } from "../core/retainedMarkup.js";
import { isolationLabel } from "../core/isolation.js";
import { environmentSupportAddress, readEnvironmentSupport, environmentWizardSupported } from "../core/environmentSupport.js";
import { openCreateWorkspaceWizard } from "../core/createWorkspaceWizard.js";
import { openNewRepo } from "../sheets/newRepo.js";
import { projectIsArchived } from "../core/archivedProjectModel.js";
import { deviceProjectSettingsRoute } from "../core/deviceSettingsRoute.js";
import { projectSettingsLinkId } from "../core/projectSettingsRoute.js";
import { hashFromRoute } from "../core/router.js";
import { App } from "../app.js";
import { creationCall } from "../core/inboxDevices.js";
import { deviceProjectsAddress, projectSettingsAddress, watchSettingsRecord } from "../core/settingsRecords.js";
import { pushFence, pushedSince } from "../core/pushFence.js";
import { readCached, mergeCachedAtomically } from "../core/localCache.js";

export function deviceProjectsPanelHtml() {
  return `<div class="panel" data-device-projects>
      <div id="projlist"><span class="dim" style="font-size:13px">loading…</span></div>
      <div class="addproj">
        <button class="btn primary" id="newrepo">Add project…</button>
        <a class="btn" href="#/account/environments">All environments</a>
      </div>
    </div>`;
}

/** What a project does, as this machine will actually do it: a folder that is
 *  not a repository yet says so instead of naming a branch it has not got. */
const projectGitHtml = (project) =>
  project.is_git === false
    ? "Folder · Git not initialized"
    : `${esc(project.base_branch)} · ${esc(isolationLabel(project.isolation_effective))}`;

/** Nothing for a project known only by name, from the work cached on it. */
const projectFactsHtml = (project) => project.path
  ? `<span class="ppath">${esc(project.path)}</span>
    <span class="projfact">${projectGitHtml(project)}</span>
    <span class="projfact">${sourceCountText(project)}</span>`
  : "";

const archivedHtml = (project) => projectIsArchived(project) ? '<span class="projfact">Archived</span>' : "";

/** The whole row is the way into the project's settings. */
const projectRowHtml = (project, deviceId, workText) => `
  <a class="projrow" data-patch-key="${esc(project.project_id)}" id="${esc(projectSettingsLinkId(deviceId, project.project_id))}" href="${esc(hashFromRoute(deviceProjectSettingsRoute(deviceId, project.project_id)))}">
    <span class="pname">${projectMarkHtml({ deviceId, projectId: project.project_id }, "empty")}${esc(project.name)}</span>
    ${archivedHtml(project)}
    ${projectFactsHtml(project)}
    ${workText ? `<span class="projfact">${esc(workText)}</span>` : ""}</a>`;

const NOTE = {
  empty: '<p class="dim">No projects yet.</p>',
  unread: '<p class="dim">This device’s projects haven’t been read in this browser yet.</p>',
};
const errorHtml = (message) => `<div class="adderr">${esc(message)}</div>`;

const sourceCountText = (project) => {
  const count = (project.sources || []).length || 1;
  return count === 1 ? "1 source" : `${count} sources`;
};

// A pre-invalidation list response also loses authority over the detail
// records it seeds; copying the held old list must not consume a refresh stamp.
async function copyProjectSettings(deviceId, projects, fence) {
  const list = deviceProjectsAddress(deviceId);
  for (const project of projects) {
    const detail = projectSettingsAddress(deviceId, project.project_id);
    await mergeCachedAtomically(detail, () =>
      !deviceScopedSyncOwns(deviceId) && !pushedSince(list, fence) && !pushedSince(detail, fence) ? project : null);
  }
}

/**
 * Mount the panel on one machine's caller, and read what that machine holds.
 *
 * The list paints from the cache and watches it, so every write to the
 * machine's projects repaints it; `refresh` is the pull that asks the machine
 * and writes its answer there. The panel stays mounted across a reconnect.
 *
 * `work.of(projectId)` says what is running there. `work.projects()` names the projects that work is on, shown
 * while the machine's own list has never been read. `work.watch(repaint)` hears
 * when either changes.
 *
 * `onReachable(retry)` is given what to run whenever the machine may have come
 * back; it asks again only if the last read failed.
 */
export async function mountDeviceProjects(host, { callRpc, deviceId, onProjectCreated, onReachable, work }) {
  const panel = host.querySelector("[data-device-projects]");
  const list = panel.querySelector("#projlist");
  const retain = retainMarkup(list);
  let projects = null;
  let cacheRead = false;
  let readError = "";
  const rowsHtml = (known) => known.map((project) => projectRowHtml(project, deviceId, work?.of(project.project_id))).join("");
  /** What stands while the machine's own list has never been read. */
  const unreadHtml = () => rowsHtml(work?.projects() ?? []) || NOTE.unread + (readError ? errorHtml(readError) : "");
  const paint = () => {
    if (!panel.isConnected) return;
    if (Array.isArray(projects)) retain(rowsHtml(visibleProjects(projects, deviceId)) || NOTE.empty);
    else if (cacheRead) retain(unreadHtml());
  };
  const record = watchSettingsRecord(deviceProjectsAddress(deviceId), (held) => {
    projects = held;
    paint();
  }, { owner: panel });
  work?.watch(paint);
  void record.whenPainted().then(() => {
    cacheRead = true;
    paint();
  });

  const refresh = async () => {
    readError = "";
    try {
      const fence = pushFence();
      await pullDeviceProjection(deviceId, record, async () => {
        const { projects } = await callRpc("project.list");
        return projects;
      });
      const projects = (await readCached(deviceProjectsAddress(deviceId)))?.value || [];
      if (!deviceScopedSyncOwns(deviceId)) await copyProjectSettings(deviceId, projects, fence);
    } catch (error) {
      readError = error.message;
      paint();
    }
  };

  onReachable?.(() => { if (readError) void refresh(); });

  let createEnvironment = false;
  const add = panel.querySelector("#newrepo");
  const supportRecord = watchSettingsRecord(environmentSupportAddress(deviceId), support => {
    createEnvironment = environmentWizardSupported(support) && support.create === true;
    add.textContent = createEnvironment ? "New environment…" : "Add project…";
  }, {owner:panel});
  await supportRecord.whenPainted();
  add.onclick = async () => {
    if (createEnvironment) return openCreateWorkspaceWizard({deviceId,newEnvironment:true,fixedProject:false});
    const choices = await Promise.all(App.devices.map(async device => ({device,support:await readEnvironmentSupport(device.id)})));
    openNewRepo(
      async (project, target) => {
        await refresh();
        onProjectCreated?.(project, target);
      },
      {
        devices: choices.filter(row => !row.support.create).map(row => row.device),
        defaultDeviceId: deviceId,
        callRpcFor: (chosenId) => chosenId === deviceId ? callRpc : creationCall(chosenId),
      },
    );
  };

  await refresh();
}
