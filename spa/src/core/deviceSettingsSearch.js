import { DEVICE_SETTINGS_CATEGORIES } from "./deviceSettingsRoute.js";
import { setting, settingsSearch } from "./settingsSearch.js";

const SETTINGS = [
  setting("general", "Device label", "#device-label", "name rename machine title"),
  setting("general", "Projects folder", "#device-projects-change", "directory path clone repositories location"),
  setting("general", "Projects on this device", "#device-projects-overview", "add project list overview drives usage"),
  setting("connection", "Connection type", "#device-transport", "webrtc https transport relay direct"),
  setting("connection", "Bridge address", "#device-bridge-url, [data-http-remove]", "url https personal tunnel remove"),
  setting("connection", "Browser network permission", "[data-http-permission]", "local network access allow"),
  setting("agents", "Agent modes", "[data-agent-mode]", "terminal tui headless harness"),
  setting("agents", "Fallback agent", "#defaultharness", "default harness provider"),
  setting("project-agent", "Project agent", "#projectagentharness", "coordinator harness model effort reasoning"),
  setting("models", "Agent roles", "[data-role]", "models implementation review planning effort"),
  setting("compaction", "Compaction thresholds", "[data-compaction-tokens]", "auto compact context tokens limit inherit"),
  setting("isolation", "Work isolation", "[data-isolation=select]", "worktree rift copy on write install"),
  setting("tasks", "Watch tasks agents file", "#watchagenttasks", "follow notify tracker"),
  setting("workspaces", "Idle threshold", "#workspaceidlehours", "quiet hours inactive"),
  setting("workspaces", "Prune build output", "#workspaceprune", "disk space clean target reclaim"),
  setting("transcription", "Turn recordings into text", "#transcription-mode", "voice dictation speech microphone audio when always off"),
  setting("transcription", "Transcriber", "#transcription-transcriber", "speech to text whisper server command program key model built in local offline download"),
  setting("webhooks", "Webhooks", "#device-webhooks-panel button", "hooks http calls inbound events"),
  setting("updates", "Bridge updates", "[data-bridge-check]", "version upgrade install release check"),
  setting("remove", "Deactivate device", "#device-deactivate", "unpair revoke delete access"),
];

export const searchDeviceSettings = settingsSearch(DEVICE_SETTINGS_CATEGORIES, SETTINGS);
export const deviceSettingsEntries = () => SETTINGS;
