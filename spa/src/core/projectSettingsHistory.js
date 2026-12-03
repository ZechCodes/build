import { isProjectSettings } from "./projectSettingsRoute.js";

export const sameProjectSettings = (a, b) => isProjectSettings(a) && isProjectSettings(b)
  && a.projectId === b.projectId && a.deviceId === b.deviceId;

const opening = () => history.state?.projectSettings;
let trigger;

// Advance from the index to one detail entry. Switching details replaces that
// entry, so Back visits the index once before returning to the opening caller.
export function writeProjectSettingsHistory(previous, route, hash) {
  if (hash === location.hash) return;
  if (isProjectSettings(previous?.route) && previous.name === "resolve") {
    history.replaceState(history.state, "", hash);
    return;
  }
  if (sameProjectSettings(previous, route)) {
    const fromIndex = !previous.section && !!route.section;
    const state = { projectSettings: { ...opening(), fromIndex: fromIndex || opening()?.fromIndex } };
    if (fromIndex) history.pushState(state, "", hash);
    else history.replaceState(state, "", hash);
    return;
  }
  pushOpening(hash);
}

function pushOpening(hash) {
  const origin = location.hash;
  const element = document.activeElement;
  const selector = triggerSelector(element);
  trigger = { origin, element, selector };
  history.pushState({ projectSettings: { origin } }, "", hash);
}

function triggerSelector(element) {
  if (element?.id) return `#${CSS.escape(element.id)}`;
  return element?.matches("#dir-rail [data-rail-settings]") ? "#dir-rail [data-rail-settings]" : null;
}

export const projectSettingsOrigin = () => opening()?.origin ?? null;

export function leaveProjectSettings() {
  if (projectSettingsOrigin() === null) return false;
  history.go(opening().fromIndex ? -2 : -1);
  return true;
}

export function returnToSettingsIndex() {
  if (!opening()?.fromIndex) return false;
  history.back();
  return true;
}

export function restoreProjectSettingsTrigger(hash) {
  if (trigger?.origin !== hash) return;
  const { element, selector } = trigger;
  const target = element.isConnected ? element : selector && document.querySelector(selector);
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
