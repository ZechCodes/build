// The inbox panel's layout, on the page.
//
// core/layoutModel.js decides; this module says it. The body carries the
// answer for the sheet (styles/shell.css) — `data-layout`, `data-layout-pref`,
// `data-panel-face`, `.panel-open`, and on a phone `data-phone-panel` and
// `data-panel-fills` — and each pane that is not showing is made
// inert in the same task, before any slide has started: a pane on its way out
// takes no input, holds no focus and reports no reading, however much of it is
// still on screen.
//
// Nothing here waits for a transition. The sheet moves from wherever a pane is
// to wherever the body now says it belongs, so a reversal is one more change of
// the same attributes and there is no completion callback to go stale.

import { $ } from "../dom.js";
import { GREYED_NAV } from "./focusedSide.js";
import { mountPhoneBottomBar } from "./phoneBottomBar.js";
import { initialUiState, uiAddress, updateUiState, writeTabUiState } from "./localUiState.js";
import {
  initialLayout, isLayout, pageCovered, panelFillsScreen, paneVisibility, phonePanel,
  withFace, withOpen, withPreference, withWidth,
} from "./layoutModel.js";
import { notifyEach } from "./notifyEach.js";

/** The requested layout, independent of the space currently available. */
export const LAYOUT_ADDRESS = uiAddress({ view: "inbox", kind: "layout", sub: "mode" });

/** Something within the page that stands for the panel, or the nav of a greyed
 *  page, where a press turns to the page: neither is a press on the page. */
const KEEPS_PANEL = `[data-keeps-panel], ${GREYED_NAV}`;

const viewportWidth = () => globalThis.window?.innerWidth ?? 0;
const fresh = () => initialLayout({ preferred: null, width: viewportWidth() });

let state = fresh();
let mount = null;
/** Whether the detail face holds a conversation (core/conversationHost.js). */
let conversationShown = false;
let lastWrite = Promise.resolve();
const subscribers = new Set();

export const layoutState = () => state;
export const layoutFloats = () => state.effective === "workspace";
/** Whether a pane — "panel", "list" or "detail" — is on screen and live. */
export const paneShown = (pane) => paneVisibility(state)[pane];
const chosen = () => ({ hasConversation: conversationShown });
/** Whether the open panel fills a phone, the page and its controls inert under it. */
export const panelCoversPage = () => pageCovered(state, chosen());

/** The conversation host's word on whether a conversation is shown. Without
 *  one the detail face has no head to close from, so a phone keeps its card. */
export function setConversationShown(shown) {
  if (shown === conversationShown) return;
  conversationShown = shown;
  if (mount) publish();
}

/** `listener(state, previous, { still })` after every change; returns the way out. */
export function subscribeLayout(listener) {
  subscribers.add(listener);
  return () => subscribers.delete(listener);
}

function focusedPane() {
  const active = document.activeElement;
  return ["list", "detail"].find((pane) => mount?.faces[pane]?.contains(active)) || null;
}

function setInert(element, hidden) {
  if (!element) return;
  if (hidden && element.contains(document.activeElement)) document.activeElement.blur();
  element.toggleAttribute("inert", hidden);
}

function publish() {
  const { body, panel, faces, opener, page, controls } = mount;
  const shown = paneVisibility(state);
  const floating = layoutFloats();
  body.dataset.layout = state.effective;
  body.dataset.layoutPref = state.preferred;
  body.dataset.panelFace = state.face;
  body.classList.toggle("panel-open", floating && state.open);
  // The names the toolbar's and the window controls' geometry already read.
  body.classList.toggle("inbox-collapsed", floating);
  body.classList.toggle("inbox-popover-open", floating && state.open);
  setInert(panel, !shown.panel);
  setInert(faces.list, !shown.list);
  setInert(faces.detail, !shown.detail);
  // A panel that fills a phone covers the page and the opener over it.
  const covered = panelCoversPage();
  body.toggleAttribute("data-phone-panel", phonePanel(state));
  body.toggleAttribute("data-panel-fills", panelFillsScreen(state, chosen()));
  // A focused terminal can return to the page as soon as the phone panel stops covering it.
  if (!covered) setInert(page, false);
  mount.bottomBar?.show(phonePanel(state));
  mount.bottomBar?.setPanelFace(shown.panel ? faces[state.face] : null);
  if (covered) setInert(page, true);
  setInert(controls, covered);
  opener?.setAttribute("aria-expanded", String(shown.panel));
}

/** First paint and a restored preference arrive where they belong: the sheet
 *  computes the new places with its transitions off, then gets them back. */
function publishStill() {
  const { body } = mount;
  body.classList.add("layout-still");
  publish();
  void body.offsetWidth;
  body.classList.remove("layout-still");
}

/** Move focus to the list when a chat control disappears in the split layout. */
function hidesFocusedChatControl(next) {
  if (next.effective !== "two" || state.effective === "two") return false;
  const active = document.activeElement;
  return mount?.faces.detail?.contains(active) && active.matches(
    "[data-chat-back], [data-task-chat-back], [data-projects-back], [data-layout-menu], [data-panel-close]",
  );
}

