import { App } from "../../appState.js";
import { voiceProofBrowser } from "../../config.js";
import { onDevicesChanged } from "../../devices.js";
import { subscribeCache } from "../../core/localCache.js";
import { VOICE_PERMISSION_CHOICES, VOICE_PERMISSION_ROWS } from "../../core/voiceAgent/permissionRows.js";
import { readVoiceProvider, voiceProviderAddress } from "../../core/voiceAgent/providerCache.js";
import { readVoiceServices, refreshVoiceServices, voiceServicesAddress } from "../../core/voiceAgent/serviceList.js";
import { voiceProviderKey } from "../../core/voiceAgent/serviceIdentity.js";
import { paintVoiceDebug, voiceDebugFields, voiceDebugPanel } from "./voiceDebug.js";
import { copyOptions, paintVoicePicker, selectOptions } from "./voiceProvider.js";
import { SPOKEN_UPDATE_CHOICES, SPOKEN_UPDATE_ROWS } from "../../core/voiceAgent/updateRows.js";
import { captureSettingsAccount } from "../../core/settingsAccount.js";
import { readVoiceSettings, saveVoiceSettings, watchVoiceSettings } from "../../core/voiceAgent/settings.js";

const permissionId = (key) => `voice-permission-${key}`;
const updateId = (key) => `voice-update-${key}`;
const writeStatus = (id) => `<p class="voice-settings-status" id="${id}-status" role="status"></p>`;
const choiceRow = (id, label, choices) => `
  <div class="voice-permission-row">
    <label for="${id}">${label}</label>
    <select id="${id}" aria-describedby="${id}-status">${Object.entries(choices)
      .map(([value, text]) => `<option value="${value}">${text}</option>`).join("")}</select>
    ${writeStatus(id)}
  </div>`;

const form = `
  <div class="voice-settings">
    <p class="voice-settings-status" id="voice-agent-settings-status" role="status"></p>
    <fieldset disabled>
      <section class="panel">
        <p id="voice-agent-licence-note" class="settings-intro">The voice model isn't part of Build. You install it on your own device. The original EdgeIn model allows noncommercial use only.</p>
        <label class="voice-settings-toggle">
          <input id="voice-agent-enabled" type="checkbox" aria-describedby="voice-agent-enable-reason voice-agent-enabled-status voice-agent-licence-note voice-agent-reliability-note voice-agent-trust-note voice-agent-mic-note voice-agent-disclosure"> Enable experimental voice
        </label>
        <p id="voice-agent-enable-reason" class="settings-intro"></p>
        ${writeStatus("voice-agent-enabled")}
        <p id="voice-agent-reliability-note" class="settings-intro">Voice is experimental. It often mishears and sometimes acts on the wrong thing, so keep actions that change something on Ask.</p>
        <p id="voice-agent-trust-note" class="settings-intro">Programs on the model's device, including your coding agents, can use or block the voice model. A malicious one could pose as it and hear you.</p>
        <p id="voice-agent-mic-note" class="settings-intro">A slow microphone, such as some Bluetooth headsets, can still send the last moment of a mute.</p>
        <p id="voice-agent-disclosure" class="settings-intro">Once you press Start, the service hears your speech. It can receive Build details and ask to run actions under the permissions below. On hosted HTTPS, audio is encrypted in transit, but TLS terminates at Cloudflare's edge, not at your Build bridge.</p>
        <p class="settings-intro" data-browser-unsupported hidden>Voice requires a supported Chromium browser and HTTPS connection.</p>
      </section>
      <section class="panel">
        <div class="voice-settings-heading"><h2>Voice service</h2><button class="btn" id="voice-agent-refresh" type="button">Refresh</button></div>
        <div class="voice-settings-provider">
          <div class="field">
            <label for="voice-agent-device">Device</label>
            <select id="voice-agent-device" aria-describedby="voice-agent-provider-note"></select>
          </div>
          <div class="field">
            <label for="voice-agent-model">Service</label>
            <select id="voice-agent-model" aria-describedby="voice-agent-readiness voice-agent-provider-note voice-agent-model-status"></select>
            ${writeStatus("voice-agent-model")}
          </div>
        </div>
        <p id="voice-agent-readiness" class="settings-intro voice-settings-readiness"></p>
        <p id="voice-agent-provider-note" class="settings-intro"></p>
        <p class="settings-intro" id="voice-agent-install" hidden><a href="https://github.com/ZechCodes/build/blob/dev/docs/voice-agent.md">Install or register on this device</a></p>
        <p class="settings-intro" id="voice-agent-registration" hidden>Some voice settings on this device could not be read. Check the registration files, their permissions and the bridge log.</p>
        <p class="settings-intro" id="voice-agent-access"></p>
        <p class="settings-intro" id="voice-agent-features"></p>
        <label class="voice-settings-toggle">
          <input id="voice-agent-share" type="checkbox" aria-describedby="voice-agent-share-note voice-agent-share-status"> Share Build context from other devices
        </label>
        ${writeStatus("voice-agent-share")}
        <p id="voice-agent-share-note" class="settings-intro">The inference device can receive task and conversation details from your other paired devices when the voice agent looks them up.</p>
      </section>
      ${voiceDebugPanel(writeStatus)}
      <section class="panel">
        <h2 id="voice-agent-permissions" tabindex="-1">Permissions</h2>
        <p class="settings-intro">Always runs without a tap and shows the result. Ask shows a preview for you to confirm. Never blocks the action.</p>
        <p class="settings-intro">With Always, instructions in task or chat text could trigger an action, including sending a command to a coding agent.</p>
        <div class="voice-settings-copy" hidden>
          <div class="field"><label for="voice-agent-copy-from">Copy permissions from</label><select id="voice-agent-copy-from"></select></div>
          <button class="btn" id="voice-agent-copy" type="button" aria-describedby="voice-agent-copy-status">Copy permissions</button>
          ${writeStatus("voice-agent-copy")}
        </div>
        ${VOICE_PERMISSION_ROWS.map(({ key, label }) => choiceRow(permissionId(key), label, VOICE_PERMISSION_CHOICES)).join("")}
      </section>
      <section class="panel">
        <h2>Spoken updates</h2>
        <p class="settings-intro">While voice is running, Build speaks a short summary of new work and shows the same words. It waits until nobody is talking, and stays silent during Hold and push to talk. Approval requests also covers questions agents ask you.</p>
        ${SPOKEN_UPDATE_ROWS.map(({ key, label }) => choiceRow(updateId(key), label, SPOKEN_UPDATE_CHOICES)).join("")}
      </section>
    </fieldset>
  </div>`;

