import { NO_AGENT_CHOICE, activeModelLabel, chosenProviderId, reconcileAgentChoice } from "./agentChoice.js";
import { harnessIconHtml } from "./harnessIcon.js";
import { ICON_CHEVRON_DOWN } from "./icons.js";
import { effortLevels, effortOptionsHtml, effortSupported, matchCatalogModel, modelParams } from "./modelPicker.js";
import { catalogForProvider, creatableCatalog, providerInSameFamily, providerLabel } from "./providerCatalog.js";
import { scrollWithin } from "./scrollWithin.js";
import { esc } from "./text.js";
import "../styles/projectAgentPicker.css";
import { DYNAMIC_MODEL_UPDATE, isDynamicHarness } from "./dynamicModelCatalog.js";
import { dynamicModelPickerHtml, replaceModelPickerContents } from "./dynamicModelPicker.js";

const PROVIDER_BUTTON = "[data-agent-picker-provider]";
const MODEL_BUTTON = "[data-agent-picker-model]";
const NAMED_HARNESSES = new Set(["pi", "pi_rpc"]);
const mountedPickers = new WeakMap();
let pickerCount = 0;

function installedCatalog(catalog) {
  const offered = creatableCatalog(catalog);
  const installed = new Set((catalog?.providers || []).filter(provider => provider.installed !== false).map(provider => provider.id));
  return { ...offered, providers: offered.providers.filter(provider => installed.has(provider.id)) };
}

function providerFor(catalog, providerId, defaultChoice) {
  return catalogForProvider(catalog, providerId || chosenProviderId(catalog, defaultChoice));
}

function offeredProvider(catalog, id) {
  return catalog.providers.find(provider => provider.id === id)?.id || providerInSameFamily(catalog.providers, id);
}

function supportedEfforts(provider, model) {
  const models = provider.models || [];
  return model && effortSupported(models, model.id) ? effortLevels(provider.efforts, model) : [];
}

function clampChoice(catalog, choice, defaultChoice) {
  const provider = offeredProvider(catalog, choice.provider);
  if (isDynamicHarness(choice.provider || defaultChoice?.provider)) return choice;
  if (choice.provider && !provider) return NO_AGENT_CHOICE;
  const offer = providerFor(catalog, provider, defaultChoice);
  const model = matchCatalogModel(offer.models, choice.model);
  const effort = supportedEfforts(offer, model).includes(choice.effort) ? choice.effort : "";
  return { provider, model: model?.id || "", effort };
}

/** The selected override; omitted fields let the device supply its defaults. */
export function projectAgentParams(catalog, choice, defaultChoice) {
  if (!choice) return {};
  if (!catalog) {
    const harness = dynamicOverrideHarness(choice, defaultChoice?.provider);
    return harness ? modelParams([], choice.model, choice.effort, harness) : {};
  }
  const offered = installedCatalog(catalog);
  const selected = clampChoice(offered, choice, defaultChoice);
  const provider = providerFor(offered, selected.provider, defaultChoice);
  const harness = selected.provider || dynamicOverrideHarness(selected, provider.id);
  return modelParams(provider.models || [], selected.model, selected.effort, harness);
}

function dynamicOverrideHarness(choice, fallback) {
  const harness = choice.provider || fallback;
  if (isDynamicHarness(harness) && (choice.provider || choice.model || choice.effort)) return harness;
  return "";
}

function pickerHtml(id) {
  return `<div class="project-agent-picker">
    <span id="${id}-label" class="create-label project-agent-picker-label">Project agent</span>
    <button type="button" class="project-agent-picker-trigger" aria-expanded="false" aria-controls="${id}-popup" aria-labelledby="${id}-label ${id}-value">
      <span id="${id}-value" class="project-agent-picker-value"></span>
      <span class="project-agent-picker-caret" aria-hidden="true">${ICON_CHEVRON_DOWN}</span>
    </button>
    <div id="${id}-popup" class="project-agent-picker-popup" role="group" aria-label="Project agent choices" hidden></div>
  </div>`;
}

function providerButton({ id, label }, chosen) {
  const name = NAMED_HARNESSES.has(id) ? `<span class="project-agent-picker-harness-name">${esc(label)}</span>` : "";
  return `<button type="button" data-agent-picker-provider="${esc(id)}" aria-pressed="${id === chosen}"
    aria-label="${esc(label)}" title="${esc(label)}">${harnessIconHtml(id)}${name}</button>`;
}

