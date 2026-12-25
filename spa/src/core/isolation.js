// How a task's checkout is isolated from the project — the device's choice,
// overridable per project.
//
// A git worktree shares the project's repository and starts empty. Rift makes
// copy-on-write checkouts that preserve build caches already in the project.
// Rift is available when its CLI is installed on the device. Availability and
// the sentence explaining why it is unavailable are the bridge's facts: the
// client renders them and never tries to detect Rift itself.
//
// This is the client's one naming table for the two isolations. The settings
// panel and the project sheet both read it, so neither learns a variant name, a
// label, an RPC shape or a locked look.

import { ICON_WORKSPACE } from "./icons.js";
import { watchSheetLifetime } from "./sheetLifetime.js";
import { retainMarkup } from "./retainedMarkup.js";
import { mountRiftInstall, riftInstallHtml } from "./riftInstall.js";
import { esc } from "./text.js";
import { deviceSettingsAddress, projectSettingsAddress, watchSettingsRecord, writeProjectSetting } from "./settingsRecords.js";

/** The two isolations, in the order every control offers them. */
export const ISOLATIONS = [
  { id: "worktree", label: "Git worktree" },
  { id: "rift", label: "Rift (copy-on-write)" },
];

const isolationNamed = (name) => ISOLATIONS.find((isolation) => isolation.id === name);

/** A word from the bridge as one of the two, a git worktree standing for
 *  anything this client cannot name — the one rule for reading the wire. */
const isolationNamedOrDefault = (name) => isolationNamed(name) || ISOLATIONS[0];

/** What to call an isolation the bridge named — a git worktree standing for a
 *  word this client cannot read, so a row is never labelled with nothing. */
export function isolationLabel(name) {
  return isolationNamedOrDefault(name).label;
}

/** The isolation a settings payload or a project row names, defaulted rather
 *  than left empty when it names none the client knows. */
export function isolationOf(settings) {
  return isolationNamedOrDefault(settings && settings.isolation).id;
}

/** Why this device cannot use Rift, or "" while it can. The bridge writes the
 *  sentence; an availability that refuses without one still says something,
 *  because a disabled control with no reason is a dead end. */
export function isolationLockReason(available) {
  if (!available || available.rift !== false) return "";
  return available.reason || "unavailable on this device";
}

/** The isolations as `<option>`s: the chosen one marked, Rift disabled and
 *  carrying the lock reason when it is unavailable, and — where a project
 *  inherits — the account's answer offered first as the empty value. */
export function isolationOptionsHtml(selected, available, { inheritLabel } = {}) {
  const lockReason = isolationLockReason(available);
  const chosen = isolationNamed(selected);
  const inherit = inheritLabel
    ? `<option value=""${chosen ? "" : " selected"}>${esc(inheritLabel)}</option>`
    : "";
  const options = ISOLATIONS.map((isolation) => {
    const locked = isolation.id === "rift" && lockReason;
    return `<option value="${esc(isolation.id)}"${isolation === chosen ? " selected" : ""}${
      locked ? ` disabled title="${esc(lockReason)}"` : ""
    }>${esc(isolation.label)}</option>`;
  }).join("");
  return `${inherit}${options}`;
}

/** The control itself, empty: the select `mountIsolation` fills from the bridge
 *  — rendering it pre-filled would show a choice nobody has confirmed — and the
 *  three lines the lock, the save and a refusal speak through. Both views paint
 *  it, so neither names the hooks the mount reaches for. */
export function isolationFieldHtml(id) {
  const label = id ? ` for="${esc(id)}"` : "";
  const control = id ? ` id="${esc(id)}"` : "";
  return `<div class="field"><label${label}>Work isolation</label>
        <select${control} data-isolation="select" style="width:100%" disabled><option>loading…</option></select></div>
      <div class="dim" data-isolation="lock" style="font-size:12px"></div>
      <div class="dim" data-isolation="saved" style="font-size:12px;min-height:16px"></div>
      <div class="adderr" data-isolation="error"></div>`;
}

/** The Settings panel: the control with the account's own heading and the
 *  sentence naming what each isolation gives you. */
export function isolationPanelHtml() {
  return `<div class="panel">
      <h3>${ICON_WORKSPACE}Work isolation</h3>
      <div class="dim" style="font-size:13px;margin-bottom:10px">Rift uses copy-on-write checkouts that preserve the project's build caches. It needs the Rift CLI on this device. A git worktree shares the project's repository and starts empty.</div>
      ${isolationFieldHtml()}
      ${riftInstallHtml()}
    </div>`;
}

/** The device's own choice: settings.set, and nothing above it to inherit. */
export const DEVICE_ISOLATION = { rpc: "settings.set", params: {}, inherits: false, inheritLabel: null };

/** A project's override, keyed on its id, naming the device default it
 *  replaces so the inherit option reads as what choosing it does. */
