// The search box, its tabs and its results, wherever they are standing
// (core/globalSearch.js moves this one element between the Inbox and a dialog).
//
// Focus stays in the box while the arrow keys walk the results, so typing and
// choosing never compete for the caret. The box is never replaced by a paint.

import { fieldTraits } from "./fieldTraits.js";
import { ALL_TAB, SEARCH_TABS } from "./globalSearchModel.js";
import { cutText, entryHtml, moreLast, optionId, resultEntries } from "./globalSearchRows.js";
import { ICON_SEARCH } from "./icons.js";
import { reconcilePickerOrder } from "./navigationPickerModel.js";
import { patchList } from "./patchList.js";
import { searchShortcutLabel } from "./searchShortcut.js";
import "../styles/globalSearch.css";

const tabHtml = ({ id, label }) => `<button type="button" role="tab" id="global-search-tab-${id}"
  data-search-tab="${id}" aria-controls="global-search-results">${label}</button>`;

const frameHtml = () => `<label class="global-search-field"><span aria-hidden="true">${ICON_SEARCH}</span>
    <input type="text" role="combobox" class="global-search-input" placeholder="Search" aria-label="Search agents, tasks, projects and workspaces"
      aria-expanded="true" aria-autocomplete="list" aria-controls="global-search-results" ${fieldTraits("search", "go")} />
    <kbd aria-hidden="true">${searchShortcutLabel()}</kbd></label>
  <div class="global-search-tabs" role="tablist" aria-label="Search in">${SEARCH_TABS.map(tabHtml).join("")}</div>
  <div class="global-search-results" id="global-search-results" role="listbox" aria-label="Results"></div>
  <p class="global-search-note" hidden></p>
  <p class="sr-only" role="status"></p>`;

const plainPress = (event) => event.button === 0 && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey;
const composingKey = (event) => event.isComposing || event.keyCode === 229;

/**
 * `read({ query, tab, expanded })` answers with `searchResults`
 * (core/globalSearchModel.js); `choose(row)` opens one of its rows.
 */
