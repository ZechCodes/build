import { confirmProjectDeletion } from "../core/projectDeletion.js";
import { onNavigationCommitted } from "../core/navigationLifetime.js";
import { legacyWarning, projectDangerHtml } from "../core/projectDeletionPresentation.js";
import { watchSettingsRecord } from "../core/settingsRecords.js";
import { focusSettingsHeading } from "../core/projectSettingsHistory.js";
import { projectHideHtml } from "../core/projectHidePresentation.js";
import { projectArchiveHtml, writeProjectArchive } from "../sheets/projectGeneral.js";
import { mountProjectTaskStallSettings } from "./projectTaskStallSettings.js";

const ARCHIVE = "archive";
const DELETE = "deleteProject";

export function mountProjectLifecycle(host, overlay, { context, project, support, paint, current, onDeleted, onHide }) {
  const { deviceId, rpc: callRpc } = context;
  const errors = {};
  let workspaces = [];
  const list = watchSettingsRecord({ deviceId, entityId: "", kind: "workspaces" }, rows => {
    workspaces = rows || [];
    if (!support()?.deletePreview) paint();
  });
  let pending, confirmation;
  const stop = onNavigationCommitted(() => confirmation?.abort());
  const stalled = mountProjectTaskStallSettings(host, { context, project, current, paint });

  function html(row, capabilities) {
    return `<div class="project-settings-section">${row ? stalled.html(row) : ""}${projectHideHtml()}${row ? archiveHtml(row, capabilities) : ""}</div>`;
  }

  function archiveHtml(row, capabilities) {
    if (!capabilities) return "";
    if (!capabilities[ARCHIVE] && !capabilities[DELETE]) {
      return '<p class="dim">Archive and permanent deletion are unavailable on this device.</p>';
    }
    const archive = projectArchiveHtml(row, capabilities, { pending, message: errors[ARCHIVE] }, true);
    const warning = capabilities.deletePreview ? "" : legacyWarning(workspaces, row.project_id);
    const danger = projectDangerHtml(capabilities, { pending, message: errors[DELETE], routed: true, warning });
    return archive + danger;
  }

  async function deleteProject(row, capabilities) {
    confirmation = new AbortController();
    const { signal } = confirmation;
    host.inert = true;
    try {
      const deleted = await confirmProjectDeletion(row, {
        deviceId, callRpc, support: capabilities, host: overlay, signal, current: () => !signal.aborted && current(),
      });
      if (deleted) await onDeleted();
    } finally {
      host.inert = false;
    }
  }

  async function run(action, control) {
    const row = project();
    const capabilities = support();
    if (pending || !current() || !row || !capabilities?.[action]) return;
    pending = action;
    errors[action] = "";
    paint();
    try {
      if (action === ARCHIVE) await writeProjectArchive(row, { deviceId, callRpc, current });
      else await deleteProject(row, capabilities);
    } catch (error) {
      errors[action] = error.message;
    } finally {
      pending = undefined;
      confirmation = undefined;
      paint();
      if (current()) restoreActionFocus(host, control);
    }
  }

  host.addEventListener("click", event => {
    if (event.target.closest("#pshide")) return void onHide();
    const control = event.target.closest("#psarchive, #psdelete");
    if (control) void run(control.id === "psarchive" ? ARCHIVE : DELETE, control);
  });

  return { html, dispose: () => { stalled.dispose(); list.dispose(); stop(); confirmation?.abort(); } };
}

function restoreActionFocus(host, control) {
  const { activeElement, body } = host.ownerDocument;
  if (activeElement !== body) return;
  if (control.isConnected) control.focus({ preventScroll: true });
  else focusSettingsHeading();
}
