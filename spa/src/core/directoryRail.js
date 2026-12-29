// A surface's navigation, in the header beside the breadcrumbs (#dir-rail in
// #view-head): a checkout's faces, what moved (Changes) and what is there
// (Files); a workspace's, with the Tasks its agents hold (#174); a project's,
// with its tracker first. Settings follow the faces where the surface has any.
// Which directory Changes or Files is standing in is said inside the pane.
//
// It is the SHELL's, beside #toolbar rather than inside it or the pane it
// switches: the toolbar redraws on every feed push and a pane remounts on every
// switch, and neither may take the navigation, its focus or an open menu down.
//
// One renderer for every surface: a second copy is how they would drift apart.
// The sheet (styles/shell.css) shapes the same cells by the width the header
// has: icons with words, icons alone, or a menu of both behind one trigger
// (core/directoryRailMenu.js). The words are also each cell's tooltip and
// accessible name (core/text.js), so an icon alone still says what it is.
//
// The faces are a tablist: one tab stop for all of them, the arrows walking
// within it. In the menu the arrows walk every item and open none.
//
// Last, outside the tablist and the menu, is the sidebar toggle, which folds
// the pane's list column (the file tree, the commit rail) away so the detail
// takes the whole width. It is the rail's, not a face's, so switching faces
// keeps it; it is this browser's preference, kept in localStorage and never in
// the cache. The rail says which way it stands on its own host (data-sidebar),
// and one rule in styles.css reads that to drop the column. Where the column is
// a drawer, that rule is not in force and the toggle is not drawn.

import { NO_ALERTS, paintBubble } from "./attentionBubble.js";
import {
  ICON_ELLIPSIS,
  ICON_FOLDER,
  ICON_GIT_GRAPH,
  ICON_PANEL_LEFT_CLOSE,
  ICON_PANEL_LEFT_OPEN,
  ICON_SETTINGS,
  ICON_TASK,
} from "./icons.js";
import {
  changesTabLabel,
  esc,
  filesTabLabel,
  tasksTabLabel,
  settingsFaceLabel,
  sidebarToggleLabel,
  workspaceSettingsLabel,
} from "./text.js";
import { RAIL_MENU_TRIGGER, closeRailMenu, isRailMenuOpen, railMenuHtml, railMenuItems, wireRailMenu } from "./directoryRailMenu.js";

/** A checkout's faces, in reading order: what moved, then what is there. */
export const DIRECTORY_TABS = [
  { id: "changes", label: changesTabLabel, icon: ICON_GIT_GRAPH },
  { id: "files", label: filesTabLabel, icon: ICON_FOLDER },
];

/** A workspace's faces: the checkout's two, then the tasks its agents hold,
 *  which wears the count of the open ones (core/trackerWorkspaceTasksView.js
 *  fills it). */
const TASKS_TAB = { id: "tasks", label: tasksTabLabel, icon: ICON_TASK, badge: true };
export const WORKSPACE_TABS = [...DIRECTORY_TABS, TASKS_TAB];

/** A project's faces: its tracker first because it is the page a project
 *  opens on, then original-source Changes and Files. The tracker wears the
 *  project's watched unread (core/projectRail.js fills it). Its workspaces are
 *  switched from the toolbar's Agents menu, not from here. */
export const PROJECT_TABS = [TASKS_TAB, ...DIRECTORY_TABS];

/** Where an arrow takes the highlight, as steps along the row or down the menu.
 *  Home and End are the same question asked absolutely. */
const ROW_STEPS = { ArrowLeft: -1, ArrowRight: 1 };
const MENU_STEPS = { ArrowUp: -1, ArrowDown: 1 };
const KEY_ENDS = { Home: 0, End: -1 };

/** Where this browser keeps the sidebar toggle's choice: one key for every
 *  checkout, "true" for collapsed. Absent means expanded. */
export const SIDEBAR_COLLAPSED_KEY = "build.sidebarCollapsed";

/** The store is reached for inside the guards, never in a default argument: a
 *  denied origin throws on reading `localStorage` itself, and that has to land
 *  in the fallback rather than abort the paint. */
const storeOf = (storage) => (storage === undefined ? globalThis.localStorage : storage);

function readSidebarCollapsed(storage) {
  try {
    return storeOf(storage).getItem(SIDEBAR_COLLAPSED_KEY) === "true";
  } catch {
    return false; // a store that refuses to be read: the default, expanded
  }
}

function writeSidebarCollapsed(collapsed, storage) {
  try {
    storeOf(storage).setItem(SIDEBAR_COLLAPSED_KEY, String(collapsed));
  } catch {
    /* a blocked or full store: the choice lasts until the rail repaints */
  }
}

/** A cell's glyph, its count where it wears one, and its word. `icon` is markup
 *  and the only value here not escaped — an SVG constant from core/icons.js,
 *  resolved at build time and never user data. */
