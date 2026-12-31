// A reusable GitHub-style split button: a primary (default) action plus a caret
// that opens a menu of the remaining actions. Generalizes the git split button
// once inlined in views/task.js. Pure markup + thin wiring; every user-supplied
// string is escaped.

import { watchAnchor } from "./anchorWatch.js";
import { keepFocusOnMenuBackground, keepMenuFocus } from "./menuButtonFocus.js";
import { abovePhoneBar } from "./phoneBottomBar.js";
import { hide, reveal } from "./motion.js";
import { esc } from "./text.js";
import { adjustsMenuSlider, commitMenuSlider, commitMenuSliders, menuSliderMarkup, MENU_SLIDER_SELECTOR, mountMenuSliders, resetMenuSliders } from "./menuSlider.js";
import { patchSplitMenu } from "./splitMenuPatch.js";

export const SPLIT_BUTTON_SELECTOR = ".splitbtn";
const CARET_SELECTOR = ".caret";
const SPLIT_MENU_SELECTOR = ".splitmenu";
const MENU_ITEM_SELECTOR = ".mi";
const MENU_SWITCH_SELECTOR = '.mi[role="switch"]';
const MENU_FOCUS_SELECTOR = `${MENU_ITEM_SELECTOR}, ${MENU_SLIDER_SELECTOR}`;

/** The app's button vocabulary a split button can be painted in: the accent
 *  primary (the default — a surface's decisive verb) or the mini secondary the
 *  dense toolbars use. Nothing else: a split button is a button, and it reads
 *  like every other one. */
const VARIANT_BUTTON_CLASS = {
  primary: "btn primary",
  mini: "btn mini",
};

/** A row's word to assistive tech. One that carries a standing answer
 *  (`selected` is a boolean) is one of a radio set: the menu is a selection,
 *  and a screen reader says which answer stands. Any other row is a plain
 *  item or a checkbox if `toggled` is a boolean. */
const isAnswer = (option) => typeof option.selected === "boolean";
const roleAttributes = (option) => {
  if (typeof option.toggled === "boolean") return ` role="menuitemcheckbox" aria-checked="${option.toggled}"`;
  return isAnswer(option) ? ` role="menuitemradio" aria-checked="${option.selected}"` : ' role="menuitem"';
};

/** An option marked `disabled` cannot be taken right now: shown in its place,
 *  in the row and on the button, and run from neither. */
const unavailableRow = (option) => (option.disabled ? ' aria-disabled="true"' : "");
const unavailableButton = (option) => (option.disabled ? " disabled data-unavailable" : "");

/** The menu half's rows: one per option, its name and what it does. Each is
 *  reachable from the keyboard once the menu is open — `mountSplitMenu` walks
 *  them with the arrows — and out of the tab order otherwise.
 *
 *  `danger` marks a destructive verb where it is READ, in the list beside the
 *  ones it is chosen over. `selected` marks the one in use — a menu that is a
 *  selection rather than a verb (the composer's model menu) has to say which
 *  answer is standing. `iconHtml` is trusted icon markup (core/icons.js) drawn
 *  before the name. With `switch: true`, `selected` is the switch's state. */
function menuItemsHtml(options) {
  return options.map((o) => {
    const action = `data-action="${esc(o.id)}"`;
    const availability = `${unavailableRow(o)} tabindex="-1"`;
    const copy = `<span class="mt">${o.iconHtml || ""}${esc(o.menuLabel ?? o.label)}</span><span class="md">${esc(o.description)}</span>`;
    if (o.switch === true) {
      return `<button type="button" class="mi" ${action} role="switch" aria-checked="${o.selected === true}"${availability}><span class="menu-switch-copy">${copy}</span><span class="menu-switch-track" aria-hidden="true"></span></button>`;
    }
    return `<div class="mi${o.danger ? " danger" : ""}${o.selected ? " on" : ""}" ${action}${roleAttributes(o)}${availability}>${copy}</div>`;
  }).join("");
}

