// The shared list header: grouping, title, filter, search and creation, with
// a slot the shell fills with its layout menu (#1667). Filter and Search open
// panels over the top of the list (core/inboxPanel.js).
//
// The shell's `#inbox-header` is filled whole. A shell without one keeps its
// own header and creation anchor, and the tools stand in a row of
// their own above the list.

import { ICON_CHEVRON_DOWN, ICON_FOLDERS, ICON_INBOX, ICON_PROJECT, ICON_SEARCH, ICON_WORKSPACE } from "./icons.js";
import { claimSurface, releaseSurface } from "./openSurface.js";
import { mountSplitMenu } from "./splitButton.js";
import { createInboxFilterPanel } from "./inboxFilterPanel.js";
import { newIcon } from "./newIcon.js";
import { mountInboxAdd } from "./inboxGroupView.js";
import { ICON_FILTER } from "./inboxIcons.js";
import { createInboxTitleMotion } from "./inboxTitleMotion.js";
import { inboxMotion } from "./inboxMotion.js";

const GROUPINGS = {
  inbox: { title: "Inbox", icon: ICON_INBOX, other: "projects" },
  projects: { title: "Projects", icon: ICON_FOLDERS, other: "inbox" },
};
const VIEWS = `<div class="inbox-views">
  <div class="splitbtn">
    <button type="button" class="inbox-view-toggle"></button>
    <h2><button type="button" class="inbox-view-button caret" aria-haspopup="menu" aria-expanded="false">
      <span class="inbox-view-rule" aria-hidden="true"></span><span class="inbox-title"><span class="inbox-title-word"></span></span>${ICON_CHEVRON_DOWN}</button></h2>
    <div class="splitmenu" role="menu" aria-label="Inbox view" hidden>
      <div class="mi" role="menuitemradio" aria-checked="true" tabindex="-1"></div>
      <div class="mi" role="menuitemradio" aria-checked="false" tabindex="-1"></div>
    </div>
  </div>
</div>`;
const FILTER = `<button type="button" class="inbox-tool" data-inbox-filter-open title="Filter inbox">
    ${ICON_FILTER}<span class="inbox-filter-count" hidden></span>
  </button>`;
const SEARCH = `<button type="button" class="inbox-tool" data-inbox-search title="Search (Ctrl+K / ⌘K)" aria-keyshortcuts="Control+K Meta+K" aria-label="Search">${ICON_SEARCH}</button>`;
const SLOT = '<span class="inbox-divider" aria-hidden="true"></span><span data-inbox-layout-slot></span>';

function build(page, html) {
  const holder = page.createElement("template");
  holder.innerHTML = html;
  return holder.content;
}

function paintOption(row, face) {
  const { icon, title } = GROUPINGS[face];
  row.dataset.action = face;
  row.innerHTML = `${icon}<span class="inbox-view-label">${title}</span>`;
}

function mountViews(host, onGrouping) {
  const toggle = host.querySelector(".inbox-view-toggle");
  const button = host.querySelector(".inbox-view-button");
  const menu = host.querySelector(".splitmenu");
  const paintTitle = createInboxTitleMotion(host.querySelector(".inbox-title"), GROUPINGS, toggle);
  let current = null;
  let requested = null;

  function choose(face) {
    if (face === (requested ?? current)) return;
    requested = face === current ? null : face;
    onGrouping?.(face);
  }

  const surface = { element: () => menu, close: () => control.closeMenu() };
  const control = mountSplitMenu(host, {
    liftFromScroller: false,
    onChoose: choose,
    onOpenChange: open => (open ? claimSurface : releaseSurface)(surface),
  });
  toggle.addEventListener("click", () => choose(GROUPINGS[requested ?? current].other));
  // Enter and Space produce a keyboard click. Like ArrowDown, focus the
  // first option immediately, even while the shared reveal is queued.
  button.addEventListener("click", event => {
    if (event.detail || !control.isOpen()) return;
    menu.hidden = false;
    menu.firstElementChild.focus({ preventScroll: true });
  });

  // Shift+Tab can move back to either button without leaving the split
  // control. Uncover the button that just received focus.
  host.addEventListener("focusin", event => {
    if (control.isOpen() && !menu.contains(event.target)) control.closeMenu();
  });

  function paint(face) {
    // A cache repaint can precede the write for a local press. Leave the
    // request and any open menu (including its focused row) in place.
    if (current === face) return;
    current = face;
    const switching = requested === face;
    if (switching) requested = null;
    const { title, other } = GROUPINGS[face];
    toggle.setAttribute("aria-label", `Switch to ${GROUPINGS[other].title}`);
    button.setAttribute("aria-label", title);
    paintTitle(face, switching);
    paintOption(menu.firstElementChild, face);
    paintOption(menu.lastElementChild, other);
  }

  return { paint, isOpen: control.isOpen, closeMenu: control.closeMenu };
}

