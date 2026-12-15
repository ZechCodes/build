// The Inbox header (#1666): title, filter, jump and creation in one row, with
// a slot the shell fills with its layout menu (#1667).
//
// The shell's `#inbox-header` is filled whole. A shell without one keeps its
// own header and creation anchor, and the filter and jump stand in a row of
// their own above the list.

import { ICON_INBOX, ICON_SEARCH } from "./icons.js";
import { createInboxFilterMenu } from "./inboxFilterMenu.js";
import { mountInboxAdd } from "./inboxGroupView.js";
import { ICON_LIST_FILTER } from "./inboxIcons.js";
import { inboxMotion } from "./inboxMotion.js";

const TITLE = `<span class="inbox-title">${ICON_INBOX}<span>Inbox</span></span>`;
const FILTER = `<span class="inbox-filter">
  <button type="button" class="inbox-tool" data-inbox-filter-open title="Filter inbox">
    ${ICON_LIST_FILTER}<span class="inbox-filter-count" hidden></span>
  </button></span>`;
const JUMP = `<button type="button" class="inbox-tool" data-inbox-jump title="Jump to…" aria-label="Jump to a project, workspace or task">${ICON_SEARCH}</button>`;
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

const filterLabel = (count) => count ? `Filter inbox, ${count} active` : "Filter inbox";

/**
 * `host` is the shell's header element, or null where the shell has none.
 * `create(choice, button)` opens an editor, `jump(button)` the shell's jump
 * menu; the filter popover reports through `onFilter` and `onReset`.
 */
export function createInboxHeader({ host, page = document, create, jump = null, onFilter, onReset }) {
  const row = host || Object.assign(page.createElement("div"), { className: "inbox-toolbar" });
  const add = addAnchor(page);
  row.replaceChildren(build(page, TITLE + FILTER + (jump ? JUMP : "")));
  if (host) row.append(add, build(page, SLOT));
  const filterButton = row.querySelector("[data-inbox-filter-open]");
  const badge = filterButton.querySelector(".inbox-filter-count");
  const filters = createInboxFilterMenu({ button: filterButton, onChange: onFilter, onReset });
  filterButton.after(filters.element);
  const jumpButton = row.querySelector("[data-inbox-jump]");
  jumpButton?.addEventListener("click", () => jump(jumpButton));
  const addMenu = add.isConnected || host ? mountInboxAdd(add, (choice) => create(choice, add.querySelector("button"))) : null;
  let shownCount = null;

  function paintCount(count) {
    if (count === shownCount) return;
    badge.hidden = !count;
    badge.textContent = count || "";
    filterButton.setAttribute("aria-label", filterLabel(count));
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

  function paint({ list, visible, activeCount, menu }) {
    stand(list, visible);
    if (!visible) closeMenus();
    paintCount(activeCount);
    filters.paint(menu);
  }

  function closeMenus() {
    filters.close({ returnFocus: false });
    if (addMenu?.isOpen()) addMenu.closeMenu();
  }

  return { paint, closeMenus, filterButton, focusFilter: () => filterButton.focus({ preventScroll: true }) };
}
