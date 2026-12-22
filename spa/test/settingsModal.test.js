// @vitest-environment jsdom
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
const { App, go, markRoute, device, listeners, deviceListeners } = vi.hoisted(() => ({
  App: { route: { name: "device", id: "a" }, devices: [], viewDispose: null },
  go: vi.fn(), markRoute: vi.fn(), device: vi.fn(), listeners: new Set(), deviceListeners: new Set(),
}));
vi.mock("../src/app.js", () => ({ App, go, markRoute }));
vi.mock("../src/devices.js", () => ({
  readCachedDevices: async () => App.devices,
  onDevicesChanged: (listener) => {
    deviceListeners.add(listener);
    return () => deviceListeners.delete(listener);
  },
}));
vi.mock("../src/views/deviceSettings.js", () => ({ renderDeviceSettings: device }));
vi.mock("../src/core/deviceContexts.js", () => ({ onDeviceStateChanged: (listener) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
} }));
import { isSettingsRoute, renderSettingsModal } from "../src/views/settingsModal.js";
import { bridgeUpdateStatus, rememberBridgeUpdateStatus, trackBridgeUpdateDevices } from "../src/core/bridgeUpdates.js";
import { wipeCache } from "../src/core/localCache.js";
globalThis.indexedDB = new IDBFactory();
globalThis.IDBKeyRange = IDBKeyRange;
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
// The modal hands its teardown BACK rather than claiming App.viewDispose: that
// slot belongs to the page underneath, which stays mounted while settings are
// open. So each case holds the handle the app holds.
let closeModal = null;
const openModal = (returnRoute) => {
  closeModal = renderSettingsModal(returnRoute);
};
beforeEach(async () => {
  vi.clearAllMocks();
  await wipeCache();
  deviceListeners.clear();
  document.body.innerHTML = '<div id="shell"><main id="root">Workspace content</main></div><div id="scrim"></div>';
  App.devices = [{ id: "a", name: "Laptop", status: "online" }, { id: "b", name: "Server", status: "offline" }];
  App.route = { name: "device", id: "a" };
  device.mockImplementation(async ({ root, deviceId }) => { root.textContent = deviceId; });
});
afterEach(() => { closeModal?.(); closeModal = null; App.viewDispose?.(); App.viewDispose = null; });
describe("settings modal", () => {
  it("marks the device with a release in the settings sidebar", async () => {
    trackBridgeUpdateDevices(App.devices);
    openModal();
    await rememberBridgeUpdateStatus("a", {
      running_version: "0.2.0", platform: "linux-x86_64", development_build: false,
      latest_release: { version: "0.3.0", tag: "bridge-v0.3.0", published_at: null },
      last_checked_at: "2026-09-23T12:00:00Z", state: "available", last_error: null,
      update_available: true, can_install: true,
    });
    await vi.waitFor(() => expect(document.querySelector('[data-settings-device="a"] .bridge-update-dot')).toBeTruthy());
    expect(document.querySelector('[data-settings-device="a"]').textContent).toContain("Update available");
    expect(document.querySelector('[data-settings-device="b"] .bridge-update-dot')).toBeNull();
  });
  it("does not mark a development build in the settings sidebar", async () => {
    trackBridgeUpdateDevices(App.devices);
    openModal();
    await rememberBridgeUpdateStatus("a", {
      running_version: "0.2.0", platform: "linux-x86_64", development_build: true,
      latest_release: { version: "0.3.0", tag: "bridge-v0.3.0", published_at: null },
      last_checked_at: "2026-09-23T12:00:00Z", state: "available", last_error: null,
      update_available: true, can_install: false, can_replace_development_build: true,
    });
    await vi.waitFor(() => expect(bridgeUpdateStatus("a")?.development_build).toBe(true));
    await flush();
    expect(document.querySelector('[data-settings-device="a"] .bridge-update-dot')).toBeNull();
    expect(document.querySelector('[data-settings-device="a"]').textContent).not.toContain("Update available");
  });
  it("lists devices and the way to App settings over the existing surface, returning on close", async () => {
    const returnRoute = { name: "workspace", deviceId: "a", workspaceId: "w1" };
    openModal(returnRoute);
    await flush();
    expect(document.querySelector("[data-settings-app]").getAttribute("href")).toBe("#/account/settings");
    expect(document.querySelectorAll('[data-settings-device]')).toHaveLength(2);
    expect(document.querySelector('#root').textContent).toBe("Workspace content");
    expect(document.querySelector('#shell').inert).toBe(true);
    document.querySelector('[data-settings-close]').click();
    expect(go).toHaveBeenCalledWith(returnRoute);
    closeModal(); closeModal = null;
    expect(document.querySelector('.settings-scrim')).toBeNull();
    expect(document.querySelector('#shell').inert).toBeFalsy();
    expect(listeners.size).toBe(0);
  });
  it("disposes a device panel when switching and isolates its late results", async () => {
    const dispose = vi.fn();
    const answers = new Map();
    device.mockImplementation(({ root, deviceId, registerDispose, isCurrent }) => {
      registerDispose(dispose);
      return new Promise((resolve) => answers.set(deviceId, () => {
        root.textContent = `Device ${deviceId}`;
        resolve(isCurrent());
      }));
    });
    openModal();
    await vi.waitFor(() => expect(answers.has("a")).toBe(true));
    document.querySelector('[data-settings-device="b"]').click();
    expect(dispose).toHaveBeenCalledOnce();
    expect(markRoute).toHaveBeenLastCalledWith({ name: "device", id: "b" });
    await vi.waitFor(() => expect(answers.has("b")).toBe(true));
    answers.get("b")();
    answers.get("a")();
    await flush();
    expect(document.querySelector('.settings-content').textContent).toBe("Device b");
  });
  it("opens an offline device's settings", async () => {
    App.route = { name: "device", id: "b" };
    openModal();
    await flush();
    expect(device.mock.calls[0][0]).toMatchObject({ deviceId: "b" });
  });
  it("goes to the device list once a device is deactivated", async () => {
    openModal();
    await flush();
    device.mock.calls[0][0].onDeviceDeactivated();
    expect(go).toHaveBeenCalledWith({ name: "account", page: "settings", section: "devices" }, { replaceEntry: true });
  });
  it("opens device deep links and lets nested sheets own Escape", async () => {
    App.route = { name: "device", id: "b" };
    openModal();
    await flush();
    expect(device.mock.calls[0][0].deviceId).toBe("b");
    document.querySelector('#scrim').classList.add("show");
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(go).not.toHaveBeenCalled();
    document.querySelector('#scrim').classList.remove("show");
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(go).toHaveBeenCalledWith({ name: "inbox" });
  });
  it("keeps keyboard focus in a nested sheet", () => {
    openModal();
    const sheet = document.querySelector('#scrim');
    sheet.classList.add('show');
    sheet.innerHTML = '<button id="first">Cancel</button><button id="last">Choose</button>';
    for (const button of sheet.querySelectorAll('button')) button.getClientRects = () => [new DOMRect(0, 0, 20, 20)];
    sheet.querySelector('#last').focus();
    const tab = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    document.dispatchEvent(tab);
    expect(tab.defaultPrevented).toBe(true);
    expect(document.activeElement.id).toBe('first');
    document.querySelector('[data-settings-close]').focus();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    expect(document.activeElement.id).toBe('first');
  });
  it("leaves App settings to its own page", () => {
    expect(isSettingsRoute({ name: "account", page: "archive" })).toBe(false);
    expect(isSettingsRoute({ name: "account", page: "settings" })).toBe(false);
    expect(isSettingsRoute({ name: "device", id: "a" })).toBe(true);
  });
});
