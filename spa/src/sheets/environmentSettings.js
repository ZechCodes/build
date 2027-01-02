import { visibleProjects } from "../core/spaceView.js";
import { confirmAction } from "../core/confirm.js";
import { deleteFromSettings } from "../core/settingsDeletion.js";
import { knownDeviceContext } from "../core/deviceContexts.js";
import { secretInventoryEditor } from "../core/secretEditDialog.js";
import { mountSecretInventory } from "../core/secretInventoryPanel.js";
import { createEnvironmentSettingsSecrets } from "../core/environmentSettingsSecrets.js";
import { readSourceSupport, SOURCE_EDIT_SUPPORT_KIND } from "../core/sourceEditSupport.js";
import { $ } from "../dom.js";
import { esc } from "../core/text.js";
import { fieldTraits } from "../core/fieldTraits.js";
import { readCached, subscribeCache } from "../core/localCache.js";
import { readEnvironmentSupport, environmentSupportAddress } from "../core/environmentSupport.js";
import { environmentsAddress, admitEnvironmentListWrite, writeCachedEnvironments } from "../core/environmentCache.js";
import { watchSettingsRecord } from "../core/settingsRecords.js";
import { isolationOptionsHtml } from "../core/isolation.js";
import { environmentAction, requireEnvironmentAction, writeEnvironmentSetting } from "../core/environmentWrites.js";
import { onNavigationCommitted } from "../core/navigationLifetime.js";
import { watchSheetLifetime } from "../core/sheetLifetime.js";
import { retainSettingsMarkup, settingsSheetHtml } from "./settingsSheet.js";
import { sourceEditing, sourceCardsHtml, mountSourceCards } from "./projectSources.js";
import { disposeRepoPickers } from "./repoPicker.js";
import { openBrowser } from "./browser.js";

const SOURCE_METHODS = {
  "project.update_source": "environment.update_source",
  "project.remove_source": "environment.remove_source",
  "project.sync_source": "environment.sync_source",
};
const asSourceOwner = environment => ({ ...environment, project_id: environment.environment_id, added_sources: environment.sources });

function generalHtml(environment, editable) {
  return `<section class="ps-section" data-patch-key="general"><h4>General</h4><div class="field"><label for="esdisplay">Environment name</label>
    <input id="esdisplay" ${fieldTraits("identifier")} value="${esc(environment.name)}"${editable ? "" : " readonly"}><button class="btn" id="esrename"${editable ? "" : " hidden"}>Save name</button></div>
    <div class="field"><label for="eshome">Home path</label><input id="eshome" ${fieldTraits("identifier")} value="${esc(environment.home_path)}" readonly></div></section>`;
}

function environmentDeletionHtml(support, action) {
  if (!support.deleteEnvironment) return "";
  return `<section class="ps-section ps-danger" data-patch-key="danger"><h4>Danger zone</h4><p class="sub">Remove this environment from Build. Source folders are kept.</p>
    <button class="btn danger" id="esdelete"${action.pending ? " disabled" : ""}>Delete environment…</button>
    <div class="adderr" id="esdeleteerr" role="alert">${esc(action.message)}</div></section>`;
}

function sharedSourceNote(source, environmentId, projects) {
  const users = projects.filter(project => (project.sources || []).some(row => row.path === source.path)
    || project.environment_id === environmentId).map(project => project.name);
  return users.length ? `<p class="dim">${esc(users.map(name => `also used by ${name}`).join(" · "))}</p>` : "";
}

