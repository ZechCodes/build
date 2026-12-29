import { voiceErrorMessage } from "../../core/voiceAgent/status.js";
import { shownDeviceName } from "../../core/devicePolicy.js";
import { BUILD_VOICE_ADAPTER, sameVoiceProvider, voiceProviderKey, voiceServiceChoice } from "../../core/voiceAgent/serviceIdentity.js";

const stateText = new Map(Object.entries({
  unchecked: "Unchecked", ready: "Ready", not_running: "Not running", starting: "Starting",
  busy: "In use", incompatible: "Incompatible", unsafe: "Unsafe socket",
}));

export function selectOptions(select, items, selected) {
  select.replaceChildren(...items.map(({ text, value, disabled }) => {
    const option = new Option(text, value);
    option.disabled = Boolean(disabled);
    return option;
  }));
  select.value = selected;
}

const deviceName = (devices, id) => shownDeviceName(devices, id) || "Unnamed device";

function deviceOptions(devices, selected, inventories) {
  const options = [{ value: "", text: "Choose a device" }];
  for (const { id } of devices) {
    const inventory = inventories.get(id);
    const name = deviceName(devices, id);
    const available = inventory?.registry || inventory?.legacy;
    options.push({ value: id, text: available ? name : `${name} (voice unavailable)`, disabled: !available && id !== selected });
  }
  if (selected && !options.some(({ value }) => value === selected)) options.push({ value: selected, text: "Saved device (unavailable)" });
  return options;
}

function servicesOn(deviceId, inventory) {
  if (!inventory) return [];
  if (inventory.registry && inventory.selectable) {
    return (inventory.services ?? []).map((row) => ({ ...row, provider: voiceServiceChoice(deviceId, row) }));
  }
  const model = inventory.legacy?.model;
  return model ? [{ name: model, provider: { deviceId, model }, state: "unchecked" }] : [];
}

function checkAge(value) {
  if (!value) return "";
  const seconds = Math.max(0, Math.floor((Date.now() - Date.parse(value)) / 1000));
  if (!Number.isFinite(seconds)) return "";
  if (seconds < 60) return ` · checked ${seconds}s ago`;
  if (seconds < 3600) return ` · checked ${Math.floor(seconds / 60)}m ago`;
  const date = new Date(value).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
  return ` · checked ${date}`;
}

function serviceOptions(rows, provider) {
  const held = voiceProviderKey(provider);
  const missing = held && !rows.some((row) => sameVoiceProvider(row.provider, provider));
  const choices = rows.map((row) => {
    const duplicate = row.id && (rows.some((other) => other !== row && other.name === row.name)
      || missing && provider.model === row.name);
    const name = duplicate ? `${row.name} (${row.id})` : row.name;
    return { value: voiceProviderKey(row.provider), disabled: row.state === "incompatible" && !sameVoiceProvider(provider, row.provider),
      text: row.id ? `${name} · ${stateText.get(row.state)}` : name };
  });
  if (missing) {
    const duplicate = provider.serviceId && rows.some(({ name }) => name === provider.model);
    const name = duplicate ? `${provider.model} (${provider.serviceId})` : provider.model;
    choices.push({ value: held, text: `${name} (unavailable)` });
  }
  if (rows.length || !choices.length) choices.unshift({ value: "", text: rows.length ? "Choose a service" : "No voice model" });
  return choices;
}

function registeredNote(row) {
  if (row.state === "incompatible") return "This service is incompatible with this version of Build.";
  if (row.state === "unsafe") return "The bridge refused the private socket. Check its permissions on this device.";
  if (row.state === "not_running") return "The service is not running. Check it on this device.";
  if (row.state === "starting") return "The service is still starting. Try again when it’s ready.";
  if (row.state === "busy") return "The service is already in use.";
  return "Build checks this service again when you press Start.";
}

