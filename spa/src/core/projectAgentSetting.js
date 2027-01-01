// The device's project agent: the harness, model and reasoning effort a
// project's agent starts on.
//
// A project agent talks ABOUT a project rather than working in a checkout, and
// the harness that suits that job is often not the one coding work leads with.
// So it is asked for alone — and asked of the MACHINE, beside the fallback
// agent (core/defaultHarness.js), because the setting is persistent and the
// bridge that runs the agent is what holds it. No browser is asked at first use.
//
// Painted from settings.get and models.list, saved with settings.set, repainted
// from whatever the bridge answers: the controls show what the device actually
// holds, never what was merely attempted.

import { creatableCatalog, creationChoice } from "./providerCatalog.js";
import { ICON_AGENT } from "./icons.js";
import {
  catalogForProvider,
  effortOptionsHtml,
  effortSupported,
  modelInCatalog,
  modelNoteHtml,
  modelOptionsHtml,
  normalizeModelCatalog,
  providerOptionsHtml,
} from "./modelPicker.js";
import { isDynamicHarness } from "./dynamicModelCatalog.js";
import { dynamicModelPickerHtml, replaceModelPickerContents } from "./dynamicModelPicker.js";
import { deviceModelsAddress, deviceSettingsAddress, watchSettingsRecord } from "./settingsRecords.js";

const word = (value) => (typeof value === "string" ? value : "");

/** What a new project agent starts on, as a settings payload states it: the
 *  native equivalent, with its fallback harness standing where they name no
 *  harness. An empty model or effort is "whatever the harness's own config
 *  says" — the same "no preference" the bridge means by leaving it out.
 *
 *  Never throws: a machine answering something this client cannot read has no
 *  preference as far as the reader is concerned. */
export function projectAgentChoiceOf(settings) {
  const chosen = settings?.project_agent || {};
  return creationChoice({
    provider: word(chosen.provider) || word(settings?.default_harness),
    model: word(chosen.model),
    effort: word(chosen.effort),
  });
}

// New project can be the first surface to need settings on this device.
// The wizard already follows cache changes, including a newer settings edit.
export async function loadProjectAgentSetting(deviceId, callRpc, owner) {
  const record = watchSettingsRecord(deviceSettingsAddress(deviceId), () => {}, { owner });
  try {
    await record.pull(() => callRpc("settings.get"));
  } finally {
    record.dispose();
  }
}

/** The panel, empty. `mountProjectAgentSetting` fills the selects from the
 *  bridge — rendering them pre-filled would show a choice nobody has confirmed
 *  is this machine's. */
export function projectAgentPanelHtml() {
  return `<div class="panel">
      <h3>${ICON_AGENT}Project agent</h3>
      <div class="dim" style="font-size:13px;margin-bottom:10px">What a project's agent starts on. It is the one agent that talks about a project instead of working in a checkout, so it starts on its own choice rather than the fallback above. Agents already running keep what they were started on.</div>
      <div class="field-row" style="display:flex;gap:10px;flex-wrap:wrap">
        <div class="field" style="flex:1;min-width:150px"><label for="projectagentharness">Agent</label>
          <select id="projectagentharness" disabled><option>loading…</option></select></div>
        <div class="field" style="flex:1;min-width:150px"><label data-project-agent-model-label for="projectagentmodel">Model</label>
          <select id="projectagentmodel" disabled><option>loading…</option></select>
          <div data-project-agent-dynamic-model hidden></div>
          <div id="projectagentmodelnote"></div></div>
        <div class="field" style="flex:1;min-width:150px"><label for="projectagenteffort">Reasoning effort</label>
          <select id="projectagenteffort" disabled><option>loading…</option></select></div>
      </div>
      <div class="dim" id="projectagentsaved" style="font-size:12px;min-height:16px"></div>
      <div class="adderr" id="projectagenterr"></div>
    </div>`;
}

/** The harness this machine's answer names, held to the catalog the same
 *  machine offers: a provider the catalog does not carry is a Settings error,
 *  not a silent move to another one. */
function offeredHarness(providers, providerId) {
  if (isDynamicHarness(providerId)) return providerId;
  if (!providers.some((provider) => provider.id === providerId)) {
    throw new Error(
      "the project agent's harness is missing, malformed, or absent from models.list.providers",
    );
  }
  return providerId;
}

/** Wire the panel to the bridge: paint from settings.get, save on every change,
 *  and repaint from the answer. */
