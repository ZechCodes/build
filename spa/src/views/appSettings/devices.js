// Devices & keys is api-backed, so it stays live when every bridge is offline.
import { revokeDevice } from "../../api.js";
import { App } from "../../app.js";
import { retireDevice } from "../../connection.js";
import { confirmAction } from "../../core/confirm.js";
import { isDevelopmentChannel } from "../../core/developmentInstallation.js";
import { isPairingConnecting, onPairingChanged } from "../../core/pendingPairing.js";
import { retainMarkup } from "../../core/retainedMarkup.js";
import { hashFromRoute } from "../../core/router.js";
import { esc } from "../../core/text.js";
import { onDevicesChanged, readCachedDevices, refreshDevices } from "../../devices.js";
import { openAddByUrl } from "../../sheets/addByUrl.js";
import { openAddDevice } from "../../sheets/addDevice.js";

const settingsLinkId = (deviceId) => `device-settings-link-${deviceId}`;

/** One paired machine: what it is called, the key it holds, whether it is
 *  reachable, the way to its own settings, and the way to unpair it. The link
 *  is minted by the router, like every other link in the app. */
const deviceRowHtml = (device) => `
        <div class="projrow" data-patch-key="${esc(device.id)}"><span class="pname">${esc(device.name)}</span>
          <span class="ppath mono" title="${esc(device.fingerprint)}">${esc(device.fingerprint.slice(0, 16))}…</span>
          <span class="dim"><span class="dot" style="background:${device.status === "online" ? "var(--green)" : "var(--dim)"}"></span> ${esc(isPairingConnecting(device) ? "connecting…" : device.status)}</span>
          <a class="btn mini devsettings" href="${esc(hashFromRoute({ name: "device", id: device.id }))}" id="${esc(settingsLinkId(device.id))}" aria-label="Settings for ${esc(device.name)}">Settings…</a>
          <button class="btn mini revoke" data-id="${esc(device.id)}" aria-label="Revoke ${esc(device.name)}">Revoke</button></div>`;

const noDevicesHtml = () => `<div class="dim">No devices yet. ${isDevelopmentChannel()
  ? "Add a source-built dev bridge only after pairing is separately authorized."
  : 'Install the bridge from <a href="#/account/settings/downloads">Downloads</a>, then add it with its pairing code.'}</div>`;

const confirmRevoke = (device) => confirmAction({
  title: `Revoke ${device.name}?`,
  warnings: ["This device must be paired again before it can reconnect."],
  actions: ["Revoke this device's access to your account.", "Close its active connection and remove its local session data."],
  confirmLabel: "Revoke device",
  danger: true,
});

export function mountDevicesSettings({ root, registerDispose, isCurrent }) {
  root.innerHTML = `
    <div class="panel">
      <p class="settings-intro">Compare the fingerprint with the one your bridge printed. Each device's own settings — its projects, its folder, how agents run there — live on its page.</p>
      <div id="devlist"><span class="dim">loading…</span></div>
      <div class="addproj"><button class="btn primary" id="adddev">Add a device…</button><button class="btn" id="addurl">Add by URL…</button></div>
      <div class="adderr" id="deverr" role="alert"></div>
    </div>`;
  const list = root.querySelector("#devlist");
  const refusal = root.querySelector("#deverr");
  const retain = retainMarkup(list);
  let closePairing = null;

  const paint = () => {
    if (isCurrent()) retain(App.devices.map(deviceRowHtml).join("") || noDevicesHtml());
  };
  const say = (words) => { if (isCurrent()) refusal.textContent = words; };
  // A failed pull says nothing about the cached list already on screen.
  const refresh = () => refreshDevices().then(() => say(""), (error) => say(error.message));

  list.onclick = async ({ target }) => {
    const button = target.closest(".revoke");
    const device = button && App.devices.find((item) => item.id === button.dataset.id);
    if (!device || !(await confirmRevoke(device))) return;
    button.disabled = true;
    say("");
    try {
      await revokeDevice(device.id);
      // A device the account no longer has cannot be asked anything: its
      // drafts, its cached reads, its link and its session go with it.
      retireDevice(device.id);
      await refresh();
    } catch (error) {
      say(error.message);
      button.disabled = false;
    }
  };
  // A device just approved here is "connecting…" until it lands or its wait
  // runs out, and its row says which.
  const stops = [onDevicesChanged(paint), onPairingChanged(paint)];
  registerDispose(() => {
    stops.forEach((stop) => stop());
    closePairing?.();
  });
  const pairWith = (open) => () => {
    closePairing?.();
    closePairing = open(refresh);
  };
  root.querySelector("#adddev").onclick = pairWith(openAddDevice);
  root.querySelector("#addurl").onclick = pairWith(openAddByUrl);
  paint();
  void readCachedDevices();
  void refresh();
}
