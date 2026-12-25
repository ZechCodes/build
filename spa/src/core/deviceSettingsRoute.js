// The links to one device's settings: `#/device/<id>/settings` and one per
// category. The bare link is the category index on a phone and the first
// category on a desktop.
export const DEVICE_SETTINGS_CATEGORIES = new Map([
  ["general", "General"],
  ["connection", "Connection"],
  ["agents", "Agents"],
  ["project-agent", "Project agent"],
  ["models", "Models & roles"],
  ["compaction", "Compaction"],
  ["isolation", "Work isolation"],
  ["tasks", "Tasks"],
  ["workspaces", "Workspaces"],
  ["transcription", "Transcription"],
  ["webhooks", "Webhooks"],
  ["updates", "Updates"],
  ["remove", "Remove device"],
]);

const FIRST_CATEGORY = "general";

export const deviceSettingsSection = (section) => DEVICE_SETTINGS_CATEGORIES.has(section) ? section : FIRST_CATEGORY;
export const deviceSettingsRoute = (id, section) => ({ name: "device", id, ...(section ? { section } : null) });
export const isDeviceSettings = (route) => route?.name === "device";
export const deviceSettingsCategory = (route) => deviceSettingsSection(route.section);
export const isDeviceSettingsIndex = (route) => isDeviceSettings(route) && !route.section;
export const sameDeviceSettings = (a, b) => isDeviceSettings(a) && isDeviceSettings(b) && a.id === b.id;