function modelButton({ id, label }, chosen) {
  return `<button type="button" data-agent-picker-model="${esc(id)}" aria-pressed="${id === chosen}" title="${esc(label)}">${esc(label)}</button>`;
}

const defaultOption = { id: "", label: "Default" };

function effortHtml(provider, choice) {
  const models = provider.models || [];
  const model = matchCatalogModel(models, choice.model);
  if (!supportedEfforts(provider, model).length) return "";
  return `<label class="project-agent-picker-effort"><span>Effort</span>
    <select>${effortOptionsHtml(provider.efforts, choice.effort, model)}</select></label>`;
}

function popupHtml(catalog, choice, defaultChoice, id) {
  const provider = providerFor(catalog, choice.provider, defaultChoice);
  const providers = [defaultOption, ...catalog.providers];
  const models = provider.dynamic
    ? `<button type="button" data-agent-picker-model="">Use harness default</button>
      ${dynamicModelPickerHtml(provider, choice.model, { id: `${id}-model` })}`
    : legacyModelChoices(provider, choice.model);
  return `<div class="project-agent-picker-columns">
    <div class="project-agent-picker-harnesses" role="group" aria-label="Harness">
      ${providers.map(option => providerButton(option, choice.provider)).join("")}
    </div>
    <div class="project-agent-picker-models" role="group" aria-label="Model">
      ${models}
    </div>
  </div>${effortHtml(provider, choice)}`;
}

function legacyModelChoices(provider, model) {
  if (isDynamicHarness(provider.id)) return `<p class="model-update-note">${esc(DYNAMIC_MODEL_UPDATE)}</p>`;
  return [defaultOption, ...(provider.models || [])].map((option) => modelButton(option, model)).join("");
}

function sameChoice(left, right) {
  return left?.provider === right?.provider && left?.model === right?.model && left?.effort === right?.effort;
}

function changedInputs(previous, next) {
  return previous.deviceId !== next.deviceId || previous.disabled !== next.disabled
    || !sameChoice(previous.choice, next.choice) || !sameChoice(previous.defaultChoice, next.defaultChoice)
    || (previous.catalog !== next.catalog && JSON.stringify(previous.catalog) !== JSON.stringify(next.catalog));
}

function focusButton(container, selector) {
  (container.querySelector(`${selector}[aria-pressed="true"]`) || container.querySelector(selector))?.focus();
}

function moveInColumn(button, direction) {
  const buttons = [...button.parentElement.querySelectorAll("button")];
  buttons[(buttons.indexOf(button) + direction + buttons.length) % buttons.length]?.focus();
}

function isChoiceButton(button) {
  return button.matches(`${PROVIDER_BUTTON}, ${MODEL_BUTTON}`);
}

/** Mount in a local form slot. Repeated mounts update the cached inputs without
 * resetting an open choice when the surrounding form redraws. */