function readForm(root) {
  return {
    ...voiceDebugFields(root),
    fieldset: root.querySelector("fieldset"),
    enabled: root.querySelector("#voice-agent-enabled"),
    enableReason: root.querySelector("#voice-agent-enable-reason"),
    share: root.querySelector("#voice-agent-share"),
    device: root.querySelector("#voice-agent-device"),
    model: root.querySelector("#voice-agent-model"),
    note: root.querySelector("#voice-agent-provider-note"),
    readiness: root.querySelector("#voice-agent-readiness"),
    install: root.querySelector("#voice-agent-install"),
    registration: root.querySelector("#voice-agent-registration"),
    access: root.querySelector("#voice-agent-access"),
    features: root.querySelector("#voice-agent-features"),
    refresh: root.querySelector("#voice-agent-refresh"),
    copyFrom: root.querySelector("#voice-agent-copy-from"),
    copy: root.querySelector("#voice-agent-copy"),
    status: root.querySelector("#voice-agent-settings-status"),
    rows: VOICE_PERMISSION_ROWS.map((row) => ({ ...row, select: root.querySelector(`#${permissionId(row.key)}`) })),
    updates: SPOKEN_UPDATE_ROWS.map(({ key }) => ({ key, select: root.querySelector(`#${updateId(key)}`) })),
  };
}