export async function mountProjectAgentSetting(host, { callRpc, deviceId = "", onSaved = async () => {}, loadCatalog }) {
  const harness = host.querySelector("#projectagentharness");
  const model = host.querySelector("#projectagentmodel");
  const modelNote = host.querySelector("#projectagentmodelnote");
  const dynamicModel = host.querySelector("[data-project-agent-dynamic-model]");
  const modelLabel = host.querySelector("[data-project-agent-model-label]");
  const effort = host.querySelector("#projectagenteffort");
  const saved = host.querySelector("#projectagentsaved");
  const error = host.querySelector("#projectagenterr");
  if (!harness || !model || !effort) return;
  const controls = [harness, model, effort];
  let providers = [];
  let cachedSettings;

  const clearUnconfirmedSelection = () => {
    if (dynamicModel) dynamicModel.replaceChildren();
    for (const control of controls) {
      control.innerHTML = "";
      control.disabled = true;
    }
  };
  const renderModel = (offered, choice) => {
    if (dynamicModel) {
      dynamicModel.hidden = !offered.dynamic;
      model.hidden = Boolean(offered.dynamic);
      modelLabel.htmlFor = offered.dynamic ? "projectagentmodel-dynamic" : model.id;
      replaceModelPickerContents(dynamicModel, offered.dynamic
        ? dynamicModelPickerHtml(offered, choice.model, { id: "projectagentmodel-dynamic" }) : "");
      const control = dynamicModel.querySelector("select");
      if (control) control.onchange = () => save({ provider: offered.id, model: control.value || null, effort: null });
    }
    model.innerHTML = modelOptionsHtml(offered.models || [], choice.model, offered);
    if (modelNote) modelNote.innerHTML = modelNoteHtml(offered);
  };
  const renderConfirmedSettings = () => {
    if (!cachedSettings || !providers.length) return;
    const choice = projectAgentChoiceOf(cachedSettings);
    const offered = catalogForProvider({ providers }, offeredHarness(providers, choice.provider));
    const models = offered.models || [];
    const takesEffort = effortSupported(models, choice.model, offered);
    harness.innerHTML = providerOptionsHtml(providers, choice.provider, { keepSaved: true });
    renderModel(offered, choice);
    effort.innerHTML = effortOptionsHtml(
      offered.efforts || [],
      takesEffort ? choice.effort : "",
      modelInCatalog(models, choice.model),
    );
    for (const control of controls) control.disabled = false;
    model.disabled = isDynamicHarness(choice.provider) || !!offered.unavailableReason;
    effort.disabled = !takesEffort || !!offered.unavailableReason;
  };
  const settingsRecord = watchSettingsRecord(deviceSettingsAddress(deviceId), (settings) => {
    cachedSettings = settings;
    try { renderConfirmedSettings(); } catch (failure) { clearUnconfirmedSelection(); error.textContent = failure.message; }
  }, { owner: harness });
  const catalogRecord = watchSettingsRecord(deviceModelsAddress(deviceId), (catalog) => {
    if (!catalog) return;
    if (!Array.isArray(catalog.providers) || catalog.providers.length === 0) {
      clearUnconfirmedSelection();
      error.textContent = "models.list.providers is missing, malformed, or empty";
      return;
    }
    providers = creatableCatalog(normalizeModelCatalog(catalog, deviceId)).providers;
    try { renderConfirmedSettings(); } catch (failure) { clearUnconfirmedSelection(); error.textContent = failure.message; }
  }, { owner: harness });

  /** One change, written and confirmed. A refusal says so and puts the controls
   *  back on what the device holds, so nothing on screen is a choice the
   *  machine never took. */
  const save = async (patch) => {
    for (const control of controls) control.disabled = true;
    dynamicModel?.querySelector("dynamic-model-picker")?.setAttribute("inert", "");
    error.textContent = "";
    saved.textContent = "Saving…";
    try {
      const settings = await callRpc("settings.set", { project_agent: patch });
      await settingsRecord.write(settings);
      renderConfirmedSettings();
      await onSaved(settings);
      saved.textContent = "Saved. New project agents start here.";
    } catch (saveError) {
      error.textContent = saveError.message;
      saved.textContent = "";
      try {
        await settingsRecord.pull(() => callRpc("settings.get"));
      } catch (reloadError) {
        error.textContent = `${saveError.message}. Reload failed: ${reloadError.message}`;
      }
      renderConfirmedSettings();
    }
  };

  // A model belongs to its harness and an effort to its model, so moving the
  // one above drops what was chosen under it. An emptied select is "no
  // preference", which on the wire is the `null` that clears the word.
  harness.onchange = () => save({ provider: harness.value, model: null, effort: null });
  model.onchange = () => save({ model: model.value || null, effort: null });
  effort.onchange = () => save({ ...(isDynamicHarness(harness.value) && { provider: harness.value }), effort: effort.value || null });

  try {
    await Promise.all([
      settingsRecord.pull(() => callRpc("settings.get")),
      loadCatalog ? loadCatalog() : catalogRecord.pull(() => callRpc("models.list")),
    ]);
  } catch (readError) {
    if (!cachedSettings || !providers.length) {
      clearUnconfirmedSelection();
      error.textContent = readError.message;
    }
  }
}
