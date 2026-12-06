import { randomToken } from "./idbRecords.js";
import { chatPlaceOf, hasChatPlace, hashWithChatPlace, routeFromHash } from "./router.js";
import { isProjectSettings } from "./projectSettingsRoute.js";

export const sameProjectSettings = (a, b) => isProjectSettings(a) && isProjectSettings(b)
  && a.projectId === b.projectId && a.deviceId === b.deviceId;

const opening = () => history.state?.projectSettings;
const callerSteps = settings => settings?.callerSteps ?? (settings?.fromIndex ? 2 : 1);
const indexSteps = settings => settings.indexSteps ?? 1;
const RAIL_COG = "#dir-rail [data-rail-settings]";
let returnRailChoice = null;

// Advance from the index to one detail entry. Switching details replaces that
// entry, so Back visits the index once before returning to the opening caller.
export function writeProjectSettingsHistory(previous, route, hash, { trigger = document.activeElement, backgroundHash } = {}) {
  if (hash === location.hash) return;
  if (isProjectSettings(previous?.route) && previous.name === "resolve") {
    history.replaceState(history.state, "", hash);
    return;
  }
  if (sameProjectSettings(previous, route)) {
    writeSettingsSection(previous, route, hash);
    return;
  }
  pushOpening(hash, trigger, backgroundHash);
}

function writeSettingsSection(previous, route, hash) {
  const fromIndex = !previous.section && !!route.section;
  const previousOpening = opening();
  const settings = { ...previousOpening };
  if (fromIndex) {
    settings.fromIndex = true;
    settings.callerSteps = callerSteps(previousOpening) + 1;
    settings.indexSteps = 1;
    history.pushState({ projectSettings: settings }, "", hash);
  } else history.replaceState({ projectSettings: settings }, "", hash);
}

export function stateForSettingsSubview() {
  const settings = opening();
  if (!settings) return history.state;
  const next = { ...settings, callerSteps: callerSteps(settings) + 1 };
  if (settings.fromIndex) next.indexSteps = indexSteps(settings) + 1;
  return { ...history.state, projectSettings: next };
}

function pushOpening(hash, trigger, backgroundHash) {
  const origin = location.hash;
  // Back reaches this entry before the caller is remounted. Remember both its
  // trigger and the page underneath an Account or Device settings panel.
  const entryId = randomToken();
  const projectSettingsReturn = { id: trigger?.id, railCog: trigger?.matches(RAIL_COG), backgroundHash, entryId };
  returnRailChoice = null;
  history.replaceState({ ...history.state, projectSettingsReturn }, "");
  history.pushState({ projectSettings: { origin, entryId } }, "", hash);
}

export const projectSettingsReturn = () => history.state?.projectSettingsReturn;

export const projectSettingsOrigin = () => opening()?.origin ?? null;

function sameProjectRailCaller(settings, caller) {
  return (caller.name === "project" || caller.name === "trackerTask") && !isProjectSettings(caller)
    && settings.deviceId === caller.deviceId && settings.projectId === caller.projectId;
}

export function rememberProjectSettingsRail(route, { fromHistory = false } = {}) {
  if (!isProjectSettings(route)) {
    returnRailChoice = null;
    return;
  }
  if (fromHistory && !hasChatPlace(route)) return;
  const settings = opening();
  if (!settings?.entryId || !sameProjectRailCaller(route, routeFromHash(settings.origin))) return;
  returnRailChoice = { entryId: settings.entryId, place: chatPlaceOf(route) };
}

// Only the entry that opened this Settings visit inherits its live rail
// choice. Other history entries keep the selections encoded in their URLs.
export function restoreProjectSettingsRail(previous, route) {
  if (!isProjectSettings(previous) || sameProjectSettings(previous, route)) return route;
  const choice = returnRailChoice;
  returnRailChoice = null;
  if (!choice || choice.entryId !== projectSettingsReturn()?.entryId || !sameProjectRailCaller(previous, route)) return route;
  history.replaceState(history.state, "", hashWithChatPlace(location.hash, choice.place));
  return { ...route, ...choice.place };
}

export function leaveProjectSettings() {
  if (projectSettingsOrigin() === null) return false;
  history.go(-callerSteps(opening()));
  return true;
}

export function returnToSettingsIndex() {
  const settings = opening();
  if (!settings?.fromIndex) return false;
  history.go(-indexSteps(settings));
  return true;
}

export function restoreProjectSettingsTrigger() {
  const returned = projectSettingsReturn();
  if (!returned) return;
  const { id, railCog } = returned;
  const target = (id && document.getElementById(id)) || (railCog && document.querySelector(RAIL_COG));
  if (target) target.focus({ preventScroll: true });
  else {
    const header = document.querySelector("#root h1, #root h2");
    if (header && !header.hasAttribute("tabindex")) header.tabIndex = -1;
    header?.focus({ preventScroll: true });
  }
}

export function focusProjectSettingsHeading() {
  const headings = document.querySelectorAll("[data-settings-frame] h1");
  [...headings].find(heading => heading.getClientRects().length)?.focus({ preventScroll: true });
}

export function focusProjectSettingsSection(section) {
  const links = document.querySelectorAll("[data-settings-section]");
  [...links].find(link => link.dataset.settingsSection === section)?.focus({ preventScroll: true });
}
