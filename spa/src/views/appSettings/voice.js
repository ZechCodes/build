import { App } from "../../appState.js";
import { voiceProofBrowser } from "../../config.js";
import { onDevicesChanged } from "../../devices.js";
import { shownDeviceName } from "../../core/devicePolicy.js";
import { subscribeCache } from "../../core/localCache.js";
import { VOICE_PERMISSION_CHOICES, VOICE_PERMISSION_ROWS } from "../../core/voiceAgent/permissionRows.js";
import { readVoiceProvider, voiceProviderAddress } from "../../core/voiceAgent/providerCache.js";
import { SPOKEN_UPDATE_CHOICES, SPOKEN_UPDATE_ROWS } from "../../core/voiceAgent/updateRows.js";
import { captureSettingsAccount } from "../../core/settingsAccount.js";
import { readVoiceSettings, saveVoiceSettings, watchVoiceSettings } from "../../core/voiceAgent/settings.js";

const permissionId = (key) => `voice-permission-${key}`;
const updateId = (key) => `voice-update-${key}`;
const choiceRow = (id, label, choices) => `
  <div class="voice-permission-row">
    <label for="${id}">${label}</label>
    <select id="${id}">${Object.entries(choices)
      .map(([value, text]) => `<option value="${value}">${text}</option>`).join("")}</select>
  </div>`;

const form = `
  <div class="voice-settings">
    <fieldset disabled>
      <section class="panel">
        <p id="voice-agent-licence-note" class="settings-intro">The voice model isn't part of Build. You install it on your own machine, and its licence allows noncommercial use only.</p>
        <label class="voice-settings-toggle">
          <input id="voice-agent-enabled" type="checkbox" aria-describedby="voice-agent-licence-note voice-agent-reliability-note voice-agent-trust-note"> Enable experimental voice
        </label>
        <p id="voice-agent-reliability-note" class="settings-intro">Voice is experimental. It often mishears and sometimes acts on the wrong thing, so keep actions that change something on Ask.</p>
        <p id="voice-agent-trust-note" class="settings-intro">Programs on the model's machine, including your coding agents, can use or block the voice model. A malicious one could pose as it and hear you.</p>
        <p class="settings-intro" data-browser-unsupported hidden>Voice requires a supported Chromium browser and HTTPS connection.</p>
      </section>
      <section class="panel">
        <h2>Provider</h2>
        <div class="voice-settings-provider">
          <div class="field">
            <label for="voice-agent-device">Inference device</label>
            <select id="voice-agent-device" aria-describedby="voice-agent-provider-note"></select>
          </div>
          <div class="field">
            <label for="voice-agent-model">Model</label>
            <select id="voice-agent-model" aria-describedby="voice-agent-provider-note"></select>
          </div>
        </div>
        <p id="voice-agent-provider-note" class="settings-intro"></p>
        <p class="settings-intro">Speech goes to the model on the chosen device. On hosted HTTPS, Cloudflare can read the audio.</p>
        <label class="voice-settings-toggle">
          <input id="voice-agent-share" type="checkbox" aria-describedby="voice-agent-share-note"> Share Build context from other devices
        </label>
        <p id="voice-agent-share-note" class="settings-intro">The inference device can receive task and conversation details from your other paired devices when the voice agent looks them up.</p>
      </section>
      <section class="panel">
        <h2 id="voice-agent-permissions" tabindex="-1">Permissions</h2>
        <p class="settings-intro">Always runs without a tap and shows the result. Ask shows a preview for you to confirm. Never blocks the action.</p>
        <p class="settings-intro">With Always, instructions in task or chat text could trigger an action, including sending a command to a coding agent.</p>
        ${VOICE_PERMISSION_ROWS.map(({ key, label }) => choiceRow(permissionId(key), label, VOICE_PERMISSION_CHOICES)).join("")}
      </section>
      <section class="panel">
        <h2>Spoken updates</h2>
        <p class="settings-intro">While voice is running, Build speaks a short summary of new work and shows the same words. It waits until nobody is talking, and stays silent during Hold and push to talk. Approval requests also covers questions agents ask you.</p>
        ${SPOKEN_UPDATE_ROWS.map(({ key, label }) => choiceRow(updateId(key), label, SPOKEN_UPDATE_CHOICES)).join("")}
      </section>
      <p class="settings-intro" role="status"></p>
    </fieldset>
  </div>`;

function selectOptions(select, items, selected) {
  select.replaceChildren(...items.map(({ text, value, disabled }) => {
    const option = new Option(text, value);
    option.disabled = Boolean(disabled);
    return option;
  }));
  select.value = selected;
}

function providerDevices(held, support) {
  const options = [{ value: "", text: "Choose a device" }];
  for (const { id } of App.devices) {
    const available = support.has(id);
    const name = shownDeviceName(App.devices, id) || "Unnamed device";
    options.push({ value: id, text: available ? name : `${name} (voice unavailable)`, disabled: !available && id !== held });
  }
  if (held && !options.some(({ value }) => value === held)) {
    options.push({ value: held, text: "Saved device (unavailable)" });
  }
  return options;
}

function showProvider({ device, model, note }, selected, support) {
  const id = selected?.deviceId ?? "";
  selectOptions(device, providerDevices(id, support), id);
  const available = support.get(id)?.model;
  const chosen = selected?.model || "";
  selectOptions(model, modelOptions(chosen, available), chosen || available || "");
  model.disabled = !available;
  note.textContent = providerNote(id, chosen, available);
}