export function mountProjectAgentPicker(host, options = {}) {
  if (mountedPickers.has(host)) {
    mountedPickers.get(host)(options);
    return;
  }
  const id = `project-agent-picker-${++pickerCount}`;
  host.innerHTML = pickerHtml(id);
  const trigger = host.querySelector("button");
  const value = host.querySelector(".project-agent-picker-value");
  const popup = host.querySelector(".project-agent-picker-popup");
  const document = host.ownerDocument;
  const removal = new MutationObserver(() => { if (!host.isConnected) hide(false); });
  let inputs = {}, catalog, choice, browsing, defaultChoice;
  mountedPickers.set(host, update);
  update(options);

  trigger.onclick = () => popup.hidden ? show() : hide(true);
  host.addEventListener("focusout", event => {
    // Repainting a focused choice may blur it before its replacement takes focus.
    if (event.relatedTarget && !host.contains(event.relatedTarget)) hide(false);
  });
  popup.onclick = selectOption;
  popup.onchange = ({ target }) => {
    if (!target.matches("select")) return;
    if (target.closest("dynamic-model-picker")) selectModel(target.value);
    else commit({ ...browsing, effort: target.value });
  };
  const keyActions = {
    Escape: () => hide(true),
    Enter: button => button.click(),
    ArrowUp: button => moveInColumn(button, -1),
    ArrowDown: button => moveInColumn(button, 1),
    ArrowLeft: () => focusButton(popup, PROVIDER_BUTTON),
    ArrowRight: () => {
      const search = popup.querySelector("dynamic-model-picker input");
      if (search) search.focus();
      else focusButton(popup, MODEL_BUTTON);
    },
  };
  host.addEventListener("keydown", event => {
    const action = keyActions[event.key];
    if (popup.hidden || !action || (event.key !== "Escape" && !isChoiceButton(event.target))) return;
    event.preventDefault();
    event.stopPropagation();
    action(event.target);
  });

  function update(next) {
    const refresh = !catalog || changedInputs(inputs, next);
    const keepOpen = dynamicPopupStays(next);
    inputs = next;
    if (!refresh) return;
    const hadFocus = popup.contains(document.activeElement);
    catalog = installedCatalog(next.catalog);
    defaultChoice = next.defaultChoice || NO_AGENT_CHOICE;
    choice = clampChoice(catalog, next.choice || defaultChoice, defaultChoice);
    trigger.disabled = Boolean(next.disabled);
    if (keepOpen && providerFor(catalog, browsing.provider, defaultChoice).dynamic) paintPopup();
    else hide(hadFocus);
    paintValue();
  }

  function dynamicPopupStays(next) {
    return !popup.hidden && inputs.deviceId === next.deviceId && !next.disabled
      && isDynamicHarness(browsing?.provider || defaultChoice?.provider);
  }

  function paintValue() {
    const fallback = catalog.providers.length ? clampChoice(catalog, defaultChoice, defaultChoice) : defaultChoice;
    const selected = choice.provider || choice.model || choice.effort ? choice : fallback;
    const provider = providerFor(catalog, selected.provider, defaultChoice);
    const providerId = provider.id || selected.provider;
    const model = activeModelLabel(catalog, providerId, selected.model) || "Default";
    const label = selected.effort ? `${model} · ${selected.effort}` : model;
    const harness = providerId ? providerLabel(providerId) : "Default harness";
    const fullLabel = `${harness} · ${label}`;
    const showHarness = NAMED_HARNESSES.has(providerId);
    const hiddenHarness = showHarness ? "" : `<span class="sr-only">${esc(harness)} </span>`;
    const visibleLabel = esc(showHarness ? fullLabel : label);
    value.innerHTML = `${harnessIconHtml(providerId)}${hiddenHarness}<span title="${visibleLabel}">${visibleLabel}</span>`;
    trigger.title = fullLabel;
  }

  function show() {
    popup.hidden = false;
    trigger.setAttribute("aria-expanded", "true");
    browsing = choice;
    paintPopup();
    focusButton(popup, PROVIDER_BUTTON);
    document.addEventListener("pointerdown", closeOutside, true);
    removal.observe(document.body, { childList: true, subtree: true });
  }

  function closeOutside(event) {
    if (!host.contains(event.target)) hide(false);
  }

  function hide(restoreFocus) {
    if (popup.hidden) return;
    popup.hidden = true;
    document.removeEventListener("pointerdown", closeOutside, true);
    removal.disconnect();
    trigger.setAttribute("aria-expanded", "false");
    if (restoreFocus) trigger.focus({ preventScroll: true });
  }

  function paintPopup() {
    replaceModelPickerContents(popup, popupHtml(catalog, browsing, defaultChoice, id));
    const selected = popup.querySelector(`${MODEL_BUTTON}[aria-pressed="true"]`);
    if (selected) scrollWithin(selected.parentElement, selected, { block: "nearest", behavior: "auto" });
  }

  function selectOption(event) {
    const harness = event.target.closest(PROVIDER_BUTTON);
    if (harness) {
      const provider = harness.dataset.agentPickerProvider;
      browsing = provider === choice.provider ? choice : reconcileAgentChoice({ provider }, { providerChanged: true });
      paintPopup();
      focusButton(popup, PROVIDER_BUTTON);
      return;
    }
    const modelChoice = event.target.closest(MODEL_BUTTON);
    if (!modelChoice) return;
    selectModel(modelChoice.dataset.agentPickerModel);
  }

  function selectModel(model) {
    commit(reconcileAgentChoice({ ...browsing, model }, { modelChanged: !model || model !== browsing.model }));
    const provider = providerFor(catalog, choice.provider, defaultChoice);
    if (!supportedEfforts(provider, matchCatalogModel(provider.models, choice.model)).length) return hide(true);
    if (popup.hidden) return;
    paintPopup();
    focusButton(popup, MODEL_BUTTON);
  }

  function commit(next) {
    choice = clampChoice(catalog, next, defaultChoice);
    browsing = choice;
    inputs = { ...inputs, choice };
    paintValue();
    inputs.onChange?.(choice);
  }
}
