// The history entries App settings and a device's settings write.
//
// A visit opens on its own entry, so Back returns to the page that was left.
// `steps` counts the entries between here and that page; it is missing when a
// link opened the app here, because there is no such page. `fromIndex` says the
// entry before this one is the category index, and `over` that this entry was
// pushed for a device's settings, so closing them is one step back. The entry
// that was left keeps `settingsReturn`: the control to focus again and, under a
// device's settings, the page they stood over.

import { isAppSettings, isAppSettingsIndex } from "./appSettingsRoute.js";
import { returnFocus } from "./returnFocus.js";

const isDevice = (route) => route?.name === "device";
export const isSettingsEntry = (route) => isAppSettings(route) || isDevice(route);

const visit = () => history.state?.settings;
const nextSteps = (settings) => settings?.steps && settings.steps + 1;

/** How far the page a visit returns to is, for a move that adds an entry of its
 *  own; undefined for one that stays on the entry standing. */
function openingFrom(previous, over) {
  if (over && isAppSettings(previous)) return { steps: nextSteps(visit()), over };
  const staysWithin = isDevice(previous) ? over : isAppSettings(previous);
  return staysWithin ? undefined : { steps: 1, over };
}

function pushFrom({ trigger, backgroundHash }, hash, settings) {
  // Only the latest way out of an entry says where coming back to it lands.
  const { projectSettingsReturn: _earlier, ...state } = history.state || {};
  history.replaceState({ ...state, settingsReturn: { id: trigger?.id, backgroundHash } }, "");
  history.pushState({ settings }, "", hash);
}

export function writeSettingsHistory(previous, route, hash, { trigger = document.activeElement, backgroundHash, replaceEntry = false } = {}) {
  if (hash === location.hash) return;
  const over = isDevice(route);
  const opening = replaceEntry ? undefined : openingFrom(previous, over);
  if (opening) pushFrom({ trigger, backgroundHash }, hash, opening);
  else writeWithinSettings(previous, route, hash, over);
}

function writeWithinSettings(previous, route, hash, over) {
  const settings = visit();
  if (isAppSettingsIndex(previous) && !isAppSettingsIndex(route)) {
    history.pushState({ settings: { steps: nextSteps(settings), fromIndex: true, over } }, "", hash);
  } else {
    history.replaceState({ settings: { ...settings, over } }, "", hash);
  }
}

/** What an entry keeps when the surface on it writes its own link again. */
export const keptSettingsState = (route) =>
  isSettingsEntry(route) && visit() ? { settings: visit() } : null;

export function leaveAppSettings() {
  const steps = visit()?.steps;
  if (!steps) return false;
  history.go(-steps);
  return true;
}

function backWhen(flag) {
  if (!visit()?.[flag]) return false;
  history.back();
  return true;
}

export const returnToCategoryIndex = () => backWhen("fromIndex");
export const leaveDeviceSettings = () => backWhen("over");

export const settingsReturn = () => history.state?.settingsReturn;

export function restoreSettingsTrigger() {
  const returned = settingsReturn();
  if (!returned) return;
  returnFocus(() => returned.id ? document.getElementById(returned.id) : null);
}
