export const isVoiceServiceId = (id) => typeof id === "string" && /^[a-z][a-z0-9_-]{0,31}$/u.test(id);
export const isVoiceServiceBinding = (binding) => typeof binding === "string"
  && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(binding);

export const BUILD_VOICE_ADAPTER = "build";
export const isVoiceServiceAdapter = (adapter) => adapter === "edgeinstant" || adapter === BUILD_VOICE_ADAPTER;

export const voiceProviderKey = (provider) => provider && JSON.stringify(provider.serviceId
  ? [provider.deviceId, provider.serviceId, provider.binding] : [provider.deviceId, provider.model]);

export const sameVoiceProvider = (first, next) => voiceProviderKey(first ?? null) === voiceProviderKey(next ?? null);

export const voiceServiceChoice = (deviceId, row) => ({
  deviceId, serviceId: row.id, binding: row.binding, model: row.name, adapter: row.adapter,
});

export function voiceSelectionFields(selection, support, localDebug) {
  if (!selection) {
    if (!support?.model) throw new Error("voice_unavailable");
    return {};
  }
  if (!support?.services || !isVoiceServiceId(selection.serviceId) || !isVoiceServiceBinding(selection.binding)) {
    throw new Error("service_incompatible");
  }
  return { service_id: selection.serviceId, binding: selection.binding,
    ...(localDebug === true && support.localDebug === true && { local_debug: true }) };
}