export function projectIsolationTarget(project) {
  return {
    rpc: "project.set_isolation",
    params: { project_id: project.project_id },
    inherits: true,
    inheritLabel: project.environment_id
      ? `Inherit ${project.environment_name || "environment"}'s setting (${isolationLabel(project.isolation_default)})`
      : `Device default (${isolationLabel(project && project.isolation_default)})`,
  };
}

/** What the select shows: where a target inherits, its own override, which may
 *  be nothing at all; where it does not, its answer defaulted, because there is
 *  nothing above it for nothing to mean. What inheriting is called is copy, and
 *  copy decides nothing. */
const chosenIsolation = (settings, target) =>
  target.inherits ? (settings && settings.isolation) || null : isolationOf(settings);

const lockLine = (available) => {
  const reason = isolationLockReason(available);
  return reason ? `Rift is unavailable on this device: ${reason}.` : "";
};

/** Wire a select to one place a chosen isolation is sent — `DEVICE_ISOLATION`
 *  or `projectIsolationTarget(project)` — and to the payload that place answers
 *  with. A caller holding the payload already, as a project surface holds its
 *  row, hands it over; a caller holding none leaves it out and the control reads
 *  the account setting itself. Either way the control owns that read: a bridge
 *  that will not answer costs this panel its select and nothing else on the
 *  page. It saves the choice through the target and repaints from the bridge's
 *  answer, so it shows what the bridge holds rather than what was merely asked
 *  for; a refusal is the bridge's own sentence, and the control goes back to the
 *  answer it last had. */
export async function mountIsolation(host, options) {
  const editor = startIsolationEditor(host, options);
  await editor?.ready;
  return editor;
}

/** The device's panel: its choice, and installing Rift where it is missing. */
export async function mountDeviceIsolation(host, { callRpc, deviceId, deviceName }) {
  const install = mountRiftInstall(host, { callRpc, deviceId, deviceName });
  await Promise.all([mountIsolation(host, { callRpc, deviceId, target: DEVICE_ISOLATION }), install.ready]);
}

// The project sheet also needs the lifecycle controls while its read is pending.
export function startIsolationEditor(host, {
  callRpc, target, settings, deviceId = "", fromProjectRecord = false, readOnly,
  presentation = () => ({ readOnly, inheritLabel: target.inheritLabel }), current: ownerCurrent = () => true,
}) {
  const select = host.querySelector("[data-isolation=select]");
  if (!select) return;
  const lock = host.querySelector("[data-isolation=lock]");
  const saved = host.querySelector("[data-isolation=saved]");
  const error = host.querySelector("[data-isolation=error]");

  const current = () => select.isConnected && ownerCurrent();
  const render = retainMarkup(select);
  let held, saving = false;
  const repaint = () => {
    if (!held || !current()) return;
    const { inheritLabel, readOnly } = presentation(held);
    const available = held.isolation_available;
    render(isolationOptionsHtml(chosenIsolation(held, target), available, { inheritLabel }));
    const message = lockLine(available);
    if (lock.textContent !== message) lock.textContent = message;
    const disabled = saving || Boolean(readOnly);
    if (select.disabled !== disabled) select.disabled = disabled;
  };
  const address = target.inherits
    ? projectSettingsAddress(deviceId, target.params.project_id)
    : deviceSettingsAddress(deviceId);
  const record = watchSettingsRecord(address, (state) => {
    if (!current()) { dispose(); return; }
    if (!state) return;
    held = state;
    repaint();
  });
  const dispose = watchSheetLifetime(current, record.dispose);
  const settle = () => {
    saving = false;
    if (!current()) return;
    // The saved choice can be the one already declared by the options.
    const selected = chosenIsolation(held, target) || "";
    if (select.value !== selected) select.value = selected;
    repaint();
  };
  select.onchange = async () => {
    if (select.disabled || saving) return;
    const chosen = select.value || null;
    saving = true;
    repaint();
    error.textContent = "";
    saved.textContent = "Saving…";
    try {
      const changed = await callRpc(target.rpc, { ...target.params, isolation: chosen });
      if (!current()) { dispose(); return; }
      if (target.inherits) {
        await writeProjectSetting(deviceId, changed);
        await record.read();
      } else await record.write(changed);
      saved.textContent = "Saved. New tasks use this isolation; existing checkouts and their caches stay as they are.";
    } catch (refusal) {
      if (!current()) { dispose(); return; }
      error.textContent = refusal.message;
      saved.textContent = "";
      await record.read();
    } finally {
      settle();
    }
  };
  const initialRead = fromProjectRecord ? record.read() : record.pull(settings ? async () => settings : () => callRpc("settings.get"));
  const ready = initialRead.catch(refusal => { if (!held && current()) error.textContent = refusal.message; });
  return { ready, repaint, dispose };
}
