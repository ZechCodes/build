// The history entries App settings and a device's settings write.
//
// A visit opens on its own entry, so Back returns to the page that was left.
// `steps` counts the entries between here and that page; it is missing when a
// link opened the app here, because there is no such page. `over` counts the
// entries back past a device's settings, to App settings when they were opened
// from there. `fromIndex`, `fromList` and `fromProject` count them back to the
// category index, a device's project list and the first page of the project that
// stands; each is missing when this visit has no such entry behind it.
// The entry that was left keeps `settingsReturn`: the control to focus again.

import { isAppSettings, isAppSettingsIndex } from "./appSettingsRoute.js";
import {
  deviceSettingsDepth, isDeviceProjectList, isDeviceSettings, isDeviceSettingsIndex, openDeviceProject, sameDeviceProject, sameDeviceSettings,
} from "./deviceSettingsRoute.js";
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

const depthOf = (route) => isAppSettings(route) ? Number(!isAppSettingsIndex(route)) : deviceSettingsDepth(route);

/** The places inside a visit that Back stops at: whether an entry is one, and
 *  whether a later one is still under it. */
const STOPS = {
  fromIndex: { at: (route) => isAppSettingsIndex(route) || isDeviceSettingsIndex(route), under: (route) => depthOf(route) > 0 },
  fromList: { at: isDeviceProjectList, under: (route) => Boolean(openDeviceProject(route)) },
  fromProject: {
    at: (route) => Boolean(openDeviceProject(route)) && !route.page,
    under: (route, previous) => Boolean(route.page) && sameDeviceProject(previous, route),
  },
};

/** The counts back to each stop, `added` entries on from the one standing. */
function stopsUnder(previous, route, added) {
  const settings = visit() || {};
  const counted = Object.entries(STOPS)
    .filter(([, { under }]) => under(route, previous))
    .map(([stop, { at }]) => [stop, added && at(previous) ? added : settings[stop] && settings[stop] + added]);
  return Object.fromEntries(counted.filter(([, count]) => count));
}

/** A move that stays on the surface standing: going further in adds an entry,
 *  and everything else takes over the entry it is on. */
function writeWithin(previous, route, hash) {
  const { steps, over } = visit() || {};
  if (depthOf(route) > depthOf(previous)) {
    history.pushState({ settings: { steps: oneMore(steps), over: oneMore(over), ...stopsUnder(previous, route, 1) } }, "", hash);
  } else history.replaceState({ settings: { steps, over, ...stopsUnder(previous, route, 0) } }, "", hash);
}

/** Another surface on this entry: the stops before it were the last one's. */
function replaceSurface(route, hash) {
  const { steps, over } = visit() || {};
  const settings = { steps };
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

export const returnToCategoryIndex = () => goBack(visit()?.fromIndex);
export const returnToProjectList = () => goBack(visit()?.fromList);
export const returnToFirstPage = () => goBack(visit()?.fromProject);

export const settingsReturn = () => history.state?.settingsReturn;

/** `surface` is where the control is, when that is a dialog over the page.
 *  Answers whether this entry remembers one. */
export function restoreSettingsTrigger(surface) {
  const returned = settingsReturn();
  if (!returned) return false;
  returnFocus(() => elementById(returned.id, surface), surface);
  return true;
}
