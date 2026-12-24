// The inbox layouts as plain facts: which one the reader asked for, which one
// the width allows, and which panes are on screen as a result.
//
// Workspace floats the inbox and the conversation over the page, One column
// docks a single panel that swaps between them, and Two columns docks both
// side by side. Only the preference is the reader's; the rest is derived, so a
// narrow window never rewrites what a wide one was asked for.

export const LAYOUTS = Object.freeze(["workspace", "one", "two"]);
export const DEFAULT_LAYOUT = "one";

/** The narrowest viewport each docked layout fits (styles/layout.css sizes the
 *  panels so the page keeps a usable width beside them from these numbers up). */
export const ONE_COLUMN_FROM = 901;
export const TWO_COLUMNS_FROM = 1280;
/** The widest viewport that is a phone (styles/layout.css's phone width): the
 *  floating panel takes the whole screen. */
export const PHONE_UP_TO = 520;
/** The narrowest viewport where the floating panel, open, leaves a strip of the
 *  page wide enough to read and press beside it. */
export const PAGE_BESIDE_FLOAT_FROM = 740;

const NARROWEST = Object.freeze({ two: TWO_COLUMNS_FROM, one: ONE_COLUMN_FROM, workspace: 0 });
const FALLBACK = Object.freeze({ two: "one", one: "workspace" });

export const isLayout = (value) => LAYOUTS.includes(value);

const knownLayout = (value) => (isLayout(value) ? value : DEFAULT_LAYOUT);

/** The layout on screen: the preferred one, or the nearest narrower one. */
export function effectiveLayout(preferred, width) {
  let layout = knownLayout(preferred);
  while (width < NARROWEST[layout]) layout = FALLBACK[layout];
  return layout;
}

export function initialLayout({ preferred, width }) {
  const known = knownLayout(preferred);
  return { preferred: known, effective: effectiveLayout(known, width), width, face: "list", open: false };
}

/** The pane to keep on screen when two panes become one: the one holding
 *  focus, else the one the single panel was last showing. */
const faceKept = (state, focus) => focus || state.face;

function settled(state, next, { focus = null, keepsOpen }) {
  if (next.effective === state.effective) return { ...state, ...next };
  const floating = next.effective === "workspace";
  return {
    ...state,
    ...next,
    face: state.effective === "two" ? faceKept(state, focus) : state.face,
    open: floating && keepsOpen && Boolean(focus),
  };
}

/** The viewport changed. `focus` names the pane holding focus, if either does. */
export function withWidth(state, width, { focus = null } = {}) {
  const effective = effectiveLayout(state.preferred, width);
  return settled(state, { width, effective }, { focus, keepsOpen: true });
}

/** An explicit choice from two columns keeps the open chat on the remaining face. */
export function withPreference(state, preferred, { hasConversation = false } = {}) {
  if (!isLayout(preferred) || preferred === state.preferred) return state;
  const effective = effectiveLayout(preferred, state.width);
  const next = { preferred, effective };
  if (state.effective !== "two") return settled(state, next, { keepsOpen: false });
  // Back keeps the conversation mounted but returns the reader to the list.
  const keepConversation = hasConversation && state.face === "detail";
  return {
    ...state,
    ...next,
    face: keepConversation ? "detail" : "list",
    open: keepConversation && effective === "workspace",
  };
}

export const withFace = (state, face) => (state.face === face ? state : { ...state, face });

export const withOpen = (state, open) => (state.open === open ? state : { ...state, open });

/** Which panes are on screen. Selection and mounts are kept apart from this:
 *  a hidden pane stays mounted, it is only not shown. */
export function paneVisibility(state) {
  const panel = state.effective !== "workspace" || state.open;
  const both = state.effective === "two";
  return {
    panel,
    list: panel && (both || state.face === "list"),
    detail: panel && (both || state.face === "detail"),
  };
}

/** The page and an open panel are both in reach: one does not hide the other. */
export const pageBesidePanel = (state) => state.effective !== "workspace" || state.width >= PAGE_BESIDE_FLOAT_FROM;

/** A floating panel on a phone: its heads close it rather than offering
 *  layouts, none of which a phone has room for. */
export const phonePanel = (state) => state.effective === "workspace" && state.width <= PHONE_UP_TO;

/** On a phone the inbox and an open chat each take the whole screen, their own
 *  head the only one in view. The detail face with no conversation has no head
 *  to close from, so it keeps the card under the toolbar. */
export const panelFillsScreen = (state, { hasConversation = false } = {}) =>
  phonePanel(state) && (state.face === "list" || hasConversation);

/** The page is wholly under the panel: nothing of it can be seen or reached. */
export const pageCovered = (state, chosen) => state.open && panelFillsScreen(state, chosen);
