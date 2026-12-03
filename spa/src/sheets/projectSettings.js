import { pullDeviceProjection } from "../core/scopedDeviceReads.js";
import { scopedCompactionEditorHtml, mountScopedCompactionEditor } from "../core/scopedCompactionEditor.js";
import { $ } from "../dom.js";
import { notifyError } from "../core/notify.js";
import { confirmAction } from "../core/confirm.js";
import { esc } from "../core/text.js";
import { isolationFieldHtml, projectIsolationTarget, startIsolationEditor } from "../core/isolation.js";
import { retainSettingsMarkup, settingsSheetHtml } from "./settingsSheet.js";
import { openBrowser } from "./browser.js";
import { deviceSettingsAddress, projectSettingsAddress, watchSettingsRecord, writeProjectSetting } from "../core/settingsRecords.js";
import { mergeCachedAtomically, readCached, subscribeCache } from "../core/localCache.js";
import { uiAddress, watchUiState } from "../core/localUiState.js";
import { fieldTraits } from "../core/fieldTraits.js";
import { refreshGithubRepos } from "../core/githubRepos.js";
import { attachRepoPicker, disposeRepoPickers } from "./repoPicker.js";
import { readSourceSupport, SOURCE_EDIT_SUPPORT_KIND } from "../core/sourceEditSupport.js";
import { environmentSupportAddress, readEnvironmentSupport } from "../core/environmentSupport.js";
import { guardProjectSourceRpc, readSourceOwnershipEvidence } from "../core/sourceOwnership.js";
import { environmentsAddress, readCachedEnvironments } from "../core/environmentCache.js";
import { mountSourceCards, readSourceEdits, restoreSourceEdits, sourceEditing, sourcesSectionHtml, showSourceWriteError } from "./projectSources.js";
import { withNewerSyncs } from "../core/sourceSyncModel.js";
import { onNavigationCommitted } from "../core/navigationLifetime.js";
import { watchSheetLifetime } from "../core/sheetLifetime.js";

import { projectGeneralHtml, projectArchiveHtml, mountProjectGeneral } from "./projectGeneral.js";
import { openEnvironmentSettings } from "./environmentSettings.js";
import { deleteFromSettings, settingsDeleteParams } from "../core/settingsDeletion.js";
import { projectIsArchived } from "../core/environmentWrites.js";

const isolationHtml = () => `<section class="ps-section" aria-labelledby="ps-isolation-h"><h4 id="ps-isolation-h">Isolation</h4>
    ${isolationFieldHtml()}</section>`;

const environmentNameOf = (project, environments) =>
  environments.find(row => (row.environment_id || row.id) === project.environment_id)?.name;

function dangerHtml(support) {
  if (!support.deleteProject && !support.archive) return "";
  const content = support.deleteProject
    ? `<p class="sub">Delete this project, its tasks and all of its workspaces from Build. Files and unsaved changes in Build-managed workspaces will be permanently removed. Original project folders and external checkouts are kept.</p>
      <button class="btn danger" id="psdelete">Delete project…</button><div class="adderr" id="pserr" role="alert"></div>`
    : '<p class="sub">Archive keeps this project’s history. Permanent deletion is unavailable on this device.</p>';
  return `<section class="ps-section ps-danger" aria-labelledby="ps-danger-h"><h4 id="ps-danger-h">Danger zone</h4>${content}</section>`;
}

/** Where to clone the remote from, and what to call the folder it lands in. A
 *  folder already on the device is picked in the browser instead. */
