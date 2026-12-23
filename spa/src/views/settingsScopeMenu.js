// Whose settings the frame shows: a button above the search that names App or
// the device, and the list of links it opens. The links are repainted from the
// cache while the list stands open.
import { App, go } from "../app.js";
import { bridgeUpdateNotifies, bridgeUpdateStatus, onBridgeUpdatesChanged } from "../core/bridgeUpdates.js";
import { appSettingsRoute } from "../core/appSettingsRoute.js";
import { deviceSettingsRoute } from "../core/deviceSettingsRoute.js";
import { MENU_MOVES } from "../core/popupMenu.js";
import { retainMarkup } from "../core/retainedMarkup.js";
import { hashFromRoute, routeFromHash } from "../core/router.js";
import { esc } from "../core/text.js";
import { onDevicesChanged } from "../devices.js";

const OPENING_KEYS = ["ArrowDown", "ArrowUp"];

export const scopeMenuHtml = (prefix) => `<div class="app-settings-switch" data-settings-switch>
    <button type="button" class="select-face" id="${prefix}-choice" aria-expanded="false" aria-controls="${prefix}-scopes"></button>
    <nav id="${prefix}-scopes" aria-label="Settings for" data-settings-scopes hidden></nav>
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
  const button = host.querySelector("button");
  const list = host.querySelector("nav");
  const links = () => [...list.querySelectorAll("a")];
  const retainChosen = retainMarkup(button);
  const retainList = retainMarkup(list);

  const paint = () => {
    const scopes = scopesNow();
    retainChosen(chosenHtml(scopes.find((scope) => scope.isCurrent(App.route))));
    retainList(listHtml(prefix, scopes));
  };
  const setOpen = (open) => {
    list.hidden = !open;
    button.setAttribute("aria-expanded", String(open));
  };
  const closeToButton = () => {
    setOpen(false);
    button.focus({ preventScroll: true });
  };
  const enterList = () => {
    setOpen(true);
    (list.querySelector("[aria-current]") ?? links()[0]).focus();
  };
  const moveWithin = (key) => {
    const each = links();
    each[MENU_MOVES[key](each.indexOf(document.activeElement), each.length)].focus();
  };
  const keyAction = (key) => {
    if (key === "Escape") return list.hidden ? null : closeToButton;
    if (document.activeElement === button) return OPENING_KEYS.includes(key) ? enterList : null;
    return Object.hasOwn(MENU_MOVES, key) ? () => moveWithin(key) : null;
  };

  button.onclick = () => setOpen(list.hidden);
  host.onkeydown = (event) => {
    const act = keyAction(event.key);
    if (!act) return;
    event.preventDefault();
    event.stopPropagation();
    act();
  };
  host.addEventListener("focusout", ({ relatedTarget }) => {
    if (relatedTarget && !host.contains(relatedTarget)) setOpen(false);
  });
  const onPress = ({ target }) => { if (!host.contains(target)) setOpen(false); };
  document.addEventListener("pointerdown", onPress, true);

  return {
    paint,
    /** Back lands on the button: the link itself is out of sight by then. */
    choose(link) {
      closeToButton();
      if (!link.hasAttribute("aria-current")) void go(routeFromHash(link.hash), { trigger: button });
    },
    stops: [
      onDevicesChanged(paint),
      onBridgeUpdatesChanged(paint),
      () => document.removeEventListener("pointerdown", onPress, true),
    ],
  };
}
