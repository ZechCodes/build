// One machine's settings: what the account and this browser keep about it, and
// how agents run there.
//
// Every category stands in the page at once and one of them is shown, so moving
// between them keeps what is typed and the connection. All of it paints from the
// cache: a machine that is away shows its saved values, and one line at the top
// says so, with the way back on.
import { $ } from "../dom.js";
import { deviceOfflineText, esc } from "../core/text.js";
import { deviceOfflineNotice } from "../core/deviceNotice.js";
import { contextFor, knownDeviceContext } from "../core/deviceContexts.js";
import { mountWebhookSettings } from "../core/webhookPanel.js";
import { App } from "../app.js";
import { onDevicesChanged } from "../devices.js";
import { devicePanelHostsHtml, standUpDevicePanels } from "./devicePanels.js";
import { deviceSettingsAddress, watchSettingsRecord } from "../core/settingsRecords.js";
import { mountBridgeUpdatePanel } from "../core/bridgeUpdatePanel.js";
import { scopedCompactionEditorHtml, mountScopedCompactionEditor } from "../core/scopedCompactionEditor.js";
import { mountHttpTransportControls } from "../core/httpTransportControls.js";
import { settingsConnection } from "./deviceSettings/settingsConnection.js";
import { deactivateDeviceHtml, mountDeactivateDevice } from "./deviceSettings/deactivate.js";
import { deviceLabelHtml, mountDeviceLabel } from "./deviceSettings/labelForm.js";
import { mountProjectList, projectsHtml } from "./deviceSettings/projects.js";
import { mountProjectsFolder } from "./deviceSettings/projectsFolder.js";

const categoryHtml = (id, html) => `<div data-settings-category="${id}">${html}</div>`;

const titleHtml = (name) => `<a class="btn mini" href="#/account/settings">Local settings</a>
    <div class="board-head"><div><h1 id="device-settings-title">${esc(name)} settings</h1><p>How agents run on this machine.</p></div></div>`;

const pageHtml = ({ name }, embedded) => `
    ${embedded ? "" : titleHtml(name)}
    <div class="device-settings-notice">
      <p id="device-settings-status" role="status" aria-live="polite"></p>
      <button class="btn mini" id="device-settings-retry" hidden>Retry</button>
    </div>
    ${categoryHtml("general", deviceLabelHtml(name))}
    ${categoryHtml("projects", projectsHtml(name))}
    ${categoryHtml("connection", '<div class="panel" id="device-http-transport"></div>')}
    <div id="device-bridge-panels">${devicePanelHostsHtml()}</div>
    ${categoryHtml("compaction", scopedCompactionEditorHtml({ scope: "device", prefix: "device-compaction" }))}
    ${categoryHtml("webhooks", '<div id="device-webhooks-panel"></div>')}
    ${categoryHtml("updates", '<div id="device-updates-panel"></div>')}
    ${categoryHtml("remove", deactivateDeviceHtml())}`;

/** How long the page says it is connecting before it offers Retry. It goes on
 *  waiting for the machine after that. */
const CONNECTING_MS = 10_000;

const NOT_FOUND = '<div class="board-head"><h1>Device not found</h1></div><p>This device is no longer paired with your account.</p><a class="btn" href="#/account/settings">Account settings</a>';

/** Show one category of the settings standing in `root`. */
export function showDeviceCategory(root, category) {
  for (const host of root.querySelectorAll("[data-settings-category]")) {
    host.hidden = host.dataset.settingsCategory !== category;
  }
  const notice = root.querySelector(".device-settings-notice");
  if (notice) notice.hidden = category === "connection";
}

/** `category` is the one shown, or every one when it is not given. */
export async function renderDeviceSettings(options = {}) {
  const { root = $("#root"), deviceId = App.route.id, embedded = false, category } = options;
  const device = App.devices.find((item) => item.id === deviceId);
  root.classList.add("device-settings");
  if (!device) {
    root.innerHTML = NOT_FOUND;
    return;
  }
  root.innerHTML = pageHtml(device, embedded);
  if (category) showDeviceCategory(root, category);
  await mountDevice(root, device, options);
}

