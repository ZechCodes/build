const errors = new Map(Object.entries({
  voice_unavailable: "Voice needs an updated Build bridge and a direct, TURN or authorized HTTPS connection.",
  voice_unanswered: "The selected device hasn’t answered yet. Try again in a moment.",
  voice_settings_unreadable: "Build can’t read the voice settings on this device. Check the voice registration files and their permissions, then check the bridge log for details.",
  app_behind: "This page is older than the selected device’s bridge. Reload it to use voice.",
  voice_reconnect: "Voice is unavailable until this device reconnects. Reload the page to reconnect now.",
  audio_unavailable: "Voice audio is unavailable in this browser.",
  audio_interrupted: "Voice stopped when this page lost audio access. Start again to open a fresh session.",
  mic_denied: "Microphone access was denied.",
  mic_busy: "The microphone is busy. Finish the recording and try again.",
  mic_missing: "No microphone is available.",
  mic_lost: "The microphone disconnected. Press Start to try again.",
  mic_silent: "The microphone stopped sending sound. Press Start to try again.",
  audio_stalled: "Audio fell behind. Press Start to try again.",
  busy: "The voice model is already in use. Try again shortly.",
  takeover_available: "Your other device or tab is using this voice model.",
  takeover_stale: "The other voice session changed. Try Start again.",
  taken_over: "Voice ended because you started it on another device or tab.",
  scope_ended: "The voice provider connection changed. Press Start to try again.",
  connection_lost: "The voice connection dropped. Press Start to try again.",
  provider_unavailable: "The voice model is unavailable on the selected device.",
  model_not_ready: "The voice model is still starting. Try again when it’s ready.",
  slow_peer: "The voice connection fell behind. Press Start to try again.",
  slow_connection: "This connection is too slow for voice right now. Try again when it’s less busy, or on a faster one.",
  protocol: "The voice provider returned an invalid response.",
  authentication: "The selected device could not authorize voice.",
  voice_forbidden: "The selected device refused voice access.",
  service_gone: "The selected voice service is no longer installed. Choose a service in App settings.",
  service_incompatible: "This voice service is incompatible with this version of Build.",
  voice_start_failed: "Couldn’t start voice. Try again.",
  destination_changed: "The voice destination changed. Review it and try again.",
}));

export function voiceErrorMessage(code) {
  return code ? (errors.get(code) ?? "Voice ended. Press Start to try again.") : "";
}

const conflicts = new Set(["busy", "destination_changed", "service_gone", "service_incompatible",
  "model_not_ready", "provider_unavailable", "takeover_stale"]);

export const voiceConflictCode = (code) => conflicts.has(code) ? code : "voice_start_failed";

export function voicePeerEndCode(code) {
  if (!code) return null;
  return errors.has(code) ? code : "voice_start_failed";
}
