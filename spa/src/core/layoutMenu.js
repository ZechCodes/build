// The layout menu: Workspace, One column, Two columns.
//
// One menu for the whole page, opened from any `[data-layout-menu]` button,
// from a panel head's context menu, or from
// the keyboard on one. It lives on the body, above the panel it describes, so
// the panel can change shape under it — and a press in it is not a press
// outside the floating panel (`data-keeps-panel`, core/layoutController.js).
//
// Choosing is core/layoutController.js's `setLayoutPreference`; this module
// only asks.

import { openOnHover } from "./hoverOpen.js";
import { ICON_CHECK } from "./icons.js";
import { layoutState, setLayoutPreference } from "./layoutController.js";
import { effectiveLayout } from "./layoutModel.js";
import { claimSurface, releaseSurface } from "./openSurface.js";

const BUTTONS = "[data-layout-menu]";
/** The one resting the mouse opens: the Inbox header's own (core/hoverOpen.js). */
const HOVER_BUTTON = "#inbox-header [data-layout-menu]";
/** The heads whose context menu this is. A chat filling a phone offers no
 *  layouts (core/layoutModel.js `phonePanel`): its head closes the panel instead. */
const HEADS = ".inbox-head, body:not([data-phone-panel]) #conversation-host .rail-head, [data-layout-context]";
/** What keeps its own context menu inside a head. */
const KEEPS_NATIVE_MENU = "a[href], input, textarea, select";
const ROWS = '[role="menuitemradio"]';
const EDGE = 8;

const frame = (inner) =>
  `<svg viewBox="0 0 28 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><rect x="1.5" y="1.5" width="25" height="17" rx="3"/>${inner}</svg>`;

const OPTIONS = [
  { mode: "workspace", label: "Workspace", description: "Inbox floats over the workspace",
    icon: frame('<rect x="4.5" y="4.5" width="8" height="9" rx="1.5" fill="currentColor" fill-opacity=".28"/>') },
  { mode: "one", label: "One column", description: "Inbox and chat share a panel",
    icon: frame('<path d="M10.5 1.5v17"/>') },
  { mode: "two", label: "Two columns", description: "Inbox and chat sit side by side",
    icon: frame('<path d="M8.5 1.5v17M16.5 1.5v17"/>') },
];

const WAITS_FOR_WIDTH = "Used when there is a wider window";

/** The button that opens the menu, for whichever head wants one. */
export const layoutMenuButtonHtml = () =>
  `<button class="iconbtn layout-menu-button" type="button" data-layout-menu aria-haspopup="menu" aria-expanded="false" title="Inbox layout" aria-label="Inbox layout">${OPTIONS[1].icon}</button>`;

function optionHtml(option, { preferred, width }) {
  const chosen = option.mode === preferred;
  const fits = effectiveLayout(option.mode, width) === option.mode;
  return `<div class="mi layout-option${chosen ? " on" : ""}" role="menuitemradio" aria-checked="${chosen}" tabindex="-1" data-layout-choice="${option.mode}">
    <span class="layout-option-icon" aria-hidden="true">${option.icon}</span>
    <span class="layout-option-text"><span class="mt">${option.label}</span><span class="md">${fits ? option.description : WAITS_FOR_WIDTH}</span></span>
    <span class="layout-option-check" aria-hidden="true">${ICON_CHECK}</span>
  </div>`;
}

function menuElement() {
  const menu = document.createElement("div");
  menu.className = "splitmenu layout-menu";
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", "Inbox layout");
  menu.dataset.keepsPanel = "";
  const facts = { preferred: layoutState().preferred, width: window.innerWidth };
  menu.innerHTML = OPTIONS.map((option) => optionHtml(option, facts)).join("");
  return menu;
}

const clamp = (value, extent, bound) => Math.max(EDGE, Math.min(value, bound - extent - EDGE));

function place(menu, anchor, point) {
  const box = anchor.getBoundingClientRect();
  const size = menu.getBoundingClientRect();
  menu.style.left = `${clamp(point?.x ?? box.left, size.width, window.innerWidth)}px`;
  menu.style.top = `${clamp(point?.y ?? box.bottom + 6, size.height, window.innerHeight)}px`;
}