function addAnchor(page) {
  const existing = page.querySelector("#inbox-add");
  if (existing) return existing;
  const anchor = page.createElement("div");
  anchor.id = "inbox-add";
  return anchor;
}

function projectCreationAction(page, add) {
  const menu = add.querySelector('[role="menu"]');
  // The legacy Projects action still offers project creation on versions
  // whose shared menu has yet to supply its own project action.
  const projectEntry = menu.querySelector('[data-inbox-create="project"]');
  const row = build(page, `<div class="mi" data-action="workspace" data-inbox-create="workspace"
    role="menuitem" tabindex="-1"><span data-create-icon></span><span class="mt"></span></div>`).firstElementChild;
  const icon = row.querySelector("[data-create-icon]");
  const label = row.querySelector(".mt");

  return (face, workspace) => {
    if (face !== "projects" || (!workspace && projectEntry)) {
      if (page.activeElement === row) add.querySelector("button").focus({ preventScroll: true });
      row.remove();
      return;
    }
    const text = workspace ? "New workspace" : "New project";
    if (label.textContent !== text) {
      label.textContent = text;
      icon.innerHTML = newIcon(workspace ? ICON_WORKSPACE : ICON_PROJECT);
    }
    if (row.parentNode !== menu) menu.append(row);
  };
}

function mountCreation(add, host, create) {
  if (!host && !add.isConnected) return null;
  return mountInboxAdd(add, (choice) => create(choice, add.querySelector("button")));
}

/**
 * `host` is the shell's header element, or null where the shell has none.
 * `create(choice, button)` opens an editor. `mountSearch(button)` answers with
 * the shell's search panel for that button, or is null where it has none. The
 * filter panel reports through `onFilter` and `onReset`. The toggle calls `onGrouping`.
 */
export function createInboxHeader({ host, page = document, create, mountSearch = null, onFilter, onReset, onGrouping }) {
  const row = host || Object.assign(page.createElement("div"), { className: "inbox-toolbar" });
  const add = addAnchor(page);
  row.replaceChildren(build(page, VIEWS + FILTER + (mountSearch ? SEARCH : "")));
  if (host) row.append(add, build(page, SLOT));
  const views = mountViews(row.querySelector(".inbox-views"), onGrouping);
  const filterButton = row.querySelector("[data-inbox-filter-open]");
  const badge = filterButton.querySelector(".inbox-filter-count");
  const filters = createInboxFilterPanel({ button: filterButton, onChange: onFilter, onReset });
  const searchButton = row.querySelector("[data-inbox-search]");
  const search = mountSearch?.(searchButton);
  // Each panel follows its own button, so Tab goes from one into the other.
  filterButton.after(filters.element);
  if (search) searchButton.after(search.element);
  const addMenu = mountCreation(add, host, create);
  const paintCreation = host ? projectCreationAction(page, add) : null;
  let shownCount = null;

  function paintCount(count) {
    filterButton.setAttribute("aria-label", count ? `Filter inbox, ${count} active` : "Filter inbox");
    if (count === shownCount) return;
    badge.hidden = !count;
    badge.textContent = count || "";
    filterButton.classList.toggle("filtered", count > 0);
    if (shownCount !== null && count) inboxMotion.pulse(badge);
    shownCount = count;
  }

  /** The standalone row stands directly above the list it filters. */
  function stand(list, visible) {
    if (host) return;
    row.hidden = !visible;
    add.hidden = !visible;
    if (list && row.nextElementSibling !== list) list.before(row);
  }

  function paint({ list, visible, activeCount, menu, face = "inbox", workspace = false }) {
    stand(list, visible);
    if (!visible) closeMenus();
    paintCount(activeCount);
    views.paint(face);
    filters.paint(menu);
    paintCreation?.(face, workspace);
  }

  function closeMenus() {
    if (views.isOpen()) views.closeMenu();
    filters.close({ returnFocus: false });
    search?.close({ returnFocus: false });
    if (addMenu?.isOpen()) addMenu.closeMenu();
  }

  return { paint, closeMenus, filterButton, focusFilter: () => filterButton.focus({ preventScroll: true }) };
}
