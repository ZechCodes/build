// The header navigation as a menu, for a header with no room for a row of it
// (styles/shell.css says when). The cells are the row's own: this opens and
// closes the panel they hang in, and says so on the host (data-menu), so a
// repaint of the cells leaves an open menu open.

import { ICON_CHEVRON_DOWN } from "./icons.js";
import { esc, navigationMenuLabel } from "./text.js";

export const RAIL_MENU_TRIGGER = "[data-rail-menu]";
const PANEL_ID = "dir-rail-menu";
const ITEMS = ".dirmenu button:not([hidden])";

/** What watches the page while a host's menu is open. */
const watching = new WeakMap();

export const isRailMenuOpen = (host) => host.dataset.menu === "open";

/** Every item the open menu's keyboard walks. */
export const railMenuItems = (host) => [...host.querySelectorAll(ITEMS)];

/** Pure: the trigger wearing the open face, then the panel holding `items`.
 *  `icon` and `items` are markup. */
export const railMenuHtml = ({ label, icon, items }) => {
  const name = esc(navigationMenuLabel(label));
  return `<button class="dirtab dirtrigger" type="button" data-rail-menu="1" title="${name}" aria-label="${name}" aria-controls="${PANEL_ID}">
      <span class="dirtab-icon">${icon}<attention-pill class="badge dirtab-count"></attention-pill></span><span class="dirtab-caret">${ICON_CHEVRON_DOWN}</span></button>
    <div class="dirmenu" id="${PANEL_ID}">${items}</div>`;
};

function sayMenuState(host) {
  const open = isRailMenuOpen(host);
  host.querySelector(RAIL_MENU_TRIGGER)?.setAttribute("aria-expanded", String(open));
  host.querySelector("[role=tablist]")?.setAttribute("aria-orientation", open ? "vertical" : "horizontal");
}

/** Shut the menu. `refocus` hands the keyboard back to the trigger, for a close
 *  the menu's own keyboard asked for. */
export function closeRailMenu(host, { refocus = false } = {}) {
  if (!isRailMenuOpen(host)) return;
  watching.get(host)?.abort();
  watching.delete(host);
  delete host.dataset.menu;
  sayMenuState(host);
  if (refocus) host.querySelector(RAIL_MENU_TRIGGER)?.focus();
}

function openRailMenu(host) {
  host.dataset.menu = "open";
  sayMenuState(host);
  watchPage(host);
  (host.querySelector(".dirmenu .active") || railMenuItems(host)[0])?.focus();
}

/** Escape, a press or a focus elsewhere, and a header grown wide enough for the
 *  row each put the menu away. */
function watchPage(host) {
  const watch = new AbortController();
  const { signal } = watch;
  watching.set(host, watch);
  const { ownerDocument: page } = host;
  page.addEventListener("pointerdown", ({ target }) => {
    if (!host.contains(target)) closeRailMenu(host);
  }, { signal, capture: true });
  page.addEventListener("focusin", ({ target }) => {
    if (!host.contains(target)) closeRailMenu(host);
  }, { signal });
  page.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    event.stopPropagation();
    closeRailMenu(host, { refocus: true });
  }, { signal, capture: true });
  page.defaultView.addEventListener("resize", () => {
    if (!host.querySelector(RAIL_MENU_TRIGGER)?.getClientRects().length) closeRailMenu(host);
  }, { signal });
}

/** Wire the trigger a paint just drew, and say the state the host is in. */
export function wireRailMenu(host) {
  sayMenuState(host);
  host.querySelector(RAIL_MENU_TRIGGER).onclick = () => {
    if (isRailMenuOpen(host)) closeRailMenu(host, { refocus: true });
    else openRailMenu(host);
  };
}
