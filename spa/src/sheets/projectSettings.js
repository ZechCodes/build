import { scopedCompactionEditorHtml, mountScopedCompactionEditor } from "../core/scopedCompactionEditor.js";
import { mountIconPicker } from "../core/iconPicker.js";
import { $ } from "../dom.js";
import { spaceErrorNotice } from "../core/spaceNotices.js";
import { confirmProjectDeletion } from "../core/projectDeletion.js";
import { esc } from "../core/text.js";
import { isolationFieldHtml, projectIsolationTarget, startIsolationEditor } from "../core/isolation.js";
import { retainSettingsMarkup, settingsSheetHtml } from "./settingsSheet.js";
import { projectSettingsAddress, pullProjectSettings, watchSettingsRecord } from "../core/settingsRecords.js";
import { readCached, subscribeCache } from "../core/localCache.js";
import { watchUiState } from "../core/localUiState.js";
import { refreshGithubRepos } from "../core/githubRepos.js";
import { disposeRepoPickers } from "./repoPicker.js";
import { readSourceSupport, SOURCE_EDIT_SUPPORT_KIND } from "../core/sourceEditSupport.js";
import { environmentSupportAddress, readEnvironmentSupport } from "../core/environmentSupport.js";
import { guardProjectSourceRpc, readSourceOwnershipEvidence } from "../core/sourceOwnership.js";
import { environmentsAddress, readCachedEnvironments } from "../core/environmentCache.js";
import { readSourceEdits, restoreSourceEdits, sourceEditing, sourcesSectionHtml, showSourceWriteError } from "./projectSources.js";
import { adoptListedSourceSyncs, folderBrowserHtml, mountFolderBrowser, mountSourceControls, projectSourceDraftAddress } from "./projectSourceControls.js";
import { onNavigationCommitted } from "../core/navigationLifetime.js";
import { watchSheetLifetime } from "../core/sheetLifetime.js";

import { projectGeneralHtml, projectArchiveHtml, mountProjectGeneral } from "./projectGeneral.js";
import { openEnvironmentSettings } from "./environmentSettings.js";
import { legacyWarning, projectDangerHtml } from "../core/projectDeletionPresentation.js";
import { projectIsArchived } from "../core/environmentWrites.js";

const isolationHtml = () => `<section class="ps-section" aria-labelledby="ps-isolation-h"><h4 id="ps-isolation-h">Isolation</h4>
    ${isolationFieldHtml()}</section>`;

const environmentNameOf = (project, environments) =>
  environments.find(row => (row.environment_id || row.id) === project.environment_id)?.name;

/** Keep edits that have not been sent to the bridge when a project record
 * changes underneath this sheet: every card's, and the add-source form's. */
function focusedDraft(sheet) {
  const focused = sheet.ownerDocument.activeElement;
  const typed = focused && sheet.contains(focused) && typeof focused.selectionStart === "number";
  return {
    focusId: focused && sheet.contains(focused) ? focused.id : "",
    selection: typed ? [focused.selectionStart, focused.selectionEnd, focused.selectionDirection] : null,
  };
}

function sourceDraft(sheet) {
  const sourceUrl = sheet.querySelector("#psremoteurl");
  return sourceUrl ? { url: sourceUrl.value, name: sheet.querySelector("#pssourcelabel").value } : null;
}

function captureDraft(sheet, project) {
  return {
    edits: project ? readSourceEdits(sheet, project) : {},
    ...focusedDraft(sheet),
    source: sourceDraft(sheet),
    sourceError: sheet.querySelector("#pssrcerr")?.textContent || "",
  };
}

const draftPart = (live, saved, displayed) =>
  live !== null && JSON.stringify(live) !== JSON.stringify(displayed) ? live : saved ?? null;

const combineDraft = (live, saved, displayed = {}) => ({
  ...saved,
  ...live,
  edits: draftPart(live.edits, saved?.edits, displayed.edits ?? {}) || {},
  source: draftPart(live.source, saved?.source, displayed.source),
  focusId: live.focusId || saved?.focusId || "",
});

function restoreAddSource(sheet, source) {
  if (source) {
    if (!sheet.querySelector("#psremoteurl")) sheet.querySelector("#psaddremote").click();
    const url = sheet.querySelector("#psremoteurl"), label = sheet.querySelector("#pssourcelabel");
    if (url.value !== source.url) url.value = source.url;
    if (label.value !== source.name) label.value = source.name;
  } else if (sheet.querySelector("#psremoteurl")) {
    disposeRepoPickers(sheet.querySelector("#psaddsource"));
    sheet.querySelector("#psaddsource").innerHTML = "";
  }
}

