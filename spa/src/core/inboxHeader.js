// The shared list header: title, view switch, filter, jump and creation, with
// a slot the shell fills with its layout menu (#1667).
//
// The shell's `#inbox-header` is filled whole. A shell without one keeps its
// own header and creation anchor, and the filter and jump stand in a row of
// their own above the list.

import { ICON_FOLDER_PLUS, ICON_SEARCH } from "./icons.js";
import { createInboxFilterMenu } from "./inboxFilterMenu.js";
import { mountInboxAdd } from "./inboxGroupView.js";
import { ICON_FILTER } from "./inboxIcons.js";
import { railViewSwitchHtml } from "./railMode.js";
import { inboxMotion } from "./inboxMotion.js";

const TITLE = '<span class="inbox-title">Inbox</span>';
const SWITCH = `<div class="inbox-views" id="inbox-views" role="group" aria-label="List view">${railViewSwitchHtml("inbox")}</div>`;
const FILTER = `<span class="inbox-filter">
  <button type="button" class="inbox-tool" data-inbox-filter-open title="Filter inbox">
    ${ICON_FILTER}<span class="inbox-filter-count" hidden></span>
  </button></span>`;
const JUMP = `<button type="button" class="inbox-tool" data-inbox-jump title="Jump to… (Ctrl+K / ⌘K)" aria-keyshortcuts="Control+K Meta+K" aria-label="Jump to a project, workspace or task">${ICON_SEARCH}</button>`;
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
    role="menuitem" tabindex="-1">${ICON_FOLDER_PLUS}<span class="mt"></span></div>`).firstElementChild;
  row.querySelector("svg").setAttribute("aria-hidden", "true");
  const label = row.querySelector(".mt");

  return (face, workspace) => {
    if (face !== "projects" || (!workspace && projectEntry)) {
      if (page.activeElement === row) add.querySelector("button").focus({ preventScroll: true });
      row.remove();
      return;
    }
    const text = workspace ? "New workspace" : "New project";
    if (label.textContent !== text) label.textContent = text;
    if (!row.parentNode) menu.append(row);
  };
}

function mountCreation(add, host, create) {
  if (!host && !add.isConnected) return null;
  return mountInboxAdd(add, (choice) => create(choice, add.querySelector("button")));
}

/**
 * `host` is the shell's header element, or null where the shell has none.
 * `create(choice, button)` opens an editor, `jump(button)` the shell's jump
 * menu; the filter popover reports through `onFilter` and `onReset`.
 */
export function createInboxHeader({ host, page = document, create, jump = null, onFilter, onReset }) {
  const row = host || Object.assign(page.createElement("div"), { className: "inbox-toolbar" });
  const add = addAnchor(page);
  row.replaceChildren(build(page, TITLE + (host ? SWITCH : "") + FILTER + (jump ? JUMP : "")));
  if (host) row.append(add, build(page, SLOT));
  const filterButton = row.querySelector("[data-inbox-filter-open]");
  const badge = filterButton.querySelector(".inbox-filter-count");
  const filters = createInboxFilterMenu({ button: filterButton, onChange: onFilter, onReset });
  filterButton.after(filters.element);
  const jumpButton = row.querySelector("[data-inbox-jump]");
  jumpButton?.addEventListener("click", () => jump(jumpButton));
  const addMenu = mountCreation(add, host, create);
  const paintCreation = host ? projectCreationAction(page, add) : null;
  const title = row.querySelector(".inbox-title");
  const buttons = row.querySelectorAll("[data-inbox-view]");
  let shownCount = null;
  let shownFace = "inbox";

  function paintFace(face) {
    if (face === shownFace) return;
    closeMenus();
    shownFace = face;
    title.textContent = face === "projects" ? "Projects" : "Inbox";
    for (const button of buttons) {
      const active = button.dataset.inboxView === face;
      button.classList.toggle("on", active);
      button.setAttribute("aria-pressed", String(active));
    }
  }

  function paintCount(count, label) {
    filterButton.title = label;
    filterButton.setAttribute("aria-label", count ? `${label}, ${count} active` : label);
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
    paintFace(face);
    const label = face === "projects" ? "Filter projects" : "Filter inbox";
    paintCount(activeCount, label);
    filters.paint({ ...menu, face, label });
    paintCreation?.(face, workspace);
  }

  function closeMenus() {
    filters.close({ returnFocus: false });
    if (addMenu?.isOpen()) addMenu.closeMenu();
  }

  return { paint, closeMenus, filterButton, focusFilter: () => filterButton.focus({ preventScroll: true }) };
}
