// @vitest-environment jsdom
// A device's settings page around its settings: the categories, the switch to
// App settings and the other devices, and what survives moving between them.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";

const { App, go, settings, deviceListeners } = vi.hoisted(() => ({
  App: { route: null, devices: [], viewDispose: null, viewFollows: null },
  go: vi.fn(async () => true), settings: vi.fn(), deviceListeners: new Set(),
}));
vi.mock("../src/app.js", () => ({ App, go }));
vi.mock("../src/devices.js", () => ({
  deviceFor: (id) => App.devices.find((device) => device.id === id),
  readCachedDevices: async () => App.devices,
  onDevicesChanged: (listener) => {
    deviceListeners.add(listener);
    return () => deviceListeners.delete(listener);
  },
}));
vi.mock("../src/views/deviceSettings.js", async () => ({
  renderDeviceSettings: settings,
  showDeviceCategory: (root, category) => {
    for (const host of root.querySelectorAll("[data-settings-category]")) host.hidden = host.dataset.settingsCategory !== category;
  },
}));
globalThis.indexedDB = new IDBFactory();
globalThis.IDBKeyRange = IDBKeyRange;
import { renderDeviceSettingsPage } from "../src/views/deviceSettingsPage.js";
import { bridgeUpdateStatus, rememberBridgeUpdateStatus, trackBridgeUpdateDevices } from "../src/core/bridgeUpdates.js";
import { wipeCache } from "../src/core/localCache.js";

const RELEASE = {
  running_version: "0.2.0", platform: "linux-x86_64", development_build: false,
  latest_release: { version: "0.3.0", tag: "bridge-v0.3.0", published_at: null },
  last_checked_at: "2026-09-23T12:00:00Z", state: "available", last_error: null,
  update_available: true, can_install: true,
};
const root = () => document.querySelector("#root");
const find = (selector) => root().querySelector(selector);
const device = (id, section) => ({ name: "device", id, ...(section && { section }) });
const open = async (route) => {
  App.viewDispose?.();
  App.route = route;
  await renderDeviceSettingsPage();
};
const follow = (route) => {
  App.route = route;
  return App.viewFollows(route);
};
const changeDevices = (devices) => {
  App.devices = devices;
  for (const listener of deviceListeners) listener(devices);
};

beforeEach(async () => {
  vi.clearAllMocks();
  await wipeCache();
  deviceListeners.clear();
  document.body.innerHTML = '<main id="root"></main>';
  App.devices = [{ id: "a", name: "Laptop", status: "online" }, { id: "b", name: "Server", status: "offline" }];
  trackBridgeUpdateDevices(App.devices);
  settings.mockImplementation(async ({ root: host, deviceId }) => {
    host.innerHTML = `<div data-settings-category="general"><input value="${deviceId}"></div><div data-settings-category="agents"></div>`;
  });
});
afterEach(() => {
  App.viewDispose?.();
  App.viewDispose = null;
  App.viewFollows = null;
});

