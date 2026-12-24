// The "Notify me about" choice on a form that creates an agent or a task
// (#425). Drawn only where the device keeps levels: an older bridge would drop
// the choice without saying so.

import { LEVELS, LEVEL_COPY, LEVEL_ICONS, STARTING_LEVEL, isLevel } from "./attentionLevel.js";
import { keepsAlerts } from "./alertStore.js";
import { esc } from "./text.js";
import "../styles/levelField.css";

const FIELD_SELECTOR = "[data-level-choice]";

const optionHtml = (name, chosen) => {
  const { label, description } = LEVEL_COPY[name];
  return `<option value="${name}"${name === chosen ? " selected" : ""}>${esc(`${label}: ${description.toLowerCase()}`)}</option>`;
};

// The bells of every level: the stylesheet shows the chosen one's.
const bellsHtml = LEVELS.map((name) => `<span data-level-bell="${name}" aria-hidden="true">${LEVEL_ICONS[name]}</span>`).join("");

/** The field for a form on `deviceId`, or nothing where levels are not kept. */
export function levelFieldHtml(deviceId, level = STARTING_LEVEL) {
  if (!keepsAlerts(deviceId)) return "";
  return `<label class="level-field"><span class="level-field-name">${bellsHtml}Notify me about</span>
      <select data-level-choice>${LEVELS.map((name) => optionHtml(name, level)).join("")}</select>
    </label>`;
}

const levelField = (root) => root.querySelector(FIELD_SELECTOR);

/** Work the field drawn in `root`, if there is one. `onChange(level)` hears
 *  each choice. */
export function mountLevelField(root, onChange) {
  const field = levelField(root) || document.createElement("select");
  field.onchange = () => onChange(field.value);
  return {
    show(level) { field.value = level; },
    disable(disabled) { field.disabled = disabled; },
  };
}

/** What the form's field says, or where every choice starts. */
export const chosenLevel = (root) => startingLevelOr(levelField(root)?.value);

/** A saved draft's level; one saved before levels has none. */
export const startingLevelOr = (level) => (isLevel(level) ? level : STARTING_LEVEL);

/** The choice as a parameter of the verb that creates, or none for a device
 *  that keeps no levels. */
export const levelParam = (deviceId, level) => (keepsAlerts(deviceId) ? { level: startingLevelOr(level) } : null);