const addSourceHtml = () => `<div class="field">
    <label for="psremoteurl">Clone url</label>
    <input id="psremoteurl" placeholder="git@github.com:org/repo.git" style="width:100%" ${fieldTraits("identifier")}>
    <label for="pssourcelabel">Folder label</label>
    <input id="pssourcelabel" style="width:100%" ${fieldTraits("identifier")} placeholder="What to call it">
    <div class="row"><button class="btn" id="pssourcecancel" type="button">Cancel</button>
      <button class="btn primary" id="pssourceadd" type="button" style="margin-left:auto">Add folder</button></div>
  </div>`;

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
  let actionSupport = {};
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
    const [sources, support, rows, actions] = await Promise.all([
      readSourceSupport(deviceId), readSourceOwnershipEvidence(deviceId), readCachedEnvironments(deviceId), readEnvironmentSupport(deviceId),
    ]);
    ({ editsSources, syncsBase } = sources);
    environmentSupport = support;
    actionSupport = actions;
    environments = rows;
    supportReady = true;
    if (painted) paint(painted);
  };
  // The bridge's source sync service writes each sync onto the project's
  // row, and the project list push brings the row to this device's list:
  // the sheet takes each newer sync from there, and nothing else.
  const adoptListedSyncs = async () => {
    const listed = (await readCached({ deviceId, entityId: "", kind: "projects" }))?.value;
    const row = Array.isArray(listed) ? listed.find((project) => project.project_id === projectId) : null;
    await mergeCachedAtomically(projectSettingsAddress(deviceId, projectId), latest =>
      current() && latest ? withNewerSyncs(latest, row) : null);
  };
  const unsubscribeSupport = subscribeCache({ deviceId }, (address) => {
    if ([SOURCE_EDIT_SUPPORT_KIND, environmentSupportAddress(deviceId).kind, environmentsAddress(deviceId).kind].includes(address?.kind)) void readSupport();
    if (address?.kind === "projects" && !address.entityId) void adoptListedSyncs();
  });
  let unsubscribeNavigation = () => {};
  const dispose = watchSheetLifetime(current, () => {
    disposed = true;
    unsubscribeNavigation();
    repoAsk.stop();
    unsubscribeSupport();
    disposeRepoPickers(frame);
    compactionEditor?.dispose();
    isolationEditor?.dispose();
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
      ${dangerHtml(actionSupport)}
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
    compactionEditor ??= mountScopedCompactionEditor(sheet, {
      scope: "project", prefix: "project-compaction", ownerId: projectId, deviceId, callRpc,
    });
    if (!writesLocked(project)) unlockProjectControls(sheet, locked);
    mountSources(project, {
      callRpc: sourceRpc, record, deviceId, editing, refresh, syncInFlight, syncing, pending, current,
      saveDraft, writesLocked: writesLocked(project),
      showError: (error, sentence) => current() && showSourceWriteError(sheet, notices, error, sentence),
      onSaved: (sourceId, notice) => { notices[sourceId] = notice; },
      onSyncAccepted: (source) => { syncing.set(source.id, source.sync?.last_attempt_ms ?? null); },
      onSyncSettled: () => { void record.read(); },
      onBrowse: () => { browserDraft = captureDraft(sheet, painted); },
      onFrameChange: () => {
        frame = sheet.firstElementChild; view = "browser";
        compactionEditor.dispose(); compactionEditor = null;
        isolationEditor.dispose(); isolationEditor = null;
      },
      onReturn: returnFromBrowser,
    });
    if (firstPaint) restoreInitialDraft(project);
    mountProjectGeneral(sheet, project, {
      deviceId, callRpc, archiveAction, onArchiveSettled: () => { void record.read(); },
      openEnvironment: () => { close(); openEnvironmentSettings(project.environment_id, { deviceId, callRpc }); },
    });
    if (projectIsArchived(project)) lockArchivedSettings(sheet, locked);
    $("#pscancel").onclick = close;
    mountProjectDeletion(sheet, project, {
      callRpc, onDeleted, close, deviceId, current, deleteAction, locked, archiveAvailable: actionSupport.archive,
      settled: () => {
        if (current()) unlockProjectControls(sheet, locked);
        void record.read();
      },
    });
  };
  const record = watchSettingsRecord(projectSettingsAddress(deviceId, projectId), (project) => {
    if (project) paint(project);
  });
  draftRecord = watchUiState(uiAddress({ deviceId, entityId: projectId, view: "project-settings", kind: "draft" }), (saved) => {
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

function pullProjectSettings(projectId, { callRpc, deviceId, record }) {
  return pullDeviceProjection(deviceId, record, async () => {
    const listed = await callRpc("project.list");
    const project = (listed.projects || []).find(candidate => candidate.project_id === projectId);
    if (!project) throw new Error("This project is no longer registered on this device.");
    return project;
  });
}

/** The source controls: the cards, and the two ways a source is added.
 *
 *  Every write answers the project row itself, so the sheet repaints from what
 *  the bridge said rather than from what it hoped. */
function mountSources(project, { callRpc, record, deviceId, editing, refresh, syncInFlight, syncing, pending, current, writesLocked, saveDraft, showError, onSaved, onSyncAccepted, onSyncSettled, onBrowse, onFrameChange, onReturn }) {
  const showingSources = () => current() && $("#psproject");
  const settled = async button => {
    pending.delete(button);
    if (!showingSources()) return;
    if (button.isConnected && !button.matches("[data-sync-now]")) button.disabled = false;
    await record.read();
    if (showingSources()) saveDraft();
  };
  const write = async (send, button, error, onDone) => {
    if (pending.has(button)) return null;
    pending.add(button);
    showError(error, "");
    button.disabled = true;
    try {
      const changed = await send();
      if (changed?.project_id) await writeProjectSetting(deviceId, changed);
      await onDone?.(changed);
      return changed;
    } catch (thrown) {
      if (!showError(error, thrown.message)) notifyError("The project's folders were not changed", thrown.message);
      return null;
    } finally {
      await settled(button);
    }
  };
  mountSourceCards($("#sheet"), project, { editing, callRpc, deviceId, write, syncInFlight, syncing, pending, writesLocked, saveDraft, onSaved, onSyncAccepted, onSyncSettled });
  const refreshButton = $("#psrefreshsources");
  if (refreshButton) refreshButton.onclick = () => void refreshSources(refreshButton, $("#pssrcerr"), refresh);
  $("#psaddremote").onclick = () => openAddRemote(project, { write, callRpc, saveDraft, deviceId });
  $("#psaddfolder").onclick = () => {
    onBrowse();
    void browseForSource(project, { callRpc, deviceId, onFrameChange, onReturn });
  };
}

async function refreshSources(button, error, refresh) {
  error.textContent = "";
  button.disabled = true;
  try {
    await refresh();
  } catch (thrown) {
    error.textContent = thrown.message;
  } finally {
    button.disabled = false;
  }
}

/** Say where to clone the remote from, and what to call it. */
function openAddRemote(project, { write, callRpc, saveDraft, deviceId }) {
  const host = $("#psaddsource");
  disposeRepoPickers(host);
  host.innerHTML = addSourceHtml();
  attachRepoPicker($("#psremoteurl"), deviceId);
  $("#pssourcecancel").onclick = () => { disposeRepoPickers(host); host.innerHTML = ""; saveDraft(); $("#psaddremote").focus(); };
  $("#psremoteurl").oninput = () => saveDraft(true);
  $("#pssourcelabel").oninput = () => saveDraft(true);
  $("#pssourceadd").onclick = () => {
    const name = $("#pssourcelabel").value.trim();
    const remote = $("#psremoteurl").value.trim();
    if (!remote) {
      $("#pssrcerr").textContent = "A Git remote needs a clone url.";
      return;
    }
    void write(
      () => callRpc("project.add_source", { project_id: project.project_id, remote, ...(name ? { name } : {}) }),
      $("#pssourceadd"),
      $("#pssrcerr"),
    );
  };
  $("#psremoteurl").focus();
}

/** Pick a folder on this device, in the browser the rest of the app uses. The
 *  sheet's body is handed over to it and comes back on Back or on a choice. */
async function browseForSource(project, { callRpc, deviceId, onFrameChange, onReturn }) {
  const sheet = $("#sheet");
  disposeRepoPickers(sheet);
  sheet.innerHTML = settingsSheetHtml({
    title: "Add folder",
    subtitleHtml: `Choose a folder to add to ${esc(project.name || "this project")}.`,
    bodyHtml: '<div id="psbrowser"></div><div class="row"><button class="btn" id="psbrowseback" type="button">Back</button></div><div class="adderr" id="psbrowseerr" role="alert"></div>',
  });
  onFrameChange();
  const browser = $("#psbrowser");
  const scrim = $("#scrim");
  const current = () => browser.isConnected && scrim.classList.contains("show");
  $("#psbrowseback").onclick = onReturn;
  const chosen = async (path) => {
    try {
      const changed = await callRpc("project.add_source", { project_id: project.project_id, path });
      await writeProjectSetting(deviceId, changed);
      if (current()) onReturn();
    } catch (thrown) {
      const error = $("#psbrowseerr");
      if (error) error.textContent = thrown.message;
      else notifyError("The folder was not added", thrown.message);
    }
  };
  try {
    const address = deviceSettingsAddress(deviceId);
    let ready;
    const cached = new Promise((resolve) => { ready = resolve; });
    const settingsRecord = watchSettingsRecord(address, (settings) => {
      if (settings?.projects_dir) ready();
    });
    const dispose = watchSheetLifetime(current, settingsRecord.dispose);
    await settingsRecord.read();
    if (!current()) return;
    const pull = settingsRecord.pull(() => callRpc("settings.get"));
    const result = await Promise.race([
      cached.then(() => ({ ready: true })),
      pull.then(() => ({ ready: true }), (error) => ({ error })),
    ]);
    if (result.error) dispose();
    else void pull.catch(() => {}).finally(dispose);
    if (result.error) throw result.error;
    const startPath = (await readCached(address))?.value?.projects_dir;
    if (!current()) return;
    await openBrowser({
      title: "Add folder",
      gitOnly: false,
      fallbackFromMissingStart: true,
      startPath,
      callRpc,
      deviceId,
      container: browser,
      onCancel: onReturn,
      onChoose: (path) => void chosen(path),
    });
  } catch (thrown) {
    const error = $("#psbrowseerr");
    if (error) error.textContent = thrown.message;
  }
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

async function deleteProject(project, { callRpc, onDeleted, close, deviceId, current, deleteAction, archiveAvailable, settled, locked }) {
  if (deleteAction.pending) return;
  deleteAction.pending = true; deleteAction.message = "";
  const button = $("#psdelete");
  button.disabled = true;
  $("#sheet").querySelector("#pserr").textContent = "";
  try {
    const params = await settingsDeleteParams(deviceId, "project.delete", { project_id: project.project_id, confirm: true, tasks: "delete" });
    if (!current()) return;
    const confirmed = await confirmAction(projectDeleteConfirmation(project, params, archiveAvailable));
    if (!confirmed || !current()) return;
    deleteAction.deleting = true;
    lockProjectControls($("#sheet").querySelectorAll("button, input, select"), locked);
    await deleteFromSettings({ deviceId, method: "project.delete", params, callRpc });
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

function projectDeleteConfirmation(project, params, archiveAvailable) {
  const deletesTasks = params.tasks === "delete";
  return {
    title: `Delete ${project.name || "project"}?`,
    intro: projectDeleteIntro(project, archiveAvailable),
    warnings: ["This cannot be undone. Files and unsaved changes in Build-managed workspaces will be permanently removed."],
    actions: [
      ...(deletesTasks ? [deleteCount(project.total_tasks, "tasks")] : []),
      deleteCount(project.workspaces, "workspaces"),
      "Remove the project from Build. Original project folders and external checkouts are kept.",
    ],
    confirmLabel: deletesTasks ? "Delete project, tasks and workspaces" : "Delete project and workspaces",
    danger: true,
  };
}

function projectDeleteIntro(project, archiveAvailable) {
  if (projectIsArchived(project)) return "This project is already archived. Keep it to retain its history.";
  if (!archiveAvailable) return "Keep this project to retain its history.";
  return "Archive is recommended to keep this project's history. Cancel and choose Archive project in settings to keep it.";
}

const deleteCount = (count, noun) => Number.isSafeInteger(count) && count >= 0
  ? `Delete ${count} ${count === 1 ? noun.slice(0, -1) : noun} belonging to this project.`
  : `Delete all ${noun} belonging to this project (count unavailable).`;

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
