import { App } from "../../appState.js";
import { voiceProofBrowser } from "../../config.js";
import { onDevicesChanged } from "../../devices.js";
import { shownDeviceName } from "../../core/devicePolicy.js";
import { subscribeCache } from "../../core/localCache.js";
import { VOICE_PERMISSION_CHOICES, VOICE_PERMISSION_ROWS } from "../../core/voiceAgent/permissionRows.js";
import { readVoiceProvider, voiceProviderAddress } from "../../core/voiceAgent/providerCache.js";
import { captureVoiceSettingsAccount, readVoiceSettings, saveVoiceSettings, watchVoiceSettings } from "../../core/voiceAgent/settings.js";

const rowId = (key) => `voice-permission-${key}`;
const permission = ({ key, label }) => `
  <div class="voice-permission-row">
    <label for="${rowId(key)}">${label}</label>
    <select id="${rowId(key)}">${Object.entries(VOICE_PERMISSION_CHOICES)
      .map(([value, text]) => `<option value="${value}">${text}</option>`).join("")}</select>
  </div>`;

const form = `
  <form class="voice-settings">
    <fieldset disabled>
      <section class="panel">
        <label class="voice-settings-toggle">
          <input id="voice-agent-enabled" type="checkbox"> Enable experimental voice
        </label>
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
          <input id="voice-agent-share" type="checkbox"> Share Build context from other devices
        </label>
      </section>
      <section class="panel">
        <h2 id="voice-agent-permissions" tabindex="-1">Permissions</h2>
        <p class="settings-intro">Always runs without a tap and shows the result. Ask shows a preview for you to confirm. Never blocks the action.</p>
        <p class="settings-intro">With Always, instructions in task or chat text could trigger an action, including sending a command to a coding agent.</p>
        ${VOICE_PERMISSION_ROWS.map(permission).join("")}
      </section>
      <div class="voice-settings-save">
        <button class="btn primary" type="submit">Save</button>
        <span role="status"></span>
      </div>
    </fieldset>
  </form>`;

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
  const options = [{ value: "", text: "Choose a model" }];
  if (available) options.push({ value: available, text: available });
  if (chosen && chosen !== available) options.push({ value: chosen, text: `${chosen} (unavailable)` });
  selectOptions(model, options, chosen);
  model.disabled = options.length === 1;
  note.textContent = providerNote(id, chosen, available);
}

function providerNote(id, chosen, available) {
  if (!id) return "Choose a paired device that has advertised a voice model.";
  if (!available) return "The saved device has no supported voice model in its cached settings.";
  if (chosen && chosen !== available) return "The saved model has changed on this device. Choose its current model.";
  return "Build checks the chosen model again when you start voice.";
}

function readForm(root) {
  return {
    form: root.querySelector("form"),
    fieldset: root.querySelector("fieldset"),
    enabled: root.querySelector("#voice-agent-enabled"),
    share: root.querySelector("#voice-agent-share"),
    device: root.querySelector("#voice-agent-device"),
    model: root.querySelector("#voice-agent-model"),
    note: root.querySelector("#voice-agent-provider-note"),
    status: root.querySelector("[role=status]"),
    rows: VOICE_PERMISSION_ROWS.map((row) => ({ ...row, select: root.querySelector(`#${rowId(row.key)}`) })),
  };
}

function settingsForm(root, { active, read, save }) {
  const controls = readForm(root);
  const edit = { permissions: {} };
  let saved;
  let support = new Map();
  let busy = false;
  const selected = () => Object.hasOwn(edit, "provider") ? edit.provider : saved?.provider;
  const permissionOf = ({ key, initial }) => edit.permissions[key] ?? saved?.permissions[key] ?? (saved?.revision ? "ask" : initial);

  function paint() {
    controls.fieldset.disabled = busy || !saved;
    controls.enabled.checked = edit.enabled ?? saved?.enabled ?? false;
    controls.share.checked = edit.shareAcrossDevices ?? saved?.shareAcrossDevices ?? false;
    showProvider(controls, selected(), support);
    for (const row of controls.rows) row.select.value = permissionOf(row);
  }

  function noteEdit() { controls.status.textContent = ""; }
  controls.enabled.onchange = () => { edit.enabled = controls.enabled.checked; noteEdit(); };
  controls.share.onchange = () => { edit.shareAcrossDevices = controls.share.checked; noteEdit(); };
  controls.device.onchange = () => {
    const deviceId = controls.device.value;
    edit.provider = deviceId ? { deviceId, model: support.get(deviceId)?.model ?? "" } : null;
    showProvider(controls, selected(), support);
    noteEdit();
  };
  controls.model.onchange = () => {
    edit.provider = { deviceId: controls.device.value, model: controls.model.value };
    noteEdit();
  };
  for (const { key, select } of controls.rows) {
    select.onchange = () => { edit.permissions[key] = select.value; noteEdit(); };
  }

  controls.form.onsubmit = async (event) => {
    event.preventDefault();
    if (!active() || busy || !saved) return;
    const permissions = saved.revision ? edit.permissions : Object.fromEntries(controls.rows.map((row) => [row.key, permissionOf(row)]));
    busy = true;
    paint();
    const success = await save({ ...edit, permissions }).catch(() => false);
    if (!active()) return;
    busy = false;
    if (success) {
      saved = await read().catch(() => null);
      for (const key of Object.keys(edit)) delete edit[key];
      edit.permissions = {};
    }
    if (!active()) return;
    controls.status.textContent = success ? "Settings saved." : "Settings could not be saved.";
    paint();
  };

  return {
    settings(value) {
      saved = value;
      if (!value && !busy) controls.status.textContent = "Voice settings could not be read.";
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
  const account = captureVoiceSettingsAccount();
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
    save: (edit) => saveVoiceSettings(account, edit),
  });
  registerDispose(watchVoiceSettings(account, (value) => { if (active()) view.settings(value); }));
  registerDispose(watchProviders(active, view.providers));
}
