// The markup of the shade over the side that does not match (#470).
import workspaceIcon from "lucide-static/icons/monitor.svg?raw";
import { ICON_AGENT, ICON_CHEVRON_DOWN, ICON_FOLDERS, ICON_SQUARE_CHECK } from "./icons.js";
import { AGENT_CHOICE, PICK_CHOICE, PROJECT_CHOICE, TASK_CHOICE, TASKS_CHOICE, WORKSPACE_CHOICE } from "./mismatchShadeModel.js";
import { esc } from "./text.js";

const ICONS = {
  [TASK_CHOICE]: ICON_SQUARE_CHECK, [TASKS_CHOICE]: ICON_SQUARE_CHECK, [PROJECT_CHOICE]: ICON_FOLDERS,
  [WORKSPACE_CHOICE]: workspaceIcon, [AGENT_CHOICE]: ICON_AGENT, [PICK_CHOICE]: ICON_AGENT,
};
/** What the choices that open a list open, as `aria-haspopup` names it. */
const OPENS = { [TASKS_CHOICE]: "menu", [PICK_CHOICE]: "dialog" };
export const TASKS_BUTTON = '[data-shade-choice][aria-haspopup="menu"]';

const icon = (svg, name) => `<span class="${name}" aria-hidden="true">${svg}</span>`;

/** A choice shows its name alone; what kind of thing it names is said to
 *  screen readers. One that opens a list has only its kind to show. */
const wordsHtml = ({ kind, name }) => (name ? `<span class="sr-only">${esc(kind)} </span>${esc(name)}` : esc(kind));

function choiceHtml(choice, index) {
  const opens = OPENS[choice.act];
  return `<button type="button" class="btn shade-choice" data-shade-choice="${index}"${opens ? ` aria-haspopup="${opens}" aria-expanded="false"` : ""}>
    ${icon(ICONS[choice.act], "shade-icon")}
    <span class="shade-words">${wordsHtml(choice)}</span>
    ${opens ? icon(ICON_CHEVRON_DOWN, "shade-more") : ""}</button>`;
}

/** The note is a real button: a press anywhere else on the shade does the same. */
export const shadeHtml = ({ heading, choices, note }) => `<div class="shade-jump">
  <p class="shade-heading">${esc(heading)}</p>
  <div class="shade-choices">${choices.map(choiceHtml).join("")}</div>
  <button type="button" class="shade-note" data-shade-switch>${esc(note)}</button></div>`;