export function openEnvironmentSettings(environmentId, { deviceId, callRpc, onDismiss, onEdit }) {
  const sheet = $("#sheet"), scrim = $("#scrim");
  scrim.classList.add("show");
  sheet.innerHTML = settingsSheetHtml({ title: "Environment settings", bodyHtml: '<p class="dim">loading…</p>' });
  const notices = {}, syncing = new Map(), inFlight = new Set(), pending = new Set();
  const frame = sheet.firstElementChild;
  const render = retainSettingsMarkup(frame.querySelector(".settings-sheet-body"));
  const overlay = sheet.appendChild(document.createElement("div"));
  overlay.setAttribute("data-environment-settings-overlay", "");
  let syncsBase = false;
  const deleteAction = { pending: false, message: "" };
  let painted = null, support = {}, projects = [], active = true, inventory;
  const current = () => active && sheet.firstElementChild === frame && scrim.classList.contains("show");
  const context = knownDeviceContext(deviceId);
  const secrets = createEnvironmentSettingsSecrets({
    deviceId, environmentId, callRpc, current, waitForManagement: context.accountActive(),
  });
  function mountInventory(host) {
    return mountSecretInventory(host, {
      context, scope: { mode: "environment", environment_id: environmentId },
      overlay, current, retain: retainSettingsMarkup(host), onCoverage: secrets.useManagement,
      onEdit: onEdit ?? secretInventoryEditor(context, { environmentName: () => painted?.name }),
      controls: () => '<h4>Secrets</h4><p class="sub">Shared with projects in this environment.</p>',
    });
  }
  const close = () => { const owns = current(); dispose(); if (owns) scrim.classList.remove("show"); };
  const record = watchSettingsRecord(environmentsAddress(deviceId), rows => {
    const environment = rows?.find(row => row.environment_id === environmentId);
    if (environment) paint(environment);
  });
  const unsubscribe = subscribeCache({ deviceId }, address => {
    if (["projects", "environment-settings-projects", environmentSupportAddress(deviceId).kind, SOURCE_EDIT_SUPPORT_KIND].includes(address.kind)) void readSupport();
  });
  const navigation = onNavigationCommitted(close);
  const dispose = watchSheetLifetime(current, () => {
    active = false;
    inventory?.dispose();
    overlay.remove();
    secrets.dispose(); record.dispose(); unsubscribe(); navigation(); disposeRepoPickers(frame);
    if (onDismiss) queueMicrotask(() => {
      if (!scrim.classList.contains("show")) onDismiss();
    });
  });
  async function readSupport() {
    const [actions, held, sourceSupport] = await Promise.all([readEnvironmentSupport(deviceId), readCached({ deviceId, entityId: "", kind: "projects" }), readSourceSupport(deviceId)]);
    syncsBase = sourceSupport.syncsBase; support = actions; projects = visibleProjects(held?.value || [], deviceId);
    await record.read();
  }
  const write = async (send, button, error, onDone) => {
    error ||= sheet.querySelector("#eserror");
    if (pending.has(button)) return null;
    pending.add(button);
    button.disabled = true; error.textContent = "";
    try {
      const changed = await environmentAction(deviceId, "environmentRename", send);
      await onDone?.(changed);
      if (changed.environment_id) await writeEnvironmentSetting(deviceId, changed);
      return changed;
    } catch (failure) { error.textContent = failure.message; return null; }
    finally {
      pending.delete(button);
      if (current()) {
        if (!button.matches("[data-sync-now]")) {
          button.disabled = button.id === "esisolation" && !support.environmentRename;
        }
        await record.read();
      }
    }
  };
  function paint(environment) {
    if (!current()) return;
    const owner = asSourceOwner(environment);
    const canEdit = support.environmentRename;
    const editing = canEdit ? sourceEditing(owner, true, {}) : { editable: () => false };
    const cards = sourceCardsHtml(owner, editing, {
      notices, sync: { syncsBase: canEdit && syncsBase, syncing, inFlight },
      note: source => sharedSourceNote(source, environmentId, projects),
    });
    render(`${generalHtml(environment, canEdit)}
      <section class="ps-section" data-patch-key="sources"><h4>Sources</h4>${cards}
      ${canEdit ? '<div class="row"><button class="btn" id="esfolder">Add folder…</button><button class="btn" id="esremote">Add Git remote…</button></div><div id="esadd"></div>' : ""}</section>
      <section class="ps-section" data-patch-key="isolation"><h4>Isolation</h4><select id="esisolation" aria-label="Work isolation"${canEdit ? "" : " disabled"}>${isolationOptionsHtml(environment.isolation, null, { inheritLabel: "Inherit device setting" })}</select></section>
      <div data-environment-inventory data-patch-key="inventory"></div>
      <div data-environment-secrets-host data-patch-key="secrets"></div>
      ${environmentDeletionHtml(support, deleteAction)}
      <div class="adderr" id="eserror" role="alert"></div><button class="btn" id="esclose">Close</button>`);
    painted = environment;
    disposeRepoPickers(null);
    mountGeneral(environment);
    mountDeletion(environment);
    secrets.mount(sheet.querySelector("[data-environment-secrets-host]"));
    inventory ??= mountInventory(frame.querySelector("[data-environment-inventory]"));
    const sourceRpc = (method, params) => {
      requireEnvironmentAction(deviceId, "environmentRename");
      const { project_id: _projectId, ...rest } = params;
      return callRpc(SOURCE_METHODS[method], { ...rest, environment_id: environmentId });
    };
    mountSourceCards(sheet, owner, { editing, callRpc: sourceRpc, deviceId, write, syncInFlight: inFlight, syncing, pending, saveDraft: () => {}, onSaved: (id, notice) => { notices[id] = notice; }, onSyncAccepted: source => syncing.set(source.id, source.sync?.last_attempt_ms ?? null), onSyncSettled: () => { void record.read(); } });
  }
  function mountDeletion(environment) {
    const button = sheet.querySelector("#esdelete");
    if (!button) return;
    button.onclick = async () => {
      if (deleteAction.pending) return;
      deleteAction.pending = true; deleteAction.message = ""; button.disabled = true;
      sheet.querySelector("#esdeleteerr").textContent = "";
      try {
        const confirmed = await confirmAction({ title: `Delete ${environment.name}?`, actions: ["Remove this environment from Build. Source folders are kept."], confirmLabel: "Delete environment", danger: true });
        if (!confirmed || !current()) return;
        await deleteFromSettings({ deviceId, method: "environment.delete", params: { environment_id: environmentId }, callRpc });
        if (current()) close();
      } catch (error) { deleteAction.message = error.message; }
      finally { deleteAction.pending = false; if (current()) { button.disabled = false; await record.read(); } }
    };
  }
  function mountGeneral(environment) {
    const error = sheet.querySelector("#eserror"), rename = sheet.querySelector("#esrename"), isolation = sheet.querySelector("#esisolation");
    rename.onclick = () => {
      const name = sheet.querySelector("#esdisplay").value.trim();
      void write(() => callRpc("environment.rename", { environment_id: environmentId, name }), rename, error);
    };
    isolation.onchange = () => void write(() => callRpc("environment.set_isolation", { environment_id: environmentId, isolation: isolation.value || null }), isolation, error);
    sheet.querySelector("#esclose").onclick = close;
    if (!support.environmentRename) return;
    sheet.querySelector("#esremote").onclick = () => mountRemote(error, write);
    sheet.querySelector("#esfolder").onclick = () => browse(environment, error);
  }
  function mountRemote(error, writeSource) {
    const add = sheet.querySelector("#esadd");
    add.innerHTML = `<label>Clone url <input id="esurl" ${fieldTraits("identifier")}></label><label>Folder label <input id="eslabel" ${fieldTraits("identifier")}></label><button class="btn" id="esaddremote">Add remote</button>`;
    const button = add.querySelector("button");
    button.onclick = () => {
      const remote = add.querySelector("#esurl").value.trim(), name = add.querySelector("#eslabel").value.trim();
      void writeSource(() => callRpc("environment.add_source", { environment_id: environmentId, remote, ...(name ? { name } : {}) }), button, error, () => add.replaceChildren());
    };
  }
  async function browse(environment, error) {
    const container = sheet.querySelector("#esadd");
    try {
      await openBrowser({ container, deviceId, callRpc, title: "Add folder", gitOnly: false, startPath: environment.home_path,
        onCancel: () => { container.replaceChildren(); },
        onChoose: path => void write(() => callRpc("environment.add_source", { environment_id: environmentId, path }), sheet.querySelector("#esfolder"), error, () => container.replaceChildren()),
      });
    } catch (failure) { error.textContent = failure.message; }
  }
  void readSupport();
  void (async () => {
    requireEnvironmentAction(deviceId, "environmentRename");
    const admission = await admitEnvironmentListWrite(deviceId, current);
    const answer = await callRpc("environment.list");
    await writeCachedEnvironments(deviceId, answer.environments, admission, current);
  })().catch(error => { if (current() && !painted) sheet.querySelector(".dim").textContent = error.message; });
  return { dispose, whenCachePainted: record.whenPainted };
}
