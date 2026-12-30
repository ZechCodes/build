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
import { parentIdOf } from "./trackerSubtaskProgress.js";
import { trailingRead } from "./trailingRead.js";

const AGENT_KINDS = new Set(["row", "feed", "projects", "project-agents"]);
const NOTHING = Object.freeze({
  snoozed: Object.freeze(new Map()), muted: Object.freeze(new Set()), parents: Object.freeze(new Map()),
});

const NO_AGENTS = Object.freeze({ current: Object.freeze([]), listed: Object.freeze([]) });

const agentsOf = (row) => row?.agents || row?.run?.agents || [];
const onAgent = ({ source, place }) => source?.kind === "agent" || Boolean(place?.agent_id);
const placeTask = ({ place }) => (place?.agent_id ? null : place?.task_ids?.[0] || null);
const sourceTask = ({ source }) => source?.kind === "task" ? source.task_id : null;
const onTask = (alert) => alert.source?.kind === "task" || Boolean(placeTask(alert));

/** The device's cached agents: from their rows and rosters, which a push keeps
 *  current, and from the board as it was last read whole. */
async function readAgents(deviceId) {
  const snapshot = await readFeedCacheRecords(deviceId);
  const { items, projects } = cachedFeedSnapshotView(snapshot);
  return {
    current: [...projects.flatMap(({ projectRoster }) => agentsOf(projectRoster)),
      ...items.flatMap(agentsOf), ...projects.flatMap(agentsOf)],
    listed: readStateRows(snapshot.roots.get("feed")?.value).flatMap(agentsOf),
  };
}

/** The projects whose task lists the alerts ask about. */
const projectsOf = (alerts) => [...new Set(alerts.filter(onTask).map(({ place }) => place?.project_id).filter(Boolean))];

const saysLevel = (record) => isLevel(record?.level) || typeof record?.watched === "boolean";

/** All that a standing asks of a task: a list's titles and text stay on disk. */
const standingOf = (task) => ({
  id: task.id, level: task.level, watched: task.watched, snooze: task.snooze, parentId: parentIdOf(task),
});

async function readList(deviceId, projectId) {
  return ((await readTasksRecord(deviceId, projectId))?.tasks || []).map(standingOf);
}

async function readPage(deviceId, projectId, taskId) {
  const task = (await readTaskRecord(deviceId, projectId, taskId))?.task;
  return task ? [standingOf(task)] : [];
}

const AGENTS = "agents";
const listKey = (projectId) => `list:${projectId}`;
const pageKey = (taskId) => `page:${taskId}`;

/** What was read from the cache, each part until the records it came from
 *  change. A part that changes while it is read is read again next time. */
function createParts() {
  const parts = new Map(); // part → the promise of its answer
  return {
    read(key, read) {
      if (!parts.has(key)) {
        const answer = read();
        parts.set(key, answer);
        answer.catch(() => { if (parts.get(key) === answer) parts.delete(key); });
      }
      return parts.get(key);
    },
    forget: (key) => parts.delete(key),
    clear: () => parts.clear(),
    keepOnly(keys) { for (const key of [...parts.keys()]) if (!keys.has(key)) parts.delete(key); },
  };
}

/** The tasks of the alerts' projects, and the ones no list gives a level for
 *  as their own page was last read. */
async function readTasks(deviceId, alerts, parts) {
  const current = (await Promise.all(projectsOf(alerts).map((projectId) =>
    parts.read(listKey(projectId), () => readList(deviceId, projectId))))).flat();
  const known = new Set(current.filter(saysLevel).map(({ id }) => id));
  const missing = new Map(alerts.flatMap((alert) => [sourceTask(alert), placeTask(alert)]
    .filter((id) => id && !known.has(id)).map((id) => [id, alert.place.project_id])));
  const pages = await Promise.all([...missing].map(([taskId, projectId]) =>
    parts.read(pageKey(taskId), () => readPage(deviceId, projectId, taskId))));
  return { current, listed: pages.flat() };
}

const keyed = (kind, records) => records.map((record) => ({ key: `${kind}:${record.id}`, record }));

/** A task alert placed on an agent carries no task ancestry. Keep the links
 *  already read with its level for panels only. The list takes precedence. */