function restoreFocus(sheet, draft) {
  const found = draft.focusId && sheet.ownerDocument.getElementById(draft.focusId);
  const focused = found && sheet.contains(found) ? found : null;
  const free = sheet.ownerDocument.activeElement === sheet.ownerDocument.body || sheet.contains(sheet.ownerDocument.activeElement);
  if (!focused || !free || sheet.ownerDocument.activeElement === focused) return;
  focused.focus({ preventScroll: true });
  if (draft.selection && typeof focused.setSelectionRange === "function") focused.setSelectionRange(...draft.selection);
}

function restoreDraft(sheet, project, draft, pending, writesLocked) {
  restoreSourceEdits(sheet, project, draft.edits, pending, writesLocked);
  restoreAddSource(sheet, draft.source);
  const error = sheet.querySelector("#pssrcerr");
  if (error.textContent !== (draft.sourceError || "")) error.textContent = draft.sourceError || "";
}

/** Opened with the caller of the machine this project is on: whoever opens the
 *  sheet has already resolved that, so nothing here asks which device it is. */
export function openProjectSettings(projectId, { callRpc, deviceId = "", onDeleted }) {
  const sheet = $("#sheet");
  const scrim = $("#scrim");
  disposeRepoPickers(sheet);
  sheet.innerHTML = settingsSheetHtml({ title: "Project settings", bodyHtml: '<div class="sub">Loading…</div>' });
  $("#scrim").classList.add("show");
  let disposed = false;
  let frame = sheet.firstElementChild;
  let render = retainSettingsMarkup(frame.querySelector(".settings-sheet-body"));
  let view = "settings";
  let firstPaint = true;
  let browserDraft;
  let painted = null;
  let compactionEditor = null;
  let isolationEditor = null;
  let iconPicker = null;
  let editsSources = false;
  let syncsBase = false;
  let environmentSupport = null;
  let environments = [];
  let supportReady = false;
  // Sources whose Sync now was accepted, by the last attempt their row showed
  // then: "Syncing…" until the row says a newer one.
  const syncing = new Map();
  const syncInFlight = new Set();
  const pending = new Set();
  const locked = new WeakSet();
  const notices = {};
  let actionSupport = {}, warning = "";
  const archiveAction = { pending: false, message: "" };
  const deleteAction = { pending: false, deleting: false, message: "" };
  const writesLocked = project => projectIsArchived(project) || deleteAction.deleting;
  let cachedDraft = null;
  let displayedDraft = {};
  let draftRecord;
  let loadingDraft = true;
  const saveDraft = (debounced = false) => {
    const snapshot = captureDraft(sheet, painted);
    if (debounced) draftRecord?.schedule(snapshot);
    else void draftRecord?.write(snapshot);
  };
  const refresh = () => pullProjectSettings(projectId, { callRpc, deviceId, record });
  const sourceRpc = guardProjectSourceRpc(deviceId, callRpc, async () => (await readCached(projectSettingsAddress(deviceId, projectId)))?.value);
  const current = () => !disposed && sheet.isConnected && sheet.firstElementChild === frame && scrim.classList.contains("show");
  // Asked again when the machine greets while THIS opening is on screen.
  const repoAsk = refreshGithubRepos(deviceId, callRpc, { wanted: current });
  // Whether this machine edits sources in place is a fact a greeting writes
  // to the cache; the cards repaint when it lands.
  const readSupport = async () => {
    const [sources, support, rows, actions, list] = await Promise.all([
      readSourceSupport(deviceId), readSourceOwnershipEvidence(deviceId), readCachedEnvironments(deviceId), readEnvironmentSupport(deviceId),
      readCached({ deviceId, entityId: "", kind: "workspaces" }),
    ]);
    ({ editsSources, syncsBase } = sources);
    environmentSupport = support;
    actionSupport = actions;
    warning = actions.deletePreview ? "" : legacyWarning(list?.value || [], projectId);
    environments = rows;
    supportReady = true;
    if (painted) paint(painted);
  };
  const unsubscribeSupport = subscribeCache({ deviceId }, (address) => {
    if (address?.kind === "workspaces" && !actionSupport.deletePreview) void readSupport();
    if ([SOURCE_EDIT_SUPPORT_KIND, environmentSupportAddress(deviceId).kind, environmentsAddress(deviceId).kind].includes(address?.kind)) void readSupport();
    if (address?.kind === "projects" && !address.entityId) void adoptListedSourceSyncs(deviceId, projectId, current);
  });
  let unsubscribeNavigation = () => {};
  const dispose = watchSheetLifetime(current, () => {
    disposed = true;
    deleteAction.confirmation?.abort();
    unsubscribeNavigation();
    repoAsk.stop();
    unsubscribeSupport();
    disposeRepoPickers(frame);
    compactionEditor?.dispose();
    isolationEditor?.dispose();
    iconPicker?.dispose();
    record.dispose();
    draftRecord?.dispose();
  });
  const close = () => {
    const ownsSheet = current();
    dispose();
    if (ownsSheet) scrim.classList.remove("show");
  };
  unsubscribeNavigation = onNavigationCommitted(close);

  const paintMissing = (message) => {
    if (!current() || view !== "settings") return;
    render(`<div class="sub">${esc(message)}</div>
      <div class="row"><button class="btn" id="pscancel" style="margin-left:auto">Close</button></div>`);
    $("#pscancel").onclick = close;
  };

  const returnFromBrowser = () => {
    view = "settings";
    sheet.innerHTML = settingsSheetHtml({ title: "Project settings" });
    frame = sheet.firstElementChild;
    render = retainSettingsMarkup(frame.querySelector(".settings-sheet-body"));
    firstPaint = true;
    void record.read();
  };

  const restoreInitialDraft = project => {
    const draft = combineDraft(browserDraft || captureDraft(sheet, project), cachedDraft);
    restoreDraft(sheet, project, draft, pending, writesLocked(project));
    restoreFocus(sheet, draft);
    displayedDraft = { edits: draft.edits, source: draft.source };
    browserDraft = null;
    firstPaint = false;
  };

  const paint = (project) => {
    if (!current() || view !== "settings") return;
    if (!supportReady) { painted = project; return; }
    const editing = sourceEditing(project, editsSources, environmentSupport);
    const environmentName = environmentNameOf(project, environments);
    render(`${projectGeneralHtml(project, { ...actionSupport, environmentName, deviceId })}
      ${sourcesSectionHtml(project, { editing, editsSources, environmentSupport, environmentName, editEnvironment: actionSupport.environmentRename, notices, sync: { syncsBase, syncing, inFlight: syncInFlight } })}
      ${isolationHtml()}
      ${scopedCompactionEditorHtml({ scope: "project", prefix: "project-compaction" })}
      ${projectArchiveHtml(project, actionSupport, archiveAction)}
      ${projectDangerHtml(actionSupport, { warning })}
      <div class="row"><button class="btn" id="pscancel" style="margin-left:auto">Close</button></div>`);
    painted = project;
    disposeRepoPickers(null);
    isolationEditor ??= startIsolationEditor(sheet, {
      callRpc, target: projectIsolationTarget(project), deviceId, fromProjectRecord: true, current,
      presentation: state => ({
        inheritLabel: namedIsolationTarget(state, environmentNameOf(state, environments)).inheritLabel,
        readOnly: projectIsArchived(state),
      }),
    });
    isolationEditor.repaint();
    iconPicker ??= mountIconPicker(sheet.querySelector("[data-settings-icon]"), { deviceId, project });
    iconPicker.repaint(project);
    compactionEditor ??= mountScopedCompactionEditor(sheet, {
      scope: "project", prefix: "project-compaction", ownerId: projectId, deviceId, callRpc,
    });
    if (!writesLocked(project)) unlockProjectControls(sheet, locked);
    mountSourceControls(sheet, project, {
      callRpc: sourceRpc, read: record.read, deviceId, editing, refresh, syncInFlight, syncing, pending, current: () => current() && view === "settings",
      saveDraft, writesLocked: writesLocked(project),
      showError: (error, sentence) => current() && showSourceWriteError(sheet, notices, error, sentence),
      onSaved: (sourceId, notice) => { notices[sourceId] = notice; },
      onSyncAccepted: (source) => { syncing.set(source.id, source.sync?.last_attempt_ms ?? null); },
      onSyncSettled: () => { void record.read(); },
      onBrowse: () => {
        browserDraft = captureDraft(sheet, painted);
        disposeRepoPickers(sheet);
        sheet.innerHTML = settingsSheetHtml({ title: "Add folder", bodyHtml: folderBrowserHtml(project) });
        frame = sheet.firstElementChild; view = "browser";
        compactionEditor.dispose(); compactionEditor = null;
        isolationEditor.dispose(); isolationEditor = null;
        iconPicker.dispose(); iconPicker = null;
        void mountFolderBrowser(frame, project, { callRpc: sourceRpc, deviceId, current, onReturn: returnFromBrowser });
      },
    });
    if (firstPaint) restoreInitialDraft(project);
    mountProjectGeneral(sheet, project, {
      deviceId, callRpc, archiveAction, onArchiveSettled: () => { void record.read(); },
      openEnvironment: () => { close(); openEnvironmentSettings(project.environment_id, { deviceId, callRpc }); },
    });
    if (projectIsArchived(project)) lockArchivedSettings(sheet, locked);
    $("#pscancel").onclick = close;
    mountProjectDeletion(sheet, project, {
      callRpc, onDeleted, close, deviceId, current, deleteAction, locked, support: actionSupport,
      settled: () => {
        if (current()) unlockProjectControls(sheet, locked);
        void record.read();
      },
    });
  };
  const record = watchSettingsRecord(projectSettingsAddress(deviceId, projectId), (project) => {
    if (project) paint(project);
  });
  draftRecord = watchUiState(projectSourceDraftAddress(deviceId, projectId), (saved) => {
    if (!saved || !current()) return;
    cachedDraft = saved;
    if (view !== "settings" || !painted || !sheet.querySelector("#psproject")) return;
    const live = captureDraft(sheet, painted);
    const draft = combineDraft(live, saved, displayedDraft);
    restoreDraft(sheet, painted, draft, pending, writesLocked(painted));
    if (loadingDraft) restoreFocus(sheet, draft);
    displayedDraft = { edits: saved.edits ?? {}, source: saved.source };
  }, { debounceMs: 180 });
  void draftRecord.ready.finally(() => { loadingDraft = false; }).catch(() => {});
  void readSupport();
  void refresh().catch((error) => {
    // The refusal is the sentence: the sheet's title already says what it is.
    if (!$("#psproject")) paintMissing(error.message);
  });
  return { whenCachePainted: record.whenPainted };
}