/** A menu in sections. Each group `{ id, label, options }` is headed by what
 *  it holds, and named for assistive tech by the group itself, so the heading
 *  is read once rather than twice. The conversation head's …
 *  (core/agentRail.js) is one: what the agent opened, then the conversation's
 *  settings. */
function menuGroupsHtml(groups) {
  return groups
    .map(
      (group) =>
        `<div class="menu-group" role="group" aria-label="${esc(group.label)}" data-group="${esc(group.id)}"><div class="menu-group-title" aria-hidden="true">${esc(group.label)}</div>${menuGroupControl(group)}${group.description ? `<div class="menu-group-description">${esc(group.description)}</div>` : ""}</div>`,
    )
    .join("");
}

/** Rows and headed groups in the order given; an entry with `options` is a group. */
const menuEntriesHtml = (entries) => entries
  .map((entry) => (entry.options ? menuGroupsHtml([entry]) : menuItemsHtml([entry]))).join("");

const menuGroupControl = (group) => group.control === "slider" ? menuSliderMarkup(group) : menuItemsHtml(group.options);

const menuHtml = (rowsHtml, name) =>
  `<div class="splitmenu" hidden role="menu"${name ? ` aria-label="${esc(name)}"` : ""}>${rowsHtml}</div>`;

/** The opener's word to assistive tech: it holds a menu, shut until pressed.
 *  `mountSplitMenu` keeps the second half true. */
const POPUP_ATTRIBUTES = ' aria-haspopup="menu" aria-expanded="false"';

function menuOpenerHtml(label, { title, icon, iconHtml, arrow }) {
  const titled = title ? ` title="${esc(title)}" aria-label="${esc(title)}"` : "";
  if (icon || iconHtml) return `<button type="button" class="iconbtn caret"${titled}${POPUP_ATTRIBUTES}>${iconHtml || esc(label)}</button>`;
  return `<button type="button" class="btn mini caret"${titled}${POPUP_ATTRIBUTES}>${esc(label)}${arrow ? ' <span class="disclosure-caret" aria-hidden="true">▾</span>' : ""}</button>`;
}

function menuButtonHtml(label, rowsHtml, { title = "", icon = false, iconHtml = "", arrow = true } = {}) {
  const opener = menuOpenerHtml(label, { title, icon, iconHtml, arrow });
  return `<div class="splitbtn${icon || iconHtml ? " splitbtn-icon" : ""}">
    ${opener}
    ${menuHtml(rowsHtml, title)}
  </div>`;
}

/** Pure markup for the menu half ALONE: one button that opens it, and the same
 *  rows a split button's caret drops. For a menu that is a selection rather
 *  than a verb — there is no default action to press, so there is no primary
 *  button to press it with. Wire it with `mountSplitMenu`.
 *  `shape.iconHtml` is trusted icon markup (an SVG from core/icons.js) drawn
 *  in place of the label. A group `{ id, label, options }` may stand among the rows. */
export function menuButtonMarkup(label, options, shape = {}) {
  return menuButtonHtml(label, menuEntriesHtml(options), shape);
}

/** `menuButtonMarkup` for a menu in sections: `groups` in place of options,
 *  each `{ id, label, options }` (`menuGroupsHtml`). */
export function groupedMenuButtonMarkup(label, groups, shape = {}) {
  return menuButtonHtml(label, menuGroupsHtml(groups), shape);
}

/** Pure markup for a GitHub-style split button. options[0] is the default.
 *  option: { id, label, menuLabel?, description, busyLabel, danger? }
 *  With one option: a plain button, no caret, no menu. All strings escaped.
 *
 *  `danger` marks the option's MENU item, never the button chrome: a
 *  destructive verb says what it costs in the confirmation it opens, and a
 *  primary button painted half-accent half-red reads as neither.
 *
 *  `primaryId` names the default button for a caller that wires it by id
 *  rather than through `mountSplitButton` — the composer's send, which is one
 *  button in two shapes and must be found by one lookup either way. */
