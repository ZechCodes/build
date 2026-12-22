// The composer's model button and the one popover behind it: which model the
// next turn runs on and how hard it thinks, chosen together and applied
// together. The choice is a draft until Apply; Cancel, Escape and a press
// outside all drop it.

import {
  modelFamilyName,
  modelMenuNote,
  modelMenuSelection,
  modelMenuTitle,
  modelSelectorOptions,
  reasoningSelectorOptions,
  shortModelLabel,
} from "./agentChoice.js";
import { openComposerPopover } from "./composerPopover.js";
import { ICON_CHEVRON_DOWN } from "./icons.js";
import { esc } from "./text.js";

const valueOf = (option) => option.id.slice(option.id.indexOf(":") + 1);

const radioHtml = (name, option) => `<label class="composer-option">
  <input type="radio" name="${name}" value="${esc(valueOf(option))}"${option.selected ? " checked" : ""}>
  <span>${esc(option.label)}</span>
</label>`;

const groupHtml = (field, title, options) => (options.length
  ? `<fieldset class="composer-options" data-settings-field="${field}">
      <legend>${title}</legend>
      <div class="composer-options-list">${options.map((option) => radioHtml(`composer-${field}`, option)).join("")}</div>
    </fieldset>`
  : "");

// A machine that has not answered yet, on a browser that never held its list.
const NO_MODELS_HTML = '<p class="model-update-note">The models haven’t loaded yet.</p>';

function optionsHtml({ catalog, provider, activeModel, activeEffort }, draft) {
  const note = modelMenuNote(catalog, provider);
  const models = modelSelectorOptions(catalog, provider, draft.model ? draft : { ...draft, model: activeModel });
  return `${groupHtml("model", "Model", models) || NO_MODELS_HTML}
    ${groupHtml("effort", "Reasoning", reasoningSelectorOptions(catalog, provider, draft, activeModel, activeEffort))}
    ${note ? `<p class="model-update-note">${esc(note)}</p>` : ""}`;
}

const settingsHtml = (standing, draft) => `<div class="composer-settings-body">${optionsHtml(standing, draft)}</div>
  <div class="composer-settings-actions">
    <button type="button" class="btn mini" data-settings="cancel">Cancel</button>
    <button type="button" class="btn mini primary" data-settings="apply">Apply</button>
  </div>`;

const chosenInput = (list, name) => list.querySelector(`input[name="${name}"]:checked`);

/** Scroll `list`, and nothing around it, just far enough to show a group's chosen option. */
function revealChosen(list, name) {
  const option = chosenInput(list, name)?.closest(".composer-option").getBoundingClientRect();
  if (!option) return;
  const frame = list.getBoundingClientRect();
  if (option.top < frame.top) list.scrollTop -= frame.top - option.top;
  else if (option.bottom > frame.bottom) list.scrollTop += option.bottom - frame.bottom;
}

const sameChoice = (left, right) =>
  ["provider", "model", "effort", "activeModel", "activeEffort"].every((key) => left[key] === right[key]);

/** `onChoose(choice)` hears an applied choice. `hold()` keeps the composer as
 *  it stands while the popover is open and returns the release. */
export function mountComposerSettings(slot, { onChoose, hold = () => () => {} }) {
  let standing = null;
  let draft = null;
  let popover = null;

  slot.innerHTML = `<button type="button" class="composer-model-button" aria-haspopup="dialog" aria-expanded="false">
    <span class="composer-model-name"></span>${ICON_CHEVRON_DOWN}
  </button>`;
  const button = slot.querySelector("button");
  const name = slot.querySelector(".composer-model-name");

  const paintButton = () => {
    const { catalog, provider, choice, activeModel } = standing;
    const short = shortModelLabel(catalog, provider, choice.model || activeModel) || "Model";
    const title = modelMenuTitle(catalog, provider, choice, activeModel);
    // The family alone fits a phone; the version is in the name it is read out by.
    name.textContent = modelFamilyName(short) || short;
    button.title = title;
    button.setAttribute("aria-label", `${short}. ${title}`);
  };

  const optionsList = () => popover.element.querySelector(".composer-settings-body");

  /** Redraw the options where the reader left them: same scroll, same focus. */
  const paintPopover = () => {
    const list = optionsList();
    const { scrollTop } = list;
    const focused = list.querySelector("input:focus")?.name;
    const arriving = !list.querySelector("input");
    list.innerHTML = optionsHtml(standing, draft);
    popover.place();
    list.scrollTop = scrollTop;
    if (focused) chosenInput(list, focused)?.focus({ preventScroll: true });
    if (arriving) revealChosen(list, "composer-model");
  };

  const PRESSES = {
    cancel: () => popover.close(true),
    apply: () => {
      const chosen = draft;
      popover.close(true);
      onChoose(chosen);
    },
  };

  const open = () => {
    draft = { ...standing.choice };
    const release = hold();
    popover = openComposerPopover({
      anchor: button, label: "Model settings", className: "composer-settings", html: settingsHtml(standing, draft),
      onClose: () => { popover = null; draft = null; release(); },
    });
    popover.element.addEventListener("change", ({ target }) => {
      const field = target.closest("[data-settings-field]")?.dataset.settingsField;
      if (!field) return;
      draft = modelMenuSelection(`${field}:${target.value}`, draft);
      paintPopover();
      revealChosen(optionsList(), target.name);
    });
    popover.element.addEventListener("click", ({ target }) => {
      PRESSES[target.closest("[data-settings]")?.dataset.settings]?.();
    });
    revealChosen(optionsList(), "composer-model");
  };

  button.addEventListener("click", () => {
    if (popover) popover.close(true);
    else if (standing) open();
  });

  /** An open popover keeps its draft, unless its models are no longer the ones on offer. */
  const refreshPopover = (moved) => {
    if (!popover) return;
    if (moved) popover.close();
    else paintPopover();
  };

  return {
    set(catalog, provider, choice, activeModel = "", activeEffort = "") {
      const next = { catalog, provider, choice, model: choice.model || "", effort: choice.effort || "", activeModel, activeEffort };
      if (standing && standing.catalog === catalog && sameChoice(standing, next)) return;
      const moved = standing && standing.provider !== provider;
      standing = next;
      paintButton();
      refreshPopover(moved);
    },
    dispose() { popover?.close(); },
  };
}
