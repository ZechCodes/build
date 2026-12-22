// App settings: what belongs to the account and this browser rather than to one
// machine. It is a page of its own with a link per category, and needs no
// device: an account with none, or with every one of them away, can open it.
//
// Everything a bridge owns — the projects it holds, the folder it keeps them
// in, how agents run there — is in that device's own settings, linked from here.
import { App, go } from "../app.js";
import { $ } from "../dom.js";
import {
  APP_SETTINGS_CATEGORIES, appSettingsCategory, appSettingsRoute, isAppSettingsIndex,
} from "../core/appSettingsRoute.js";
import { searchAppSettings } from "../core/appSettingsSearch.js";
import { bridgeUpdateNotifies, bridgeUpdateStatus, onBridgeUpdatesChanged } from "../core/bridgeUpdates.js";
import { focusSettingsSection } from "../core/projectSettingsHistory.js";
import { retainMarkup } from "../core/retainedMarkup.js";
import { returnFocus } from "../core/returnFocus.js";
import { hashFromRoute } from "../core/router.js";
import { leaveAppSettings, returnToCategoryIndex } from "../core/settingsHistory.js";
import { esc } from "../core/text.js";
import { onDevicesChanged, readCachedDevices } from "../devices.js";
import { APP_SETTINGS_SECTIONS } from "./appSettings/sections.js";
import "../styles/appSettingsPage.css";

const sectionHref = (section) => esc(hashFromRoute(appSettingsRoute(section)));

const categoryLinksHtml = (selected) => [...APP_SETTINGS_CATEGORIES].map(([id, label]) =>
  `<a href="${sectionHref(id)}" id="app-settings-${id}" data-settings-section="${id}"${id === selected ? ' aria-current="page"' : ""}>${esc(label)}</a>`).join("");

function deviceLinkHtml(device) {
  const update = device.status === "online" && bridgeUpdateNotifies(bridgeUpdateStatus(device.id));
  return `<a href="${esc(hashFromRoute({ name: "device", id: device.id }))}" id="app-settings-device-${esc(device.id)}" data-settings-device="${esc(device.id)}">${esc(device.name)}
    <small>${esc(device.status)}${update ? " · Update available" : ""}</small></a>`;
}

const scopesHtml = () => `<a href="${sectionHref()}" data-settings-scope="app" aria-current="true">App</a>${
  App.devices.map(deviceLinkHtml).join("") || '<p class="dim">No paired devices</p>'}`;

const resultHtml = ({ name, category }, index) =>
  `<li><a href="${sectionHref(category)}" data-setting-result="${index}">${esc(name)}<small>App › ${esc(APP_SETTINGS_CATEGORIES.get(category))}</small></a></li>`;

function frameHtml(route, category) {
  const title = esc(APP_SETTINGS_CATEGORIES.get(category));
  return `<nav class="app-settings-breadcrumb" aria-label="Breadcrumb">
      <a href="#/inbox" data-settings-return>Back</a>
      <span class="app-settings-trail">App <span aria-hidden="true">/</span> Settings<span class="app-settings-here"> <span aria-hidden="true">/</span> <span aria-current="page">${title}</span></span></span>
    </nav>
    <div class="app-settings-layout" data-settings-mode="${isAppSettingsIndex(route) ? "index" : "detail"}">
      <div class="app-settings-index">
        <h1 tabindex="-1">App settings</h1>
        <div role="search">
          <label for="app-settings-search">Search App settings</label>
          <input id="app-settings-search" type="search" autocomplete="off" autocapitalize="none" spellcheck="false" aria-controls="app-settings-results">
        </div>
        <div id="app-settings-results" hidden><p class="dim" role="status"></p><ul></ul></div>
        <nav aria-label="App settings categories" data-settings-categories>${categoryLinksHtml(category)}</nav>
        <h2 id="app-settings-scopes">Settings for</h2>
        <nav aria-labelledby="app-settings-scopes" data-settings-scopes></nav>
      </div>
      <section class="app-settings-detail" aria-labelledby="app-settings-heading">
        <a class="app-settings-index-link" href="${sectionHref()}" data-settings-index>All App settings</a>
        <h1 id="app-settings-heading" tabindex="-1">${title}</h1>
        <p class="app-settings-scope">Applies to: ${APP_SETTINGS_SECTIONS[category].scope}</p>
        <div class="settings-content" data-settings-content></div>
      </section>
    </div>`;
}

