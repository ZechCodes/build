// The Projects category of a device's settings: the projects it holds, and the
// folder new ones are kept in. Each row opens that project's settings
// (openProject.js).
import { knownDeviceContext } from "../../core/deviceContexts.js";
import { onConnectionsChanged } from "../../core/deviceConnections.js";
import { deviceWork, workText } from "../../core/deviceWork.js";
import { refreshFeed, subscribeFeed } from "../../core/taskFeed.js";
import { deviceProjectsPanelHtml, mountDeviceProjects } from "../deviceProjects.js";
import { projectsFolderHtml } from "./projectsFolder.js";

export const projectsHtml = (deviceName) => deviceProjectsPanelHtml() + projectsFolderHtml(deviceName);

/** What is running on a device's projects, off the cached feed. */
function projectsWork(deviceId) {
  let work = deviceWork(null, deviceId);
  let repaint = () => {};
  const stop = subscribeFeed((feed) => {
    work = deviceWork(feed, deviceId);
    repaint();
  });
  return {
    stop,
    projects: () => work.projects.map(({ id, name }) => ({ project_id: id, name })),
    of: (projectId) => {
      const known = work.projects.find((project) => project.id === projectId);
      return known ? workText(known) : "";
    },
    watch: (listener) => { repaint = listener; },
  };
}

/** Stand the list in the markup of `projectsHtml`. Answers with what stops it. */
export function mountProjectList(root, deviceId) {
  const work = projectsWork(deviceId);
  const stops = [work.stop];
  void mountDeviceProjects(root, {
    deviceId,
    work,
    callRpc: (...asked) => knownDeviceContext(deviceId).rpc(...asked),
    // The rail is where a new project is looked for next.
    onProjectCreated: (_project, target) => refreshFeed(target.id),
    onReachable: (retry) => stops.push(onConnectionsChanged(retry)),
  });
  return () => { for (const stop of stops.splice(0)) stop(); };
}
