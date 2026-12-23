import { mergeCachedAtomically, readCached } from "../localCache.js";
import { isVoiceModelName } from "./descriptor.js";

export const voiceProviderAddress = (deviceId) => ({ deviceId, entityId: "", kind: "voice-provider" });

function provider(value) {
  return value?.adapter === "edgeinstant" && isVoiceModelName(value.model)
    ? { adapter: value.adapter, model: value.model }
    : null;
}

export async function readVoiceProvider(deviceId) {
  return provider((await readCached(voiceProviderAddress(deviceId)))?.value);
}

/** Evidence from an accepted Opening, independent of later connection state. */
export function rememberVoiceProvider(deviceId, value, current) {
  const supported = provider(value);
  return mergeCachedAtomically(voiceProviderAddress(deviceId), (held) => {
    if (!current() || (held && held.adapter === supported?.adapter && held.model === supported?.model)) return null;
    return supported ?? { available: false };
  });
}