const cellFaceHtml = ({ icon, badge }, word) =>
  `<span class="dirtab-icon">${icon}${badge ? '<attention-pill class="badge dirtab-count"></attention-pill>' : ""}</span><span class="dirtab-label">${esc(word)}</span>`;

/** Pure: one button per face. */
export function directoryRailHtml(tabs, active) {
  const focusTab = tabs.find(tab => tab.id === active) || tabs[0];
  return tabs
    .map((tab) => {
      const selected = tab.id === active;
      return `<button class="dirtab${selected ? " active" : ""}" type="button" role="tab" data-tab="${esc(tab.id)}" title="${esc(tab.label)}" aria-label="${esc(tab.label)}" aria-selected="${selected}" tabindex="${tab === focusTab ? 0 : -1}">${cellFaceHtml(tab, tab.label)}</button>`;
    })
    .join("");
}

const SETTINGS_FACE = { label: settingsFaceLabel, icon: ICON_SETTINGS };

/** The cog after the faces, where the surface has settings to open. Its name is
 *  the workspace's unless the surface gives its own; `current` marks it on the
 *  settings page itself. */
const settingsHtml = (settings) => {
  if (!settings) return "";
  const label = esc(settings.label || workspaceSettingsLabel);
  const [active, current] = settings.current ? [" active", ' aria-current="page"'] : ["", ""];
  return `<button class="dirtab dirsettings${active}" type="button" data-rail-settings="1" title="${label}" aria-label="${label}"${current}>${cellFaceHtml(SETTINGS_FACE, SETTINGS_FACE.label)}</button>`;
};

/** What the menu's trigger wears: the face the surface is standing on, or
 *  nothing in particular on a page none of them names. */
const standingFace = (tabs, active, settings) =>
  tabs.find((tab) => tab.id === active) || (settings?.current ? SETTINGS_FACE : { label: "", icon: ICON_ELLIPSIS });

function paintCount(part, counts, key, name) {
  const badge = part?.querySelector(".dirtab-count");
  if (!badge) return;
  const bubble = paintBubble(badge, counts, {
    className: "badge dirtab-count", keepClass: true, compact: true, key,
  });
  // The tab and menu button each override their contents with an explicit name.
  part.setAttribute("aria-label", bubble ? `${name}, ${bubble.label}` : name);
}

/** The tab and menu trigger share one count. Keep each pill's identity
 *  through a redraw, and start fresh when the rail changes owner. */
export function paintFaceCount(cell, unread, alerts = NO_ALERTS, scope = "") {
  const trigger = cell.closest(".dirmenu")?.parentElement?.querySelector(RAIL_MENU_TRIGGER);
  const counts = { ...alerts, unread };
  paintCount(cell, counts, `directory:${scope}:tasks`, tasksTabLabel);
  paintCount(trigger, counts, `directory:${scope}:menu`, trigger?.title);
}

const TOGGLE_HTML = `<button class="dirtab dirtoggle" type="button" data-sidebar-toggle="1"></button>`;

/** The toggle's parts for a state: its words and its glyph, which show what a
 *  press does (fold the panel away, or bring it back). */
const sidebarToggleFace = (collapsed) => ({
  label: sidebarToggleLabel(collapsed),
  icon: collapsed ? ICON_PANEL_LEFT_OPEN : ICON_PANEL_LEFT_CLOSE,
});

/** Say the state on the host and on the toggle, in place: a press keeps the
 *  element the keyboard stands on. */
function paintSidebarState(host, toggle, collapsed) {
  const { label, icon } = sidebarToggleFace(collapsed);
  host.dataset.sidebar = collapsed ? "collapsed" : "expanded";
  toggle.title = label;
  toggle.setAttribute("aria-label", label);
  toggle.setAttribute("aria-expanded", String(!collapsed));
  toggle.innerHTML = icon;
}

/** The controls outside the tablist, which a paint rewrites like the faces. */
const LONE_CELLS = ["[data-sidebar-toggle]", "[data-rail-settings]", RAIL_MENU_TRIGGER];

/** Where the keyboard stood before a paint rewrote the rail, as the cell to
 *  hand it back to afterwards: a control outside the tablist, the item an open
 *  menu had reached, the open face, or nothing. */
function keyboardCellIn(host) {
  const standing = document.activeElement;
  if (!host.contains(standing)) return null;
  const lone = LONE_CELLS.find((cell) => standing.matches(cell));
  if (lone) return lone;
  return isRailMenuOpen(host) ? `[data-tab="${standing.dataset.tab}"]` : "[aria-selected='true']";
}

/** A tab can leave with the page it stood for; the first face is then next. */
function returnKeyboard(host, cell) {
  if (cell) (host.querySelector(cell) || host.querySelector("[role=tab]"))?.focus();
}

