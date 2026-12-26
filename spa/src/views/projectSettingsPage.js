// A project's settings as a page of the project: the section index, one section
// beside it and the project's own rail. The sections themselves are
// projectSettingsBody.js, which a device's settings stand up too.
import { App, go, returnAfterProjectDeletion } from "../app.js";
import { $ } from "../dom.js";
import { esc } from "../core/text.js";
import { placeOfTab } from "../core/projectPages/route.js";
import { mountProjectRail } from "../core/projectRail.js";
import { projectWithDeviceHtml } from "../core/deviceChip.js";
import { projectDeviceName } from "../core/projectDevice.js";
import { projectReturnRoute } from "../core/projectRailState.js";
import { PROJECT_SETTINGS_SECTIONS, offeredProjectSections, projectSettingsSection } from "../core/projectSettingsRoute.js";
import {
  focusSettingsSection, leaveProjectSettings, projectSettingsOrigin, returnToSettingsIndex, sameProjectSettings,
} from "../core/projectSettingsHistory.js";
import { hashFromRoute } from "../core/router.js";
import { mountProjectSettingsBody } from "./projectSettingsBody.js";

const settingsLink = (route, section) => hashFromRoute({ ...route, section });
const defaultReturn = (route) => hashFromRoute({
  name: "project", projectId: route.projectId, deviceId: route.deviceId, tab: "tasks",
});

const sectionLinks = (route, selected, supports) =>
  offeredProjectSections(selected, supports).map(([id, label]) => `
    <a href="${esc(settingsLink(route, id))}" data-settings-section="${id}" data-patch-key="${id}"${selected === id ? ' aria-current="page"' : ""}>${label}</a>`).join("");

function frameHtml(route, selected, { projectName, deviceName, returnHash, content, supports }) {
  const title = PROJECT_SETTINGS_SECTIONS.get(selected);
  return `<nav class="project-settings-breadcrumb" aria-label="Project breadcrumb">
      ${projectWithDeviceHtml(`<a href="${esc(returnHash)}" data-settings-return>${esc(projectName)}</a>`, deviceName)}
      <span aria-hidden="true">/</span><span aria-current="page">Settings</span>
    </nav>
    <div class="project-settings-layout" data-settings-mode="${route.section ? "detail" : "index"}">
      <div class="project-settings-index">
        <h1 tabindex="-1">Project settings</h1>
        <nav aria-label="Settings sections">${sectionLinks(route, selected, supports)}</nav>
      </div>
      <section class="project-settings-detail" data-settings-detail data-patch-key="${selected}" aria-labelledby="project-settings-heading">
        <a class="project-settings-index-link" href="${esc(settingsLink(route))}" data-settings-index>Settings sections</a>
        <h1 id="project-settings-heading" tabindex="-1">${title}</h1>
        <div data-settings-content>${content}</div>
      </section>
    </div>`;
}

const isPlainClick = event => event.button === 0 && !(event.metaKey || event.ctrlKey || event.shiftKey || event.altKey);

function followSettingsLink(event, route) {
  const control = event.target.closest("a");
  if (!control || !isPlainClick(event)) return;
  const section = control.dataset.settingsSection;
  if (section) {
    event.preventDefault();
    const { agentView } = App.route;
    void go({ ...App.route, section, agentView: agentView === "secrets" ? undefined : agentView });
    return;
  }
  if (control.matches("[data-settings-return]") && leaveProjectSettings()) event.preventDefault();
  if (!control.matches("[data-settings-index]")) return;
  event.preventDefault();
  if (returnToSettingsIndex()) return;
  void Promise.resolve(go({ ...route, section: undefined })).then(opened => {
    if (opened) focusSettingsSection(route.section);
  });
}

export function renderProjectSettings(root, route, context, { onEdit } = {}) {
  root.className = "surface";
  root.innerHTML = '<div class="project-settings-frame" data-settings-frame></div><div data-settings-overlay></div>';
  const host = root.querySelector("[data-settings-frame]");
  const section = projectSettingsSection(route.section);
  const origin = projectSettingsOrigin();
  let returnHash = origin === null ? defaultReturn(route) : origin || "#/inbox";
  host.addEventListener("click", event => followSettingsLink(event, route));
  const body = mountProjectSettingsBody({
    host, route, section, context, onEdit,
    overlay: root.querySelector("[data-settings-overlay]"),
    layout: ({ devices, ...view }) => frameHtml(route, section, { ...view, returnHash, deviceName: projectDeviceName(route, devices) }),
    isShown: () => sameProjectSettings(App.route, route) && App.route.section === route.section,
    onDeleted: () => returnAfterProjectDeletion(route),
  });
  if (origin === null) void projectReturnRoute({ id: route.projectId, deviceId: route.deviceId }).then(returned => {
    returnHash = hashFromRoute(returned);
    body.repaint();
  });
  const rail = mountProjectRail($("#dir-rail"), {
    route, context, navigate: go, onSelect: tab => go({ ...route, ...placeOfTab(tab), section: undefined }),
  });
  rail.paint(route.tab);
  App.viewDispose = () => {
    body.dispose();
    rail.dispose();
  };
}