export function splitButtonMarkup(options, { variant = "primary", primaryId = "" } = {}) {
  const buttonClass = VARIANT_BUTTON_CLASS[variant];
  if (!buttonClass) throw new Error(`unknown split button variant: ${variant}`);
  const primary = options[0];
  const primaryButton = `<button class="${buttonClass}"${primaryId ? ` id="${esc(primaryId)}"` : ""} data-action="${esc(primary.id)}"${unavailableButton(primary)}>${esc(primary.label ?? primary.menuLabel)}</button>`;
  if (options.length === 1) return `<div class="splitbtn">${primaryButton}</div>`;
  return `<div class="splitbtn">${primaryButton}<button class="${buttonClass} caret" title="More actions" aria-label="More actions"${POPUP_ATTRIBUTES}><span class="disclosure-caret" aria-hidden="true">▾</span></button>${menuHtml(menuItemsHtml(options), "More actions")}</div>`;
}

/** Pure single-flight latch: begin() arms and returns true, or returns false
 *  when a flight is already in progress; end() re-arms; active() peeks at the
 *  latch (callers freeze repaints while a flight is running). */
export function createSingleFlight() {
  let inFlight = false;
  return {
    begin() {
      if (inFlight) return false;
      inFlight = true;
      return true;
    },
    end() {
      inFlight = false;
    },
    active() {
      return inFlight;
    },
  };
}

const MENU_GAP_PX = 6;
/** The margin a lifted menu keeps between itself and every edge of the
 *  viewport, so no corner of it is ever cut off by one. */
const VIEWPORT_GAP_PX = 8;

function scrollingAncestorOf(element) {
  for (let ancestor = element.parentElement; ancestor && ancestor !== document.body; ancestor = ancestor.parentElement) {
    const overflowY = getComputedStyle(ancestor).overflowY;
    if (overflowY === "auto" || overflowY === "scroll" || overflowY === "hidden") return ancestor;
  }
  return null;
}

/** The bottom edge a lifted menu is kept above: the viewport's, cut to the
 *  region its caller keeps it within where that region's box is known. The
 *  conversation panel stops on the bubble strip at phone width and the strip
 *  is drawn over it, so a menu run to the viewport's foot had its last rows
 *  under the strip (#124); the rail names its panel. A region that reports no
 *  box (one not laid out) says nothing, and the viewport stands. */
function bottomBoundOf(region) {
  const edge = region ? region.getBoundingClientRect().bottom : 0;
  const bottom = abovePhoneBar(document, window.innerHeight);
  return edge > 0 ? Math.min(bottom, edge) : bottom;
}

/** Which way a menu falls from its button: DOWN, the direction the stylesheet
 *  writes every menu in, unless the menu does not fit below the button (above
 *  `bound`) and does fit above it. Preferring above whenever there was room —
 *  the rule this replaced — opened the conversation head's menu upward off
 *  the top of the screen, because the room it measured was the whole page
 *  above a header that sits at the top of it. */
function menuOpensAbove(buttonBox, menuHeight, bound) {
  const roomBelow = bound - buttonBox.bottom - MENU_GAP_PX - VIEWPORT_GAP_PX;
  const roomAbove = buttonBox.top - MENU_GAP_PX - VIEWPORT_GAP_PX;
  return menuHeight > roomBelow && roomAbove >= menuHeight;
}

/** An edge offset held inside the viewport's gutter, so a menu taller or wider
 *  than the room its button left it is MOVED to fit rather than hung off the
 *  edge. One taller than the viewport itself starts at the near gutter — there
 *  is nowhere left to put the rest of it. */
function clampedToViewport(offset, extent, bound) {
  return Math.max(VIEWPORT_GAP_PX, Math.min(offset, bound - extent - VIEWPORT_GAP_PX));
}

