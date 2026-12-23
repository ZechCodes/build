import { mergeCachedAtomically, readCached } from "../localCache.js";

// Controls capability is independent of the provider inventory shown in Settings.
export const voiceControlsAddress = (deviceId) => ({ deviceId, entityId: "", kind: "voice-controls-support" });

export function rememberVoiceControls(deviceId, support, current) {
  const model = support?.controls === 2 ? support.model : null;
  return mergeCachedAtomically(voiceControlsAddress(deviceId), (old) =>
    !current() || old?.model === model ? null : { model });
}

export async function readVoiceControls(deviceId) {
  return (await readCached(voiceControlsAddress(deviceId)))?.value?.model ?? null;
}
