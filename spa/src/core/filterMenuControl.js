// One filter menu, mounted: the press, the popover it opens, and the keyboard.
//
// Mounted ONCE and never re-created, which is the rule #43 put on this bar and
// the reason this control can exist at all: a popover the reader has open, a
// query they are half way through typing and the row they have walked to with
// the arrow keys are all state that lives in the DOM, and a bar that redrew
// itself would take every one of them. `update` says what is on offer and what
// is chosen; it never touches the press, the search box or the open state.
//
// The rows inside the popover ARE repainted — by key (core/patchList.js), so
// the row under the pointer survives a keystroke in the search box.
//
// The pattern is a combobox, not a menu: focus stays in the search box the
// whole time and the walked row is named by `aria-activedescendant`. That is
// what lets the arrow keys and the typing be the same gesture, and it is also
// what keeps a repaint from ever fighting for the focus.
//
// core/filterMenu.js holds every decision this makes; what is left here is the
// DOM and the listeners.

import { projectWithDeviceHtml } from "./deviceChip.js";
import { esc } from "./text.js";
import { patchList } from "./patchList.js";
import { watchUiState } from "./localUiState.js";
import { scrollWithin } from "./scrollWithin.js";
import {
  firstActive,
  menuPressParts,
  menuRows,
  moveActive,
  searchLabel,
  toggleChoice,
} from "./filterMenu.js";
import { watchFilterMenuViewport } from "./filterMenuViewport.js";
import { fieldTraits } from "./fieldTraits.js";
import "../styles/filterMenu.css";

let mounted = 0;

