// The frame App settings and a device's settings share: a category index with a
// search, a dropdown of whose settings they are, and one category beside it.
// On a phone the index and the category are a page each.
//
// A surface says who it is once, as an object:
//   prefix      what its element ids start with
//   trail       the name its breadcrumb and its search results start with
//   categories  a Map of category id to label
//   route(section)     the route to a category, or to the index
//   search(query)      the settings that match, as core/settingsSearch.js finds
//   scopeOf(category)  whose settings a category holds
//   leave()            goes back past the visit
//
// Something can stand open within a category, such as one of a device's
// projects. The frame then says that thing's name in the category's place:
//   title  its name, and `page` the part of it that shows
//   scope  whose settings those are
//   back   { text, route, act } the way back to the category
import { App, go } from "../app.js";
import { isPlainClick } from "../core/plainClick.js";
import { focusSettingsSection } from "../core/projectSettingsHistory.js";
import { returnFocus } from "../core/returnFocus.js";
import { hashFromRoute } from "../core/router.js";
import { returnToCategoryIndex } from "../core/settingsHistory.js";
import { esc } from "../core/text.js";
import { readCachedDevices } from "../devices.js";
import { mountScopeMenu, scopeMenuHtml } from "./settingsScopeMenu.js";
import "../styles/appSettingsPage.css";

const hrefTo = (route) => esc(hashFromRoute(route));

const categoryLinksHtml = ({ prefix, categories, route }) => [...categories].map(([id, label]) =>
  `<a href="${hrefTo(route(id))}" id="${prefix}-${id}" data-settings-section="${id}">${esc(label)}</a>`).join("");

function frameHtml(surface) {
  const { prefix, route } = surface;
  return `<nav class="app-settings-breadcrumb" aria-label="Breadcrumb">
      <a href="#/inbox" data-settings-return>Back</a>
      <span class="app-settings-trail"><span data-settings-trail></span> <span aria-hidden="true">/</span> Settings<span class="app-settings-here"> <span data-settings-here></span></span></span>
    </nav>
    <div class="app-settings-layout">
      <div class="app-settings-index">
        <h1 tabindex="-1" id="${prefix}-title"></h1>
        ${scopeMenuHtml(prefix)}
        <div role="search">
          <input id="${prefix}-search" type="search" autocomplete="off" autocapitalize="none" spellcheck="false" aria-controls="${prefix}-results">
        </div>
        <div id="${prefix}-results" hidden><p class="dim" role="status"></p><ul></ul></div>
        <nav data-settings-categories>${categoryLinksHtml(surface)}</nav>
      </div>
      <section class="app-settings-detail" aria-labelledby="${prefix}-heading">
        <a class="app-settings-index-link" href="${hrefTo(route())}" data-settings-index></a>
        <h1 id="${prefix}-heading" tabindex="-1"></h1>
        <p class="app-settings-scope"></p>
        <div class="settings-content" data-settings-content></div>
      </section>
    </div>`;
}

/** A result's own `route` and `place` stand for its category's, and its own
 *  `trail` for the surface's when it is kept on another. */
const routeOf = ({ route }, { category, route: own }) => own ?? route(category);

const resultHtml = (surface) => (entry, index) =>
  `<li><a href="${hrefTo(routeOf(surface, entry))}" data-setting-result="${index}">${esc(entry.name)}<small>${esc(entry.trail ?? surface.trail())} › ${esc(entry.place ?? surface.categories.get(entry.category))}</small></a></li>`;

const foundText = (count, title) =>
  count ? `${count} ${count === 1 ? "setting" : "settings"} found` : `No ${title} match.`;

/** Results stand in for the category list while a search is written. */
function mountSearch(host, surface, openSetting) {
  const field = host.querySelector("[role=search] input");
  const results = host.querySelector(`#${surface.prefix}-results`);
  const categories = host.querySelector("[data-settings-categories]");
  const hidden = new Set();
  let found = [];
  const paint = () => {
    const searching = Boolean(field.value.trim());
    found = surface.search(field.value).filter(entry => !hidden.has(entry.category));
    results.hidden = !searching;
    categories.hidden = searching;
    results.querySelector("ul").innerHTML = found.map(resultHtml(surface)).join("");
    results.querySelector("[role=status]").textContent = searching ? foundText(found.length, surface.title()) : "";
  };
  field.oninput = paint;
  field.onkeydown = (event) => {
    if (event.key === "Enter" && found.length) openSetting(found[0]);
    if (event.key !== "Escape" || !field.value) return;
    event.stopPropagation();
    field.value = "";
    paint();
  };
  const setCategoryVisible = (id, visible) => {
    if (visible === !hidden.has(id)) return;
    if (visible) hidden.delete(id);
    else hidden.add(id);
    categories.querySelector(`[data-settings-section="${id}"]`).hidden = !visible;
    if (field.value) paint();
  };
  return { settingAt: index => found[index], setCategoryVisible };
}

