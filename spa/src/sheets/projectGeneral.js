import { bridgeCapabilities } from "../core/changeEvents.js";
import { syncProjectAgents } from "../core/projectAgentsCache.js";
import { App } from "../app.js";
import { esc } from "../core/text.js";
import { fieldTraits } from "../core/fieldTraits.js";
import { environmentAction, writeEnvironmentProject, projectIsArchived } from "../core/environmentWrites.js";

export function projectGeneralHtml(project, { deviceId, ...options }) {
  return `<section class="ps-section" aria-labelledby="ps-general-h" data-patch-key="general"><h4 id="ps-general-h">General</h4>
    ${projectNameHtml(project, options.projectRename)}
    <div data-settings-icon></div>
    ${projectEnvironmentHtml(project, options.environmentName, options.environmentRename)}
    ${deviceId ? `<p class="dim">Device: ${esc(deviceLabelOf(deviceId))}</p>` : ""}
    <div class="adderr" id="psrenameerr" role="alert"></div></section>`;
}

export function projectNameHtml(project, renameSupported, pending = false) {
  const editable = renameSupported && !projectIsArchived(project);
  return `<div class="field"><label for="psproject">Project name</label>
    <input id="psproject" style="width:100%" ${fieldTraits("identifier")} value="${esc(project.name || "")}"${editable ? "" : " readonly"}>
    ${projectNameAction(editable, renameSupported, pending)}</div>`;
}

function projectNameAction(editable, renameSupported, pending) {
  if (editable) return `<button class="btn" type="button" id="psrename"${pending ? " disabled" : ""}>Save name</button>`;
  return renameSupported ? "" : '<div class="dim ps-hint">Named after the project\'s first folder.</div>';
}

export function renameProject(project, name, { deviceId, callRpc, current = () => true }) {
  return environmentAction(deviceId, "projectRename", () => {
    if (!current()) throw new Error("Project settings changed. Try again.");
    return callRpc("project.rename", { project_id: project.project_id, name });
  }).then(async reply => {
    const written = await writeEnvironmentProject(deviceId, reply);
    // A bridge may supply either a chosen name or the automatic one. A
    // rename cannot tell them apart by comparing strings in the cache.
    const changed = reply.project || reply;
    const entityId = changed.entity_id || changed.run_id || project.entity_id || project.run_id;
    void syncProjectAgents({ deviceId, entityId, call: callRpc, background: true,
      capabilities: () => bridgeCapabilities(deviceId) }).catch(() => null);
    return written;
  });
}

export function projectArchiveHtml(project, support, action, routed = false) {
  if (!support.archive) return "";
  const archived = projectIsArchived(project);
  const heading = routed ? "h2" : "h4";
  const disabled = routed ? ' aria-disabled="true"' : " disabled";
  return `<section class="ps-section" data-patch-key="archive"><${heading}>${archived ? "Archived" : "Archive"}</${heading}>
    <p class="sub">${archived ? "Restore this project to make changes." : "Keep this project's history and hide it from active work."}</p>
    <button class="btn" id="psarchive"${action.pending ? disabled : ""}>${archived ? "Restore" : "Archive project"}</button>
    <div class="adderr" id="psarchiveerr" role="alert">${esc(action.message || "")}</div></section>`;
}

export function mountProjectGeneral(sheet, project, options) {
  const { deviceId, callRpc, openEnvironment } = options;
  const environment = sheet.querySelector("[data-project-environment]");
  if (environment) environment.onclick = openEnvironment;
  const edit = sheet.querySelector("[data-edit-environment]");
  if (edit) edit.onclick = openEnvironment;
  const rename = sheet.querySelector("#psrename");
  if (rename) rename.onclick = () => void write(rename, sheet.querySelector("#psrenameerr"), async () => {
    const name = sheet.querySelector("#psproject").value.trim();
    return renameProject(project, name, { deviceId, callRpc });
  });
  mountArchive(sheet, project, options);
  async function write(button, error, send) {
    button.disabled = true; error.textContent = "";
    try { await send(); }
    catch (failure) {
      error.textContent = failure.message;
    } finally {
      button.disabled = false;
    }
  }
}

const deviceLabelOf = id => App.devices?.find(device => device.id === id)?.name || id;
function projectEnvironmentHtml(project, name, editable) {
  if (!project.environment_id) return "";
  const label = name || project.environment_name || project.environment_id;
  return `<p>In environment ${editable ? `<button class="btn mini" data-project-environment>${esc(label)}</button>` : esc(label)}</p>`;
}

// The opening owns this latch and message, so cache repaints cannot arm a
// second request. Every settled refusal is retryable; only the bridge judges.
function mountArchive(sheet, project, { deviceId, callRpc, archiveAction, onArchiveSettled }) {
  const button = sheet.querySelector("#psarchive");
  if (!button) return;
  button.onclick = async () => {
    if (archiveAction.pending) return;
    archiveAction.pending = true; archiveAction.message = "";
    button.disabled = true; sheet.querySelector("#psarchiveerr").textContent = "";
    try {
      await writeProjectArchive(project, { deviceId, callRpc });
    } catch (failure) {
      archiveAction.message = failure.message;
    } finally {
      archiveAction.pending = false;
      button.disabled = false;
      onArchiveSettled();
    }
  };
}

export async function writeProjectArchive(project, { deviceId, callRpc, current = () => true }) {
  const reply = await environmentAction(deviceId, "archive", () => {
    if (!current()) throw new Error("Project settings changed. Try again.");
    const params = { project_id: project.project_id };
    return projectIsArchived(project) ? callRpc("project.restore", params) : callRpc("project.archive", params);
  });
  await writeEnvironmentProject(deviceId, reply);
}
