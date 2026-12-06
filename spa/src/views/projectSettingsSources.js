import { projectIsArchived } from "../core/archivedProjectModel.js";
import { refreshGithubRepos } from "../core/githubRepos.js";
import { readCached, subscribeCache } from "../core/localCache.js";
import { watchUiState } from "../core/localUiState.js";
import { guardProjectSourceRpc } from "../core/sourceOwnership.js";
import { projectSettingsAddress, watchSettingsRecord } from "../core/settingsRecords.js";
import { sourceEditSupportAddress } from "../core/sourceEditSupport.js";
import {
  adoptListedSourceSyncs, folderBrowserHtml, mountFolderBrowser, mountSourceControls, projectSourceDraftAddress,
} from "../sheets/projectSourceControls.js";
import { readSourceEdits, restoreSourceEdits, showSourceWriteError, sourceEditing, sourcesSectionHtml } from "../sheets/projectSources.js";
import { disposeRepoPickers } from "../sheets/repoPicker.js";

function browseForFolder(overlay, host, project, options) {
  if (overlay.firstElementChild) return;
  const trigger = host.querySelector("#psaddfolder");
  const dialog = overlay.ownerDocument.createElement("dialog");
  dialog.className = "project-source-browser";
  dialog.setAttribute("aria-labelledby", "psbrowse-heading");
  dialog.innerHTML = '<h2 id="psbrowse-heading">Add folder</h2>' + folderBrowserHtml(project);
  const close = () => dialog.close();
  dialog.addEventListener("close", () => {
    dialog.remove();
    if (options.current() && trigger.isConnected) trigger.focus({ preventScroll: true });
  }, { once: true });
  overlay.append(dialog);
  dialog.showModal();
  void mountFolderBrowser(dialog, project, {
    ...options, current: () => options.current() && dialog.open, onReturn: close,
  });
}

function currentSourceForm(host) {
  const url = host.querySelector("#psremoteurl");
  return url ? { url: url.value, name: host.querySelector("#pssourcelabel").value } : null;
}

function restoreSourceForm(host, source, openRemote) {
  if (!source || currentSourceForm(host)) return;
  openRemote(false);
  host.querySelector("#psremoteurl").value = source.url;
  host.querySelector("#pssourcelabel").value = source.name;
}

function environmentName(project, environments) {
  return environments?.find(row => (row.environment_id || row.id) === project.environment_id)?.name;
}

function watchSourceDraftConflicts(host) {
  const draftBases = new WeakMap();
  const hasConflict = input => {
    if (input.value === input.defaultValue) {
      draftBases.delete(input);
      return false;
    }
    if (!draftBases.has(input)) draftBases.set(input, input.defaultValue);
    return draftBases.get(input) !== input.defaultValue;
  };
  const paintCard = card => {
    const fields = [...card.querySelectorAll("input[data-field]:not([readonly])")];
    const conflicts = fields.filter(hasConflict);
    const notice = card.querySelector("[data-source-conflict]");
    const text = conflicts.length ? "Saved folder details changed while you were editing." : "";
    if (notice.textContent !== text) notice.textContent = text;
    notice.hidden = !text;
  };
  host.addEventListener("input", event => {
    if (event.target.matches("input[data-field]")) paintCard(event.target.closest(".ps-source"));
  });
  return () => host.querySelectorAll(".ps-source").forEach(paintCard);
}

// The page already owns the project and environment readers. This section adds
// only the Sources support, legacy board sync and nonsecret draft readers.
export function mountProjectSettingsSources(host, overlay, { state, callRpc, current, retain, read, refresh, openEnvironment }) {
  const { deviceId, projectId } = state;
  const pending = new Set();
  const syncing = new Map();
  const syncInFlight = new Set();
  const notices = Object.create(null);
  const paintConflicts = watchSourceDraftConflicts(host);
  let project, sourceSupport, openRemote;
  let savedDraft, edited = false;
  const writesLocked = () => projectIsArchived(project);
  const send = (method, ...args) => {
    if (method.startsWith("project.") && (!current() || writesLocked())) throw new Error("This project's folders are read-only.");
    return callRpc(method, ...args);
  };
  send.preflight = callRpc.preflight;
  const sourceRpc = guardProjectSourceRpc(deviceId, send, async () => (await readCached(projectSettingsAddress(deviceId, projectId)))?.value);
  const repoAsk = refreshGithubRepos(deviceId, callRpc, { wanted: current });

  function saveDraft(debounced) {
    edited = true;
    const draft = { edits: readSourceEdits(host, project), source: currentSourceForm(host) };
    if (debounced) draftRecord.schedule(draft);
    else void draftRecord.write(draft);
  }

  function applyDraft() {
    if (!project || !openRemote || !savedDraft || edited || writesLocked()) return;
    restoreSourceEdits(host, project, savedDraft.edits, pending, false);
    restoreSourceForm(host, savedDraft.source, openRemote);
    paintConflicts();
  }

  const draftRecord = watchUiState(projectSourceDraftAddress(deviceId, projectId), saved => {
    if (!current()) return;
    savedDraft = saved;
    applyDraft();
  }, { debounceMs: 180 });

  const support = watchSettingsRecord(sourceEditSupportAddress(deviceId), value => {
    sourceSupport = value;
    if (project) paint(project);
  });
  const unwatchBoard = subscribeCache({ deviceId, entityId: "", kind: "projects" }, () => {
    void adoptListedSourceSyncs(deviceId, projectId, current);
  });

  function paint(nextProject, fallback = "") {
    if (!current()) return;
    project = nextProject;
    if (!project) {
      retain(fallback);
      openRemote = undefined;
      return;
    }
    const { editsSources, syncsBase } = sourceSupport ?? {};
    const environmentSupport = { support: state.support };
    const editing = sourceEditing(project, editsSources, environmentSupport);
    retain(sourcesSectionHtml(project, {
      editing, editsSources, environmentSupport, environmentName: environmentName(project, state.environments),
      editEnvironment: state.support?.environmentRename, notices, sync: { syncsBase, syncing, inFlight: syncInFlight },
      inPage: true, writesLocked: writesLocked(),
    }));
    disposeRepoPickers(null);
    openRemote = mountSourceControls(host, project, {
      callRpc: sourceRpc, read, deviceId, editing, refresh, syncInFlight, syncing, pending, current,
      saveDraft, writesLocked: writesLocked(),
      showError: (error, sentence) => current() && showSourceWriteError(host, notices, error, sentence),
      onSaved: (sourceId, notice) => { notices[sourceId] = notice; },
      onSyncAccepted: source => { syncing.set(source.id, source.sync?.last_attempt_ms ?? null); },
      onSyncSettled: () => { void read(); },
      onBrowse: () => browseForFolder(overlay, host, project, { callRpc: sourceRpc, deviceId, current }),
    });
    const environment = host.querySelector("[data-edit-environment]");
    if (environment) environment.onclick = () => openEnvironment(project.environment_id, environment);
    applyDraft();
    paintConflicts();
  }

  return {
    paint,
    dispose() {
      repoAsk.stop();
      draftRecord.dispose();
      support.dispose();
      unwatchBoard();
      disposeRepoPickers(host);
    },
  };
}