function commit(next, { still = false } = {}) {
  if (next === state) return;
  const previous = state;
  const moveFocus = hidesFocusedChatControl(next);
  state = next;
  if (mount) (still ? publishStill : publish)();
  notifyEach(subscribers, state, previous, { still });
  if (moveFocus) mount.faces.list?.querySelector("[data-layout-menu]")?.focus({ preventScroll: true });
}

function persist(mode) {
  if (!mount) return;
  mount.changed = true;
  writeTabUiState(LAYOUT_ADDRESS, { mode });
  lastWrite = updateUiState(LAYOUT_ADDRESS, () => ({ mode }));
}

// Another tab's preference seeds a new window only. Neither another write
// nor a late first read can move an already chosen layout.
async function restore(owner) {
  const { value } = await initialUiState(LAYOUT_ADDRESS).catch(() => ({}));
  if (owner !== mount || owner.changed) return;
  if (isLayout(value?.mode)) applyPreference(value.mode, { still: true });
  writeTabUiState(LAYOUT_ADDRESS, { mode: state.preferred });
}

/** Discard a broken restore in this tab without changing other tabs' defaults. */
export function resetPanelLayout() {
  const next = fresh();
  commit(withOpen(next, next.effective === "workspace"), { still: true });
  writeTabUiState(LAYOUT_ADDRESS, { mode: next.preferred });
}

function applyPreference(mode, options) {
  const fromList = focusedPane() === "list";
  commit(withPreference(state, mode, { hasConversation: conversationShown }), options);
  if (fromList && !paneShown("list") && paneShown("detail")) {
    mount?.faces.detail?.focus({ preventScroll: true });
  }
}

const focusOpener = () => mount?.opener?.focus({ preventScroll: true });

/** Choose a layout. It is on the page before this returns; the cache follows. */
export function setLayoutPreference(mode) {
  if (!isLayout(mode)) return;
  const fromPanel = Boolean(mount?.panel?.contains(document.activeElement));
  applyPreference(mode);
  persist(mode);
  if (fromPanel && !paneShown("panel")) focusOpener();
}

/** Resolves once the last choice made here has reached the cache. */
export const layoutSettled = () => lastWrite;

/** Turn the single panel to a face, opening the floating panel to show it.
 *  `still` is for a face the page arrives on: nothing slides at first paint. */
export function revealFace(face, { still = false } = {}) {
  commit(withFace(layoutFloats() ? withOpen(state, true) : state, face), { still });
}

export function setPanelOpen(open, { restoreFocus = false } = {}) {
  if (!layoutFloats()) return;
  commit(withOpen(state, open));
  if (restoreFocus) focusOpener();
}

export const togglePanel = () => setPanelOpen(!state.open);

const floatingOpen = () => layoutFloats() && state.open;

function onResize() {
  commit(withWidth(state, viewportWidth(), { focus: focusedPane() }));
}

function onEscape(event) {
  if (event.key !== "Escape" || event.defaultPrevented || !floatingOpen()) return;
  setPanelOpen(false, { restoreFocus: true });
}

/** Only the page lies under the floating panel. Menus, sheets and dialogs are
 *  laid over both, often opened from the panel itself, so a press in one says
 *  nothing about the panel. */
const pressIsOnPage = (target) => Boolean(mount.page?.contains(target)) && !target.closest?.(KEEPS_PANEL);

/** A press on the page puts the floating panel away and nothing else: focus
 *  goes wherever the press itself sends it. */
function onOutsidePress(event) {
  if (floatingOpen() && pressIsOnPage(event.target)) setPanelOpen(false);
}

/** Mount once. Resolves when the cached preference, if any, is on the page. */
export function initLayout() {
  if (mount) return mount.ready;
  mount = {
    body: document.body,
    panel: $("#side-panel"),
    faces: { list: $("#inbox-rail"), detail: $("#conversation-host") },
    opener: $("#inbox-open"),
    page: $("#view"),
    controls: $("#global-controls"),
    bottomBar: mountPhoneBottomBar($("#phone-bottom-bar"), $("#console-region"), $("#status-tools")),
    ready: null, changed: false,
  };
  state = fresh();
  publishStill();
  window.addEventListener("resize", onResize);
  document.addEventListener("keydown", onEscape);
  document.addEventListener("pointerdown", onOutsidePress);
  mount.ready = restore(mount);
  return mount.ready;
}

/** Take the controller off the page (tests mount a fresh one per case). */
export function disposeLayout() {
  if (!mount) return;
  window.removeEventListener("resize", onResize);
  document.removeEventListener("keydown", onEscape);
  document.removeEventListener("pointerdown", onOutsidePress);
  mount.bottomBar?.dispose();
  mount = null;
  state = fresh();
  subscribers.clear();
}