function pickerNote(deviceId, saved, row, inventory) {
  if (!deviceId) return "Choose a device that has a voice model set up.";
  if (inventory?.registry) return registryNote(saved, row, inventory);
  if (saved?.serviceId) return "The saved service is unavailable. Choose an installed service.";
  if (row) return "Build checks the chosen model again when you start voice.";
  if (saved && inventory?.legacy) return "The saved model has changed on this device. Choose its current model.";
  return "This device has no voice model that Build can use.";
}

function registryNote(saved, row, inventory) {
  if (!row && inventory.registration_error && inventory.selectable) return voiceErrorMessage("voice_settings_unreadable");
  if (!inventory.selectable) return "Update the Build desktop app to use registered voice services.";
  if (row) return registeredNote(row, inventory);
  if (inventory.services === null) return "No service list has been saved for this device yet.";
  if (saved?.serviceId) return "The saved service is unavailable. Choose an installed service.";
  return inventory.services.length ? "Choose a voice service." : "This device has no voice model that Build can use.";
}

function localAccess(row) {
  if (row?.transport_kind === "socket") return "Private socket. Programs running under the bridge’s account can still access the service.";
  if (row?.transport_kind === "port") return "Shared loopback port. Other accounts on this device can access the service.";
  return "";
}

function serviceFeatures(row, inventory) {
  if (!row?.id) return "";
  if (row.adapter === BUILD_VOICE_ADAPTER) {
    if (!inventory.buildOptions || row.features?.length === 0) return "Speech only. Build tools and spoken updates are unavailable for this service.";
    if (!row.features) return "Refresh to check whether this service offers Build tools and spoken updates.";
    return describeFeatures(row.features.includes("tools"), row.features.includes("announcements"));
  }
  return describeFeatures(inventory.tools, inventory.announcements);
}

function describeFeatures(supportsTools, supportsUpdates) {
  const tools = supportsTools ? "Build tools follow your permissions." : "Build tools unavailable.";
  const updates = supportsUpdates ? "Spoken updates supported." : "Spoken updates unavailable.";
  return `${tools} ${updates}`;
}

export function paintVoicePicker(controls, { devices, deviceId, provider, inventories }) {
  const inventory = inventories.get(deviceId);
  const rows = servicesOn(deviceId, inventory);
  const selected = provider?.deviceId === deviceId ? provider : null;
  const row = rows.find(({ provider: choice }) => sameVoiceProvider(choice, selected));
  selectOptions(controls.device, deviceOptions(devices, deviceId, inventories), deviceId);
  selectOptions(controls.model, serviceOptions(rows, selected), voiceProviderKey(selected) ?? "");
  controls.model.disabled = !rows.length;
  controls.readiness.textContent = row?.id ? `${stateText.get(row.state)}${checkAge(row.checked_at)}` : "";
  const note = pickerNote(deviceId, selected, row, inventory);
  controls.note.textContent = note;
  controls.install.hidden = Boolean(rows.length);
  controls.registration.hidden = !inventory?.registration_error || !row;
  controls.access.textContent = localAccess(row);
  controls.features.textContent = serviceFeatures(row, inventory);
  return { rows, note, row, inventory, canEnable: Boolean(row && row.state !== "incompatible") };
}

export function copyOptions(devices, configured, provider, inventories) {
  return [{ value: "", text: "Choose a service" }, ...configured
    .filter((choice) => !sameVoiceProvider(choice, provider) && devices.some(({ id }) => id === choice.deviceId))
    .map((choice) => {
      const row = servicesOn(choice.deviceId, inventories.get(choice.deviceId))
        .find(({ provider: candidate }) => sameVoiceProvider(candidate, choice));
      const id = choice.serviceId ? ` (${choice.serviceId})` : "";
      const unavailable = row ? "" : " (unavailable)";
      return { value: voiceProviderKey(choice), text: `${deviceName(devices, choice.deviceId)} · ${row?.name ?? choice.model}${id}${unavailable}` };
    })];
}
