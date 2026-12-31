// The bare route is the category index on a phone and Account on a desktop.
export const APP_SETTINGS_CATEGORIES = new Map([
  ["account", "Account"],
  ["insights", "Insights"],
  ["appearance", "Appearance"],
  ["notifications", "Notifications"],
  ["new-work", "New work"],
  ["voice-agent", "Voice agent"],
  ["transcription", "Transcription"],
  ["devices", "Devices & keys"],
  ["environments", "Environments"],
  ["archive", "Archived work"],
  ["downloads", "Downloads"],
  ["diagnostics", "Diagnostics"],
]);

const FIRST_CATEGORY = "account";

export const appSettingsSection = (section) => APP_SETTINGS_CATEGORIES.has(section) ? section : FIRST_CATEGORY;
export const appSettingsRoute = (section) => ({ name: "account", page: "settings", ...(section ? { section } : null) });
export const isAppSettings = (route) => route?.name === "account";

/** The category a route shows. Links written before the page existed name some
 *  categories as account pages of their own (`#/account/archive`). */
export const appSettingsCategory = (route) =>
  APP_SETTINGS_CATEGORIES.has(route.page) ? route.page : appSettingsSection(route.section);

export const isAppSettingsIndex = (route) =>
  isAppSettings(route) && !route.section && !APP_SETTINGS_CATEGORIES.has(route.page);
