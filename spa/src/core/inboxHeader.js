// The shared list header: grouping, title, filter, search and creation, with
// a slot the shell fills with its layout menu (#1667). Filter and Search open
// panels over the top of the list (core/inboxPanel.js).
//
// The shell's `#inbox-header` is filled whole. A shell without one keeps its
// own header and creation anchor, and the tools stand in a row of
// their own above the list.

import { ICON_FOLDERS, ICON_INBOX, ICON_PROJECT, ICON_SEARCH, ICON_WORKSPACE } from "./icons.js";
import { RAIL_VIEWS } from "./railMode.js";
import { createInboxFilterPanel } from "./inboxFilterPanel.js";
import { newIcon } from "./newIcon.js";
import { mountInboxAdd } from "./inboxGroupView.js";
import { ICON_FILTER } from "./inboxIcons.js";
import { createInboxTitleMotion } from "./inboxTitleMotion.js";
import { inboxMotion } from "./inboxMotion.js";

const TITLE = '<h2 class="inbox-title"><span></span></h2>';
const GROUPINGS = {
  inbox: { title: "Inbox", label: "Group by status", icon: ICON_INBOX },
  projects: { title: "Projects", label: "Group by project", icon: ICON_FOLDERS },
};
const VIEWS = `<div class="inbox-views" role="radiogroup" aria-label="Group inbox by">
  ${RAIL_VIEWS.map((view) => {
    const { label, icon } = GROUPINGS[view];
    return `<label><input type="radio" name="inbox-view" value="${view}"
      title="${label}" aria-label="${label}">${icon}</label>`;
  }).join("")}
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
  row.replaceChildren(build(page, VIEWS + TITLE + FILTER + (mountSearch ? SEARCH : "")));
  if (host) row.append(add, build(page, SLOT));
  const paintTitle = createInboxTitleMotion(row.querySelector(".inbox-title"));
  let requested = null;
  const views = row.querySelectorAll(".inbox-views input");
  for (const view of views) view.addEventListener("change", () => {
    requested = view.value;
    onGrouping?.(view.value);
  });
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
    // A cache repaint can precede the write for a local press.
    const switching = requested === face;
    if (switching) requested = null;
    paintTitle(GROUPINGS[face].title, switching ? (face === "projects" ? 1 : -1) : 0);
    for (const view of views) view.checked = view.value === face;
    filters.paint(menu);
    paintCreation?.(face, workspace);
  }

  function closeMenus() {
    filters.close({ returnFocus: false });
    search?.close({ returnFocus: false });
    if (addMenu?.isOpen()) addMenu.closeMenu();
  }

  return { paint, closeMenus, filterButton, focusFilter: () => filterButton.focus({ preventScroll: true }) };
}
