import { appSettingsRoute } from "./appSettingsRoute.js";
import { DEVICE_SETTINGS_CATEGORIES } from "./deviceSettingsRoute.js";
import { setting, settingElsewhere, settingsSearch } from "./settingsSearch.js";

const SETTINGS = [
  setting("general", "Device label", "#device-label", "name rename machine title"),
  setting("projects", "Projects on this device", "#newrepo", "add project new environment list path branch sources"),
  setting("projects", "Projects folder", "#device-projects-change", "directory path clone repositories location"),
  setting("connection", "Connection options", "#device-transport", "automatic webrtc https transport relay direct"),
  setting("connection", "Bridge address", '[data-connection-choice] .connection-option:has(.connection-option-address)', "url https personal tunnel remove"),
  setting("connection", "Browser network permission", "[data-http-permission]", "local network access allow"),
  setting("agents", "Agent modes", "[data-agent-mode]", "terminal tui headless harness"),
  setting("agents", "Fallback agent", "#defaultharness", "default harness provider"),
  setting("project-agent", "Project Builder", "#projectagentharness", "project agent coordinator harness model effort reasoning"),
  setting("models", "Agent roles", "[data-role]", "models implementation review planning effort"),
  setting("compaction", "Compaction thresholds", "[data-compaction-tokens]", "auto compact context tokens limit inherit"),
  setting("isolation", "Work isolation", "[data-isolation=select]", "worktree rift copy on write install"),
  setting("tasks", "Watch tasks agents file", "#watchagenttasks", "follow notify tracker"),
  setting("workspaces", "Idle threshold", "#workspaceidlehours", "quiet hours inactive"),
  setting("workspaces", "Prune build output", "#workspaceprune", "disk space clean target reclaim"),
  settingElsewhere("App settings", "Transcription", appSettingsRoute("transcription"),
    "Transcription", "#transcription-mode", "recordings into text voice dictation speech whisper transcriber"),
  setting("webhooks", "Webhooks", "#device-webhooks-panel button", "hooks http calls inbound events"),
  setting("updates", "Bridge updates", "[data-bridge-check]", "version upgrade install release check"),
  setting("remove", "Deactivate device", "#device-deactivate", "unpair revoke delete access"),
];

export const searchDeviceSettings = settingsSearch(DEVICE_SETTINGS_CATEGORIES, SETTINGS);
export const deviceSettingsEntries = () => SETTINGS;
