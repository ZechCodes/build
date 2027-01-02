import { NO_AGENT_CHOICE, activeModelLabel, chosenProviderId, reconcileAgentChoice } from "./agentChoice.js";
import { harnessIconHtml } from "./harnessIcon.js";
import { ICON_CHEVRON_DOWN } from "./icons.js";
import { effortLevels, effortOptionsHtml, effortSupported, matchCatalogModel, modelParams } from "./modelPicker.js";
import { creationChoice, catalogForProvider, creatableCatalog, providerInSameFamily, providerLabel } from "./providerCatalog.js";
import { scrollWithin } from "./scrollWithin.js";
import { esc } from "./text.js";
import "../styles/projectAgentPicker.css";
import { DYNAMIC_MODEL_UPDATE, dynamicModelIssue, isDynamicHarness } from "./dynamicModelCatalog.js";
import { dynamicModelPickerHtml, replaceModelPickerContents } from "./dynamicModelPicker.js";

const PROVIDER_BUTTON = "[data-agent-picker-provider]";
const MODEL_BUTTON = "[data-agent-picker-model]";
const NAMED_HARNESSES = new Set(["pi_rpc"]);
const mountedPickers = new WeakMap();
let pickerCount = 0;

function installedCatalog(catalog) {
  const offered = creatableCatalog(catalog);
  const installed = new Set((catalog?.providers || []).filter(provider => provider.installed !== false).map(provider => provider.id));
  return { ...offered, providers: offered.providers.filter(provider => installed.has(provider.id) || provider.unavailableReason) };
}

