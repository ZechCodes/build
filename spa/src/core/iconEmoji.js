import { fieldTraits } from "./fieldTraits.js";
import { ICON_SEARCH } from "./icons.js";
import { defineChunk } from "./loadChunk.js";

const loadCatalog = defineChunk("emojiCatalog", () => import("./emojiCatalog.json"), { onDemand: true });

const PAGE_SIZE = 84;
const displayName = keywords => keywords.split(" | ", 1)[0];
const tile = ([emoji, keywords], active, focusable) => {
  const button = document.createElement("button");
  button.type = "button";
  button.dataset.emoji = emoji;
  button.title = displayName(keywords);
  button.setAttribute("aria-label", button.title);
  button.setAttribute("aria-pressed", String(emoji === active));
  button.tabIndex = focusable ? 0 : -1;
  button.textContent = emoji;
  return button;
};

function matches(catalog, input) {
  const query = input.trim().toLowerCase();
  if (!query) return catalog;
  const terms = query.split(/\s+/u);
  return catalog.filter(([emoji, keywords]) => emoji === query ||
    terms.every(term => keywords.toLowerCase().includes(term)));
}

function leaveSearch(event, grid) {
  if (event.isComposing || !["Enter", "ArrowDown"].includes(event.key)) return;
  event.preventDefault();
  event.stopPropagation();
  if (event.key === "Enter") grid.firstElementChild?.click();
  else grid.firstElementChild?.focus();
}

function navigate(event, grid, search, append) {
  const columns = getComputedStyle(grid).gridTemplateColumns.split(" ").length;
  const delta = { ArrowDown: columns, ArrowUp: -columns, ArrowLeft: -1, ArrowRight: 1 }[event.key];
  if (!delta) return;
  event.preventDefault();
  const index = [...grid.children].indexOf(event.target) + delta;
  if (index < 0) return search.focus();
  if (index >= grid.childElementCount) append();
  grid.children[index]?.focus();
}

/** The catalog is loaded only on opening. Grow the grid a page at a time,
 * keeping one tab stop and stepping by its actual column count. */
export function mountIconEmoji(host, { current, changed, failed }) {
  host.innerHTML = `<div class="icon-emoji-search">
    <span aria-hidden="true">${ICON_SEARCH}</span>
    <input type="search" ${fieldTraits("search")} aria-label="Search emoji" placeholder="Search emoji">
  </div>
  <div class="dim" role="status">Loading emoji…</div>
  <div class="icon-emoji-grid" role="group" aria-label="Emoji results"></div>
  <div class="icon-emoji-selection" role="status"></div>`;
  const search = host.querySelector("input");
  const grid = host.querySelector(".icon-emoji-grid");
  const status = host.querySelector("[role=status]");
  const selection = host.querySelector(".icon-emoji-selection");
  let active = current;
  let catalog;
  let results = [];
  let disposed = false;
  const append = () => {
    const start = grid.childElementCount;
    const chunk = results.slice(start, start + PAGE_SIZE);
    if (!chunk.length) return;
    grid.append(...chunk.map((row, i) => tile(row, active, start + i === 0)));
  };
  const refresh = () => {
    if (!catalog) return;
    results = matches(catalog, search.value);
    status.textContent = results.length ? `${results.length} emoji` : "No matching emoji.";
    grid.replaceChildren();
    grid.scrollTop = 0;
    append();
  };
  grid.onscroll = () => {
    if (grid.scrollTop + grid.clientHeight > grid.scrollHeight - 100) append();
  };
  grid.onfocusin = event => {
    grid.querySelector('[tabindex="0"]').tabIndex = -1;
    event.target.tabIndex = 0;
  };
  grid.onclick = event => {
    const target = event.target.closest("[data-emoji]");
    if (!target) return;
    grid.querySelector('[aria-pressed="true"]')?.setAttribute("aria-pressed", "false");
    target.setAttribute("aria-pressed", "true");
    active = target.dataset.emoji;
    selection.textContent = `Selected · ${target.title}`;
    changed(active);
  };
  grid.onkeydown = event => navigate(event, grid, search, append);
  search.onkeydown = event => leaveSearch(event, grid);
  search.oninput = refresh;
  search.focus();
  loadCatalog().then(module => {
    if (disposed) return;
    catalog = module.default;
    refresh();
  }).catch(() => {
    if (!disposed) failed(new Error("Could not load emoji. Try again."));
  });
  return { dispose: () => { disposed = true; } };
}
