// The history entries App settings and a device's settings write.
//
// A visit opens on its own entry, so Back returns to the page that was left.
// `steps` counts the entries between here and that page; it is missing when a
// link opened the app here, because there is no such page. `fromIndex` says the
// entry before this one is the category index. `over` counts the entries back
// past a device's settings, to App settings when they were opened from there.
// The entry that was left keeps `settingsReturn`: the control to focus again.

import { isAppSettings, isAppSettingsIndex } from "./appSettingsRoute.js";
import { isDeviceSettings, isDeviceSettingsIndex, sameDeviceSettings } from "./deviceSettingsRoute.js";
import { elementById, returnFocus } from "./returnFocus.js";

export const isSettingsEntry = (route) => isAppSettings(route) || isDeviceSettings(route);

const visit = () => history.state?.settings;
const oneMore = (count) => count && count + 1;

/** Push an entry, and have the one left remember the control to focus again. */
export function pushFrom(trigger, hash, entry) {
  // Only the latest way out of an entry says where coming back to it lands.
  const { projectSettingsReturn: _earlier, ...state } = history.state || {};
  history.replaceState({ ...state, settingsReturn: { id: trigger?.id } }, "");
  history.pushState(entry, "", hash);
}

const opensCategory = (previous, route) =>
  isAppSettings(route)
    ? isAppSettingsIndex(previous) && !isAppSettingsIndex(route)
    : isDeviceSettingsIndex(previous) && !isDeviceSettingsIndex(route);

/** A move that stays on the surface standing: the index gives its categories
 *  one entry between them, and everything else takes over the entry it is on. */
function writeWithin(previous, route, hash) {
  const settings = visit();
  if (opensCategory(previous, route)) {
    const past = { steps: oneMore(settings?.steps), over: oneMore(settings?.over) };
    history.pushState({ settings: { ...past, fromIndex: true } }, "", hash);
  } else history.replaceState({ settings: { ...settings } }, "", hash);
}

/** Another surface on this entry: the index before it was the last one's. */
function replaceSurface(route, hash) {
  const { fromIndex: _lastIndex, over, ...settings } = visit() || {};
  history.replaceState({ settings: { ...settings, over: isDeviceSettings(route) && over } }, "", hash);
}

const staysOn = (previous, route) =>
  isAppSettings(route) ? isAppSettings(previous) : sameDeviceSettings(previous, route);

const takesOver = (previous, route) => isDeviceSettings(previous) && isDeviceSettings(route);

function openingOf(previous, route) {
  if (isAppSettings(route)) return { steps: 1, over: false };
  return { steps: isAppSettings(previous) ? oneMore(visit()?.steps) : 1, over: 1 };
}

export function writeSettingsHistory(previous, route, hash, { trigger = document.activeElement, replaceEntry = false } = {}) {
  if (hash === location.hash) return;
  if (replaceEntry || takesOver(previous, route) && !staysOn(previous, route)) replaceSurface(route, hash);
  else if (staysOn(previous, route)) writeWithin(previous, route, hash);
  else pushFrom(trigger, hash, { settings: openingOf(previous, route) });
}

/** What an entry keeps when the surface on it writes its own link again. */
export const keptSettingsState = (route) =>
  isSettingsEntry(route) && visit() ? { settings: visit() } : null;

function goBack(steps) {
  if (!steps) return false;
  history.go(-steps);
  return true;
}

export const leaveAppSettings = () => goBack(visit()?.steps);
export const leaveDeviceSettings = () => goBack(visit()?.over);

export function returnToCategoryIndex() {
  if (!visit()?.fromIndex) return false;
  history.back();
  return true;
}

export const settingsReturn = () => history.state?.settingsReturn;

/** `surface` is where the control is, when that is a dialog over the page.
 *  Answers whether this entry remembers one. */
export function restoreSettingsTrigger(surface) {
  const returned = settingsReturn();
  if (!returned) return false;
  returnFocus(() => elementById(returned.id, surface), surface);
  return true;
}
