// App settings: what belongs to the account and this browser rather than to one
// machine. It is a page of its own with a link per category, and needs no
// device: an account with none, or with every one of them away, can open it.
//
// Everything a bridge owns — the folder it keeps projects in, how agents run
// there — is in that device's own settings, linked from here.
import { App, go } from "../app.js";
import { $ } from "../dom.js";
import {
  APP_SETTINGS_CATEGORIES, appSettingsCategory, appSettingsRoute, isAppSettingsIndex,
} from "../core/appSettingsRoute.js";
import { discoverAccountUsage, watchAccountUsage } from "../core/accountUsage.js";
import { searchAppSettings } from "../core/appSettingsSearch.js";
import { leaveAppSettings } from "../core/settingsHistory.js";
import { esc } from "../core/text.js";
import { APP_SETTINGS_SECTIONS } from "./appSettings/sections.js";
import { mountSettingsFrame } from "./settingsPageFrame.js";

const SURFACE = {
  prefix: "app-settings",
  trail: () => "App",
  title: () => "App settings",
  categories: APP_SETTINGS_CATEGORIES,
  route: appSettingsRoute,
  search: searchAppSettings,
  scopeOf: (category) => APP_SETTINGS_SECTIONS[category].scope,
  leave: () => { if (!leaveAppSettings()) void go({ name: "inbox" }); },
};

async function mountCategory(host, category, { registerDispose, isCurrent }) {
  try {
    await APP_SETTINGS_SECTIONS[category].mount({ root: host, embedded: true, registerDispose, isCurrent });
  } catch (error) {
    if (isCurrent()) host.innerHTML = `<p role="alert">${esc(error.message)}</p>`;
  }
}

export function renderAppSettings() {
  const { route } = App;
  const category = appSettingsCategory(route);
  const { content, stops, show, setCategoryVisible } = mountSettingsFrame($("#root"), SURFACE);
  let active = true;
  App.viewDispose = () => {
    active = false;
    for (const stop of stops.splice(0)) stop?.();
  };
  setCategoryVisible("insights", false);
  stops.push(watchAccountUsage(record => {
    setCategoryVisible("insights", Boolean(record && !record.unsupported));
    if (category === "insights" && record?.unsupported) void go(appSettingsRoute(), { replaceEntry: true });
  }));
  if (category !== "insights") void discoverAccountUsage();
  show(category, isAppSettingsIndex(route));
  return mountCategory(content, category, {
    isCurrent: () => active,
    registerDispose: (stop) => { if (active) stops.push(stop); else stop?.(); },
  });
}