function mountProjectDeletion(sheet, project, options) {
  const button = sheet.querySelector("#psdelete");
  if (!button) return;
  if (options.deleteAction.deleting) lockProjectControls(sheet.querySelectorAll("button, input, select"), options.locked);
  if (button.disabled !== options.deleteAction.pending) button.disabled = options.deleteAction.pending;
  const error = sheet.querySelector("#pserr");
  if (error.textContent !== options.deleteAction.message) error.textContent = options.deleteAction.message;
  button.onclick = () => void deleteProject(project, options);
}

async function deleteProject(project, { callRpc, onDeleted, close, deviceId, current, deleteAction, support, settled, locked }) {
  const notifyError = spaceErrorNotice();
  if (deleteAction.pending) return;
  deleteAction.pending = true; deleteAction.message = "";
  const button = $("#psdelete");
  button.disabled = true;
  $("#sheet").querySelector("#pserr").textContent = "";
  try {
    deleteAction.confirmation = new AbortController();
    const deleted = await confirmProjectDeletion(project, {
      deviceId, callRpc, current, support, signal: deleteAction.confirmation.signal,
      onSubmit: () => {
        deleteAction.deleting = true;
        lockProjectControls($("#sheet").querySelectorAll("button, input, select"), locked);
      },
    });
    if (!deleted) return;
    if (current()) close();
    try { await onDeleted?.(project); }
    catch (error) { notifyError("Project deleted, but refreshing the project list failed", error.message); }
  } catch (error) {
    deleteAction.message = error.message;
    if (!current()) notifyError("Project deletion failed", error.message);
  } finally {
    deleteAction.pending = false;
    deleteAction.deleting = false;
    settled();
  }
}

function lockArchivedSettings(sheet, locked) {
  lockProjectControls(sheet.querySelectorAll("button:not(#psarchive):not(#pscancel):not(#psdelete), select, textarea, input:not([readonly])"), locked);
}

function lockProjectControls(controls, locked) {
  for (const control of controls) {
    if (control.disabled) continue;
    locked.add(control);
    control.disabled = true;
  }
}

function unlockProjectControls(sheet, locked) {
  for (const control of sheet.querySelectorAll(":disabled")) {
    if (!locked.delete(control)) continue;
    control.disabled = false;
  }
}

const namedIsolationTarget = (project, name) => projectIsolationTarget({ ...project, environment_name: name || project.environment_name });
