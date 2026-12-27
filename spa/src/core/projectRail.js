// A project's navigation, in the header: Tasks, Changes and Files, the pages
// its agents made (#410), then Settings. Changes and Files share the named workspace's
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

import { onAlertsChanged } from "./alertStore.js";
import { alertsAt } from "./attentionBubble.js";
import { PROJECT_TABS, paintDirectoryRail, paintFaceCount, releaseDirectoryRail } from "./directoryRail.js";
import { pageTabs } from "./projectPages/faces.js";
import { followLibrary, watchLibrary } from "./projectPages/records.js";
import { followProjectTasksUnread } from "./projectTasksUnread.js";
import { followProjectTaskCounts } from "./taskCountReaderRuntime.js";
import { PROJECT_SETTINGS, projectSettingsRoute } from "./projectSettingsRoute.js";
import { projectSettingsLabel } from "./text.js";

/**
 * mountProjectRail(host, { route, context, onSelect, navigate }) — the rail for
 * one project route, `context` the route's machine (core/surfaceContext.js).
 * Returns { paint(active), dispose() }: a paint draws the faces with `active`
 * marked and says the Tasks count on the cell it drew. The rail keeps the
 * project's library read while it stands, and draws itself again when a page
 * is added, renamed or removed.
 */
export function mountProjectRail(host, { route, context, onSelect, navigate }) {
  const settings = {
    onOpen: trigger => navigate(projectSettingsRoute(route.deviceId, route.projectId), { trigger }),
    label: projectSettingsLabel,
  };
  const place = { deviceId: route.deviceId, projectId: route.projectId };
  let pages = [];
  let shown = null;
  const tasks = followProjectTasksUnread(() => sayCount());

  function sayCount() {
    const cell = host.querySelector("[data-tab=tasks]");
    if (cell) paintFaceCount(cell, tasks.count(), alertsAt(route.deviceId, "project", route.projectId),
      `project:${route.deviceId}:${route.projectId}`);
  }

  const stopAlerts = onAlertsChanged(sayCount);
  tasks.follow(route.deviceId, route.projectId);
  const counts = followProjectTaskCounts({ deviceId: route.deviceId, projectId: route.projectId, context });

  function draw() {
    paintDirectoryRail(host, {
      tabs: [...PROJECT_TABS, ...pages], active: shown, onSelect,
      settings: { ...settings, current: shown === PROJECT_SETTINGS },
      sidebar: shown === "files" || shown === "changes",
    });
    sayCount();
  }

  const stopLibrary = followLibrary(place);
  const stopPages = watchLibrary(place, (library) => {
    const next = pageTabs(library);
    if (JSON.stringify(next) === JSON.stringify(pages)) return;
    pages = next;
    if (shown !== null) draw();
  });

  return {
    paint(active) {
      shown = active;
      draw();
    },
    // The rail is the shell's, lent to whichever surface is standing on
    // it: leaving hands it back empty, or to the next surface where the keyboard
    // is on it.
    dispose() {
      stopAlerts();
      stopPages();
      stopLibrary();
      counts.dispose();
      tasks.dispose();
      releaseDirectoryRail(host);
    },
  };
}