function placeMenuFromButtonBox(menu, buttonBox, { width: menuWidth, height: menuHeight }, bound) {
  const left = clampedToViewport(buttonBox.right - menuWidth, menuWidth, window.innerWidth);
  menu.style.position = "fixed";
  menu.style.left = `${left}px`;
  menu.style.right = "auto";
  if (menuOpensAbove(buttonBox, menuHeight, bound)) {
    // A menu opening upward grows away from the button, from its bottom edge.
    // The inset is from the viewport's foot, so the bound's edge is at least
    // its own gutter above that.
    const bottom = Math.max(
      clampedToViewport(window.innerHeight - buttonBox.top + MENU_GAP_PX, menuHeight, window.innerHeight),
      window.innerHeight - bound + VIEWPORT_GAP_PX,
    );
    menu.style.top = "auto";
    menu.style.bottom = `${bottom}px`;
    return { left, edge: "bottom", bottom: window.innerHeight - bottom };
  }
  const top = clampedToViewport(buttonBox.bottom + MENU_GAP_PX, menuHeight, bound);
  menu.style.top = `${top}px`;
  menu.style.bottom = "auto";
  return { left, edge: "top", top };
}

function measureShownMenu(menu) {
  const wasHidden = menu.hidden;
  if (wasHidden) menu.hidden = false;
  const geometry = {
    box: menu.getBoundingClientRect(),
    width: menu.offsetWidth,
    height: menu.offsetHeight,
  };
  if (wasHidden) menu.hidden = true;
  return geometry;
}

function menuSizeWhenShown(menu) {
  const { box, width, height } = measureShownMenu(menu);
  return { width: box.width || width, height: box.height || height };
}

/** `position:fixed` is viewport-relative until an ancestor has transform,
 * filter, or backdrop-filter. Glass headers use the latter, making the same
 * coordinates relative to the header and sending a nominally open menu past
 * the viewport. Measure where the browser actually put it and compensate. */
function correctFixedMenuOffset(menu, wanted) {
  const { box: placed, width, height } = measureShownMenu(menu);
  if (!placed.width || !placed.height) return;
  const scaleX = placed.width / width || 1;
  const scaleY = placed.height / height || 1;
  menu.style.left = `${Number.parseFloat(menu.style.left) + (wanted.left - placed.left) / scaleX}px`;
  if (wanted.edge === "top") {
    menu.style.top = `${Number.parseFloat(menu.style.top) + (wanted.top - placed.top) / scaleY}px`;
  } else {
    menu.style.bottom = `${Number.parseFloat(menu.style.bottom) + (placed.bottom - wanted.bottom) / scaleY}px`;
  }
}

function placeLiftedMenu(container, menu, region) {
  const buttonBox = container.querySelector(SPLIT_BUTTON_SELECTOR).getBoundingClientRect();
  const bound = bottomBoundOf(region);
  // Taller than the room there is, the menu scrolls inside it (`.splitmenu`
  // scrolls on its y axis) rather than running off the edge.
  menu.style.maxHeight = `${bound - 2 * VIEWPORT_GAP_PX}px`;
  const wanted = placeMenuFromButtonBox(menu, buttonBox, menuSizeWhenShown(menu), bound);
  correctFixedMenuOffset(menu, wanted);
}

function liftMenuOutOfScroll(container, menu, onAnchorMoved, region) {
  placeLiftedMenu(container, menu, region);
  // Fixed positioning can change the menu's shrink-to-fit width. Place that
  // final box before revealing it, while no row can be pressed yet.
  placeLiftedMenu(container, menu, region);
  // A scroll inside the menu itself is the reader reading it, not the page
  // moving out from under the menu.
  const anchor = watchAnchor(container.querySelector(SPLIT_BUTTON_SELECTOR));
  const onScroll = (event) => { if (!menu.contains(event.target) && anchor.moved()) onAnchorMoved(); };
  document.addEventListener("scroll", onScroll, { capture: true });
  const onResize = () => onAnchorMoved();
  window.addEventListener("resize", onResize);
  return () => {
    document.removeEventListener("scroll", onScroll, { capture: true });
    window.removeEventListener("resize", onResize);
    menu.style.position = "";
    menu.style.left = "";
    menu.style.top = "";
    menu.style.bottom = "";
    menu.style.right = "";
    menu.style.maxHeight = "";
  };
}

