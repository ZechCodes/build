import { isProjectSettings } from "./projectSettingsRoute.js";

export const sameProjectSettings = (a, b) => isProjectSettings(a) && isProjectSettings(b)
  && a.projectId === b.projectId && a.deviceId === b.deviceId;

const opening = () => history.state?.projectSettings;
let trigger;
const RAIL_COG = "#dir-rail [data-rail-settings]";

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
  trigger = { origin, id: element?.id, railCog: element?.matches(RAIL_COG) };
  history.pushState({ projectSettings: { origin } }, "", hash);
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
  const { id, railCog } = trigger;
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
