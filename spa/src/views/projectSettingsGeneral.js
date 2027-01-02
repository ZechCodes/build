// The General page of a project's settings: its name, and the facts about it.
import { App } from "../app.js";
import { projectIsArchived } from "../core/archivedProjectModel.js";
import { isOnDeviceDialog } from "../core/deviceDialogHistory.js";
import { retainMarkup } from "../core/retainedMarkup.js";
import { projectSpaceId, readSpaces, setProjectSpace, subscribeSpaces, supportsSpaces } from "../core/spaces.js";
import { followProjectMove, projectSpace, spaceChoices, subscribeSpaceView } from "../core/spaceView.js";
import { esc, messageOf } from "../core/text.js";
import { projectNameHtml, renameProject } from "../sheets/projectGeneral.js";

function environmentHtml(project, environments) {
  if (!project.environment_id) return "";
  const environment = environments?.find(row => (row.environment_id || row.id) === project.environment_id);
  const name = environment?.name || project.environment_name || project.environment_id;
  return `<div><dt>Environment</dt><dd><button class="btn mini" type="button" data-settings-environment>${esc(name)}</button></dd></div>`;
}

export function projectGeneralHtml(project, state, rename) {
  const label = (state.devices ?? App.devices)?.find(device => device.id === state.deviceId)?.name || state.deviceId;
  return `<section class="project-settings-general" data-patch-key="general" aria-label="Project details">
    ${projectNameHtml(project, state.support?.projectRename === true, rename.pending)}
    <p role="status" class="warn">${esc(rename.conflict(project) || "")}</p>
    <div class="adderr" id="psrenameerr" role="alert">${esc(rename.error)}</div>
    <div data-settings-icon></div>
    <div data-settings-space></div>
    <dl>
      ${environmentHtml(project, state.environments)}
      <div><dt>Device</dt><dd>${esc(label)}</dd></div>
      <div><dt>Status</dt><dd>${projectIsArchived(project) ? "Archived" : "Active"}</dd></div>
    </dl>
  </section>`;
}

/** The name field in `host`: what is typed there, and saving it. `project()`
 *  answers the project as the cache has it now. */
export function manageProjectName(host, { context, state, project, paint, current }) {
  let draftBase;
  const rename = {
    pending: false,
    error: "",
    save,
    conflict: held => draftBase !== undefined && draftBase !== held.name
      ? "The saved name changed while you were editing." : "",
  };
  host.addEventListener("input", event => {
    const field = event.target;
    if (field.id !== "psproject") return;
    draftBase = field.value === field.defaultValue ? undefined : draftBase ?? field.defaultValue;
    paint();
  });
  async function save() {
    const held = project();
    if (rename.pending || !state.support?.projectRename || !held || projectIsArchived(held)) return;
    const field = host.querySelector("#psproject");
    const draft = field.value;
    rename.pending = true;
    rename.error = "";
    paint();
    try {
      await renameProject(held, draft.trim(), { deviceId: context.deviceId, callRpc: context.rpc, current });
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

function assignmentHtml(id, disabled, error) {
  const choices = spaceChoices().map(space =>
    `<option value="${esc(space.id)}"${space.locked ? " disabled" : ""}${space.id === id ? " selected" : ""}>${esc(space.name)}</option>`);
  return `<div class="field">
    <label for="project-space">Space</label>
    <select id="project-space"${disabled ? " disabled" : ""}>${choices.join("")}</select>
    <div class="adderr" role="alert">${esc(error)}</div>
  </div>`;
}

/** Shared by the project's own General page and its page inside Device settings.
 * A refused move restores the cached selection without touching a name draft. */
export function mountProjectSpace(host, { deviceId, projectId }, project) {
  const retain = retainMarkup(host);
  let cancelMove;
  let pending = false;
  let error = "";
  const repaint = () => {
    if (!supportsSpaces(deviceId)) return retain("");
    const id = projectSpace(deviceId, projectId) ?? projectSpaceId(project());
    const locked = readSpaces().locked || projectIsArchived(project());
    retain(assignmentHtml(id, pending || locked, error));
    if (!pending) host.querySelector("select").value = id;
  };
  const unwatch = subscribeSpaces(repaint);
  const unwatchView = subscribeSpaceView(repaint);
  host.onchange = async event => {
    const select = event.target;
    if (pending || select.disabled || !select.matches("#project-space")) return;
    const target = select.value;
    pending = true;
    error = "";
    repaint();
    const route = App.route;
    // Choosing another chat rewrites the address but keeps this route.
    cancelMove = followProjectMove(deviceId, projectId, target,
      () => host.isConnected && App.route === route && !isOnDeviceDialog());
    try {
      await setProjectSpace(deviceId, projectId, target);
    } catch (reason) {
      cancelMove();
      error = messageOf(reason);
    } finally {
      pending = false;
      if (host.isConnected) repaint();
    }
  };
  return {
    repaint,
    dispose() { cancelMove?.(); unwatch(); unwatchView(); host.onchange = null; },
  };
}