/** One watch per container for focus leaving it. A caller that re-renders
 *  into the same slot mounts again and again (the composer's model menu), and
 *  a listener added each time would pile up, every old one shutting a menu
 *  that is no longer there. `onfocusout` would do the same in one line, but
 *  jsdom does not carry it, and the DOM suites are how the wiring is proven. */
const focusWatchers = new WeakMap();
const menuClosers = new WeakMap();

/** Close every menu owned by a pane before its host is hidden. */
export function closeSplitMenusWithin(root) {
  for (const button of root.querySelectorAll(SPLIT_BUTTON_SELECTOR)) {
    menuClosers.get(button.parentElement)?.();
  }
}

function watchFocusLeaving(container, onLeft) {
  const previous = focusWatchers.get(container);
  if (previous) container.removeEventListener("focusout", previous);
  container.addEventListener("focusout", onLeft);
  focusWatchers.set(container, onLeft);
}

/** A row's top, measured from the menu's scrolling origin: its offsets summed
 *  up to the menu, whichever of its ancestors are positioned. */
function rowTopWithin(menu, row) {
  let top = 0;
  for (let each = row; each && each !== menu && menu.contains(each); each = each.offsetParent) top += each.offsetTop;
  return top;
}

/** Where a row's sight starts: at the row, or at its group's heading when
 *  it is the group's first row (`menuGroupsHtml`) — a value without the name
 *  of its setting above it is a bare word. */
function sightTopOf(menu, row) {
  const opensGroup = row.parentElement !== menu && !row.previousElementSibling?.matches(MENU_ITEM_SELECTOR);
  return rowTopWithin(menu, opensGroup ? row.parentElement : row);
}

/** Scroll the menu, and only the menu, until the row is inside its visible
 *  area. A row takes focus with `preventScroll` so the page under a lifted
 *  menu stays where it is — but a menu taller than its bound scrolls inside
 *  itself (`liftMenuOutOfScroll`), and a row past its edge would otherwise
 *  take focus out of sight, where Enter chooses what the reader cannot see. */
function scrollRowIntoMenu(menu, row) {
  // The thumb takes focus, but the setting's selected word below it must be
  // in sight too. Its wrapper also brings the group heading.
  const box = row.matches(MENU_SLIDER_SELECTOR) ? row.closest(".menu-slider") : row;
  const above = sightTopOf(menu, box) - menu.scrollTop;
  const below = rowTopWithin(menu, box) + box.offsetHeight - menu.scrollTop - menu.clientHeight;
  if (above < 0) menu.scrollTop += above;
  else if (below > 0) menu.scrollTop += below;
}

/** The keys a menu answers. On its opener, the arrows open it with a row
 *  focused — ArrowDown the first, ArrowUp the last — and Escape shuts it. In
 *  the menu, the arrows walk the rows and wrap, Home and End jump, Enter and
 *  Space choose the focused row, and Escape shuts without choosing. Focus goes
 *  back to the opener whenever the menu shuts from the keyboard. Tab is left
 *  alone: focus leaving the menu shuts it (`mountSplitMenu`'s focusout).
 *
 *  Every row the keys land on is scrolled into the menu's viewport
 *  (`scrollRowIntoMenu`), including while it is revealing. */
