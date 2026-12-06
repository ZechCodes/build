import { App, go, markRoute } from "../app.js";
import { esc } from "../core/text.js";
import { onDeviceStateChanged } from "../core/deviceContexts.js";
import { renderSettings } from "./settings.js";
import { renderDeviceSettings } from "./deviceSettings.js";
import { renderArchive } from "./archive.js";
import { renderEnvironmentsSettings } from "./environmentsSettings.js";

import { onDevicesChanged, paintDevicePicker, readCachedDevices } from "../devices.js";
import { bridgeUpdateNotifies, bridgeUpdateStatus, onBridgeUpdatesChanged } from "../core/bridgeUpdates.js";

const ACCOUNT_PANELS = Object.assign(Object.create(null), { archive: renderArchive, environments: renderEnvironmentsSettings });
const accountPanelOf = hash => hash.startsWith("#/account/") && ACCOUNT_PANELS[hash.slice(10)] ? hash.slice(10) : null;

export function isSettingsRoute(route) {
  return route.name === "device" || route.name === "account";
}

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
  scrim.innerHTML = `<section class="settings-modal" role="dialog" aria-modal="true" aria-label="Settings">
    <header><h2>Settings</h2><button class="btn" data-settings-close aria-label="Close settings">✕</button></header>
    <nav class="settings-sidebar" aria-label="Settings sections"></nav>
    <div class="settings-content"></div>
  </section>`;
  document.body.appendChild(scrim);
  background.inert = true;
  document.body.classList.add("settings-open");
  let disposePanel = null;
  let generation = 0;
  let selected = App.route.name === "device" ? App.route.id : ACCOUNT_PANELS[App.route.page] ? App.route.page : null;
  const content = scrim.querySelector(".settings-content");
  const sidebar = scrim.querySelector("nav");
  const close = () => go(returnRoute);
  let sidebarHtml = null;
  const focusedSidebarEntry = () => {
    if (!sidebar.contains(document.activeElement)) return null;
    if (document.activeElement.matches("[data-local]")) return { kind: "local" };
    if (document.activeElement.dataset.settingsAccount) return { kind: document.activeElement.dataset.settingsAccount };
    return document.activeElement.dataset.settingsDevice
      ? { kind: "device", id: document.activeElement.dataset.settingsDevice }
      : null;
  };
  const restoreSidebarFocus = (entry) => {
    if (entry?.kind === "local") sidebar.querySelector("[data-local]")?.focus();
    if (ACCOUNT_PANELS[entry?.kind]) sidebar.querySelector(`[data-settings-account="${entry.kind}"]`)?.focus();
    if (entry?.kind === "device") {
      [...sidebar.querySelectorAll("[data-settings-device]")]
        .find((button) => button.dataset.settingsDevice === entry.id)
        ?.focus();
    }
  };
  const paintSidebar = () => {
    const html = `<button class="btn" data-local ${selected === null ? 'aria-current="page"' : ""}>Local settings</button>
      <a class="btn settings-environments" data-settings-account="environments" href="#/account/environments" ${selected === "environments" ? 'aria-current="page"' : ""}>Environments</a>
      <h3>Devices</h3>${App.devices.map((device) => {
        const update = device.status === "online" && bridgeUpdateNotifies(bridgeUpdateStatus(device.id));
        return `<button class="btn${update ? " has-bridge-update" : ""}" data-settings-device="${esc(device.id)}" ${selected === device.id ? 'aria-current="page"' : ""}>${esc(device.name)}<small>${esc(device.status)}${update ? '<span class="bridge-update-sidebar-note">Update available</span>' : ""}</small>${update ? '<span class="bridge-update-dot" aria-hidden="true"></span>' : ""}</button>`;
      }).join("")}
      ${App.devices.length ? "" : '<p class="dim">No paired devices</p>'}
      <a class="btn settings-archive" data-settings-account="archive" href="#/account/archive" ${selected === "archive" ? 'aria-current="page"' : ""}>Archived work</a>`;
    if (sidebarHtml === html) return;
    const focusedEntry = focusedSidebarEntry();
    sidebarHtml = html;
    sidebar.innerHTML = html;
    sidebar.querySelector("[data-local]").onclick = () => void select(null);
    sidebar.querySelectorAll("[data-settings-device]").forEach((button) => {
      button.onclick = () => void select(button.dataset.settingsDevice);
    });
    restoreSidebarFocus(focusedEntry);
  };
  const renderSelectedPanel = async (deviceId, options, current) => {
    if (deviceId === null) return renderSettings(options);
    if (ACCOUNT_PANELS[deviceId]) return ACCOUNT_PANELS[deviceId](options);
    await readCachedDevices();
    if (generation !== current) return;
    return renderDeviceSettings(options);
  };
  const select = async (deviceId) => {
    const current = ++generation;
    disposePanel?.();
    disposePanel = null;
    selected = deviceId;
    const route = deviceId === null
      ? { name: "account", page: "settings" }
      : ACCOUNT_PANELS[deviceId]
        ? { name: "account", page: deviceId }
        : { name: "device", id: deviceId };
    markRoute(route);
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
      onDevicesChanged: () => {
        paintDevicePicker();
        paintSidebar();
      },
      onDeviceDeactivated: () => void select(null),
    };
    try {
      await renderSelectedPanel(deviceId, options, current);
      if (generation === current) paintSidebar();
    } catch (error) {
      if (generation === current) content.innerHTML = `<p role="alert">${esc(error.message)}</p>`;
    }
  };
  scrim.querySelector("[data-settings-close]").onclick = close;
  scrim.onclick = (event) => {
    if (event.target === scrim) close();
    const link = event.target.closest("a[href]");
    if (!link) return;
    if (link.hash === "#/account/settings") {
      event.preventDefault();
      void select(null);
    } else if (accountPanelOf(link.hash)) {
      event.preventDefault();
      void select(accountPanelOf(link.hash));
    } else if (link.classList.contains("devsettings")) {
      event.preventDefault();
      const deviceId = decodeURIComponent(link.hash.split("/")[2]);
      void select(deviceId);
    }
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
  const stopReturningFocus = restoreProjectRowFocus(scrim, returnTriggerId);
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

// The returned panel reads its rows asynchronously. Restore the row once it
// exists, provided focus is still on the modal's initial close control.
function restoreProjectRowFocus(scrim, id) {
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