function missingHarness(catalog, choice) {
  return choice.provider && !catalog.providers.some(row => row.id === choice.provider);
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

function selectedChoice(catalog, selected, defaultChoice) {
  const provider = selected?.provider || defaultChoice.provider || catalog?.default_provider || "claude_adk";
  return creationChoice({ provider, model: selected?.model, effort: selected?.effort });
}

// New project submits exactly the displayed choice. A refresh may invalidate
// the draft, but must never turn it into an override for a different agent.
export function newProjectAgent(catalog, selected, defaultChoice) {
  const offered = installedCatalog(catalog);
  const choice = selectedChoice(catalog, selected, defaultChoice);
  const reason = catalogForProvider(offered, choice.provider).unavailableReason;
  const issue = reason || (catalog && unavailableChoice(offered, choice)
    ? "This Project Builder choice is no longer available. Choose another harness or model." : "");
  const params = Object.fromEntries(Object.entries(choice).filter(([, value]) => value));
  return { choice, issue, params };
}

function incompleteOffer({ complete, stale, dropped, discovery }) {
  return discovery?.state !== "ready" || stale || dropped || !complete;
}

function unavailableChoice(catalog, choice) {
  if (!choice.provider) return false;
  const provider = catalog.providers.find(row => row.id === choice.provider);
  if (!provider) return true;
  if (!choice.model) return false;
  const model = provider.models.find(row => row.id === choice.model);
  if (provider.dynamic) {
    if (incompleteOffer(provider.dynamic)) return false;
    if (dynamicModelIssue(provider, choice.model)) return true;
  }
  return !model || Boolean(choice.effort && !supportedEfforts(provider, model).includes(choice.effort));
}

/** Send the selected provider explicitly. An older device may otherwise
 *  resolve the same default to a terminal session. */
export function projectAgentParams(catalog, choice, defaultChoice = NO_AGENT_CHOICE) {
  const offered = installedCatalog(catalog);
  const requested = selectedChoice(catalog, choice, defaultChoice);
  if (!catalog) return modelParams([], requested.model, requested.effort, requested.provider);
  const selected = clampChoice(offered, requested, defaultChoice);
  const provider = providerFor(offered, selected.provider, defaultChoice);
  if (provider.unavailableReason) throw new Error(provider.unavailableReason);
  return modelParams(provider.models || [], selected.model, selected.effort, selected.provider || provider.id || "claude_adk");
}

function pickerHtml(id, projectOnly) {
  return `<div class="project-agent-picker">
    <span id="${id}-label" class="create-label project-agent-picker-label">Project Builder</span>
    <button type="button" class="project-agent-picker-trigger${projectOnly ? " select-face" : ""}" aria-expanded="false" aria-controls="${id}-popup" aria-labelledby="${id}-label ${id}-value">
      <span id="${id}-value" class="project-agent-picker-value"></span>
      ${projectOnly ? "" : `<span class="project-agent-picker-caret" aria-hidden="true">${ICON_CHEVRON_DOWN}</span>`}
    </button>
    <div id="${id}-popup" class="project-agent-picker-popup" role="group" aria-label="Project Builder choices" hidden></div>
  </div>`;
}

function providerButton({ id, label, unavailableReason }, chosen, named) {
  const name = named || NAMED_HARNESSES.has(id) ? `<span class="project-agent-picker-harness-name">${esc(label)}</span>` : "";
  return `<button type="button" data-agent-picker-provider="${esc(id)}" aria-pressed="${id === chosen}"
    aria-label="${esc(label)}" title="${esc(unavailableReason || label)}"${unavailableReason ? " disabled" : ""}>${harnessIconHtml(id)}${name}</button>`;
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

function popupHtml(catalog, choice, defaultChoice, id, projectOnly) {
  const provider = projectOnly && missingHarness(catalog, choice) ? null : providerFor(catalog, choice.provider, defaultChoice);
  const reason = catalog.providers.find(row => row.unavailableReason)?.unavailableReason;
  const note = reason ? `<p class="model-update-note">${esc(reason)}</p>` : "";
  const providers = projectOnly && catalog.providers.length ? catalog.providers : [defaultOption, ...catalog.providers];
  return `<div class="project-agent-picker-columns">
    <div class="project-agent-picker-harnesses" role="group" aria-label="Harness">
      ${providers.map(option => providerButton(option, choice.provider, projectOnly)).join("")}
    </div>
    <div class="project-agent-picker-models" role="group" aria-label="Model">
      ${modelChoices(provider, choice, id, projectOnly)}
    </div>
  </div>${note}${provider ? effortHtml(provider, choice) : ""}`;
}

function modelChoices(provider, choice, id, projectOnly) {
  if (!provider) return '<p class="sub">Choose a harness to see its models.</p>';
  if (!provider.dynamic) return legacyModelChoices(provider, choice.model);
  const pressed = projectOnly ? ` aria-pressed="${!choice.model}"` : "";
  return `<button type="button" data-agent-picker-model=""${pressed}>Use harness default</button>
    ${dynamicModelPickerHtml(provider, choice.model, { id: `${id}-model` })}`;
}

function legacyModelChoices(provider, model) {
  if (provider.unavailableReason) return provider.id === "pi_rpc" ? `<p class="model-update-note">${esc(provider.unavailableReason)}</p>` : "";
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
  (container.querySelector(`${selector}[aria-pressed="true"]`) || container.querySelector(`${selector}:enabled`))?.focus();
}

function moveInColumn(button, direction) {
  const buttons = [...button.parentElement.querySelectorAll("button:enabled")];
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
  host.innerHTML = pickerHtml(id, options.projectOnly);
  const trigger = host.querySelector("button");
  const value = host.querySelector(".project-agent-picker-value");
  const popup = host.querySelector(".project-agent-picker-popup");
  const document = host.ownerDocument;
  const view = document.defaultView;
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
    // Let Escape dismiss the nested effort or model select before the picker.
    if (inputs.projectOnly && view.CSS?.supports?.("selector(select:open)") && popup.querySelector("select:open")) return;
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
    defaultChoice = creationChoice(next.defaultChoice || NO_AGENT_CHOICE);
    const initial = creationChoice(next.choice || defaultChoice);
    choice = next.projectOnly ? initial : clampChoice(catalog, initial, defaultChoice);
    trigger.disabled = Boolean(next.disabled);
    if (keepOpen && providerFor(catalog, browsing.provider, defaultChoice).dynamic) paintPopup();
    else hide(hadFocus);
    paintValue();
  }

  function dynamicPopupStays(next) {
    return !popup.hidden && inputs.deviceId === next.deviceId && !next.disabled
      && isDynamicHarness(browsing?.provider || defaultChoice?.provider);
  }

  function displayChoice() {
    if (inputs.projectOnly) return choice;
    const fallback = catalog.providers.length ? clampChoice(catalog, defaultChoice, defaultChoice) : defaultChoice;
    const selected = choice.provider || choice.model || choice.effort ? choice : fallback;
    return { ...selected, provider: providerFor(catalog, selected.provider, defaultChoice).id || selected.provider };
  }

  function paintValue() {
    const selected = displayChoice();
    const providerId = selected.provider;
    const name = inputs.projectOnly && missingHarness(catalog, selected)
      ? selected.model : activeModelLabel(catalog, providerId, selected.model);
    const model = name || "Default";
    const label = selected.effort ? `${model} · ${selected.effort}` : model;
    const harness = providerId ? providerLabel(providerId) : "Default harness";
    const fullLabel = inputs.projectOnly && !providerId ? "Device default" : `${harness} · ${label}`;
    const content = inputs.projectOnly || NAMED_HARNESSES.has(providerId)
      ? `<span title="${esc(fullLabel)}">${esc(fullLabel)}</span>`
      : `<span class="sr-only">${esc(harness)} </span><span title="${esc(label)}">${esc(label)}</span>`;
    value.innerHTML = `${harnessIconHtml(providerId)}${content}`;
    trigger.title = fullLabel;
  }

  function show() {
    popup.hidden = false;
    if (inputs.projectOnly) {
      popup.setAttribute("popover", "manual");
      popup.showPopover?.();
      view.addEventListener("resize", positionMenu);
    }
    trigger.setAttribute("aria-expanded", "true");
    browsing = choice;
    if (inputs.projectOnly && !choice.provider) {
      browsing = { ...choice, provider: chosenProviderId(catalog, choice) };
    }
    paintPopup();
    focusButton(popup, PROVIDER_BUTTON);
    document.addEventListener("pointerdown", closeOutside, true);
    removal.observe(document.body, { childList: true, subtree: true });
  }

  function positionMenu() {
    const rect = trigger.getBoundingClientRect();
    const below = view.innerHeight - rect.bottom;
    popup.style.width = `${rect.width}px`;
    const above = below < popup.scrollHeight + 18 && rect.top > below;
    popup.style.left = `${rect.left}px`;
    popup.style.top = above ? "auto" : `${rect.bottom + 6}px`;
    popup.style.bottom = above ? `${view.innerHeight - rect.top + 6}px` : "auto";
    popup.style.maxHeight = `${(above ? rect.top : below) - 16}px`;
  }

  function closeOutside(event) {
    if (!host.contains(event.target)) hide(false);
  }

  function hide(restoreFocus) {
    if (popup.hidden) return;
    if (inputs.projectOnly) {
      view.removeEventListener("resize", positionMenu);
      popup.hidePopover?.();
    }
    popup.hidden = true;
    document.removeEventListener("pointerdown", closeOutside, true);
    removal.disconnect();
    trigger.setAttribute("aria-expanded", "false");
    if (restoreFocus) trigger.focus({ preventScroll: true });
  }

  function paintPopup() {
    replaceModelPickerContents(popup, popupHtml(catalog, browsing, defaultChoice, id, inputs.projectOnly));
    if (inputs.projectOnly) positionMenu();
    const selected = popup.querySelector(`${MODEL_BUTTON}[aria-pressed="true"]`);
    if (selected) scrollWithin(selected.parentElement, selected, { block: "nearest", behavior: "auto" });
  }

  function selectOption(event) {
    const harness = event.target.closest(PROVIDER_BUTTON);
    if (harness) {
      const provider = harness.dataset.agentPickerProvider;
      browsing = provider === choice.provider ? choice : reconcileAgentChoice({ provider }, { providerChanged: true });
      if (inputs.projectOnly && provider !== choice.provider) commit(browsing);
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
    choice = inputs.projectOnly ? next : clampChoice(catalog, next, defaultChoice);
    browsing = choice;
    inputs = { ...inputs, choice };
    paintValue();
    inputs.onChange?.(choice);
  }
}