function taskParents(alerts, { current, listed }) {
  const parents = new Map();
  if (!alerts.some((alert) => heldByUser(alert) && sourceTask(alert) && !alert.place?.task_ids?.length)) return parents;
  for (const { id, parentId } of [...listed, ...current]) {
    if (parentId) parents.set(id, parentId);
    else parents.delete(id);
  }
  return parents;
}

/** The first record that says a level says it. */
async function readStanding(deviceId, alerts, parts = createParts()) {
  const [agents, tasks] = await Promise.all([
    alerts.some(onAgent) ? parts.read(AGENTS, () => readAgents(deviceId)) : NO_AGENTS,
    readTasks(deviceId, alerts, parts),
  ]);
  const current = [...keyed("agent", agents.current), ...keyed("task", tasks.current)];
  const levels = new Map();
  const sources = new Map();
  for (const { key, record } of [...current, ...keyed("agent", agents.listed), ...keyed("task", tasks.listed)]) {
    if (!sources.has(key)) sources.set(key, record.snooze);
    if (!levels.has(key) && saysLevel(record)) levels.set(key, levelOf(record));
  }
  return {
    levels,
    parents: taskParents(alerts, tasks),
    snoozed: [...sources].map(([key, snooze]) => ({ key, snooze })).filter((item) => snoozeActive(item)),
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
const sameStanding = (left, right) => sameKeys(left.muted, right.muted)
  && left.parents.size === right.parents.size
  && [...left.parents].every(([id, parent]) => right.parents.get(id) === parent)
  && left.snoozed.size === right.snoozed.size
  && [...left.snoozed].every(([key, snooze]) => right.snoozed.get(key)?.until === snooze.until);

/** The part of a standing that a change at `address` is about, null when it is
 *  about none. An address with no kind covers every record under it. */
function partAt({ kind, entityId, sub }) {
  if (AGENT_KINDS.has(kind)) return AGENTS;
  if (kind === TRACKER_TASKS_KIND) return listKey(entityId);
  return kind === TRACKER_TASK_KIND ? pageKey(sub) : null;
}

/** The parts a standing of these alerts is made of. */
const partsOf = (alerts) => new Set([
  ...(alerts.some(onAgent) ? [AGENTS] : []),
  ...projectsOf(alerts).map(listKey),
  ...alerts.map(placeTask).filter(Boolean).map(pageKey),
  ...alerts.map(sourceTask).filter(Boolean).map(pageKey),
]);

function followDevice(deviceId, onChange) {
  let alerts = [];
  let wanted = new Set();
  let standing = NOTHING;
  let reading = null;
  const parts = createParts();
  const clock = createSnoozeClock(() => reread());

  // A load and every busy agent announce changes faster than they can be read,
  // so changes heard during a read share the one read after it (#2026).
  const read = trailingRead(async () => {
    const { snoozed, levels, parents } = await readStanding(deviceId, alerts, parts);
    clock.follow(snoozed);
    const next = {
      parents,
      snoozed: new Map(snoozed.map(({ key, snooze }) => [key, snooze])),
      muted: new Set([...levels].filter(([, level]) => level === "muted").map(([key]) => key)),
    };
    if (sameStanding(next, standing)) return;
    standing = next;
    onChange(deviceId);
  });
  function reread() {
    const pending = read();
    reading = pending;
    const done = () => { if (reading === pending) reading = null; };
    pending.then(done, done);
    return pending;
  }

  subscribeCache({ deviceId }, (address) => {
    if (!address.kind) parts.clear();
    else if (wanted.has(partAt(address))) parts.forget(partAt(address));
    else return;
    if (alerts.length) void reread();
  });
  return {
    follow(next) {
      alerts = next;
      wanted = partsOf(alerts);
      parts.keepOnly(wanted);
      void reread();
    },
    standing: () => standing,
    settled: () => reading,
  };
}

/** `onChange(deviceId)` when snoozes, muted places or task parents change. */
export function followAlertStanding(onChange) {
  const devices = new Map();
  return {
    follow(deviceId, alerts) {
      if (!devices.has(deviceId)) devices.set(deviceId, followDevice(deviceId, onChange));
      devices.get(deviceId).follow(alerts);
    },
    of: (deviceId) => devices.get(deviceId)?.standing() || NOTHING,
    pending: (deviceId) => devices.get(deviceId)?.settled(),
    settled: (deviceIds) => Promise.all(deviceIds.map((deviceId) => devices.get(deviceId)?.settled())),
  };
}