function menuKeyboard({ caret, menu, isOpen, openMenu, closeMenu, choose }) {
  const rows = () => [...menu.querySelectorAll(MENU_FOCUS_SELECTOR)];
  const focusedRow = () => rows().find((each) => each === document.activeElement);
  const focusRow = (index) => {
    const all = rows();
    if (!all.length) return;
    const row = all[((index % all.length) + all.length) % all.length];
    row.focus({ preventScroll: true });
    scrollRowIntoMenu(menu, row);
  };
  // Shown at once so the row can take focus while the clip reveals the menu.
  const openOnRow = (index) => {
    openMenu();
    menu.hidden = false;
    focusRow(index);
  };
  const shutToCaret = () => {
    closeMenu();
    caret.focus({ preventScroll: true });
  };
  const chooseFocused = () => {
    const row = focusedRow();
    if (row) choose(row);
  };
  const focusedIndex = () => rows().indexOf(document.activeElement);
  const onCaret = {
    ArrowDown: () => openOnRow(0),
    ArrowUp: () => openOnRow(-1),
    Escape: () => (isOpen() ? closeMenu() : false),
  };
  const onMenu = {
    ArrowDown: () => focusRow(focusedIndex() + 1),
    ArrowUp: () => focusRow(focusedIndex() - 1),
    Home: () => focusRow(0),
    End: () => focusRow(-1),
    Escape: shutToCaret,
    Enter: chooseFocused,
    " ": chooseFocused,
  };
  // A key the menu does not answer — or Escape with nothing open — is left to
  // whatever else is listening.
  const handling = (keys) => (event) => {
    if (adjustsMenuSlider(event)) return;
    if (!Object.hasOwn(keys, event.key) || keys[event.key]() === false) return;
    event.preventDefault();
    event.stopPropagation();
  };
  return { onCaretKey: handling(onCaret), onMenuKey: handling(onMenu) };
}

/** Wire the caret and the menu of a split button already in the DOM: the caret
 *  toggles it, a press outside closes it, focus leaving it closes it, the
 *  keyboard drives it (`menuKeyboard`), and choosing an item reports the
 *  option's id. A switch or slider keeps the menu open. Returns `{ closeMenu }`
 *  for a caller that has to shut it when a press starts working. A container
 *  holding a lone button (no caret, no menu) wires nothing and the close is a
 *  no-op.
 *
 *  `keepWithin` names the region a lifted menu stays inside, by its bottom
 *  edge (`bottomBoundOf`): the rail's panel, which on a phone stops on the
 *  bubble strip that would otherwise cover the menu's last rows.
 *  Set `liftFromScroller` to false when CSS anchors and bounds the menu
 *  inside its scroller.
 *
 *  Split out of `mountSplitButton` because the composer's send is a split
 *  button whose press is NOT a single-flight action with a busy label: it is a
 *  submit that restores its own button, and re-rendering it under the poll is
 *  the composer's business. What both share is the menu. */
