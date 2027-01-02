import { spaceErrorNotice } from "../core/spaceNotices.js";
import { esc } from "../core/text.js";
import { fieldTraits } from "../core/fieldTraits.js";
import { mergeCachedAtomically, readCached } from "../core/localCache.js";
import { uiAddress } from "../core/localUiState.js";
import { deviceSettingsAddress, projectSettingsAddress, watchSettingsRecord, writeProjectSetting } from "../core/settingsRecords.js";
import { watchSheetLifetime } from "../core/sheetLifetime.js";
import { withNewerSyncs } from "../core/sourceSyncModel.js";
import { openBrowser } from "./browser.js";
import { mountSourceCards } from "./projectSources.js";
import { attachRepoPicker, detachRepoPicker, disposeRepoPickers } from "./repoPicker.js";

export const projectSourceDraftAddress = (deviceId, projectId) =>
  uiAddress({ deviceId, entityId: projectId, view: "project-settings", kind: "draft" });

// Legacy board pushes publish the project list. Only adopt newer source sync
// results from that projection, since settings has its own project record.
export async function adoptListedSourceSyncs(deviceId, projectId, current) {
  const listed = (await readCached({ deviceId, entityId: "", kind: "projects" }))?.value;
  const row = Array.isArray(listed) ? listed.find(project => project.project_id === projectId) : null;
  await mergeCachedAtomically(projectSettingsAddress(deviceId, projectId), latest =>
    current() && latest ? withNewerSyncs(latest, row) : null);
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

/** Wire the shared source cards and add controls. Project replies go to the
 * settings cache, and the opening holds pending actions through repaints. */
export function mountSourceControls(host, project, { callRpc, read, deviceId, editing, refresh, syncInFlight, syncing, pending, current, writesLocked, saveDraft, showError, onSaved, onSyncAccepted, onSyncSettled, onBrowse }) {
  const notifyError = spaceErrorNotice();
  const settled = async button => {
    pending.delete(button);
    if (!current()) return;
    if (button.isConnected && !button.matches("[data-sync-now]")) button.disabled = false;
    await read();
    if (current()) saveDraft();
  };
  const write = async (send, button, error, onDone) => {
    if (!current() || writesLocked || pending.has(button)) return null;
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
  mountSourceCards(host, project, { editing, callRpc, deviceId, write, syncInFlight, syncing, pending, writesLocked, saveDraft, onSaved, onSyncAccepted, onSyncSettled });
  const find = selector => host.querySelector(selector);
  const refreshButton = find("#psrefreshsources");
  if (refreshButton) refreshButton.onclick = () => void refreshSources(refreshButton, find("#pssrcerr"), refresh);
  const addRemote = find("#psaddremote");
  const form = find("#psaddsource");
  const options = { write, callRpc, saveDraft, deviceId, writesLocked, pending };
  const openRemote = focus => openAddRemote(host, project, options, focus);
  addRemote.onclick = () => openRemote(true);
  if (form.firstElementChild) wireAddRemote(host, project, options);
  find("#psaddfolder").onclick = onBrowse;
  return openRemote;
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
function openAddRemote(host, project, options, focus) {
  const form = host.querySelector("#psaddsource");
  disposeRepoPickers(form);
  form.innerHTML = addSourceHtml();
  wireAddRemote(host, project, options);
  if (focus) form.querySelector("#psremoteurl").focus();
}

function wireAddRemote(host, project, { write, callRpc, saveDraft, deviceId, writesLocked, pending }) {
  const find = selector => host.querySelector(selector);
  const form = find("#psaddsource");
  const url = find("#psremoteurl");
  const label = find("#pssourcelabel");
  const add = find("#pssourceadd");
  const error = find("#pssrcerr");
  url.readOnly = label.readOnly = Boolean(writesLocked);
  add.disabled = Boolean(writesLocked) || pending.has(add);
  if (writesLocked) detachRepoPicker(url);
  else attachRepoPicker(url, deviceId);
  find("#pssourcecancel").onclick = () => {
    disposeRepoPickers(form);
    form.replaceChildren();
    saveDraft();
    find("#psaddremote").focus();
  };
  url.oninput = label.oninput = () => saveDraft(true);
  add.onclick = () => {
    const name = label.value.trim();
    const remote = url.value.trim();
    if (!remote) {
      error.textContent = "A Git remote needs a clone url.";
      return;
    }
    void write(
      () => callRpc("project.add_source", { project_id: project.project_id, remote, ...(name ? { name } : {}) }),
      add,
      error,
    );
  };
}

export const folderBrowserHtml = project => `<p class="sub">Choose a folder to add to ${esc(project.name || "this project")}.</p>
  <div id="psbrowser"></div><div class="row"><button class="btn" id="psbrowseback" type="button">Back</button></div>
  <div class="adderr" id="psbrowseerr" role="alert"></div>`;

/** Pick a folder on this device in the shared filesystem browser. */
export async function mountFolderBrowser(host, project, { callRpc, deviceId, current: ownerCurrent, onReturn }) {
  const notifyError = spaceErrorNotice();
  const current = () => ownerCurrent() && host.isConnected;
  const browser = host.querySelector("#psbrowser");
  const error = host.querySelector("#psbrowseerr");
  host.querySelector("#psbrowseback").onclick = onReturn;
  let pending = false;
  const chosen = async path => {
    if (pending || !current()) return;
    pending = true;
    error.textContent = "";
    try {
      const changed = await callRpc("project.add_source", { project_id: project.project_id, path });
      await writeProjectSetting(deviceId, changed);
      if (current()) onReturn();
    } catch (thrown) {
      if (current()) error.textContent = thrown.message;
      else notifyError("The folder was not added", thrown.message);
    } finally {
      pending = false;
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
    if (current()) error.textContent = thrown.message;
  }
}
