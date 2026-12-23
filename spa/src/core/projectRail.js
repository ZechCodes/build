// A project workspace's rail: Tasks, Changes, Files and Workspaces, with
// Settings at the foot. Changes and Files share the named workspace's
// list-column toggle.
//
// core/directoryRail.js draws the cells; this is what a project hangs on them —
// the Tasks count, the unread of every watched task in the project (#104), kept
// on the cell across repaints. It is read off the cached task list
// (core/projectTasksUnread.js), so the rail paints from the cache and never asks
// whether the machine is answering.
//
// The project page stands it up and so does a task's page, which is a page OF
// the Tasks face: the rail is how the reader gets back to the list.
//
// Workspaces is not a face of either page: the project's settings hold it
// (#403), so its cell navigates there. #402 retires the cell.

import { PROJECT_TABS, paintDirectoryRail, releaseDirectoryRail } from "./directoryRail.js";
import { followProjectTasksUnread } from "./projectTasksUnread.js";
import { followProjectTaskCounts } from "./taskCountReaderRuntime.js";
import { PROJECT_SETTINGS, projectSettingsRoute, projectWorkspacesRoute } from "./projectSettingsRoute.js";
import { projectSettingsLabel } from "./text.js";

/**
 * mountProjectRail(host, { route, context, onSelect, navigate }) — the rail for
 * one project route, `context` the route's machine (core/surfaceContext.js).
 * Returns { paint(active), dispose() }: a paint draws the faces with `active`
 * marked and says the Tasks count on the cell it drew.
 */
export function mountProjectRail(host, { route, context, onSelect, navigate }) {
  const settings = {
    onOpen: trigger => navigate(projectSettingsRoute(route.deviceId, route.projectId), { trigger }),
    label: projectSettingsLabel,
  };
  const press = tab => tab === "workspaces"
    ? navigate(projectWorkspacesRoute(route.deviceId, route.projectId)) : onSelect(tab);
  const tasks = followProjectTasksUnread(() => sayCount());

  function sayCount() {
    const badge = host.querySelector("[data-tab=tasks] .dirtab-count");
    const count = tasks.count();
    if (badge) badge.textContent = count ? String(count) : "";
  }

  tasks.follow(route.deviceId, route.projectId);
  const counts = followProjectTaskCounts({ deviceId: route.deviceId, projectId: route.projectId, context });

  return {
    paint(active) {
      paintDirectoryRail(host, { tabs: PROJECT_TABS, active, onSelect: press, settings: active === PROJECT_SETTINGS ? null : settings, sidebar: active === "files" || active === "changes" });
      sayCount();
    },
    // The rail is the shell's column, lent to whichever surface is standing on
    // it: leaving hands it back empty, or to the next surface where the keyboard
    // is on it.
    dispose() {
      counts.dispose();
      tasks.dispose();
      releaseDirectoryRail(host);
    },
  };
}