export function mountSplitMenu(container, {
  onChoose, onOpenChange = null, keepWithin = null, followAnchor = false, liftFromScroller = true,
}) {
  const caret = container.querySelector(CARET_SELECTOR);
  const menu = container.querySelector(SPLIT_MENU_SELECTOR);

  // The open menu's outside-press watch. It is armed in the same event cycle as
  // the click that opens the menu — deferring it to a macrotask loses the race
  // against a real pointer, whose press can land before the timer runs, so the
  // menu shuts the instant it appears. Arming it immediately is safe because a
  // press anywhere inside the split button (the caret that toggles it, the item
  // being reached for) is not outside.
  let stopWatchingOutsidePress = null;
  let settleLiftedMenu = null;
  let menuIsOpen = false;
  let opensAbove = false;
  // A lifted menu sets its anchor inline. For a CSS anchor, read `top`
  // before showing the menu, while the browser still reports `auto`.
  const menuMove = () => ({
    axis: (menu.style.top ? menu.style.top === "auto" : opensAbove) ? "clip-from-bottom" : "clip-from-top",
  });
  const sayExpanded = () => caret?.setAttribute("aria-expanded", String(menuIsOpen));
  const closeMenu = (announce = true) => {
    if (!menu) return Promise.resolve();
    resetMenuSliders(menu);
    const wasOpen = menuIsOpen;
    menuIsOpen = false;
    sayExpanded();
    if (wasOpen && announce) onOpenChange?.(false);
    if (stopWatchingOutsidePress) stopWatchingOutsidePress();
    return hide(menu, menuMove()).then(() => {
      if (menuIsOpen || !settleLiftedMenu) return;
      settleLiftedMenu();
      settleLiftedMenu = null;
    });
  };
  menuClosers.set(container, closeMenu);
  // Lifted out of a scrolling ancestor once per opening, and put back once
  // the menu has shut (`closeMenu`).
  const liftIfScrolling = () => {
    if (!liftFromScroller || settleLiftedMenu || !scrollingAncestorOf(menu)) return;
    const onAnchorMoved = followAnchor ? refreshPlacement : closeMenu;
    settleLiftedMenu = liftMenuOutOfScroll(container, menu, onAnchorMoved, keepWithin ? keepWithin() : null);
  };
  const refreshPlacement = () => {
    if (menuIsOpen && settleLiftedMenu && !menu.hidden) placeLiftedMenu(container, menu, keepWithin ? keepWithin() : null);
  };
  const openMenu = (announce = true) => {
    if (!menu || menuIsOpen) return;
    menuIsOpen = true;
    sayExpanded();
    if (announce) onOpenChange?.(true);
    liftIfScrolling();
    refreshPlacement();
    if (menu.hidden) opensAbove = getComputedStyle(menu).top === "auto";
    // Grow from the anchor without moving rows or changing the scroll range.
    reveal(menu, menuMove());
    if (stopWatchingOutsidePress) return;
    const onOutsidePress = (event) => {
      if (container.querySelector(SPLIT_BUTTON_SELECTOR)?.contains(event.target)) return;
      commitMenuSliders(menu);
      closeMenu();
    };
    document.addEventListener("pointerdown", onOutsidePress);
    stopWatchingOutsidePress = () => {
      document.removeEventListener("pointerdown", onOutsidePress);
      stopWatchingOutsidePress = null;
    };
  };

  // Setting controls keep the menu open and focused through the cache repaint.
  const choose = (row) => {
    if (row.matches(MENU_SLIDER_SELECTOR)) {
      row.focus({ preventScroll: true });
      void commitMenuSlider(row);
      return;
    }
    const optionId = row.dataset.action;
    if (row.matches(MENU_SWITCH_SELECTOR)) {
      row.focus({ preventScroll: true });
      if (row.getAttribute("aria-disabled") !== "true") onChoose(optionId);
      return;
    }
    closeMenu();
    caret.focus({ preventScroll: true });
    onChoose(optionId);
  };
  const refreshMenu = () => {
    mountMenuSliders(menu, { choose, onCommit: onChoose });
    // Growth must stay inside the same bounds without replaying the reveal.
    refreshPlacement();
  };

  if (caret && menu) {
    const keys = menuKeyboard({ caret, menu, isOpen: () => menuIsOpen, openMenu, closeMenu, choose });
    caret.onmousedown = (event) => {
      if (menuIsOpen && container.contains(document.activeElement)) keepMenuFocus(event);
    };
    caret.onclick = (event) => {
      event.stopPropagation();
      if (caret.disabled) return;
      if (!menuIsOpen) return openMenu();
      // Blur commits a slider preview before close resets it. Moving focus
      // to the caret can itself close the menu (the Inbox view switcher).
      if (menu.contains(document.activeElement)) caret.focus({ preventScroll: true });
      if (menuIsOpen) closeMenu();
    };
    caret.onkeydown = keys.onCaretKey;
    menu.addEventListener("pointerdown", keepFocusOnMenuBackground);
    menu.onmousedown = keepMenuFocus;
    menu.onkeydown = keys.onMenuKey;
    watchFocusLeaving(container, (event) => {
      if (menuIsOpen && !container.contains(event.relatedTarget)) closeMenu();
    });
    // Cache updates can add rows while this same menu stays mounted.
    menu.onclick = (event) => {
      const row = event.target.closest(MENU_ITEM_SELECTOR);
      if (row && menu.contains(row)) choose(row);
    };
    refreshMenu();
  }
  return { closeMenu, openMenu, isOpen: () => menuIsOpen, refreshMenu };
}

