// Whose settings the frame shows: a button above the search that names App or
// the device, and the list of links it opens. The links are repainted from the
// cache while the list stands open.
import { App } from "../app.js";
import { bridgeUpdateNotifies, bridgeUpdateStatus, onBridgeUpdatesChanged } from "../core/bridgeUpdates.js";
import { appSettingsRoute } from "../core/appSettingsRoute.js";
import { deviceSettingsRoute } from "../core/deviceSettingsRoute.js";
import { retainMarkup } from "../core/retainedMarkup.js";
import { hashFromRoute } from "../core/router.js";
import { esc } from "../core/text.js";
import { onDevicesChanged } from "../devices.js";
import { linkMenuHtml, mountLinkMenu } from "./settingsLinkMenu.js";

export const scopeMenuHtml = (prefix) => `<div class="app-settings-switch" data-settings-switch>
    ${linkMenuHtml({ buttonId: `${prefix}-choice`, listId: `${prefix}-scopes`, label: "Settings for", attributes: "data-settings-scopes" })}
  </div>`;

function deviceStatus({ id, status }) {
  const update = status === "online" && bridgeUpdateNotifies(bridgeUpdateStatus(id));
  return `${status}${update ? " · Update available" : ""}`;
}

const APP_SCOPE = {
  name: "App",
  attributes: 'data-settings-scope="app"',
  idSuffix: "app",
  route: appSettingsRoute,
  isCurrent: (route) => route.name === "account",
};

/** Moving between devices keeps the category the reader is on. */
const deviceScope = (device) => ({
  name: device.name,
  status: deviceStatus(device),
  attributes: `data-settings-device="${esc(device.id)}"`,
  idSuffix: `device-${esc(device.id)}`,
  route: () => deviceSettingsRoute(device.id, App.route.name === "device" ? App.route.section : undefined),
  isCurrent: (route) => route.name === "device" && route.id === device.id,
});

const scopesNow = () => [APP_SCOPE, ...App.devices.map(deviceScope)];

const wordsHtml = ({ name, status }) => `<span>${esc(name)}</span>${status ? ` <small>${esc(status)}</small>` : ""}`;

const chosenHtml = (scope) =>
  scope ? `<span class="sr-only">Settings for </span>${wordsHtml(scope)}` : "<span>Choose settings</span>";

const scopeHtml = (prefix) => (scope) =>
  `<a href="${esc(hashFromRoute(scope.route()))}" id="${prefix}-${scope.idSuffix}" ${scope.attributes}${
    scope.isCurrent(App.route) ? ' aria-current="true"' : ""}>${wordsHtml(scope)}</a>`;

const listHtml = (prefix, scopes) =>
  scopes.map(scopeHtml(prefix)).join("") + (App.devices.length ? "" : '<p class="dim">No paired devices</p>');

/** Wire the markup of `scopeMenuHtml`. The frame hands `choose` the link a plain press took. */
export function mountScopeMenu(host, prefix) {
  const menu = mountLinkMenu(host);
  const retainChosen = retainMarkup(menu.button);
  const retainList = retainMarkup(menu.list);
  const paint = () => {
    const scopes = scopesNow();
    retainChosen(chosenHtml(scopes.find((scope) => scope.isCurrent(App.route))));
    retainList(listHtml(prefix, scopes));
  };
  return {
    paint,
    choose: menu.choose,
    stops: [onDevicesChanged(paint), onBridgeUpdatesChanged(paint), menu.stop],
  };
}