function modelOptions(chosen, available) {
  const options = [];
  if (available) options.push({ value: available, text: available });
  if (chosen && chosen !== available) options.push({ value: chosen, text: `${chosen} (unavailable)` });
  return options.length ? options : [{ value: "", text: "No voice model" }];
}

function providerNote(id, chosen, available) {
  if (!id) return "Choose a device that has a voice model set up.";
  if (!available) return "This device has no voice model that Build can use.";
  if (chosen && chosen !== available) return "The saved model has changed on this device. Choose its current model.";
  return "Build checks the chosen model again when you start voice.";
}

function readForm(root) {
  return {
    fieldset: root.querySelector("fieldset"),
    enabled: root.querySelector("#voice-agent-enabled"),
    share: root.querySelector("#voice-agent-share"),
    device: root.querySelector("#voice-agent-device"),
    model: root.querySelector("#voice-agent-model"),
    note: root.querySelector("#voice-agent-provider-note"),
    status: root.querySelector("[role=status]"),
    rows: VOICE_PERMISSION_ROWS.map((row) => ({ ...row, select: root.querySelector(`#${permissionId(row.key)}`) })),
    updates: SPOKEN_UPDATE_ROWS.map(({ key }) => ({ key, select: root.querySelector(`#${updateId(key)}`) })),
  };
}

function settingsForm(root, { active, read, save }) {
  const controls = readForm(root);
  const pending = new Map();
  let saved;
  let support = new Map();
  const valueFor = (key, fallback) => pending.has(key) ? pending.get(key).value : fallback;
  const selected = () => valueFor("provider", saved?.provider);
  const permissionOf = ({ key, initial }) => valueFor(key, saved?.permissions[key] ?? (saved?.revision ? "ask" : initial));

  function paint() {
    controls.fieldset.disabled = !saved;
    controls.enabled.checked = valueFor("enabled", saved?.enabled) ?? false;
    controls.share.checked = valueFor("shareAcrossDevices", saved?.shareAcrossDevices) ?? false;
    showProvider(controls, selected(), support);
    for (const row of controls.rows) row.select.value = permissionOf(row);
    for (const { key, select } of controls.updates) select.value = valueFor(updateId(key), saved?.announcements[key] ?? "spoken");
  }

  async function settleWrite(key, token, success) {
    const latest = await read().catch(() => null);
    if (!active() || pending.get(key) !== token) return;
    if (latest && latest.revision >= (saved?.revision ?? 0)) saved = latest;
    pending.delete(key);
    if (!success) controls.status.textContent = "This change could not be saved.";
    paint();
  }

  function write(key, value, edit = { [key]: value }) {
    if (!active() || !saved) return;
    const token = { value };
    pending.set(key, token);
    controls.status.textContent = "";
    void save(edit).catch(() => false).then((success) => settleWrite(key, token, success));
  }

  controls.enabled.onchange = () => { void write("enabled", controls.enabled.checked); };
  controls.share.onchange = () => { void write("shareAcrossDevices", controls.share.checked); };
  controls.device.onchange = () => {
    const deviceId = controls.device.value;
    const provider = deviceId ? { deviceId, model: support.get(deviceId)?.model ?? "" } : null;
    void write("provider", provider);
    showProvider(controls, provider, support);
  };
  controls.model.onchange = () => {
    const provider = { deviceId: controls.device.value, model: controls.model.value };
    void write("provider", provider);
  };
  for (const { key, select } of controls.rows) {
    select.onchange = () => { void write(key, select.value, { permissions: { [key]: select.value } }); };
  }
  for (const { key, select } of controls.updates) {
    select.onchange = () => { void write(updateId(key), select.value, { announcements: { [key]: select.value } }); };
  }

  return {
    settings(value) {
      saved = value;
      if (!value) controls.status.textContent = "Voice settings could not be read.";
      paint();
    },
    providers(value) { support = value; paint(); },
  };
}

function watchProviders(active, apply) {
  let generation = 0;
  async function refresh() {
    const wanted = ++generation;
    const cached = await Promise.all(App.devices.map(async ({ id }) => [id, await readVoiceProvider(id)]));
    if (active() && wanted === generation) apply(new Map(cached.filter(([, value]) => value)));
  }
  const onChange = () => { void refresh().catch(() => {}); };
  const stopCache = subscribeCache({}, (address) => {
    if (!address.kind || address.kind === voiceProviderAddress(address.deviceId).kind) onChange();
  });
  const stopDevices = onDevicesChanged(onChange);
  onChange();
  return () => { generation += 1; stopCache(); stopDevices(); };
}

export function mountVoiceSettings({ root, registerDispose, isCurrent }) {
  const account = captureSettingsAccount();
  if (!account) {
    root.innerHTML = `<p class="settings-intro">Sign in to change voice settings.</p>`;
    return;
  }
  root.innerHTML = form;
  root.querySelector("[data-browser-unsupported]").hidden = voiceProofBrowser();
  const active = () => isCurrent() && account.current();
  const view = settingsForm(root, {
    active,
    read: () => readVoiceSettings(account),
    save: (edit) => saveVoiceSettings(account, edit, { useInitialPermissions: true }),
  });
  registerDispose(watchVoiceSettings(account, (value) => { if (active()) view.settings(value); }));
  registerDispose(watchProviders(active, view.providers));
}