/** The links that do more than name a page: they step back over the entries a
 *  visit wrote, or go on to one control. The router follows every other one. */
function wireLinks(host, actions) {
  host.addEventListener("click", (event) => {
    const link = event.target.closest("a");
    const action = link && Object.keys(actions).find((selector) => link.matches(selector));
    if (!action || !isPlainClick(event)) return;
    event.preventDefault();
    actions[action](link);
  });
}

const mark = (link, current) => (current ? link.setAttribute("aria-current", current) : link.removeAttribute("aria-current"));

const separatorHtml = ' <span aria-hidden="true">/</span> ';
const hereHtml = (names) => names.map((name, index) =>
  `${separatorHtml}<span${index === names.length - 1 ? ' aria-current="page"' : ""}>${esc(name)}</span>`).join("");

/** What the frame says of a category with nothing open within it. */
const categoryView = (surface, category, openIndex) => ({
  title: surface.categories.get(category),
  scope: surface.scopeOf(category),
  back: { text: `All ${surface.title()}`, route: surface.route(), act: openIndex },
});

/**
 * Stand the frame in `root`. `show(category, isIndex, within)` moves it to a
 * category, or to what stands open `within` it, without rebuilding it, and
 * `rename()` says the surface's own words again.
 */
export function mountSettingsFrame(root, surface) {
  root.className = "surface";
  root.innerHTML = `<div class="app-settings-frame" data-settings-frame>${frameHtml(surface)}</div>`;
  const host = root.firstElementChild;
  const find = (selector) => host.querySelector(selector);
  const content = find("[data-settings-content]");
  let shown = null;
  let within = null;

  const openSetting = async (entry) => {
    const { control } = entry;
    if (await go(routeOf(surface, entry)) === false) return;
    // The category is drawn once the navigation has settled, and some of its
    // controls only after their own record is read.
    queueMicrotask(() => {
      if (control) returnFocus(() => root.querySelector(`[data-settings-content] :is(${control})`));
    });
  };
  const openIndex = async () => {
    if (returnToCategoryIndex()) return;
    const from = shown;
    if (await go(surface.route())) queueMicrotask(() => focusSettingsSection(from));
  };
  const openCategory = (link) => {
    const { settingsSection } = link.dataset;
    if (within && settingsSection === shown) within.back.act();
    else void go(surface.route(settingsSection), { trigger: link });
  };
  const view = () => within ?? categoryView(surface, shown, () => void openIndex());
  const { settingAt, setCategoryVisible } = mountSearch(host, surface, (setting) => void openSetting(setting));
  const scopeMenu = mountScopeMenu(find("[data-settings-switch]"), surface.prefix);
  wireLinks(host, {
    "[data-settings-scopes] a": scopeMenu.choose,
    "[data-settings-return]": surface.leave,
    "[data-settings-index]": () => view().back.act(),
    "[data-settings-section]": openCategory,
    "[data-setting-result]": (link) => void openSetting(settingAt(link.dataset.settingResult)),
  });

  const rename = () => {
    const title = surface.title();
    find("[data-settings-trail]").textContent = surface.trail();
    find(`#${surface.prefix}-title`).textContent = title;
    const field = find("[role=search] input");
    field.placeholder = `Search ${title}`;
    field.setAttribute("aria-label", field.placeholder);
    find("[data-settings-categories]").setAttribute("aria-label", `${title} categories`);
    if (shown) paintBack();
  };
  const paintBack = () => {
    const { text, route } = view().back;
    const link = find("[data-settings-index]");
    link.textContent = text;
    link.setAttribute("href", hashFromRoute(route));
  };
  /** `path` is where the reader is, from the settings down; its last name is the heading. */
  const nameHere = (path, page) => {
    find("[data-settings-here]").innerHTML = hereHtml(path);
    find(`#${surface.prefix}-heading`).innerHTML = `${esc(path.at(-1))}${page ? `<span class="sr-only">: ${esc(page)}</span>` : ""}`;
  };
  const show = (category, isIndex, open = null) => {
    shown = category;
    within = open;
    const { title, page, scope } = view();
    const label = surface.categories.get(category);
    const layout = find(".app-settings-layout");
    layout.dataset.settingsMode = isIndex ? "index" : "detail";
    layout.toggleAttribute("data-settings-within", Boolean(within));
    nameHere(within ? [label, title] : [label], page);
    find(".app-settings-scope").textContent = `Applies to: ${scope}`;
    for (const link of host.querySelectorAll("[data-settings-section]")) {
      mark(link, link.dataset.settingsSection === category && (within ? "true" : "page"));
    }
    paintBack();
    scopeMenu.paint();
  };
  rename();
  void readCachedDevices();
  return { host, content, show, nameHere, rename, setCategoryVisible, stops: scopeMenu.stops };
}
