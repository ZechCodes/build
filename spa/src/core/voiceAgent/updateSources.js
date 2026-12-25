// Feeds the update ledger from the same cached task lists, rosters and alerts
// every page paints from. It asks no device for anything.
import { attentionAlertsOn, keepsAlerts, loadAlerts } from "../alertStore.js";
import { subscribeCache } from "../localCache.js";
import { subscribeFeed } from "../taskFeed.js";
import { readTasksRecord, tasksAddress } from "../trackerCache.js";
import { trailingRead } from "../trailingRead.js";
import { agentUpdates, askUpdates, taskUpdates } from "./updateModel.js";

function followTasks(project, ledger) {
  const { deviceId, id, projectKey } = project;
  const source = `tasks:${projectKey}`;
  let generation = 0;
  let active = true;
  const refresh = trailingRead(async () => {
    const reading = generation;
    const [record] = await Promise.all([readTasksRecord(deviceId, id), loadAlerts([deviceId])]);
    if (!active || reading !== generation || !record) return;
    ledger.record(source, taskUpdates(project, record.tasks || [], { keepsAlerts: keepsAlerts(deviceId) }));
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

/** The asks a device's bubbles count, and nothing where it keeps no alerts. */
function followAsks(deviceId, ledger) {
  const source = `asks:${deviceId}`;
  if (keepsAlerts(deviceId)) ledger.record(source, askUpdates(deviceId, attentionAlertsOn(deviceId)));
  else ledger.forget(source);
}

function forgetDevice(deviceId, ledger) {
  ledger.forget(`agents:${deviceId}`);
  ledger.forget(`asks:${deviceId}`);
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

  // The feed is delivered again whenever a device's alerts change (taskFeed.js).
  function followDevices(feed) {
    for (const deviceId of devices) {
      if (!feed.devices[deviceId]) { forgetDevice(deviceId, ledger); devices.delete(deviceId); }
    }
    for (const [deviceId, view] of Object.entries(feed.devices)) {
      devices.add(deviceId);
      ledger.record(`agents:${deviceId}`, agentUpdates(deviceId, view));
      followAsks(deviceId, ledger);
    }
  }

  const stopFeed = subscribeFeed((feed) => { followProjects(feed.projects || []); followDevices(feed); });
  return () => {
    stopFeed();
    for (const stop of projects.values()) stop();
    for (const deviceId of devices) forgetDevice(deviceId, ledger);
  };
}