describe("a device's settings page", () => {
  it("names the device and marks the category it shows", async () => {
    await open(device("a", "agents"));
    expect(find("#device-settings-title").textContent).toBe("Laptop settings");
    expect(find("#device-settings-heading").textContent).toBe("Agents");
    expect(find('[aria-current="page"][data-settings-section]').dataset.settingsSection).toBe("agents");
    expect(find("#device-settings-agents").getAttribute("href")).toBe("#/device/a/settings/agents");
  });

  it("moves between categories without mounting again, so typed text stays", async () => {
    await open(device("a", "general"));
    const field = find("[data-settings-content] input");
    field.value = "typed";
    expect(follow(device("a", "agents"))).toBe(true);
    expect(find("#device-settings-heading").textContent).toBe("Agents");
    expect(follow(device("a", "general"))).toBe(true);
    expect(find("[data-settings-content] input")).toBe(field);
    expect(field.value).toBe("typed");
    expect(settings).toHaveBeenCalledTimes(1);
  });

  it("keeps the category in the links to other devices, and leaves another device to a new page", async () => {
    await open(device("a", "agents"));
    expect(find('[data-settings-device="b"]').getAttribute("href")).toBe("#/device/b/settings/agents");
    expect(find('[data-settings-scope="app"]').getAttribute("href")).toBe("#/account/settings");
    expect(find('[data-settings-device="a"]').getAttribute("aria-current")).toBe("true");
    expect(App.viewFollows(device("b", "agents"))).toBe(false);
  });

  it("stops one device's settings when another's open, and its late error writes nothing", async () => {
    const dispose = vi.fn();
    let refuse;
    settings.mockImplementationOnce(({ registerDispose }) => {
      registerDispose(dispose);
      return new Promise((_resolve, reject) => { refuse = reject; });
    });
    void open(device("a"));
    await vi.waitFor(() => expect(settings).toHaveBeenCalledTimes(1));
    await open(device("b"));
    expect(dispose).toHaveBeenCalledOnce();
    refuse(new Error("The first device failed"));
    await new Promise((done) => setTimeout(done));
    expect(find("[data-settings-content] input").value).toBe("b");
    expect(root().textContent).not.toContain("The first device failed");
  });

  it("opens an offline device's settings", async () => {
    await open(device("b"));
    expect(settings.mock.calls[0][0]).toMatchObject({ deviceId: "b" });
  });

  it("goes to the device list, in place of its own entry, once deactivated", async () => {
    await open(device("a"));
    settings.mock.calls[0][0].onDeviceDeactivated();
    expect(go).toHaveBeenCalledWith({ name: "account", page: "settings", section: "devices" }, { replaceEntry: true });
  });

  it("offers no categories for a device it does not know, until the list has it", async () => {
    await open(device("new"));
    expect(find("#device-settings-heading").textContent).toBe("Device not found");
    expect(find("[data-settings-categories]").hidden).toBe(true);
    expect(settings).not.toHaveBeenCalled();
    changeDevices([...App.devices, { id: "new", name: "Studio", status: "online" }]);
    await vi.waitFor(() => expect(settings).toHaveBeenCalledTimes(1));
    expect(find("#device-settings-title").textContent).toBe("Studio settings");
    expect(find("[data-settings-categories]").hidden).toBe(false);
  });

  it("marks the device with a release, and no development build", async () => {
    await open(device("a"));
    await rememberBridgeUpdateStatus("a", RELEASE);
    await vi.waitFor(() => expect(find('[data-settings-device="a"]').textContent).toContain("Update available"));
    expect(find('[data-settings-device="b"]').textContent).not.toContain("Update available");
    await rememberBridgeUpdateStatus("a", { ...RELEASE, development_build: true, can_install: false, can_replace_development_build: true });
    await vi.waitFor(() => expect(bridgeUpdateStatus("a")?.development_build).toBe(true));
    await vi.waitFor(() => expect(find('[data-settings-device="a"]').textContent).not.toContain("Update available"));
  });

  it("says whose settings these are on a closed dropdown right above the search", async () => {
    await open(device("a", "agents"));
    const button = find("#device-settings-choice");
    expect(button.textContent.replace(/\s+/g, " ").trim()).toBe("Settings for Laptop online");
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(find("#device-settings-scopes").hidden).toBe(true);
    expect(find("[data-settings-switch]").nextElementSibling).toBe(find("[role=search]"));
    expect(find(".app-settings-index h2")).toBeNull();
    await rememberBridgeUpdateStatus("a", RELEASE);
    await vi.waitFor(() => expect(button.textContent).toContain("Update available"));
    changeDevices([{ id: "a", name: "Renamed", status: "offline" }]);
    expect(button.textContent.replace(/\s+/g, " ").trim()).toBe("Settings for Renamed offline");
  });

  it("asks to go to the device chosen, coming back to the dropdown, and stays put for the one it is on", async () => {
    await open(device("a", "agents"));
    const button = find("#device-settings-choice");
    button.click();
    find('[data-settings-device="a"]').click();
    expect(find("#device-settings-scopes").hidden).toBe(true);
    expect(go).not.toHaveBeenCalled();
    button.click();
    find('[data-settings-device="b"]').click();
    expect(go).toHaveBeenCalledWith(device("b", "agents"), { trigger: button });
    expect(document.activeElement).toBe(button);
  });

  it("names no device it does not know", async () => {
    await open(device("new"));
    expect(find("#device-settings-choice").textContent.trim()).toBe("Choose settings");
  });

  it("lets go of everything it listened to", async () => {
    await open(device("a"));
    App.viewDispose();
    App.viewDispose = null;
    expect(deviceListeners.size).toBe(0);
  });
});
