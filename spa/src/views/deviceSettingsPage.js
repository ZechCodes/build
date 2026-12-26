// One device's settings as a page: a link per category, and one mount for all
// of them. Moving between categories shows another part of what is standing, so
// the connection and anything typed stay. A project opened from the Projects
// category stands beside them (deviceSettings/openProject.js).
import { App, go } from "../app.js";
import { $ } from "../dom.js";
import { appSettingsRoute } from "../core/appSettingsRoute.js";
import {
  DEVICE_SETTINGS_CATEGORIES, deviceSettingsCategory, deviceSettingsRoute, isDeviceSettingsIndex, openDeviceProject,
  sameDeviceSettings,
} from "../core/deviceSettingsRoute.js";
import { searchDeviceSettings } from "../core/deviceSettingsSearch.js";
import { watchProjectSettingsSearch } from "../core/projectSettingsSearch.js";
import { leaveDeviceSettings } from "../core/settingsHistory.js";
import { esc } from "../core/text.js";
import { deviceFor, onDevicesChanged, readCachedDevices } from "../devices.js";
import { renderDeviceSettings, showDeviceCategory } from "./deviceSettings.js";
import { mountOpenProject } from "./deviceSettings/openProject.js";
import { mountSettingsFrame } from "./settingsPageFrame.js";

const surfaceFor = (id, projectSearch) => {
  const name = () => deviceFor(id)?.name || "Device";
  return {
    prefix: "device-settings",
    trail: name,
    title: () => `${name()} settings`,
    categories: DEVICE_SETTINGS_CATEGORIES,
    route: (section) => deviceSettingsRoute(id, section),
    search: (query) => [...searchDeviceSettings(query), ...projectSearch.search(query)],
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
  frame.nameHere(["Device not found"]);
  frame.content.innerHTML = NOT_FOUND;
}

// The category that holds a project's settings while one is open. The index
// beside it goes on marking Projects.
const OPEN_PROJECT = "project";

const STANDING = `<div data-device-settings></div>
    <div data-settings-category="${OPEN_PROJECT}" hidden></div>`;

const isSamePlace = (a, b) => a.section === b.section && a.project === b.project && a.page === b.page;

export async function renderDeviceSettingsPage() {
  const { id } = App.route;
  const projectSearch = watchProjectSettingsSearch(id);
  const frame = mountSettingsFrame($("#root"), surfaceFor(id, projectSearch));
  const detail = frame.host.querySelector(".app-settings-detail");
  let route = App.route;
  let active = true;
  let mounted = false;
  let openProject = null;
  frame.stops.push(projectSearch.dispose);
  App.viewDispose = () => {
    active = false;
    for (const stop of frame.stops.splice(0).reverse()) stop?.();
  };

  const nameFrame = () => frame.show(deviceSettingsCategory(route), isDeviceSettingsIndex(route), openProject?.view());
  const show = () => {
    openProject?.show(route);
    nameFrame();
    showDeviceCategory(frame.content, openDeviceProject(route) ? OPEN_PROJECT : deviceSettingsCategory(route));
  };
  App.viewFollows = (next) => {
    if (!sameDeviceSettings(route, next)) return false;
    const moved = !isSamePlace(route, next);
    route = next;
    if (!mounted) return true;
    show();
    if (moved) detail.scrollTop = 0;
    return true;
  };

  const mount = async () => {
    mounted = true;
    markPresence(frame, true);
    frame.content.innerHTML = STANDING;
    const [settings, project] = frame.content.children;
    openProject = mountOpenProject(project, { deviceId: id, scrollRoot: detail, onRenamed: nameFrame });
    frame.stops.push(openProject.dispose);
    show();
    try {
      await renderDeviceSettings({
        root: settings,
        deviceId: id,
        embedded: true,
        category: openDeviceProject(route) ? OPEN_PROJECT : deviceSettingsCategory(route),
        registerDispose: (stop) => frame.stops.push(stop),
        onDeviceDeactivated: () => void go(appSettingsRoute("devices"), { replaceEntry: true }),
      });
    } catch (error) {
      if (active) settings.innerHTML = `<p role="alert">${esc(error.message)}</p>`;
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