function settingsForm(root, { active, read, save, refresh }) {
  const controls = readForm(root);
  const pending = new Map();
  const statusIds = new Map([
    ["enabled", controls.enabled.id], ["shareAcrossDevices", controls.share.id],
    ["localDebug", controls.localDebug.id],
    ["provider", controls.model.id], ["copy", controls.copy.id],
    ...controls.rows.map(({ key, select }) => [key, select.id]),
    ...controls.updates.map(({ select }) => [select.id, select.id]),
  ]);
  const statusFor = (key) => root.querySelector(`#${statusIds.get(key)}-status`);
  let saved;
  let inventories = new Map();
  let browsing;
  let choices = [];
  let sources = [];
  const valueFor = (key, fallback) => pending.get(key)?.value ?? fallback;
  const permissionOf = ({ key, initial }) => valueFor(key, saved?.permissions[key] ?? (saved?.revision ? "ask" : initial));
  const debugEnabled = () => Boolean(valueFor("localDebug", saved?.debugGrant));

  function paint() {
    const provider = valueFor("provider", saved?.provider);
    const deviceId = browsing ?? provider?.deviceId ?? "";
    const { rows, canEnable, note, row, inventory } = paintVoicePicker(controls, { devices: App.devices, deviceId, provider, inventories });
    choices = rows;
    const editingService = Boolean(provider && deviceId === provider.deviceId && !pending.has("provider"));
    paintChoices({ controls, saved, editingService, canEnable, permissionOf, valueFor });
    paintVoiceDebug(controls, { row, inventory, editingService, debugEnabled: debugEnabled() });
    controls.enableReason.textContent = enableReason(controls, { saved, editingService, canEnable, note });
    paintAnnouncements(controls.updates, saved?.announcements, valueFor);
    sources = saved?.configuredServices ?? [];
    paintCopy(controls, copyOptions(App.devices, sources, provider, inventories), editingService, pending.has("copy"));
  }

  async function settleWrite(key, token, success) {
    const latest = await read().catch(() => null);
    if (!active() || pending.get(key) !== token) return;
    if (latest && latest.revision >= (saved?.revision ?? 0)) saved = latest;
    pending.delete(key);
    if (key === "provider") browsing = undefined;
    if (!success) statusFor(key).textContent = "This change could not be saved. Try again.";
    paint();
  }

  function write(key, value, edit = { [key]: value }) {
    if (!active() || !saved) return;
    const token = { value };
    pending.set(key, token);
    statusFor(key).textContent = "";
    void save(edit).catch(() => false).then((success) => settleWrite(key, token, success));
  }

  const editService = (key, value, edit = { [key]: value }) => write(key, value, { target: saved?.provider, ...edit });
  controls.enabled.onchange = () => { editService("enabled", controls.enabled.checked); };
  controls.localDebug.onchange = () => { editService("localDebug", controls.localDebug.checked); };
  controls.share.onchange = () => { editService("shareAcrossDevices", controls.share.checked); };
  controls.device.onchange = () => { browsing = controls.device.value; paint(); };
  controls.model.onchange = () => {
    const chosen = choices.find(({ provider }) => voiceProviderKey(provider) === controls.model.value);
    if (!chosen || chosen.state === "incompatible") { paint(); return; }
    browsing = chosen.provider.deviceId;
    write("provider", chosen.provider, { provider: chosen.provider, selectService: true });
    paint();
  };
  controls.refresh.onclick = () => refresh(true);
  controls.copyFrom.onchange = () => { controls.copy.disabled = !controls.copyFrom.value; };
  controls.copy.onclick = () => {
    const source = sources.find((provider) => voiceProviderKey(provider) === controls.copyFrom.value);
    if (!source) return;
    editService("copy", source, { copyFrom: source });
    paint();
  };
  for (const { key, select } of controls.rows) {
    select.onchange = () => { editService(key, select.value, { permissions: { [key]: select.value } }); };
  }
  for (const { key, select } of controls.updates) {
    select.onchange = () => { write(updateId(key), select.value, { announcements: { [key]: select.value } }); };
  }

  return {
    settings(value) {
      saved = value;
      controls.status.textContent = value ? "" : "Voice settings could not be read.";
      paint();
    },
    providers(value) { inventories = value; paint(); },
    checking() { return saved?.enabled === true; },
  };
}

function enableReason(controls, { saved, editingService, canEnable, note }) {
  if (!controls.enabled.disabled || !saved) return "";
  if (!canEnable) return note;
  return editingService ? "" : "Choose a voice service before enabling voice.";
}

function paintCopy(controls, copies, editingService, copying) {
  const heldCopy = controls.copyFrom.value;
  selectOptions(controls.copyFrom, copies, copies.some(({ value }) => value === heldCopy) ? heldCopy : "");
  controls.copyFrom.closest(".voice-settings-copy").hidden = !editingService || copies.length < 2;
  controls.copy.disabled = !editingService || !controls.copyFrom.value || copying;
}

function paintChoices({ controls, saved, editingService, canEnable, permissionOf, valueFor }) {
  const enabled = valueFor("enabled", saved?.enabled) ?? false;
  controls.fieldset.disabled = !saved;
  controls.enabled.checked = enabled;
  controls.enabled.disabled = !enabled && !(editingService && canEnable);
  controls.share.checked = editingService && Boolean(valueFor("shareAcrossDevices", saved?.shareAcrossDevices));
  controls.share.disabled = !editingService;
  for (const row of controls.rows) {
    row.select.value = permissionOf(row);
    row.select.disabled = !editingService;
  }
}

function paintAnnouncements(updates, saved, valueFor) {
  for (const { key, select } of updates) select.value = valueFor(updateId(key), saved?.[key] ?? "spoken");
}

function watchProviders(account, active, apply) {
  let generation = 0;
  async function refresh() {
    const wanted = ++generation;
    const cached = await Promise.all(App.devices.map(async ({ id }) => {
      const [legacy, inventory] = await Promise.all([readVoiceProvider(id), readVoiceServices(account, id)]);
      return [id, { ...inventory, legacy }];
    }));
    if (active() && wanted === generation) apply(new Map(cached));
  }
  const onChange = () => { void refresh().catch(() => {}); };
  const stopCache = subscribeCache({}, (address) => {
    if (!address.kind || address.kind === voiceProviderAddress(address.deviceId).kind
      || address.kind === voiceServicesAddress(account.id, address.deviceId).kind && address.entityId === account.id) onChange();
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
  const refresh = (check) => {
    if (!active() || document.hidden) return;
    for (const { id } of App.devices) void refreshVoiceServices(account, id, check).catch(() => {});
  };
  const view = settingsForm(root, {
    active, refresh,
    read: () => readVoiceSettings(account),
    save: (edit) => saveVoiceSettings(account, edit, { useInitialPermissions: true }),
  });
  registerDispose(watchVoiceSettings(account, (value) => { if (active()) view.settings(value); }));
  registerDispose(watchProviders(account, active, view.providers));
  refresh(false);
  const poll = setInterval(() => refresh(view.checking()), 5000);
  registerDispose(() => clearInterval(poll));
}
