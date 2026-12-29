// The composer's model button and the one popover behind it: which model the
// next turn runs on and how hard it thinks, chosen together and applied
// together. The choice is a draft until Apply; Cancel, Escape and a press
// outside all drop it.

import { modelFamilyName, modelMenuSelection, modelMenuTitle, shortModelLabel } from "./agentChoice.js";
import { paintOptions } from "./composerSettingsOptions.js";
import { openComposerPopover } from "./composerPopover.js";
import { ICON_CHEVRON_DOWN } from "./icons.js";
import { isDynamicHarness } from "./dynamicModelCatalog.js";
import { dynamicModelPickerHtml, replaceModelPickerContents } from "./dynamicModelPicker.js";
import { catalogForProvider } from "./providerCatalog.js";
import { effortOptionsHtml, modelInCatalog } from "./modelPicker.js";
import { esc } from "./text.js";

const SETTINGS_HTML = `<div class="composer-settings-body"></div>
  <div class="composer-settings-actions">
    <button type="button" class="btn mini" data-settings="cancel">Cancel</button>
    <button type="button" class="btn mini primary" data-settings="apply">Apply</button>
  </div>`;

/** The popover as it opens: everything already held, before anything is asked. */
function settingsHtml(document, standing, draft) {
  const shell = document.createElement("div");
  shell.innerHTML = SETTINGS_HTML;
  paintSettingsOptions(shell.firstElementChild, standing, draft);
  return shell.innerHTML;
}

function rejectionNote(standing, draft) {
  const model = draft.model || standing.activeModel;
  return standing.provider === "pi_rpc" && model && standing.rejectedModel === model
    ? '<p class="model-update-note" role="status">The Pi provider rejected this model. Choose a model your account can use.</p>'
    : "";
}

function paintSettingsOptions(list, standing, draft, options) {
  if (!isDynamicHarness(standing.provider)) return paintOptions(list, standing, draft, options);
  const offer = catalogForProvider(standing.catalog || {}, standing.provider);
  const rejection = rejectionNote(standing, draft);
  if (!offer.dynamic) {
    list.innerHTML = `<p role="status">This device does not currently offer ${esc(offer.label)} models.</p>
      ${draft.model ? `<p class="model-update-note">Saved model: ${esc(draft.model)}</p>` : ""}${rejection}`;
    return;
  }
  const model = modelInCatalog(offer.models, draft.model);
  replaceModelPickerContents(list, `<div data-settings-field="model">
    <label for="composer-dynamic-model">Model</label>
    ${dynamicModelPickerHtml(offer, draft.model, { id: "composer-dynamic-model" })}
    ${rejection}
    </div>
    <label for="composer-dynamic-effort">Reasoning effort</label>
    <select id="composer-dynamic-effort" data-settings-field="effort"${model?.efforts.length ? "" : " disabled"}>
      ${effortOptionsHtml([], draft.effort, model)}
    </select>`);
}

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
  ["provider", "model", "effort", "activeModel", "activeEffort", "rejectedModel"].every((key) => left[key] === right[key]);

/** `onChoose(choice)` hears an applied choice, and `onOpen()` the popover
 *  opening, once it shows the options it has. `hold()` keeps the composer as
 *  it stands while the popover is open and returns the release. */
export function mountComposerSettings(slot, { onChoose, onOpen = () => {}, hold = () => () => {} }) {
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
    name.textContent = isDynamicHarness(provider) ? short : modelFamilyName(short) || short;
    button.title = title;
    button.setAttribute("aria-label", `${short}. ${title}`);
  };

  const optionsList = () => popover.element.querySelector(".composer-settings-body");
  const updateApply = () => {
    popover.element.querySelector('[data-settings="apply"]').disabled =
      isDynamicHarness(standing.provider) && !catalogForProvider(standing.catalog || {}, standing.provider).dynamic;
  };

  /** Redraw the options where the reader left them. `refreshed`: the catalog
   *  is what changed, so models that come and go are seen to. */
  const paintPopover = (refreshed = false) => {
    const list = optionsList();
    const arriving = !list.querySelector("input");
    paintSettingsOptions(list, standing, draft, { place: popover.place, animate: refreshed && !arriving });
    updateApply();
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
      anchor: button, label: "Model settings", className: "composer-settings", html: settingsHtml(slot.ownerDocument, standing, draft),
      onClose: () => { popover = null; draft = null; release(); },
    });
    popover.element.addEventListener("change", ({ target }) => {
      const field = target.closest("[data-settings-field]")?.dataset.settingsField;
      if (!field || target.matches('input[type="search"]')) return;
      draft = modelMenuSelection(`${field}:${target.value}`, draft);
      paintPopover();
      revealChosen(optionsList(), target.name);
    });
    updateApply();
    popover.element.addEventListener("click", ({ target }) => {
      PRESSES[target.closest("[data-settings]")?.dataset.settings]?.();
    });
    revealChosen(optionsList(), "composer-model");
    onOpen();
  };

  button.addEventListener("click", () => {
    if (popover) popover.close(true);
    else if (standing) open();
  });

  /** An open popover keeps its draft, unless its models are no longer the ones on offer. */
  const refreshPopover = (moved, refreshed) => {
    if (!popover) return;
    if (moved) popover.close();
    else paintPopover(refreshed);
  };

  return {
    set(catalog, provider, choice, activeModel = "", activeEffort = "", rejectedModel) {
      const next = { catalog, provider, choice, model: choice.model || "", effort: choice.effort || "", activeModel, activeEffort, rejectedModel };
      if (standing && standing.catalog === catalog && sameChoice(standing, next)) return;
      const moved = standing && standing.provider !== provider;
      const refreshed = standing && standing.catalog !== catalog;
      standing = next;
      paintButton();
      refreshPopover(moved, refreshed);
    },
    dispose() { popover?.close(); },
  };
}
