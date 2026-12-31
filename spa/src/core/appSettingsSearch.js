import { APP_SETTINGS_CATEGORIES } from "./appSettingsRoute.js";
import { setting, settingsSearch } from "./settingsSearch.js";

const SETTINGS = [
  setting("account", "Sign out", "#account-sign-out a", "log out logout leave session"),
  setting("account", "Who can read this connection?", "#account-connection-privacy h2", "privacy encryption security webrtc https turn"),
  setting("insights", "TURN and tunnel usage", null, "plan limits tunnels relay month history reset estimate"),
  setting("appearance", "Appearance", "#themepick button", "theme dark light system colour color mode night"),
  setting("notifications", "Notifications", "#pushtoggle", "push alerts nudge browser permission"),
  setting("new-work", "Creation device", "#creationdev", "home default machine new projects captures"),
  setting("new-work", "Default agent", "#defprovider", "harness provider browser agent defaults"),
  setting("new-work", "Agent model", "[data-harness-model]", "harness llm browser agent defaults"),
  setting("new-work", "Agent reasoning effort", "[data-harness-effort]", "thinking level browser agent defaults"),
  setting("devices", "Add a device", "#adddev", "pair pairing code machine bridge computer"),
  setting("devices", "Add by URL", "#addurl", "pair personal https tunnel address"),
  setting("devices", "Device fingerprint", "#devlist .devsettings", "key identity verify"),
  setting("devices", "Revoke a device", "#devlist .revoke", "remove unpair delete deactivate key"),
  setting("environments", "Environments", null, "projects folders sources workspaces"),
  setting("archive", "Archived work", null, "archive done finished history"),
  setting("downloads", "Install the bridge", "#downloads button, #downloads a", "download update linux mac command"),
  setting("diagnostics", "Connection diagnostics", "#diagcopy", "log events sync debug troubleshoot copy share clear"),
  setting("diagnostics", "Build version", "#buildversioncopy", "sha release about"),
  setting("diagnostics", "Local cache", null, "storage indexeddb offline"),
  setting("voice-agent", "Voice agent", "#voice-agent-enabled", "microphone speech duplex experimental"),
  setting("voice-agent", "Voice device and service", "#voice-agent-device", "inference device voice model provider"),
  setting("voice-agent", "Voice permissions", "#voice-agent-permissions", "always ask never approval"),
  setting("transcription", "Turn recordings into text", "#transcription-mode", "voice dictation speech microphone audio when always off"),
  setting("transcription", "Transcription device", "#transcription-device", "speech to text machine where recording goes"),
  setting("transcription", "Transcriber", "#transcription-transcriber", "speech to text whisper server command program key model built in local offline download"),
];

export const searchAppSettings = settingsSearch(APP_SETTINGS_CATEGORIES, SETTINGS);
export const appSettingsEntries = () => SETTINGS;
