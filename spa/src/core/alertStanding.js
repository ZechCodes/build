// How the agents and tasks behind a device's open alerts stand with the user
// (#425, #578): which sources are snoozed, and which places are muted. Both
// are written on the agent's cached row or the task's, not on the alert, so
// they are looked up there.

import { readAlertRecord } from "./alertCache.js";
import { heldByUser, isDetached, openAlerts, placeKey, wasPassedUp } from "./alertModel.js";
import { isLevel, levelOf } from "./attentionLevel.js";
import { cachedFeedSnapshotView } from "./cachedRows.js";
import { readFeedCacheRecords } from "./feedCacheRecords.js";
import { subscribeCache } from "./localCache.js";
import { readStateRows } from "./readStateRepair.js";
import { snoozeActive } from "./snooze.js";
import { createSnoozeClock } from "./snoozeClock.js";
import { readTaskRecord, readTasksRecord, TRACKER_TASK_KIND, TRACKER_TASKS_KIND } from "./trackerCache.js";

const AGENT_KINDS = new Set(["row", "feed", "projects", "project-agents"]);
const NOTHING = Object.freeze({ snoozed: Object.freeze(new Set()), muted: Object.freeze(new Set()) });

const agentsOf = (row) => row?.agents || row?.run?.agents || [];
const onAgent = ({ source, place }) => source?.kind === "agent" || Boolean(place?.agent_id);
const placeTask = ({ place }) => (place?.agent_id ? null : place?.task_ids?.[0] || null);
const onTask = (alert) => alert.source?.kind === "task" || Boolean(placeTask(alert));

/** The device's cached agents: from their rows and rosters, which a push keeps
 *  current, and from the board as it was last read whole. */
async function readAgents(deviceId, alerts) {
  if (!alerts.some(onAgent)) return { current: [], listed: [] };
  const snapshot = await readFeedCacheRecords(deviceId);
  const { items, projects } = cachedFeedSnapshotView(snapshot);
  return {
    current: [...projects.flatMap(({ projectRoster }) => agentsOf(projectRoster)),
      ...items.flatMap(agentsOf), ...projects.flatMap(agentsOf)],
    listed: readStateRows(snapshot.roots.get("feed")?.value).flatMap(agentsOf),
  };
}

const saysLevel = (record) => isLevel(record?.level) || typeof record?.watched === "boolean";

/** The tasks of the alerts' projects, and the ones no list gives a level for
 *  as their own page was last read. */
async function readTasks(deviceId, alerts) {
  const projectIds = [...new Set(alerts.filter(onTask).map(({ place }) => place?.project_id).filter(Boolean))];
  const current = (await Promise.all(projectIds.map((projectId) => readTasksRecord(deviceId, projectId))))
    .flatMap((record) => record?.tasks || []);
  const known = new Set(current.filter(saysLevel).map(({ id }) => id));
  const missing = new Map(alerts.filter((alert) => placeTask(alert) && !known.has(placeTask(alert)))
    .map((alert) => [placeTask(alert), alert.place.project_id]));
  const pages = await Promise.all([...missing].map(([taskId, projectId]) => readTaskRecord(deviceId, projectId, taskId)));
  return { current, listed: pages.map((record) => record?.task).filter(Boolean) };
}

const keyed = (kind, records) => records.map((record) => ({ key: `${kind}:${record.id}`, record }));

/** `{ snoozed: [{ key, snooze }], levels: key → level }`. The first record
 *  that says a level says it. */
async function readStanding(deviceId, alerts) {
  const [agents, tasks] = await Promise.all([readAgents(deviceId, alerts), readTasks(deviceId, alerts)]);
  const current = [...keyed("agent", agents.current), ...keyed("task", tasks.current)];
  const levels = new Map();
  for (const { key, record } of [...current, ...keyed("agent", agents.listed), ...keyed("task", tasks.listed)]) {
    if (!levels.has(key) && saysLevel(record)) levels.set(key, levelOf(record));
  }
  return {
    levels,
    snoozed: current.map(({ key, record }) => ({ key, snooze: record.snooze })).filter((item) => snoozeActive(item)),
  };
}

/** Where the user's open alerts count but no cached record says the level:
 *  place key → place. One that agents passed up counts at any level. */
export async function placesWithoutLevel(deviceId) {
  const alerts = openAlerts(await readAlertRecord(deviceId))
    .filter((alert) => heldByUser(alert) && !isDetached(alert) && !wasPassedUp(alert) && placeKey(alert));
  if (!alerts.length) return new Map();
  const { levels } = await readStanding(deviceId, alerts);
  return new Map(alerts.map((alert) => [placeKey(alert), alert.place]).filter(([key]) => !levels.has(key)));
}

const sameKeys = (left, right) => left.size === right.size && [...left].every((key) => right.has(key));
const sameStanding = (left, right) => sameKeys(left.snoozed, right.snoozed) && sameKeys(left.muted, right.muted);

function followDevice(deviceId, onChange) {
  let alerts = [];
  let standing = NOTHING;
  let reads = 0;
  let reading = Promise.resolve();
  const clock = createSnoozeClock(() => reread());

  function reread() {
    const asked = ++reads;
    reading = readStanding(deviceId, alerts).then(({ snoozed, levels }) => {
      if (asked !== reads) return;
      clock.follow(snoozed);
      const next = {
        snoozed: new Set(snoozed.map(({ key }) => key)),
        muted: new Set([...levels].filter(([, level]) => level === "muted").map(([key]) => key)),
      };
      if (sameStanding(next, standing)) return;
      standing = next;
      onChange(deviceId);
    });
    return reading;
  }

  const concerns = ({ kind, sub }) => !kind || AGENT_KINDS.has(kind) || kind === TRACKER_TASKS_KIND
    || (kind === TRACKER_TASK_KIND && alerts.some((alert) => placeTask(alert) === sub));
  subscribeCache({ deviceId }, (address) => {
    if (alerts.length && concerns(address)) void reread();
  });
  return {
    follow(next) { alerts = next; void reread(); },
    standing: () => standing,
    settled: () => reading,
  };
}

/** `onChange(deviceId)` when a device's snoozed sources or muted places change. */
export function followAlertStanding(onChange) {
  const devices = new Map();
  return {
    follow(deviceId, alerts) {
      if (!devices.has(deviceId)) devices.set(deviceId, followDevice(deviceId, onChange));
      devices.get(deviceId).follow(alerts);
    },
    of: (deviceId) => devices.get(deviceId)?.standing() || NOTHING,
    settled: (deviceIds) => Promise.all(deviceIds.map((deviceId) => devices.get(deviceId)?.settled())),
  };
}
