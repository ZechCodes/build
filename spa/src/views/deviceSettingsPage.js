// One device's settings as a page: a link per category, and one mount for all
// of them. Moving between categories shows another part of what is standing, so
// the connection and anything typed stay.
import { App, go } from "../app.js";
import { $ } from "../dom.js";
import { appSettingsRoute } from "../core/appSettingsRoute.js";
import {
  DEVICE_SETTINGS_CATEGORIES, deviceSettingsCategory, deviceSettingsRoute, isDeviceSettingsIndex, sameDeviceSettings,
} from "../core/deviceSettingsRoute.js";
import { searchDeviceSettings } from "../core/deviceSettingsSearch.js";
import { leaveDeviceSettings } from "../core/settingsHistory.js";
import { esc } from "../core/text.js";
import { deviceFor, onDevicesChanged, readCachedDevices } from "../devices.js";
import { renderDeviceSettings, showDeviceCategory } from "./deviceSettings.js";
import { mountSettingsFrame } from "./settingsPageFrame.js";

const surfaceFor = (id) => {
  const name = () => deviceFor(id)?.name || "Device";
  return {
    prefix: "device-settings",
    trail: name,
    title: () => `${name()} settings`,
    categories: DEVICE_SETTINGS_CATEGORIES,
    route: (section) => deviceSettingsRoute(id, section),
    search: searchDeviceSettings,
    scopeOf: () => "This device",
    leave: () => { if (!leaveDeviceSettings()) void go({ name: "inbox" }); },
  };
};

const NOT_FOUND = "<p>This device is no longer paired with your account.</p>";

/** A page for a device the account does not have offers none of its categories. */
function markPresence(frame, isPresent) {
  for (const part of frame.host.querySelectorAll("[role=search], [data-settings-categories], [data-settings-index], .app-settings-scope")) {
    part.hidden = !isPresent;
  }
  if (isPresent) return;
  frame.host.querySelector(".app-settings-layout").dataset.settingsMode = "detail";
  frame.host.querySelector("[data-settings-here]").textContent = "Device not found";
  frame.host.querySelector("#device-settings-heading").textContent = "Device not found";
  frame.content.innerHTML = NOT_FOUND;
}

export async function renderDeviceSettingsPage() {
  const { id } = App.route;
  const frame = mountSettingsFrame($("#root"), surfaceFor(id));
  let route = App.route;
  let active = true;
  let mounted = false;
  App.viewDispose = () => {
    active = false;
    for (const stop of frame.stops.splice(0).reverse()) stop?.();
  };

  const show = () => {
    const category = deviceSettingsCategory(route);
    frame.show(category, isDeviceSettingsIndex(route));
    showDeviceCategory(frame.content, category);
  };
  App.viewFollows = (next) => {
    if (!sameDeviceSettings(route, next)) return false;
    const moved = route.section !== next.section;
    route = next;
    if (!mounted) return true;
    show();
    if (moved) frame.host.querySelector(".app-settings-detail").scrollTop = 0;
    return true;
  };

  const mount = async () => {
    mounted = true;
    markPresence(frame, true);
    show();
    try {
      await renderDeviceSettings({
        root: frame.content,
        deviceId: id,
        embedded: true,
        category: deviceSettingsCategory(route),
        registerDispose: (stop) => frame.stops.push(stop),
        onDeviceDeactivated: () => void go(appSettingsRoute("devices"), { replaceEntry: true }),
      });
    } catch (error) {
      if (active) frame.content.innerHTML = `<p role="alert">${esc(error.message)}</p>`;
    }
  };
  // A device approved on another machine can reach this browser's list after
  // the link to it was opened.
  const mountOnceKnown = () => {
    if (!active) return undefined;
    frame.rename();
    if (mounted) return undefined;
    if (deviceFor(id)) return mount();
    markPresence(frame, false);
    return undefined;
  };

  show();
  await readCachedDevices();
  if (!active) return;
  frame.stops.push(onDevicesChanged(() => void mountOnceKnown()));
  await mountOnceKnown();
}