function mountDevice(root, device, { onDeviceDeactivated, registerDispose = (dispose) => { App.viewDispose = dispose; } }) {
  const { id } = device;
  let { name } = device;
  let active = true;
  const stops = [];
  const deviceName = () => name;
  const isActive = () => active;
  const notice = connectionNotice(root);

  const connection = settingsConnection(id, {
    refusal: () => deviceOfflineText(name),
    onLost: () => {
      folder.closeBrowser();
      folder.allowChange();
      notice.say("Device disconnected. Bring it online, then retry.", { retry: true });
    },
  });
  const release = () => {
    if (!active) return;
    active = false;
    connection.close();
    for (const stop of stops.splice(0)) stop();
  };
  const folder = mountProjectsFolder(root, {
    deviceId: id, deviceName, connection, isActive, write: (settings) => record.write(settings),
  });
  const record = watchSettingsRecord(deviceSettingsAddress(id), (settings) => {
    if (active && settings) folder.show(settings.projects_dir);
  });
  const label = mountDeviceLabel(root, { ...device, isActive });
  mountDeactivateDevice(root, { id, deviceName, isActive, release });
  const callRpc = connection.call;
  const compaction = mountScopedCompactionEditor(root, { scope: "device", prefix: "device-compaction", deviceId: id, callRpc });
  const loadCatalog = () => connection.whenOpen(() => knownDeviceContext(id).modelCatalog({ quiet: false }));
  const panels = bridgePanels(root, { device, deviceName, callRpc, loadCatalog });
  const webhooks = mountDeviceWebhooks(root.querySelector("#device-webhooks-panel"), id);
  stops.push(
    mountProjectList(root, id),
    mountHttpTransportControls(root.querySelector("#device-http-transport"), id),
    () => webhooks.dispose(),
    () => compaction.dispose(),
    () => record.dispose(),
    folder.closeBrowser,
    panels.dispose,
    onDevicesChanged((devices) => {
      const current = devices.find((item) => item.id === id);
      if (!current) {
        release();
        showDeactivated(root, onDeviceDeactivated, id);
        return;
      }
      name = current.name;
      showName(root, name);
      label.show(name);
    }),
  );
  registerDispose(release);

  /** `onWaiting` hears that the machine has no session to ask on yet. */
  const connect = async (onWaiting) => {
    let sayUnreached;
    const opened = connection.open({
      onWaiting: () => {
        sayUnreached = setTimeout(() => {
          folder.showMissing("Unavailable");
          notice.say(deviceOfflineNotice(id), { retry: true });
        }, contextFor(id)?.blocked ? 0 : CONNECTING_MS);
        onWaiting();
      },
    }).finally(() => clearTimeout(sayUnreached));
    const current = connection.holding();
    notice.say("Connecting…");
    folder.allowChange();
    try {
      await opened;
      if (!current()) return;
      folder.allowChange();
      await record.pull(async () => {
        const settings = await callRpc("settings.get");
        if (!current()) throw new Error("The device connection changed.");
        return settings;
      });
      if (current()) notice.say("");
    } catch (error) {
      if (!current()) return;
      connection.close();
      folder.allowChange();
      folder.showMissing("Unavailable");
      notice.say(error.message, { retry: true });
    }
  };
  // The panels ask as soon as they stand, and what they ask waits for the
  // connection, so it is opened before them. The page is drawn once the machine
  // has answered, or has turned out to be one to wait for.
  const start = () => {
    const drawn = new Promise((done) => { void connect(done).then(done); });
    panels.standUp();
    return drawn;
  };
  notice.onRetry(start);
  const refused = whyNothingCanBeAsked(device);
  if (!refused) return start();
  folder.showMissing(refused.path);
  notice.say(refused.words, { retry: refused.retry });
  panels.standUp();
  return undefined;
}

/** The page's one line about its connection. */
function connectionNotice(root) {
  const status = root.querySelector("#device-settings-status");
  const retry = root.querySelector("#device-settings-retry");
  return {
    say(words, { retry: offered = false } = {}) {
      status.textContent = words;
      retry.hidden = !offered;
    },
    onRetry(again) { retry.onclick = () => void again(); },
  };
}

function showName(root, name) {
  const title = root.querySelector("#device-settings-title");
  if (title) title.textContent = `${name} settings`;
  root.querySelector("#device-projects-device-name").textContent = name;
}

/** The panels the bridge owns. Standing them up again starts them from what the
 *  machine says now, not from the last connection's refusal. */
function bridgePanels(root, { device, deviceName, callRpc, loadCatalog }) {
  const updatesHost = root.querySelector("#device-updates-panel");
  let stops = [];
  const dispose = () => {
    for (const stop of stops.splice(0)) stop?.();
    updatesHost.innerHTML = "";
  };
  const standUp = () => {
    dispose();
    stops = [
      mountBridgeUpdatePanel(updatesHost, { deviceId: device.id, callRpc }),
      standUpDevicePanels({ bridgeHost: root.querySelector("#device-bridge-panels"), callRpc, device, deviceName, loadCatalog }),
    ];
  };
  return { standUp, dispose };
}

/** Webhooks paint from the cache whether or not this page's own session is up;
 *  they ask through the device's shared context, which waits for its greeting. */
function mountDeviceWebhooks(host, deviceId) {
  const context = { deviceId, rpc: (...asked) => knownDeviceContext(deviceId).rpc(...asked) };
  const unsupportedHtml = '<p class="dim">Webhooks appear here once this device’s bridge supports them.</p>';
  return mountWebhookSettings(host, { context, framed: true, unsupportedHtml });
}

function showDeactivated(root, onDeviceDeactivated, deviceId) {
  if (onDeviceDeactivated) onDeviceDeactivated(deviceId);
  else root.innerHTML = '<div class="board-head"><h1>Device deactivated</h1></div><p>This device must be paired again before it can reconnect.</p><a class="btn" href="#/account/settings">Local settings</a>';
}

/**
 * Why this machine can be asked nothing at all, before a socket is opened for
 * it, or null. A machine the account calls offline is a wait, so it keeps the
 * way back on. A bridge speaking an API major no adapter here claims would
 * answer in the same shape again, so it is offered no Retry: the fix is on one
 * side or the other, which is what the notice says.
 */
function whyNothingCanBeAsked(device) {
  if (device.status !== "online")
    return { path: "Unavailable while offline", words: "This device is offline, so these are its last saved settings. Bring this device online, then retry to change them.", retry: true };
  if (contextFor(device.id)?.unsupported)
    return { path: "Unavailable", words: deviceOfflineNotice(device.id), retry: false };
  return null;
}
