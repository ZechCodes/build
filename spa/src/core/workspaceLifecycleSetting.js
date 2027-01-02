// Quiet workspace settings belong to the bridge. The cached answer paints
// first, and the bridge reports which controls the machine environment pins.

import { ICON_WORKSPACE } from "./icons.js";
import { deviceSettingsAddress, watchSettingsRecord } from "./settingsRecords.js";

const PINNED_BY = Object.freeze({
  workspace_idle_secs: "BRIDGE_WORKSPACE_IDLE_SECS",
  workspace_prune: "BRIDGE_WORKSPACE_PRUNE",
  workspace_auto_suspend: "BRIDGE_WORKSPACE_AUTO_SUSPEND",
  workspace_idle_digest_at: "BRIDGE_WORKSPACE_IDLE_DIGEST_AT",
});

/** The units the threshold is read in, largest first, and their seconds. */
const UNITS = Object.freeze([["hours", 3600], ["minutes", 60], ["seconds", 1]]);
const UNIT_SECONDS = Object.freeze(Object.fromEntries(UNITS));
const SINGULAR = Object.freeze({ hours: "hour", minutes: "minute", seconds: "second" });

/** The saved seconds in the largest unit that holds them exactly, so what the
 *  panel shows is always what the bridge holds (review 1): 86400 is 24 hours,
 *  5400 is 90 minutes, 17 is 17 seconds. */
export function idleReading(seconds) {
  const [unit, size] = UNITS.find(([, unitSeconds]) => seconds % unitSeconds === 0);
  return { amount: seconds / size, unit };
}

/**
 * What one settings answer says about the workspace lifecycle. `known` is
 * false before any answer and on a bridge that predates the settings.
 */
export function workspaceLifecycleOf(settings) {
  const known = Number.isInteger(settings?.workspace_idle_secs) && settings.workspace_idle_secs > 0;
  const pinned = new Set(Array.isArray(settings?.workspace_pinned) ? settings.workspace_pinned : []);
  return {
    known,
    idle: known ? idleReading(settings.workspace_idle_secs) : null,
    prune: settings?.workspace_prune === true,
    idlePinned: pinned.has("workspace_idle_secs"),
    prunePinned: pinned.has("workspace_prune"),
    ...(typeof settings?.workspace_auto_suspend === "boolean" ? {
      automatic: {
        enabled: settings.workspace_auto_suspend,
        time: settings.workspace_idle_digest_at,
        enabledPinned: pinned.has("workspace_auto_suspend"),
        timePinned: pinned.has("workspace_idle_digest_at"),
      },
    } : {}),
  };
}

const pinnedSentence = (pinned, setting) => (pinned ? `${PINNED_BY[setting]} sets this on this machine.` : "");

/** Controls start disabled until the cache or bridge supplies their values. */
export function workspaceLifecyclePanelHtml() {
  return `<div class="panel" data-workspace-lifecycle-setting>
      <h3>${ICON_WORKSPACE}Quiet workspaces</h3>
      <div class="dim" style="font-size:13px;margin-bottom:10px">A workspace with no agent turn, commit or file change for this long is quiet. The daily check sends the Project Builder a report.</div>
      <div data-lifecycle-controls>
        <label class="field-row" style="display:flex;gap:8px;align-items:center">
          <span>Quiet after</span>
          <input type="number" id="workspaceidlehours" min="0" step="any" inputmode="decimal" autocomplete="off" autocapitalize="off" style="width:6em" disabled />
          <span id="workspaceidleunit">hours</span>
        </label>
        <div class="dim" id="workspaceidlepinned" style="font-size:12px"></div>
        <div data-auto-suspend-controls hidden>
          <label class="field-row" style="display:flex;gap:8px;align-items:center;margin-top:8px">
            <input type="checkbox" id="workspaceautosuspend" disabled />
            <span>Suspend quiet workspaces automatically</span>
          </label>
          <div class="dim" id="workspaceautosuspendpinned" style="font-size:12px"></div>
          <label class="field-row" style="display:flex;gap:8px;align-items:center;margin-top:8px">
            <span>Daily check time</span>
            <input type="time" id="workspacechecktime" autocomplete="off" autocapitalize="off" aria-describedby="workspacechecktimezone" required disabled />
          </label>
          <div class="dim" id="workspacechecktimezone" style="font-size:12px">This machine’s local time.</div>
          <div class="dim" id="workspacechecktimepinned" style="font-size:12px"></div>
        </div>
        <label class="field-row" style="display:flex;gap:8px;align-items:center;margin-top:8px">
          <input type="checkbox" id="workspaceprune" disabled />
          <span>Drop build output from quiet workspaces</span>
        </label>
        <div class="dim" style="font-size:12px">node_modules, target, .venv and dist, from a quiet workspace whose work is safe somewhere else. The source stays.</div>
        <div class="dim" id="workspaceprunepinned" style="font-size:12px"></div>
      </div>
      <div class="dim" id="workspacelifecycleolder" style="font-size:13px"></div>
      <div class="dim" id="workspacelifecyclesaved" style="font-size:12px;min-height:16px"></div>
      <div class="adderr" id="workspacelifecycleerr"></div>
    </div>`;
}

