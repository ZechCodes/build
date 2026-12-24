// Feeds the update ledger from the same cached task lists and rosters every
// page paints from. It asks no device for anything.
import { subscribeCache } from "../localCache.js";
import { subscribeFeed } from "../taskFeed.js";
import { readTasksRecord, tasksAddress } from "../trackerCache.js";
import { trailingRead } from "../trailingRead.js";
import { agentUpdates, taskUpdates } from "./updateModel.js";

function followTasks(project, ledger) {
  const { deviceId, id, projectKey } = project;
  const source = `tasks:${projectKey}`;
  let generation = 0;
  let active = true;
  const refresh = trailingRead(async () => {
    const reading = generation;
    const record = await readTasksRecord(deviceId, id);
    if (active && reading === generation && record) ledger.record(source, taskUpdates(project, record.tasks || []));
  });
  const read = () => { void refresh().catch(() => {}); };
  const stop = subscribeCache(tasksAddress(deviceId, id), (address) => {
    // Naming no kind means the whole cache moved, so what comes next is no news.
    if (!address.kind) { generation += 1; ledger.forget(source); }
    read();
  });
  read();
  return () => { active = false; stop(); ledger.forget(source); };
}

/** Keep the ledger current until the returned function is called. */
export function followWorkUpdates(ledger) {
  const projects = new Map();
  const devices = new Set();

  function followProjects(listed) {
    const wanted = new Map(listed.map((project) => [project.projectKey, project]));
    for (const [key, stop] of projects) {
      if (!wanted.has(key)) { stop(); projects.delete(key); }
    }
    for (const [key, project] of wanted) {
      if (!projects.has(key)) projects.set(key, followTasks(project, ledger));
    }
  }

  function followAgents(feed) {
    for (const deviceId of devices) {
      if (!feed.devices[deviceId]) { ledger.forget(`agents:${deviceId}`); devices.delete(deviceId); }
    }
    for (const [deviceId, view] of Object.entries(feed.devices)) {
      devices.add(deviceId);
      ledger.record(`agents:${deviceId}`, agentUpdates(deviceId, view));
    }
  }

  const stopFeed = subscribeFeed((feed) => { followProjects(feed.projects || []); followAgents(feed); });
  return () => {
    stopFeed();
    for (const stop of projects.values()) stop();
    for (const deviceId of devices) ledger.forget(`agents:${deviceId}`);
  };
}
