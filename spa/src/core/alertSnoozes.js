// Which alert sources are snoozed, per device (#425). A snooze is written on
// the agent's cached row or the task's, not on the alert, so the sources of
// the open alerts are looked up there.

import { cachedFeedView } from "./cachedRows.js";
import { subscribeCache } from "./localCache.js";
import { snoozeActive } from "./snooze.js";
import { createSnoozeClock } from "./snoozeClock.js";
import { readTasksRecord, TRACKER_TASKS_KIND } from "./trackerCache.js";

const AGENT_KINDS = new Set(["row", "feed", "projects", "project-agents"]);
const NONE = Object.freeze(new Set());

const agentsOf = (row) => row?.agents || row?.run?.agents || [];

/** Every agent the device's cached rows and project rosters name. */
export function cachedAgents({ items = [], projects = [] }) {
  return [...items.flatMap(agentsOf), ...projects.flatMap((project) => [
    ...agentsOf(project), ...agentsOf(project.projectRoster),
  ])];
}

const projectsOf = (alerts) => [...new Set(alerts
  .filter(({ source }) => source?.kind === "task").map(({ place }) => place?.project_id).filter(Boolean))];

/** `{ key, snooze }` for each snoozed source among the open alerts. */
async function readSnoozed(deviceId, alerts) {
  const lists = await Promise.all(projectsOf(alerts).map((projectId) => readTasksRecord(deviceId, projectId)));
  const tasks = lists.flatMap((record) => record?.tasks || []);
  const agents = alerts.some(({ source }) => source?.kind === "agent") ? cachedAgents(await cachedFeedView(deviceId)) : [];
  return [
    ...tasks.map(({ id, snooze }) => ({ key: `task:${id}`, snooze })),
    ...agents.map(({ id, snooze }) => ({ key: `agent:${id}`, snooze })),
  ].filter((item) => snoozeActive(item));
}

const sameKeys = (left, right) => left.size === right.size && [...left].every((key) => right.has(key));

function followDevice(deviceId, onChange) {
  let alerts = [];
  let sources = NONE;
  let reads = 0;
  let reading = Promise.resolve();
  const clock = createSnoozeClock(() => reread());

  function reread() {
    const asked = ++reads;
    reading = (alerts.length ? readSnoozed(deviceId, alerts) : Promise.resolve([])).then((snoozed) => {
      if (asked !== reads) return;
      clock.follow(snoozed);
      const next = new Set(snoozed.map(({ key }) => key));
      if (sameKeys(next, sources)) return;
      sources = next;
      onChange(deviceId);
    });
    return reading;
  }

  subscribeCache({ deviceId }, ({ kind }) => {
    if (alerts.length && (!kind || AGENT_KINDS.has(kind) || kind === TRACKER_TASKS_KIND)) void reread();
  });
  return {
    follow(next) { alerts = next; void reread(); },
    sources: () => sources,
    settled: () => reading,
  };
}

/** `onChange(deviceId)` when a device's snoozed sources change. */
export function followSnoozedSources(onChange) {
  const devices = new Map();
  return {
    follow(deviceId, alerts) {
      if (!devices.has(deviceId)) devices.set(deviceId, followDevice(deviceId, onChange));
      devices.get(deviceId).follow(alerts);
    },
    sources: (deviceId) => devices.get(deviceId)?.sources() || NONE,
    settled: (deviceIds) => Promise.all(deviceIds.map((deviceId) => devices.get(deviceId)?.settled())),
  };
}
