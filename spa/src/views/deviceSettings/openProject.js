// One of a device's projects, standing open inside the device's settings.
//
// Its pages are the ones the project's own settings show (projectSettingsBody.js).
// Each page visited keeps standing while the reader is on another, on the list
// or in another category, so what is typed there stays; opening another project
// lets go of them.
import { go, returnAfterProjectDeletion } from "../../app.js";
import { knownDeviceContext } from "../../core/deviceContexts.js";
import { deviceProjectsRoute, openDeviceProject } from "../../core/deviceSettingsRoute.js";
import { notifySuccess } from "../../core/notify.js";
import { PROJECT_SETTINGS_SECTIONS, projectSettingsLinkId, projectSettingsRoute } from "../../core/projectSettingsRoute.js";
import { elementById, returnFocus } from "../../core/returnFocus.js";
import { returnToProjectList } from "../../core/settingsHistory.js";
import { deviceProjectsAddress, watchSettingsRecord } from "../../core/settingsRecords.js";
import { mountProjectSettingsBody } from "../projectSettingsBody.js";
import { mountProjectPageBar } from "./projectPageBar.js";

/** Back over the entries this visit wrote, or on to the list when a link
 *  opened the project directly. */
async function openProjectList(deviceId, projectId) {
  if (returnToProjectList()) return;
  if (await go(deviceProjectsRoute(deviceId)) === false) return;
  queueMicrotask(() => returnFocus(() => elementById(projectSettingsLinkId(deviceId, projectId))));
}

/** Says once that a project the device's list held is held no longer. */
function watchForRemoval({ deviceId, projectId }, onRemoved) {
  let listed = false;
  return watchSettingsRecord(deviceProjectsAddress(deviceId), (held) => {
    if (!Array.isArray(held)) return;
    const holds = held.some((project) => project.project_id === projectId);
    if (listed && !holds) onRemoved();
    listed = holds;
  });
}

function standPane(host, page, options) {
  const pane = host.appendChild(document.createElement("div"));
  pane.dataset.projectPage = page;
  pane.innerHTML = "<div></div><div data-settings-overlay></div>";
  const [content, overlay] = pane.children;
  const { projectRoute, ...rest } = options;
  const body = mountProjectSettingsBody({
    ...rest, host: content, overlay, section: page, route: { ...projectRoute, section: page }, isShown: () => pane.isConnected,
  });
  return {
    show() {
      pane.hidden = false;
      body.repaint();
    },
    hide: () => { pane.hidden = true; },
    /** A dialog over the page is about where the reader was. */
    isAsking: () => overlay.childElementCount > 0,
    dispose() {
      body.dispose();
      pane.remove();
    },
  };
}

/** One project and the pages of it that have been visited. */
function standProject(host, { deviceId, projectId, scrollRoot, onRenamed }) {
  const projectRoute = projectSettingsRoute(deviceId, projectId);
  const panes = new Map();
  let page = null;
  let name = "Project";
  let left = false;
  host.innerHTML = "<div></div>";
  const bar = mountProjectPageBar(host.firstElementChild, { deviceId, projectId });

  /** Off the page of a project that is gone, once however many say so. */
  const leave = () => {
    if (left) return undefined;
    left = true;
    if (!page || returnToProjectList()) return undefined;
    return go(deviceProjectsRoute(deviceId), { replaceEntry: true });
  };
  const removal = watchForRemoval({ deviceId, projectId }, () => {
    if (page) notifySuccess(`“${name}” is no longer on this device.`);
    void leave();
  });
  const layout = ({ projectName, supports, content }) => {
    if (page) bar.paint(page, supports);
    if (projectName !== name) {
      name = projectName;
      onRenamed();
    }
    return content;
  };
  const paneFor = (id) => {
    if (!panes.has(id)) {
      panes.set(id, standPane(host, id, {
        projectRoute, scrollRoot, layout,
        context: knownDeviceContext(deviceId),
        onDeleted: () => returnAfterProjectDeletion(projectRoute, leave),
      }));
    }
    return panes.get(id);
  };
  const leavePane = () => {
    bar.close();
    const pane = panes.get(page);
    pane?.hide();
    if (!pane?.isAsking()) return;
    pane.dispose();
    panes.delete(page);
  };

  return {
    projectId,
    isGone: () => left,
    show(next) {
      if (next !== page) leavePane();
      page = next;
      if (page) paneFor(page).show();
    },
    /** What the frame says of it (settingsPageFrame.js), or null while it is not shown. */
    view: () => page && {
      title: name,
      page: PROJECT_SETTINGS_SECTIONS.get(page),
      scope: "This project",
      back: { text: "All projects", route: deviceProjectsRoute(deviceId), act: () => void openProjectList(deviceId, projectId) },
    },
    dispose() {
      removal.dispose();
      bar.dispose();
      for (const pane of panes.values()) pane.dispose();
      host.replaceChildren();
    },
  };
}

/**
 * Stand in `host` whichever project a route of the device's settings names.
 * `show(route)` moves to it, and `view()` answers what the frame says of it,
 * null while none is open. `onRenamed` hears that `view()` has a new name.
 */
export function mountOpenProject(host, { deviceId, scrollRoot, onRenamed }) {
  let project = null;
  const drop = () => {
    project?.dispose();
    project = null;
  };
  /** The project of that id, in place of any other that stood. */
  const open = ({ projectId, page }) => {
    if (project?.projectId !== projectId) drop();
    project ??= standProject(host, { deviceId, projectId, scrollRoot, onRenamed });
    project.show(page);
  };
  return {
    show(route) {
      if (project?.isGone()) drop();
      const next = openDeviceProject(route);
      if (next) open(next);
      else project?.show(null);
    },
    view: () => project?.view() ?? null,
    dispose: drop,
  };
}
