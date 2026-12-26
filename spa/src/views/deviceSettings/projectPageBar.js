// The bar over a project's settings inside its device's: a dropdown of the
// project's pages, and the way to its activity.
import { go } from "../../app.js";
import { deviceProjectRoute } from "../../core/deviceDashboardRoute.js";
import { deviceProjectSettingsRoute, openDeviceProject } from "../../core/deviceSettingsRoute.js";
import { isPlainClick } from "../../core/plainClick.js";
import { PROJECT_SETTINGS_SECTIONS, offeredProjectSections } from "../../core/projectSettingsRoute.js";
import { retainMarkup } from "../../core/retainedMarkup.js";
import { hashFromRoute } from "../../core/router.js";
import { returnToFirstPage } from "../../core/settingsHistory.js";
import { esc } from "../../core/text.js";
import { linkMenuHtml, mountLinkMenu } from "../settingsLinkMenu.js";

const [FIRST_PAGE] = PROJECT_SETTINGS_SECTIONS.keys();
const MENU = { buttonId: "device-project-page", listId: "device-project-pages", label: "Project settings pages" };
const hrefTo = (route) => esc(hashFromRoute(route));

/** Its first page is under every other one, so going there is going back. */
const goToPage = (route, options) => {
  if (openDeviceProject(route).page === FIRST_PAGE && returnToFirstPage()) return undefined;
  return go(route, options);
};

/** `paint(page, supports)` marks the page that stands. */
export function mountProjectPageBar(host, { deviceId, projectId }) {
  host.className = "project-page-bar";
  host.innerHTML = `<div class="app-settings-switch">${linkMenuHtml(MENU)}</div>
    <a class="btn" id="device-project-activity" href="${hrefTo(deviceProjectRoute(deviceId, projectId))}">Activity</a>`;
  const menu = mountLinkMenu(host.firstElementChild, { follow: goToPage });
  const retainChosen = retainMarkup(menu.button);
  const retainPages = retainMarkup(menu.list);
  menu.list.addEventListener("click", (event) => {
    const link = event.target.closest("a");
    if (!link || !isPlainClick(event)) return;
    event.preventDefault();
    menu.choose(link);
  });
  return {
    paint(page, supports) {
      retainChosen(`<span class="sr-only">Project settings page: </span><span>${esc(PROJECT_SETTINGS_SECTIONS.get(page))}</span>`);
      retainPages(offeredProjectSections(page, supports).map(([id, label]) =>
        `<a href="${hrefTo(deviceProjectSettingsRoute(deviceId, projectId, id))}" id="device-project-page-${id}" data-patch-key="${id}"${id === page ? ' aria-current="page"' : ""}>${esc(label)}</a>`).join(""));
    },
    close: menu.close,
    dispose: menu.stop,
  };
}
