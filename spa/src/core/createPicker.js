// Only customizable selects can pin creation at the bottom. In a system
// picker put it just after the first option, before a potentially long list.
import { esc } from "./text.js";

const optionHtml = ({ value, label, disabled }, selected) =>
  `<option value="${esc(value)}"${disabled ? " disabled" : ""}${value === selected ? " selected" : ""}>${esc(label)}</option>`;

function groupedOptions(choices, selected) {
  const parts = [];
  let group = "";
  for (const choice of choices) {
    const next = choice.group || "";
    if (next !== group) {
      if (group) parts.push("</optgroup>");
      if (next) parts.push(`<optgroup label="${esc(next)}">`);
      group = next;
    }
    parts.push(optionHtml(choice, selected));
  }
  if (group) parts.push("</optgroup>");
  return parts.join("");
}

export function createPickerOptions({ first, choices, create, separateFirst = false, selected }) {
  const divider = separateFirst && choices.length ? "<hr>" : "";
  const list = divider + groupedOptions(choices, selected);
  const action = create ? optionHtml(create, selected) : "";
  const start = first ? optionHtml(first, selected) : "";
  return start + (globalThis.CSS?.supports?.("appearance", "base-select") ? list + action : action + list);
}

// Both New agent and task assignment keep their own stored placement ids.
export function workspacePickerOptions({ project, choices, newWorkspace, selected }) {
  const [first, ...rest] = choices;
  return createPickerOptions({
    first: project ? { value: project, label: "Project (no workspace)" } : first,
    separateFirst: Boolean(project),
    choices: project ? choices : rest,
    create: { value: newWorkspace, label: "New workspace…" },
    selected,
  });
}
