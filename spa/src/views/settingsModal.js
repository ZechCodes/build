// A device's settings, in an overlay over the page the reader was on.
import { App, go, markRoute } from "../app.js";
import { esc } from "../core/text.js";
import { appSettingsRoute } from "../core/appSettingsRoute.js";
import { onDeviceStateChanged } from "../core/deviceContexts.js";
import { hashFromRoute } from "../core/router.js";
import { leaveDeviceSettings } from "../core/settingsHistory.js";
import { renderDeviceSettings } from "./deviceSettings.js";
import { onDevicesChanged, readCachedDevices } from "../devices.js";
import { bridgeUpdateNotifies, bridgeUpdateStatus, onBridgeUpdatesChanged } from "../core/bridgeUpdates.js";

export function isSettingsRoute(route) {
  return route.name === "device";
}

function deviceEntryHtml(device, selected) {
  const update = device.status === "online" && bridgeUpdateNotifies(bridgeUpdateStatus(device.id));
  return `<button class="btn${update ? " has-bridge-update" : ""}" data-settings-device="${esc(device.id)}" ${selected === device.id ? 'aria-current="page"' : ""}>${esc(device.name)}<small>${esc(device.status)}${update ? '<span class="bridge-update-sidebar-note">Update available</span>' : ""}</small>${update ? '<span class="bridge-update-dot" aria-hidden="true"></span>' : ""}</button>`;
}

const sidebarEntriesHtml = (selected) => `<h3>Devices</h3>${App.devices.map((device) => deviceEntryHtml(device, selected)).join("")}
      ${App.devices.length ? "" : '<p class="dim">No paired devices</p>'}
      <a class="btn settings-app" id="device-settings-app-link" data-settings-app href="${esc(hashFromRoute(appSettingsRoute()))}">App settings</a>`;

/**
 * Settings owns an overlay; the page behind it stays mounted and running.
 *
 * "Over" has to mean it. The reader pressed Settings from somewhere, and that
 * somewhere — its rail, its console sessions, its scroll, every read it holds —
 * is still theirs when they close. So this returns its own teardown rather than
 * claiming `App.viewDispose`: that slot belongs to the page underneath, which
 * never went away and must not be torn down by a modal opening over it.
 */
export function renderSettingsModal(returnRoute = { name: "inbox" }, { returnTriggerId } = {}) {
  const previousFocus = document.activeElement;
  const background = document.querySelector("#shell") || document.querySelector("#root");
  const wasInert = background.inert;
  const scrim = document.createElement("div");
  scrim.className = "settings-scrim";
  scrim.innerHTML = `<section class="settings-modal" role="dialog" aria-modal="true" aria-label="Device settings">
    <header><h2>Device settings</h2><button class="btn" data-settings-close aria-label="Close settings">✕</button></header>
    <nav class="settings-sidebar" aria-label="Settings"></nav>
    <div class="settings-content"></div>
  </section>`;
  document.body.appendChild(scrim);
  background.inert = true;
  document.body.classList.add("settings-open");
  let disposePanel = null;
  let generation = 0;
  let selected = App.route.id;
  const content = scrim.querySelector(".settings-content");
  const sidebar = scrim.querySelector("nav");
  const close = () => { if (!leaveDeviceSettings()) go(returnRoute); };
  let sidebarHtml = null;
  const focusedSidebarEntry = () => {
    const { activeElement } = document;
    if (!sidebar.contains(activeElement)) return () => null;
    if (activeElement.matches("[data-settings-app]")) return () => sidebar.querySelector("[data-settings-app]");
    const id = activeElement.dataset.settingsDevice;
    return () => [...sidebar.querySelectorAll("[data-settings-device]")].find((button) => button.dataset.settingsDevice === id);
  };
  const paintSidebar = () => {
    const html = sidebarEntriesHtml(selected);
    if (sidebarHtml === html) return;
    const findFocused = focusedSidebarEntry();
    sidebarHtml = html;
    sidebar.innerHTML = html;
    sidebar.querySelectorAll("[data-settings-device]").forEach((button) => {
      button.onclick = () => void select(button.dataset.settingsDevice);
    });
    findFocused()?.focus();
  };
  const select = async (deviceId) => {
    const current = ++generation;
    disposePanel?.();
    disposePanel = null;
    selected = deviceId;
    markRoute({ name: "device", id: deviceId });
    paintSidebar();
    content.className = "settings-content";
    content.scrollTop = 0;
    const panel = document.createElement("div");
    content.replaceChildren(panel);
    const options = {
      root: panel,
      deviceId,
      embedded: true,
      registerDispose: (dispose) => { if (generation === current) disposePanel = dispose; else dispose(); },
      isCurrent: () => generation === current,
      onDeviceDeactivated: () => void go(appSettingsRoute("devices"), { replaceEntry: true }),
    };
    try {
      await readCachedDevices();
      if (generation !== current) return;
      await renderDeviceSettings(options);
      if (generation === current) paintSidebar();
    } catch (error) {
      if (generation === current) content.innerHTML = `<p role="alert">${esc(error.message)}</p>`;
    }
  };
  scrim.querySelector("[data-settings-close]").onclick = close;
  scrim.onclick = (event) => {
    if (event.target === scrim) close();
  };
  const onKeydown = (event) => {
    const nested = [...document.querySelectorAll(".modal-scrim")].at(-1) || document.querySelector("#scrim.show");
    if (event.key === "Tab") trapFocus(nested || scrim, event);
    if (nested || event.key !== "Escape") return;
    event.stopImmediatePropagation();
    close();
  };
  document.addEventListener("keydown", onKeydown, true);
  const unsubscribeState = onDeviceStateChanged(paintSidebar);
  const unsubscribeDevices = onDevicesChanged(paintSidebar);
  const unsubscribeUpdates = onBridgeUpdatesChanged(paintSidebar);
  const stopReturningFocus = restoreTriggerFocus(scrim, returnTriggerId);
  void readCachedDevices();
  const dispose = () => {
    generation += 1;
    disposePanel?.();
    unsubscribeState();
    unsubscribeDevices();
    unsubscribeUpdates();
    stopReturningFocus?.();
    document.removeEventListener("keydown", onKeydown, true);
    background.inert = wasInert;
    document.body.classList.remove("settings-open");
    scrim.remove();
    if (previousFocus?.isConnected) previousFocus.focus();
  };
  void select(selected);
  scrim.querySelector("[data-settings-close]").focus();
  return dispose;
}

// The returned panel reads its rows asynchronously. Restore the control once it
// exists, provided focus is still on the modal's initial close control.
function restoreTriggerFocus(scrim, id) {
  if (!id) return;
  const close = scrim.querySelector("[data-settings-close]");
  const observer = new MutationObserver(() => {
    if (document.activeElement !== close) return observer.disconnect();
    const trigger = document.getElementById(id);
    if (!scrim.contains(trigger)) return;
    const archived = trigger.closest("details");
    if (archived) archived.open = true;
    trigger.focus();
    observer.disconnect();
  });
  observer.observe(scrim, { childList: true, subtree: true });
  return () => observer.disconnect();
}

function trapFocus(container, event) {
  const controls = [...container.querySelectorAll('button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled])')]
    .filter((node) => !node.hidden && node.getClientRects().length);
  const first = controls[0];
  const last = controls.at(-1);
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last?.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first?.focus();
  } else if (!container.contains(document.activeElement)) {
    event.preventDefault();
    first?.focus();
  }
}
