// Where new work starts, and what it starts with. Every paired machine is in
// the inbox and the projects rail; the creation device is the one that takes
// new projects and captures, and the agent defaults read its catalog.
import { App } from "../../app.js";
import { chooseCreationDevice } from "../../connection.js";
import { onDeviceStateChanged } from "../../core/deviceContexts.js";
import { creationDeviceId, deviceNameOf, homeDeviceId } from "../../core/devicePolicy.js";
import { harnessDefaultsPanelHtml, mountHarnessDefaults } from "../../core/harnessDefaults.js";
import { deviceCatalog } from "../../core/inboxDevices.js";
import { EMPTY_CATALOG } from "../../core/modelCatalog.js";
import { normalizeModelCatalog } from "../../core/modelPicker.js";
import { deviceModelsAddress, watchSettingsRecord } from "../../core/settingsRecords.js";
import { esc } from "../../core/text.js";
import { onDevicesChanged, readCachedDevices } from "../../devices.js";

/** The paired machines, as the creation choice offers them: the account's own
 *  list, in its own order, with the machine creation goes to today shown. */
function creationDeviceOptionsHtml(devices, chosenId) {
  const options = devices
    .map((device) => `<option value="${esc(device.id)}"${device.id === chosenId ? " selected" : ""}>${esc(device.name)}</option>`)
    .join("");
  return options || '<option value="">No devices yet</option>';
}

/** The machine the control shows: the one the account picked, while the account
 *  still has it. A picked machine that is merely away is still the machine new
 *  work is meant for; only a pick the list no longer carries falls back to
 *  whoever is taking the work today. */
function shownCreationDevice(devices, pickedId) {
  const picked = devices.find((device) => device.id === pickedId);
  return picked?.id || homeDeviceId(devices, pickedId);
}

/** Where new work is going while the machine the account picked is away.
 *  Nothing to say while that machine is the one taking the work; said plainly
 *  when it is not, because a control that names one machine and means another
 *  is a control nobody can act on. */
function creationFallbackNote(devices, shownId) {
  const shown = devices.find((device) => device.id === shownId);
  if (!shown || shown.status === "online") return "";
  const landing = deviceNameOf(devices, homeDeviceId(devices, shownId));
  return landing
    ? `${shown.name} is offline; new work goes to ${landing} until it returns.`
    : `${shown.name} is offline; new work waits until a device is back.`;
}

/**
 * The one control for home: which machine new projects and captures go to.
 *
 * Mounted once the account list has been read, since the list is what it
 * offers — and painted again whenever what it says could have changed. Both
 * halves are one function of (the account list, the pick), so the note can
 * never be about a machine the select is not showing: picking another machine
 * repaints from the new pick, and a machine going or coming back repaints from
 * the list, the way every other surface that greys what a lost machine holds
 * is told (core/deviceContexts.js). The listener is this page's teardown.
 */
function mountCreationDevice(root, registerDispose) {
  const $ = (selector) => root.querySelector(selector);
  const select = $("#creationdev");
  if (!select) return;
  let offered = null; // the options last painted, so a repaint that says the
  // same thing never rebuilds a list the reader may have open
  const paint = (pickedId) => {
    const shownId = shownCreationDevice(App.devices, pickedId);
    const options = creationDeviceOptionsHtml(App.devices, shownId);
    if (options !== offered) {
      offered = options;
      select.innerHTML = options;
    }
    select.disabled = App.devices.length === 0;
    const note = $("#creationfallback");
    if (note) note.textContent = creationFallbackNote(App.devices, shownId);
  };
  paint(App.selectedDeviceId);
  select.onchange = () => {
    chooseCreationDevice(select.value);
    paint(select.value);
  };
  const repaint = () => paint(App.selectedDeviceId);
  const stopWatchingState = onDeviceStateChanged(repaint);
  const stopWatchingDevices = onDevicesChanged(repaint);
  registerDispose(() => {
    stopWatchingState();
    stopWatchingDevices();
  });
}

/** A model and effort per harness, and the harness new work starts on, read from
 *  the creation device's own catalog and saved on every change. What a PROJECT
 *  agent starts on is the machine's, asked on its own page. */
function mountAgentDefaults(root, isCurrent) {
  let shownDeviceId;
  let record = null;
  const follow = () => {
    const deviceId = creationDeviceId(App.devices, App.selectedDeviceId);
    if (deviceId === shownDeviceId) return;
    record?.dispose();
    record = null;
    shownDeviceId = deviceId;
    if (!deviceId) return mountHarnessDefaults(root, { catalog: EMPTY_CATALOG });
    record = watchSettingsRecord(deviceModelsAddress(deviceId), (catalog) => {
      if (!isCurrent()) return;
      mountHarnessDefaults(root, { catalog: catalog ? normalizeModelCatalog(catalog, deviceId) : EMPTY_CATALOG });
    });
    void deviceCatalog(deviceId);
  };
  follow();
  return { follow, dispose: () => record?.dispose() };
}

export function mountNewWorkSettings({ root, registerDispose, isCurrent }) {
  root.innerHTML = `
    <div class="panel">
      <h2>Creation device</h2>
      <p class="settings-intro">The inbox and the projects rail show every device. This is the one that takes new work.</p>
      <div class="field">
        <label for="creationdev">New projects and captures go to</label>
        <select id="creationdev" disabled><option>loading…</option></select>
        <div class="dim" id="creationfallback" role="status"></div>
      </div>
    </div>
    ${harnessDefaultsPanelHtml({ heading: "h2", title: "Browser agent defaults", icon: "" })}`;
  mountCreationDevice(root, registerDispose);
  const defaults = mountAgentDefaults(root, isCurrent);
  root.querySelector("#creationdev").addEventListener("change", defaults.follow);
  const stops = [onDevicesChanged(defaults.follow), onDeviceStateChanged(defaults.follow), defaults.dispose];
  registerDispose(() => stops.forEach((stop) => stop()));
  void readCachedDevices();
}