const ROW_MOVES = {
  ArrowDown: (index, count) => (index + 1) % count,
  ArrowUp: (index, count) => (index + count - 1) % count,
  Home: () => 0,
  End: (_index, count) => count - 1,
};

const wantsContextMenu = (event) => event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey);
const headOf = (event) =>
  event.target.closest?.(KEEPS_NATIVE_MENU) ? null : event.target.closest?.(HEADS);

/** Wire the page's one layout menu. Returns the way to take it off again. */
export function mountLayoutMenu() {
  let popup = null;
  let button = null;
  let returnTo = null;
  const surface = { element: () => popup, close: () => close() };

  const close = ({ restoreFocus = false } = {}) => {
    if (!popup) return;
    popup.remove();
    popup = null;
    releaseSurface(surface);
    button?.setAttribute("aria-expanded", "false");
    if (restoreFocus && returnTo?.isConnected) returnTo.focus({ preventScroll: true });
    button = null;
    returnTo = null;
  };

  const choose = (item) => {
    const mode = item.dataset.layoutChoice;
    close({ restoreFocus: true });
    setLayoutPreference(mode);
  };

  const onMenuKey = (event) => {
    const items = [...popup.querySelectorAll(ROWS)];
    const move = ROW_MOVES[event.key];
    event.stopPropagation();
    if (move) {
      event.preventDefault();
      items[move(items.indexOf(document.activeElement), items.length)].focus();
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      choose(document.activeElement);
    } else if (event.key === "Tab") close();
  };

  const onMenuClick = (event) => {
    const item = event.target.closest(ROWS);
    if (item) choose(item);
  };

  const open = (anchor, { opener = null, point = null, focus = true } = {}) => {
    close();
    claimSurface(surface);
    button = opener;
    returnTo = focus && opener ? opener : document.activeElement;
    popup = menuElement();
    document.body.append(popup);
    place(popup, anchor, point);
    popup.addEventListener("keydown", onMenuKey);
    popup.addEventListener("click", onMenuClick);
    button?.setAttribute("aria-expanded", "true");
    if (focus) focusChosen();
  };

  const focusChosen = () =>
    (popup.querySelector('[aria-checked="true"]') || popup.querySelector(ROWS)).focus({ preventScroll: true });

  const onClick = (event) => {
    const pressed = event.target.closest?.(BUTTONS);
    if (!pressed) return;
    if (button === pressed) close({ restoreFocus: true });
    else open(pressed, { opener: pressed });
  };

  const onContextMenu = (event) => {
    const head = headOf(event);
    if (!head) return;
    event.preventDefault();
    const pointed = event.clientX || event.clientY;
    open(head, { point: pointed ? { x: event.clientX, y: event.clientY } : null });
  };

  const onHeadKey = (event) => {
    if (!wantsContextMenu(event)) return;
    const head = headOf(event);
    if (!head) return;
    event.preventDefault();
    open(head);
  };

  /** The trigger's click owns its toggle, including keyboard activation. */
  const onOutsidePress = (event) => {
    if (!popup || popup.contains(event.target) || button?.contains(event.target)) return;
    close();
  };

  const onEscape = (event) => {
    if (!popup || event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    close({ restoreFocus: true });
  };

  const onResize = () => close();

  const stopHover = openOnHover(document, HOVER_BUTTON, {
    ...surface, isOpen: () => Boolean(popup), engage: focusChosen,
    open: (hovered) => open(hovered, { opener: hovered, focus: false }),
  });
  document.addEventListener("click", onClick);
  document.addEventListener("contextmenu", onContextMenu);
  document.addEventListener("keydown", onHeadKey);
  document.addEventListener("pointerdown", onOutsidePress, true);
  document.addEventListener("keydown", onEscape, true);
  window.addEventListener("resize", onResize);
  return () => {
    close();
    stopHover();
    document.removeEventListener("click", onClick);
    document.removeEventListener("contextmenu", onContextMenu);
    document.removeEventListener("keydown", onHeadKey);
    document.removeEventListener("pointerdown", onOutsidePress, true);
    document.removeEventListener("keydown", onEscape, true);
    window.removeEventListener("resize", onResize);
  };
}
