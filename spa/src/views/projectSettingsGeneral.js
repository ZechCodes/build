// The General page of a project's settings: its name, and the facts about it.
import { App } from "../app.js";
import { projectIsArchived } from "../core/archivedProjectModel.js";
import { esc } from "../core/text.js";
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