/** The panel's elements, found once. */
function panelParts(panel) {
  const find = (selector) => panel.querySelector(selector);
  return {
    controls: find("[data-lifecycle-controls]"),
    hours: find("#workspaceidlehours"),
    unit: find("#workspaceidleunit"),
    prune: find("#workspaceprune"),
    automaticControls: find("[data-auto-suspend-controls]"),
    automatic: find("#workspaceautosuspend"),
    checkTime: find("#workspacechecktime"),
    automaticPinned: find("#workspaceautosuspendpinned"),
    checkTimePinned: find("#workspacechecktimepinned"),
    idlePinned: find("#workspaceidlepinned"),
    prunePinned: find("#workspaceprunepinned"),
    older: find("#workspacelifecycleolder"),
    saved: find("#workspacelifecyclesaved"),
    failed: find("#workspacelifecycleerr"),
  };
}

/** Paint one settings answer onto the panel. */
function paint(parts, settings) {
  const lifecycle = workspaceLifecycleOf(settings);
  parts.controls.hidden = !lifecycle.known;
  parts.older.textContent = lifecycle.known
    ? ""
    : "This machine's bridge is older than these settings. Update it to change them here.";
  if (!lifecycle.known) return;
  parts.hours.value = String(lifecycle.idle.amount);
  parts.hours.dataset.unit = lifecycle.idle.unit;
  parts.unit.textContent = lifecycle.idle.amount === 1 ? SINGULAR[lifecycle.idle.unit] : lifecycle.idle.unit;
  parts.hours.disabled = lifecycle.idlePinned;
  parts.idlePinned.textContent = pinnedSentence(lifecycle.idlePinned, "workspace_idle_secs");
  parts.prune.checked = lifecycle.prune;
  parts.prune.disabled = lifecycle.prunePinned;
  parts.prunePinned.textContent = pinnedSentence(lifecycle.prunePinned, "workspace_prune");
  const automatic = lifecycle.automatic;
  parts.automaticControls.hidden = !automatic;
  parts.automatic.disabled = !automatic || automatic.enabledPinned;
  parts.checkTime.disabled = !automatic?.time || automatic.timePinned;
  if (!automatic) return;
  parts.automatic.checked = automatic.enabled;
  parts.checkTime.value = automatic.time || "";
  parts.automaticPinned.textContent = pinnedSentence(automatic.enabledPinned, "workspace_auto_suspend");
  parts.checkTimePinned.textContent = pinnedSentence(automatic.timePinned, "workspace_idle_digest_at");
}

/** The threshold the field asks for, in the unit it is showing, as the whole
 *  seconds the bridge holds, or null when that is not above zero. */
export function idleSecondsOf(value, unit) {
  const seconds = Math.round(Number(value) * (UNIT_SECONDS[unit] || UNIT_SECONDS.hours));
  return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
}

/**
 * Wire the panel to one machine's caller.
 *
 * Mounting is what reads, so a page that reconnects mounts again. What this
 * device cached of the machine's settings paints first.
 */
export async function mountWorkspaceLifecycleSetting(host, { callRpc, deviceId = "", onSaved } = {}) {
  const panel = host.querySelector("[data-workspace-lifecycle-setting]");
  if (!panel) return;
  const parts = panelParts(panel);
  let painted = false;
  const record = watchSettingsRecord(deviceSettingsAddress(deviceId), (settings) => {
    if (!settings) return;
    paint(parts, settings);
    painted = true;
  }, { owner: panel });

  const save = async (patch) => {
    parts.saved.textContent = "Saving…";
    parts.failed.textContent = "";
    try {
      // Repainted from the ANSWER: what the machine says it holds, pins
      // included, is what the controls show.
      await record.write(await callRpc("settings.set", patch));
      parts.saved.textContent = "Saved";
      onSaved?.();
    } catch (error) {
      await record.read();
      parts.saved.textContent = "";
      parts.failed.textContent = error.message || String(error);
    }
  };

  parts.hours.onchange = async () => {
    const seconds = idleSecondsOf(parts.hours.value, parts.hours.dataset.unit);
    if (seconds === null) {
      await record.read();
      parts.failed.textContent = "Enter a number above zero.";
      return;
    }
    await save({ workspace_idle_secs: seconds });
  };
  parts.prune.onchange = () => save({ workspace_prune: parts.prune.checked });
  parts.automatic.onchange = () => save({ workspace_auto_suspend: parts.automatic.checked });
  parts.checkTime.onchange = async () => {
    if (!parts.checkTime.validity.valid) {
      await record.read();
      parts.failed.textContent = "Enter a time of day.";
      return;
    }
    await save({ workspace_idle_digest_at: parts.checkTime.value });
  };

  try {
    await record.pull(() => callRpc("settings.get"));
  } catch (error) {
    // A machine that cannot be read and was never cached offers no control.
    if (!painted) {
      parts.hours.disabled = true;
      parts.prune.disabled = true;
    }
    parts.failed.textContent = error.message || String(error);
  }
}