/**
 * paintDirectoryRail(host, { tabs, active, onSelect, settings, sidebar, storage })
 * — draw the navigation into the header and wire it. Idempotent: every paint
 * rewrites the cells and their handlers, so a surface repaints by calling it
 * again. `settings` ({ onOpen, label, current }) draws the cog after the faces;
 * a surface with nothing to settle passes none. The sidebar toggle is painted
 * from `storage` (localStorage when absent) each time, and not at all where
 * `sidebar` is false: a surface with no list column.
 */
export function paintDirectoryRail(host, { tabs = DIRECTORY_TABS, active, onSelect, settings = null, sidebar = true, storage }) {
  // A paint answering a press rewrites the cell the keyboard stands on; the
  // keyboard is handed the cell that replaces it, or it lands on nothing.
  const keyboardCell = keyboardCellIn(host);
  // The column moves only on a press. A paint is arriving on a checkout or
  // switching its face, and the column is already where it stays.
  delete host.dataset.sidebarMotion;
  delete host.dataset.sidebar;
  const items = `<div class="dirtabs" role="tablist">${directoryRailHtml(tabs, active)}</div>${settingsHtml(settings)}`;
  host.innerHTML = railMenuHtml({ ...standingFace(tabs, active, settings), items }) + (sidebar ? TOGGLE_HTML : "");
  wireRailMenu(host);
  if (sidebar) wireSidebarToggle(host, storage);
  returnKeyboard(host, keyboardCell);
  // The caller paints the Tasks count immediately after the tabs. Include
  // its width when scrolling the selected page into view on a fresh rail.
  const selected = host.querySelector(".dirtabs .active");
  if (selected) queueMicrotask(() => selected.scrollIntoView?.({ block: "nearest", inline: "nearest" }));
  wireSettings(host, settings);
  wireFaces(host, onSelect);
}

/**
 * releaseDirectoryRail(host) — hand the navigation back empty, as a surface leaving
 * does.
 *
 * Unless the keyboard is on it. A face that navigates (a task's page is a page
 * OF the project's Tasks face) takes its surface down and stands the next one
 * up on this same host in one pass (app.js renderPage), and emptying it
 * between the two would drop the keyboard on nothing. So the cells are left
 * holding it for that pass: the next surface's paint finds the keyboard here
 * and hands it the face it opens, as a switch in place does. Where nothing
 * paints the rail in that pass, it is emptied after it.
 */
export function releaseDirectoryRail(host) {
  closeRailMenu(host);
  if (!host.contains(document.activeElement)) {
    host.innerHTML = "";
    return;
  }
  const standing = host.firstElementChild;
  queueMicrotask(() => {
    if (host.contains(standing)) host.innerHTML = "";
  });
}

/** The toggle, painted from the stored choice and flipping it. */
function wireSidebarToggle(host, storage) {
  const toggle = host.querySelector("[data-sidebar-toggle]");
  paintSidebarState(host, toggle, readSidebarCollapsed(storage));
  toggle.onclick = () => {
    const collapsed = host.dataset.sidebar !== "collapsed";
    writeSidebarCollapsed(collapsed, storage);
    host.dataset.sidebarMotion = "press";
    paintSidebarState(host, toggle, collapsed);
  };
}

function wireSettings(host, settings) {
  const cog = host.querySelector("[data-rail-settings]");
  if (!cog) return;
  cog.onclick = () => {
    closeRailMenu(host, { refocus: true });
    settings.onOpen(cog);
  };
}

/** Where a key sends the keyboard from `cell` along `ring`, or nothing for a
 *  key the ring does not answer. */
function keyedCell(ring, cell, key, steps) {
  const from = ring.indexOf(cell);
  if (from < 0) return null;
  if (key in KEY_ENDS) return ring.at(KEY_ENDS[key]);
  return key in steps ? ring[(from + steps[key] + ring.length) % ring.length] : null;
}

/** The faces' presses and the two rings. The row's is the drawn faces and
 *  opens what it lands on, the way a short tablist behaves; the menu's is every
 *  item and opens nothing. A face the surface has hidden is in neither. */
function wireFaces(host, onSelect) {
  host.querySelectorAll("[data-tab]").forEach((cell) => {
    cell.onclick = () => {
      closeRailMenu(host, { refocus: true });
      onSelect(cell.dataset.tab);
    };
  });
  host.onkeydown = (event) => {
    const menu = isRailMenuOpen(host);
    const ring = menu ? railMenuItems(host) : [...host.querySelectorAll("[data-tab]:not([hidden])")];
    const next = keyedCell(ring, event.target.closest("button"), event.key, menu ? MENU_STEPS : ROW_STEPS);
    if (!next) return;
    event.preventDefault();
    next.focus();
    if (!menu) onSelect(next.dataset.tab);
  };
}
