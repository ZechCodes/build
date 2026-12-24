// The markup of the shade over the side that does not match (#470).
import workspaceIcon from "lucide-static/icons/monitor.svg?raw";
import { ICON_AGENT, ICON_CHEVRON_DOWN, ICON_FOLDERS, ICON_SQUARE_CHECK, ICON_USERS } from "./icons.js";
import { AGENT_CHOICE, PICK_CHOICE, PROJECT_CHOICE, TASK_CHOICE, WORKSPACE_CHOICE } from "./mismatchShadeModel.js";
import { esc } from "./text.js";

const ICONS = {
  [TASK_CHOICE]: ICON_SQUARE_CHECK, [PROJECT_CHOICE]: ICON_FOLDERS, [WORKSPACE_CHOICE]: workspaceIcon,
  [AGENT_CHOICE]: ICON_AGENT, [PICK_CHOICE]: ICON_USERS,
};
const icon = (svg, name) => `<span class="${name}" aria-hidden="true">${svg}</span>`;

function choiceHtml({ act, kind, name }, index) {
  const opens = act === PICK_CHOICE;
  return `<button type="button" class="btn shade-choice" data-shade-choice="${index}"${opens ? ' aria-haspopup="dialog"' : ""}>
    ${icon(ICONS[act], "shade-icon")}
    <span class="shade-words"><span class="shade-kind">${esc(kind)}</span>${name ? ` <span class="shade-name">${esc(name)}</span>` : ""}</span>
    ${opens ? icon(ICON_CHEVRON_DOWN, "shade-more") : ""}</button>`;
}

/** The note is a real button: a press anywhere else on the shade does the same. */
export const shadeHtml = ({ heading, choices, note }) => `<div class="shade-card">
  <p class="shade-heading">${esc(heading)}</p>
  <div class="shade-choices">${choices.map(choiceHtml).join("")}</div>
  <button type="button" class="shade-note" data-shade-switch>${esc(note)}</button></div>`;
