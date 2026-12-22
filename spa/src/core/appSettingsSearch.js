// Finding an App settings control by what it is called or what a person might
// call it. The entries are names only: no value, fingerprint or address a
// setting holds is ever searched or shown.
import { APP_SETTINGS_CATEGORIES } from "./appSettingsRoute.js";

const setting = (category, name, control, synonyms) => ({ category, name, control, synonyms });

const SETTINGS = [
  setting("account", "Sign out", "#account-sign-out a", "log out logout leave session"),
  setting("account", "Who can read this connection?", "#account-connection-privacy h2", "privacy encryption security webrtc https turn"),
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
];

const words = (text) => text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
const searchable = ({ category, name, synonyms }) => words(`${name} ${APP_SETTINGS_CATEGORIES.get(category)} ${synonyms}`);
const named = (entry, terms) => terms.every((term) => words(entry.name).some((word) => word.startsWith(term)));

/** Every setting whose words start with every word asked for, with those that
 *  match by their own name first. */
export function searchAppSettings(query) {
  const terms = words(query);
  if (!terms.length) return [];
  const found = SETTINGS.filter((entry) => {
    const known = searchable(entry);
    return terms.every((term) => known.some((word) => word.startsWith(term)));
  });
  return [...found.filter((entry) => named(entry, terms)), ...found.filter((entry) => !named(entry, terms))];
}

export const appSettingsEntries = () => SETTINGS;
