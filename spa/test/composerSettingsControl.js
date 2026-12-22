// Press the composer's model settings the way a reader does: open the popover,
// pick, then Apply.

export const settingsButton = (root) => root.querySelector(".composer-model-button");

export const settingsPopover = () => document.querySelector(".composer-settings:not([inert])");

const optionsOf = (field) => [...settingsPopover().querySelectorAll(`input[name="composer-${field}"]`)];

export const offered = (field) => optionsOf(field).map((option) => option.value);

export const chosen = (field) => optionsOf(field).find((option) => option.checked)?.value ?? null;

export function pickOption(field, value) {
  const option = optionsOf(field).find((candidate) => candidate.value === value);
  if (!option) throw new Error(`the model settings offer no ${field} "${value}"`);
  option.click();
}

export const pressSettings = (action) =>
  settingsPopover().querySelector(`[data-settings="${action}"]`).click();

/** Apply a model, a reasoning level, or both. */
export function applySettings(root, choice) {
  settingsButton(root).click();
  for (const [field, value] of Object.entries(choice)) pickOption(field, value);
  pressSettings("apply");
}
