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
import { App, go } from "../app.js";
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
      <span class="app-settings-trail"><span data-settings-trail></span> <span aria-hidden="true">/</span> Settings<span class="app-settings-here"> <span aria-hidden="true">/</span> <span aria-current="page" data-settings-here></span></span></span>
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

const resultHtml = ({ categories, route: routeTo, trail }) =>
  ({ name, category, route = routeTo(category), place = `${trail()} › ${categories.get(category)}` }, index) =>
    `<li><a href="${hrefTo(route)}" data-setting-result="${index}">${esc(name)}<small>${esc(place)}</small></a></li>`;

const foundText = (count, title) =>
  count ? `${count} ${count === 1 ? "setting" : "settings"} found` : `No ${title} match.`;

/** Results stand in for the category list while a search is written. */
function mountSearch(host, surface, openSetting) {
  const field = host.querySelector("[role=search] input");
  const results = host.querySelector(`#${surface.prefix}-results`);
  const categories = host.querySelector("[data-settings-categories]");
  let found = [];
  const paint = () => {
    const searching = Boolean(field.value.trim());
    found = surface.search(field.value);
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
  return (index) => found[index];
}

const isPlainClick = (event) => event.button === 0 && !(event.metaKey || event.ctrlKey || event.shiftKey || event.altKey);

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

const mark = (link, is) => (is ? link.setAttribute("aria-current", "page") : link.removeAttribute("aria-current"));

/**
 * Stand the frame in `root`. `show(category, isIndex)` moves it to a category
 * without rebuilding it, and `rename()` says the surface's own words again.
 */
export function mountSettingsFrame(root, surface) {
  root.className = "surface";
  root.innerHTML = `<div class="app-settings-frame" data-settings-frame>${frameHtml(surface)}</div>`;
  const host = root.firstElementChild;
  const find = (selector) => host.querySelector(selector);
  const content = find("[data-settings-content]");
  let shown = null;

  const openSetting = async ({ category, control, route = surface.route(category) }) => {
    if (await go(route) === false) return;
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
  const settingAt = mountSearch(host, surface, (setting) => void openSetting(setting));
  const scopeMenu = mountScopeMenu(find("[data-settings-switch]"), surface.prefix);
  wireLinks(host, {
    "[data-settings-scopes] a": scopeMenu.choose,
    "[data-settings-return]": surface.leave,
    "[data-settings-index]": () => void openIndex(),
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
    find("[data-settings-index]").textContent = `All ${title}`;
  };
  const show = (category, isIndex) => {
    shown = category;
    const label = surface.categories.get(category);
    find(".app-settings-layout").dataset.settingsMode = isIndex ? "index" : "detail";
    find("[data-settings-here]").textContent = label;
    find(`#${surface.prefix}-heading`).textContent = label;
    find(".app-settings-scope").textContent = `Applies to: ${surface.scopeOf(category)}`;
    for (const link of host.querySelectorAll("[data-settings-section]")) mark(link, link.dataset.settingsSection === category);
    scopeMenu.paint();
  };
  rename();
  void readCachedDevices();
  return { host, content, show, rename, stops: scopeMenu.stops };
}