const ICON_CHEVRON = `<svg class="fmenu-caret" viewBox="0 0 12 12" aria-hidden="true"><path d="M2.5 4.5 6 8l3.5-3.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

const frameHtml = (id, name, multi) => `<div class="filter-menu" data-filter-menu="${esc(name)}">
    <button class="fmenu-press" type="button" id="${id}-press"
      aria-haspopup="listbox" aria-expanded="false" aria-controls="${id}-pop" aria-describedby="${id}-chosen">
      <span class="fmenu-press-label" id="${id}-chosen"></span>${ICON_CHEVRON}
    </button>
    <div class="fmenu-pop" id="${id}-pop" hidden role="group" aria-labelledby="${id}-press">
      <input class="fmenu-search mini" id="${id}-search" type="text" ${fieldTraits("search")}
        role="combobox" aria-expanded="true" aria-controls="${id}-rows" aria-autocomplete="list">
      <ul class="fmenu-rows" id="${id}-rows" role="listbox"${multi ? ' aria-multiselectable="true"' : ""}></ul>
      <p class="fmenu-none" hidden>Nothing matches that.</p>
      <div class="fmenu-foot">
        <button class="btn mini fmenu-clear" type="button">Clear</button>
      </div>
    </div>
  </div>`;

const PRESS_PARTS = ["fmenu-press-name", "fmenu-press-more"];
const pressPart = (text, index) => Object.assign(document.createElement("span"), { className: PRESS_PARTS[index], textContent: text });

/** A project row draws its device as the chip; every other row is its words. */
const labelHtml = (row) => row.deviceName ? projectWithDeviceHtml(esc(row.name), row.deviceName) : esc(row.label);

const rowHtml = (row, id, index) =>
  row.kind === "group"
    ? `<li class="fmenu-group" role="presentation">${esc(row.label)}</li>`
    : `<li class="fmenu-row" id="${id}-r${index}" role="option" aria-selected="${row.checked}" data-value="${esc(row.value)}">
        <span class="fmenu-tick" aria-hidden="true"></span><span class="fmenu-label">${labelHtml(row)}</span>
      </li>`;

/**
 * Mount one filter menu into `host`.
 *
 * `name` is what it is called — on the press while nothing is chosen it is the
 * empty row's words instead, and in the search box's accessible name it is
 * this. `multi` decides whether a press adds to the selection or replaces it,
 * and `summary` how a selection of several is said (core/filterMenu.js).
 * `pressClass` dresses the press for the controls it stands among.
 * `frame` moves with the press when space is short. `boundary` clips it.
 * `onChange` is handed the whole new selection, as a list, every time.
 */
export function mountFilterMenu(host, { name, label, multi = false, summary = "first", pressClass = "", invent = null, onChange, cacheAddress = null, frame, boundary }) {
  mounted += 1;
  const id = `fmenu-${mounted}`;
  host.insertAdjacentHTML("beforeend", frameHtml(id, name, multi));

  const root = host.lastElementChild;
  const press = root.querySelector(".fmenu-press");
  const pressLabel = root.querySelector(".fmenu-press-label");
  const pop = root.querySelector(".fmenu-pop");
  const search = root.querySelector(".fmenu-search");
  const list = root.querySelector(".fmenu-rows");
  const nothing = root.querySelector(".fmenu-none");
  const clear = root.querySelector(".fmenu-clear");

  search.setAttribute("aria-label", searchLabel(label));
  search.placeholder = searchLabel(label);
  press.setAttribute("aria-label", label);
  press.className = `fmenu-press ${pressClass}`.trim();

  let options = [];
  let chosen = [];
  let rows = [];
  const rowForElement = new WeakMap();
  let active = -1;
  let open = false;
  let record = null;
  let committedQuery = "";
  let focusSearch = false;
  let restorePress = false;

  // ---- painting ------------------------------------------------------------

  const paintPress = () => {
    const parts = menuPressParts({ name: label, options, chosen, summary });
    const text = parts.join("");
    if (text !== pressLabel.textContent) pressLabel.replaceChildren(...parts.map(pressPart));
    press.title = text; // said whole where the press has to cut it
    press.classList.toggle("is-set", chosen.length > 0);
  };

  const paintActive = () => {
    [...list.children].forEach((element, index) => element.classList.toggle("is-active", index === active));
    const on = active >= 0 ? list.children[active] : null;
    if (on) search.setAttribute("aria-activedescendant", on.id);
    else search.removeAttribute("aria-activedescendant");
    if (on) scrollWithin(list, on, { block: "nearest", behavior: "auto" });
  };

  const paintRows = () => {
    rows = menuRows(options, record ? committedQuery : search.value, chosen, { multi, invent });
    rows.forEach((row, index) => { row.at = index; });
    const elements = patchList(list, rows, {
      keyOf: (row) => row.key,
      render: (row) => rowHtml(row, id, row.at),
      wire: (element) => {
        if (element.getAttribute("role") !== "option") return;
        element.onmousedown = (event) => event.preventDefault(); // keep the caret in the search box
        element.onclick = () => chooseRow(rowForElement.get(element));
      },
    });
    // HTML parsing replaces NUL with U+FFFD. Keep choice identity in memory,
    // and refresh kept elements after every patch, including a reorder.
    elements.forEach((element, index) => rowForElement.set(element, rows[index]));
    nothing.hidden = rows.length > 0;
    if (rows[active]?.kind !== "option") active = firstActive(rows);
    paintActive();
  };

  // ---- the three things a reader does --------------------------------------

  function chooseRow(row) {
    if (row?.kind === "option") choose(row.value);
  }

  function choose(value) {
    chosen = toggleChoice(chosen, value, { multi });
    // An invented name is on offer from now on, so the row that made it becomes
    // an ordinary row and the query that summoned it has done its job.
    if (invent && !options.some((option) => option.value === value)) {
      if (record) void record.write({ open: true, query: "" });
      else search.value = "";
    }
    paintPress();
    clear.disabled = !chosen.length;
    paintRows();
    onChange?.(chosen);
    // A single menu has answered the question the moment it is pressed; a
    // multi one has not, and shutting it after one tick would make ticking
    // three labels three separate openings.
    if (!multi) shut({ focusPress: true });
  }

  let stopFitting;
  function setOpen(next) {
    if (open === next) return;
    open = next;
    pop.hidden = !open;
    press.setAttribute("aria-expanded", String(open));
    if (open) {
      root.ownerDocument.addEventListener("pointerdown", onPointerDown, true);
      frame?.addEventListener("click", closeOutside, true);
      stopFitting = watchFilterMenuViewport(press, pop, frame || root, boundary);
    } else {
      root.ownerDocument.removeEventListener("pointerdown", onPointerDown, true);
      frame?.removeEventListener("click", closeOutside, true);
      stopFitting?.();
    }
  }

  function show() {
    if (open) return;
    if (record) {
      focusSearch = true;
      void record.write({ open: true, query: "" });
      return;
    }
    setOpen(true);
    search.value = "";
    active = -1;
    paintRows();
    search.focus();
  }

  function shut({ focusPress = false } = {}) {
    if (!open) return;
    if (record) {
      restorePress = focusPress;
      void record.write({ open: false, query: search.value });
      return;
    }
    setOpen(false);
    if (focusPress) press.focus();
  }

  const closeOutside = (event) => {
    if (!root.contains(event.target)) shut();
  };

  const onPointerDown = (event) => {
    // Closing can lower the entire panel. Let a tap on another control in
    // that panel land before moving it out from under the finger.
    if (event.pointerType === "touch" && frame?.contains(event.target)) return;
    closeOutside(event);
  };

  // ---- the keyboard --------------------------------------------------------

  /** What each key does inside an open popover. A table rather than a ladder:
   *  the set is closed, and every entry is one line. */
  const KEYS = {
    ArrowDown: () => step(1),
    ArrowUp: () => step(-1),
    Enter: () => chooseRow(rows[active]),
    Escape: () => shut({ focusPress: true }),
    Tab: () => shut(),
  };

  function step(by) {
    active = moveActive(rows, active, by);
    paintActive();
  }

  search.onkeydown = (event) => {
    const act = KEYS[event.key];
    if (!act) return;
    // Tab is the reader leaving, and taking it would trap them in the popover.
    if (event.key !== "Tab") event.preventDefault();
    act();
  };
  search.oninput = () => {
    if (record) {
      record.schedule({ open: true, query: search.value });
      return;
    }
    active = -1;
    paintRows();
  };

  // A tap also sends a mousedown. Keep the keyboard up until click has
  // reached its target, even when switching between two lists in one panel.
  const keepSearchFocus = (event) => {
    if ((frame || root).querySelector(".fmenu-search:focus")) event.preventDefault();
  };
  press.onmousedown = keepSearchFocus;
  clear.onmousedown = keepSearchFocus;
  press.onclick = () => (open ? shut({ focusPress: true }) : show());
  press.onkeydown = (event) => {
    if (event.key !== "ArrowDown") return;
    event.preventDefault();
    show();
  };
  clear.onclick = () => {
    chosen = [];
    paintPress();
    clear.disabled = true;
    paintRows();
    onChange?.(chosen);
    shut({ focusPress: true });
  };

  if (cacheAddress) record = watchUiState(cacheAddress, (saved) => {
    setOpen(Boolean(saved?.open));
    committedQuery = typeof saved?.query === "string" ? saved.query : "";
    search.value = committedQuery;
    active = -1;
    if (open) {
      paintRows();
      if (focusSearch) search.focus();
    } else if (restorePress) press.focus();
    focusSearch = false;
    restorePress = false;
  }, { debounceMs: 180 });

  return {
    element: root,
    /** What is on offer and what is chosen. Never the open state, the query or
     *  the walked row: those are the reader's. */
    update(nextOptions, nextChosen) {
      options = nextOptions || [];
      chosen = [...(nextChosen || [])];
      paintPress();
      clear.disabled = !chosen.length;
      if (open) paintRows();
    },
    isOpen: () => open,
    close: () => shut(),
    dispose: () => {
      record?.dispose();
      setOpen(false);
    },
  };
}
