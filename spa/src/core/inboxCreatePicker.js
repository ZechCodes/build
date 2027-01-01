// The native project and workspace pickers both offer creation. Only a
// customizable picker can pin the last option, so put it near the top in
// system menus.
import { esc } from "./text.js";

const optionHtml = ({ value, label, disabled }) =>
  `<option value="${esc(value)}"${disabled ? " disabled" : ""}>${esc(label)}</option>`;

export function createPickerOptions({ first, choices, create, separateFirst = false }) {
  const divider = separateFirst && choices.length ? "<hr>" : "";
  const list = divider + choices.map(optionHtml).join("");
  const action = optionHtml(create);
  return optionHtml(first) + (globalThis.CSS?.supports?.("appearance", "base-select") ? list + action : action + list);
}
