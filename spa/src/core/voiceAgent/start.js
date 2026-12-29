import { BUILD_VOICE_ADAPTER, sameVoiceProvider, voiceServiceChoice } from "./serviceIdentity.js";
import { copyVoicePermissions } from "./serviceSettings.js";
import { waitForVoiceServices } from "./serviceList.js";
import { migrateVoiceService, readVoiceStartSettings } from "./settings.js";

export function migratedVoiceProvider(previous, settings) {
  const next = settings.provider;
  return settings.migratedLegacy && next?.serviceId === "legacy"
    && sameVoiceProvider(previous, { deviceId: next.deviceId, model: next.model });
}

function permitsStart(settings, initial, provider) {
  return settings?.enabled && sameVoiceProvider(settings.provider, provider)
    && settings.shareAcrossDevices === initial.shareAcrossDevices
    && (!initial.debugGrant || initial.debugGrant === settings.debugGrant)
    && JSON.stringify(copyVoicePermissions(settings.permissions)) === JSON.stringify(copyVoicePermissions(initial.permissions));
}

async function registryProvider({ account, opening, destination, signal }) {
  const findService = (inventory) => inventory.services.find((service) => matchesService(service, destination));
  const inventory = await waitForVoiceServices(account, destination.deviceId, opening, signal, {
    acceptCached(cached) {
      const match = destination.serviceId && findService(cached);
      return Boolean(match && match.state !== "incompatible");
    },
  });
  const row = findService(inventory);
  if (!row) throw missingService(inventory, destination.serviceId);
  if (row.state === "incompatible") throw new Error("service_incompatible");
  return voiceServiceChoice(destination.deviceId, row);
}

function missingService(inventory, serviceId) {
  if (inventory.services.some(({ id }) => id === serviceId)) return new Error("destination_changed");
  if (inventory.registration_error) return new Error("voice_settings_unreadable");
  return new Error(serviceId ? "service_gone" : "destination_changed");
}

function matchesService(row, destination) {
  return destination.serviceId ? row.id === destination.serviceId && row.binding === destination.binding
    : row.id === "legacy" && row.name === destination.model;
}

async function explainRegistryRefusal(error, provider, opening, account, signal) {
  const code = error.code ?? error.error_code ?? error.message;
  if (!provider.serviceId || !["service_gone", "destination_changed"].includes(code)) return error;
  const inventory = await waitForVoiceServices(account, provider.deviceId, opening, signal, { acceptCached: () => false }).catch(() => null);
  if (inventory?.registration_error && !inventory.services.some(({ id }) => id === provider.serviceId)) {
    return new Error("voice_settings_unreadable");
  }
  return error;
}

/** Resolve the gesture against the same Opening before accessing audio. */
export function prepareVoiceStart({ account, opening, initial, destination, signal, applySettings }) {
  let provider = destination;
  let admit;

  async function confirmPolicy() {
    const latest = await readVoiceStartSettings(account);
    signal.throwIfAborted();
    if (!opening.current()) throw new Error("scope_ended");
    if (!permitsStart(latest, initial, provider) || !applySettings(latest)) throw new Error("destination_changed");
  }

  return {
    current: opening.current,
    get usesServiceV1() { return provider.adapter === BUILD_VOICE_ADAPTER; },
    get serviceOptions() { return provider.adapter === BUILD_VOICE_ADAPTER && opening.support.buildOptions === true &&
      opening.support.clock === true && opening.support.notices === true; },
    async prepare() {
      if (!sameVoiceProvider(initial.provider, destination) && !migratedVoiceProvider(destination, initial)) {
        throw new Error("destination_changed");
      }
      if (opening.support.services && opening.support.boundSelection !== false) {
        provider = await registryProvider({ account, opening, destination, signal });
        if (!destination.serviceId) await migrateVoiceService(account, provider, () => !signal.aborted && opening.current());
      }
      admit = opening.admit({ ...destination, ...provider });
      await confirmPolicy();
    },
    async open(request, stopAudio) {
      await confirmPolicy();
      try {
        const localDebug = Boolean(initial.debugGrant && provider.binding && opening.support.localDebug === true);
        return await admit({ ...request, localDebug });
      } catch (error) {
        stopAudio();
        throw await explainRegistryRefusal(error, provider, opening, account, signal);
      }
    },
  };
}