const menuMountedInContainer = new WeakMap();

export function mountMenuIfChanged(container, markup, { onChoose, keepWithin = null }) {
  const mounted = menuMountedInContainer.get(container);
  if (mounted && mounted.markup === markup) return mounted.closeMenu;
  if (mounted?.isOpen()) {
    patchSplitMenu(container, mounted.markup, markup);
    mounted.refreshMenu();
    mounted.markup = markup;
    return mounted.closeMenu;
  }
  if (mounted) mounted.closeMenu();
  // A remount under the reader's focus — the mark moved after a choice made
  // from the keyboard — hands focus to the new opener rather than dropping
  // it on the body.
  const hadFocus = container.contains(document.activeElement);
  container.innerHTML = markup;
  const { closeMenu, isOpen, refreshMenu } = mountSplitMenu(container, { onChoose, keepWithin });
  menuMountedInContainer.set(container, { markup, closeMenu, isOpen, refreshMenu });
  if (hadFocus) container.querySelector(CARET_SELECTOR)?.focus({ preventScroll: true });
  return closeMenu;
}

/** What each container was last mounted from. A poll-driven caller remounts the
 *  same button over and over, and the markup is what says whether that remount
 *  would change anything at all. Keyed weakly: a container that goes away takes
 *  its entry with it. */
const mountedMarkup = new WeakMap();

/** Render into `container` and wire behavior. `run(optionId)` is awaited; while
 *  in flight the primary button and caret are disabled, the menu stays closed,
 *  and further invokes are ignored (single flight — no concurrent destructive
 *  RPCs); rejection restores label + enabled (the caller owns error display);
 *  resolution leaves both disabled (the caller repaints/navigates). The caret
 *  toggles the menu; a pointerdown outside closes it; a menu item runs its
 *  option through the same primary button. Callers whose surface remounts the
 *  button while an action can be pending (poll-driven repaints) pass a shared
 *  `flight` latch so a remount can never re-arm a fresh one mid-flight.
 *  `variant` picks the button vocabulary — "primary" (default) or "mini". */
export function mountSplitButton(container, { options, run, variant = "primary", flight = createSingleFlight() }) {
  const markup = splitButtonMarkup(options, { variant });
  // A repaint that would change nothing must not close the menu the user just
  // opened, nor swap a busy button for a fresh one: a click in progress
  // outranks a poll tick, which lands again once the menu is shut. Options that
  // actually moved still rebuild — what the button offers has changed.
  const held = container.querySelector(`${SPLIT_MENU_SELECTOR}:not([hidden])`) || (flight.active() && container.querySelector(SPLIT_BUTTON_SELECTOR));
  if (held && mountedMarkup.get(container) === markup) return;
  container.innerHTML = markup;
  mountedMarkup.set(container, markup);
  const byId = Object.fromEntries(options.map((o) => [o.id, o]));
  const primary = container.querySelector(".btn:not(.caret)");
  const caret = container.querySelector(CARET_SELECTOR);
  const { closeMenu } = mountSplitMenu(container, { onChoose: (optionId) => invoke(optionId) });

  const invoke = async (optionId) => {
    const option = byId[optionId];
    if (option.disabled || !flight.begin()) return;
    closeMenu();
    primary.disabled = true;
    if (caret) caret.disabled = true;
    const restoreLabel = primary.textContent;
    primary.textContent = option.busyLabel || "working…";
    try {
      await run(optionId);
      // Resolution: leave primary + caret disabled — the caller repaints or navigates.
    } catch {
      // Rejection: the caller has shown the error; restore the buttons so the
      // user can retry a different action.
      primary.disabled = Boolean(options[0].disabled);
      if (caret) caret.disabled = false;
      primary.textContent = restoreLabel;
    } finally {
      flight.end();
    }
  };

  primary.onclick = () => invoke(primary.dataset.action);
}