const foundText = (count) =>
  count ? `${count} ${count === 1 ? "setting" : "settings"} found` : "No App settings match.";

/** Results stand in for the category list while a search is written. */
function mountSearch(host, openSetting) {
  const field = host.querySelector("#app-settings-search");
  const results = host.querySelector("#app-settings-results");
  const categories = host.querySelector("[data-settings-categories]");
  let found = [];
  const paint = () => {
    const searching = Boolean(field.value.trim());
    found = searchAppSettings(field.value);
    results.hidden = !searching;
    categories.hidden = searching;
    results.querySelector("ul").innerHTML = found.map(resultHtml).join("");
    results.querySelector("[role=status]").textContent = searching ? foundText(found.length) : "";
  };
  field.oninput = paint;
  field.onkeydown = (event) => {
    if (event.key === "Enter" && found.length) openSetting(found[0]);
    if (event.key !== "Escape" || !field.value) return;
    event.stopPropagation();
    field.value = "";
    paint();
  };
  return (index) => found[index];
}

async function openSetting({ category, control }) {
  if (await go(appSettingsRoute(category)) === false) return;
  // The category is drawn once the navigation has settled, and some of its
  // controls only after their own record is read.
  queueMicrotask(() => {
    if (control) returnFocus(() => $("#root").querySelector(`[data-settings-content] :is(${control})`));
  });
}

async function openIndex(category) {
  if (returnToCategoryIndex()) return;
  if (await go(appSettingsRoute())) queueMicrotask(() => focusSettingsSection(category));
}

function leave() {
  if (!leaveAppSettings()) void go({ name: "inbox" });
}

const isPlainClick = (event) => event.button === 0 && !(event.metaKey || event.ctrlKey || event.shiftKey || event.altKey);

/** The links that do more than name a page: they step back over the entries a
 *  visit wrote, or go on to one control. The router follows every other one. */
function wireLinks(host, category, settingAt) {
  const actions = {
    "[data-settings-return]": leave,
    "[data-settings-index]": () => void openIndex(category),
    "[data-setting-result]": (link) => void openSetting(settingAt(link.dataset.settingResult)),
  };
  host.addEventListener("click", (event) => {
    const link = event.target.closest("a");
    const action = link && Object.keys(actions).find((selector) => link.matches(selector));
    if (!action || !isPlainClick(event)) return;
    event.preventDefault();
    actions[action](link);
  });
}

function mountScopes(host) {
  const retain = retainMarkup(host.querySelector("[data-settings-scopes]"));
  const paint = () => retain(scopesHtml());
  paint();
  void readCachedDevices();
  return [onDevicesChanged(paint), onBridgeUpdatesChanged(paint)];
}

async function mountCategory(host, category, { registerDispose, isCurrent }) {
  try {
    await APP_SETTINGS_SECTIONS[category].mount({ root: host, embedded: true, registerDispose, isCurrent });
  } catch (error) {
    if (isCurrent()) host.innerHTML = `<p role="alert">${esc(error.message)}</p>`;
  }
}

export function renderAppSettings() {
  const root = $("#root");
  const route = App.route;
  const category = appSettingsCategory(route);
  root.className = "surface";
  root.innerHTML = `<div class="app-settings-frame" data-settings-frame>${frameHtml(route, category)}</div>`;
  const host = root.firstElementChild;
  let active = true;
  const stops = mountScopes(host);
  App.viewDispose = () => {
    active = false;
    for (const stop of stops.splice(0)) stop?.();
  };
  wireLinks(host, category, mountSearch(host, (setting) => void openSetting(setting)));
  return mountCategory(host.querySelector("[data-settings-content]"), category, {
    isCurrent: () => active,
    registerDispose: (stop) => { if (active) stops.push(stop); else stop?.(); },
  });
}