export function createGlobalSearchView({ page = document, read, choose }) {
  const element = page.createElement("div");
  element.className = "global-search";
  element.innerHTML = frameHtml();
  const input = element.querySelector("input");
  const list = element.querySelector('[role="listbox"]');
  const note = element.querySelector(".global-search-note");
  const status = element.querySelector('[role="status"]');
  const tabs = [...element.querySelectorAll('[role="tab"]')];
  let tab = ALL_TAB;
  let expanded = new Set();
  let entries = [];
  let asked = "";
  let activeKey = null;
  let composing = false;

  const options = () => entries.filter(({ type }) => type === "row" || type === "more");
  const optionElement = (key) => key && page.getElementById(optionId(key));
  const entryOf = (node) => {
    const key = node.closest?.('[role="option"]')?.dataset.key;
    return key && entries.find((entry) => entry.key === key);
  };

  /** Tell the box which option the arrow keys stand on. */
  function nameActive() {
    if (!activeKey) input.removeAttribute("aria-activedescendant");
    else if (input.getAttribute("aria-activedescendant") !== optionId(activeKey)) {
      input.setAttribute("aria-activedescendant", optionId(activeKey));
    }
  }

  function activate(key, { scroll = false } = {}) {
    if (key !== activeKey) {
      optionElement(activeKey)?.setAttribute("aria-selected", "false");
      optionElement(key)?.setAttribute("aria-selected", "true");
    }
    activeKey = key;
    nameActive();
    if (scroll && key) optionElement(key)?.scrollIntoView?.({ block: "nearest" });
  }

  function paintTabs() {
    for (const button of tabs) {
      const chosen = button.dataset.searchTab === tab;
      button.setAttribute("aria-selected", String(chosen));
      button.tabIndex = chosen ? 0 : -1;
    }
  }

  function setText(target, text) {
    if (target.textContent !== text) target.textContent = text;
  }

  function paint() {
    const query = input.value;
    const { sections, note: coverage } = read({ query, tab, expanded });
    const signature = JSON.stringify([query, tab, [...expanded]]);
    const same = signature === asked;
    // Under one query the rows hold still while new facts arrive.
    const next = resultEntries(sections, { query, tab });
    entries = same ? moreLast(reconcilePickerOrder(entries, next)) : next;
    const kept = same && options().some(({ key }) => key === activeKey);
    if (!kept) activeKey = options()[0]?.key ?? null;
    patchList(list, entries, { keyOf: ({ key }) => key, render: (entry) => entryHtml(entry, entry.key === activeKey) });
    nameActive();
    asked = signature;
    if (!same) list.scrollTop = 0;
    setText(note, [cutText(sections, tab), coverage].filter(Boolean).join(" "));
    note.hidden = !note.textContent;
    const total = sections.reduce((sum, section) => sum + section.total, 0);
    setText(status, total ? `${total} result${total === 1 ? "" : "s"}` : entries[0].text);
  }

  function showTab(next, { focus = false } = {}) {
    tab = next;
    paintTabs();
    paint();
    if (focus) tabs.find((button) => button.dataset.searchTab === tab).focus();
  }

  const ENTRY_ACTIONS = {
    row: ({ row }) => choose(row),
    more: ({ section }) => {
      const first = section.rows.length;
      expanded = new Set([...expanded, section.id]);
      paint();
      const shown = entries.filter((entry) => entry.type === "row" && entry.groupKey === section.id);
      activate((shown[first] || shown[0]).key, { scroll: true });
    },
  };
  const act = (entry) => ENTRY_ACTIONS[entry?.type]?.(entry);

  function step(by) {
    const all = options();
    if (!all.length) return;
    const at = all.findIndex(({ key }) => key === activeKey);
    activate(all[(at + by + all.length) % all.length].key, { scroll: true });
  }

  const INPUT_KEYS = {
    ArrowDown: () => step(1),
    ArrowUp: () => step(-1),
    Enter: () => act(options().find(({ key }) => key === activeKey)),
  };
  const turnTab = (by) => {
    const at = SEARCH_TABS.findIndex(({ id }) => id === tab);
    showTab(SEARCH_TABS[(at + by + SEARCH_TABS.length) % SEARCH_TABS.length].id, { focus: true });
  };
  const TAB_KEYS = {
    ArrowRight: () => turnTab(1),
    ArrowLeft: () => turnTab(-1),
    Home: () => showTab(SEARCH_TABS[0].id, { focus: true }),
    End: () => showTab(SEARCH_TABS.at(-1).id, { focus: true }),
    ArrowDown: () => input.focus(),
  };

  element.addEventListener("keydown", (event) => {
    if (composingKey(event) || event.ctrlKey || event.metaKey || event.altKey) return;
    const keys = event.target === input ? INPUT_KEYS : event.target.closest('[role="tab"]') ? TAB_KEYS : {};
    if (!Object.hasOwn(keys, event.key)) return;
    event.preventDefault();
    keys[event.key]();
  });
  // A press on a tab or a result leaves the caret in the box.
  element.addEventListener("mousedown", (event) => {
    if (event.target.closest('[role="tab"], [role="option"]')) event.preventDefault();
  });
  element.addEventListener("click", (event) => {
    const button = event.target.closest('[role="tab"]');
    if (button) return showTab(button.dataset.searchTab);
    const entry = entryOf(event.target);
    // A modified click on a result is the browser's: a new tab or window.
    if (!entry || !plainPress(event)) return;
    event.preventDefault();
    act(entry);
  });
  list.addEventListener("pointermove", (event) => {
    const entry = entryOf(event.target);
    if (entry && entry.key !== activeKey) activate(entry.key);
  });
  input.addEventListener("input", () => {
    expanded = new Set();
    paint();
  });
  input.addEventListener("compositionstart", () => { composing = true; });
  input.addEventListener("compositionend", () => { composing = false; });
  paintTabs();

  return {
    element,
    input,
    composing: () => composing,
    refresh: paint,
    /** An empty box on the All tab. */
    reset() {
      input.value = "";
      expanded = new Set();
      composing = false;
      asked = "";
      showTab(ALL_TAB);
    },
  };
}
