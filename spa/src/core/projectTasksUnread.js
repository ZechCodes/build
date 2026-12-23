// The project Tasks tab's count (#104): "For the project it is all unreads" —
// the unread of every watched task in the project that is not finished
// (#183), from authoritative cached counts when available. Older bridges use
// the cached list and task details (core/taskUnread.js).
//
// A task page's accepted read updates its detail before the list refreshes.
// The legacy path follows both records so its badge agrees with Inbox in that gap.
// Cache announcements supply every update; this follower asks for no reads.
// Once a capable device has supplied authoritative project totals, those totals
// own the badge; loaded task pages never reconstruct or adjust an aggregate.
//
// The bridge's total counts snoozed tasks too (#343). Its answer says how much
// of it each snooze holds back, tasks this browser never loaded included; a
// bridge that does not say so is corrected by the snoozed tasks in the cache.

import { subscribeCache } from "./localCache.js";
import { createTaskCountFollower } from "./taskCountFollower.js";
import { tasksAddress, readTasksRecord } from "./trackerCache.js";
import { createSnoozeClock } from "./snoozeClock.js";
import { snoozeActive } from "./snooze.js";
import { countsInTotals, taskSnoozedUnread, watchedTasksUnread } from "./taskUnread.js";
import { createTrackerTaskDetailsFeed } from "./trackerTaskDetailsFeed.js";

const sum = (counts) => counts.reduce((total, count) => total + count, 0);

/** A total's snoozed parts, `[{ snooze, unread }]`. */
const snoozedParts = (aggregate, cachedParts) => (Array.isArray(aggregate.snoozed_unread)
  ? aggregate.snoozed_unread.map(({ until, unread }) => ({ snooze: { until }, unread }))
  : cachedParts());

const heldBack = (parts) => sum(parts.filter((part) => snoozeActive(part)).map(({ unread }) => unread));

/**
 * Follow one project's watched unread. `follow(deviceId, projectId)` moves to
 * a project, or to none with no ids; `count()` answers what the cache held at
 * the last read; `onChange` is called when that count moves.
 */
export function followProjectTasksUnread(onChange = () => {}) {
  let standing = null;

  function stop() {
    standing?.unsubscribe();
    standing?.details.dispose();
    standing?.aggregate.dispose();
    standing?.clock.dispose();
    standing = null;
  }

  function recount(current) {
    if (standing !== current) return;
    const aggregate = current.aggregate.read();
    if (current.aggregate.supported() && aggregate !== null) current.authoritative = true;
    if (current.authoritative) {
      if (aggregate !== null) countAggregate(current, aggregate);
      return;
    }
    const details = current.details.read();
    const count = watchedTasksUnread(current.tasks, { detailOf: (task) => details.get(task.id) });
    current.clock.follow(current.tasks);
    updateCount(current, count);
  }

  function countAggregate(current, aggregate) {
    const parts = snoozedParts(aggregate, () => cachedSnoozedParts(current));
    current.clock.follow(parts);
    updateCount(current, Math.max(0, aggregate.watched_unread_total - heldBack(parts)));
  }

  function cachedSnoozedParts({ tasks, details }) {
    const detailById = details.read();
    return tasks.filter(countsInTotals)
      .map((task) => ({ snooze: task.snooze, unread: taskSnoozedUnread(task, detailById.get(task.id)) }));
  }

  function updateCount(current, count) {
    if (count === current.count) return;
    current.count = count;
    onChange();
  }

  function follow(deviceId, projectId) {
    const key = deviceId && projectId ? JSON.stringify([deviceId, projectId]) : null;
    if ((standing?.key ?? null) === key) return;
    stop();
    if (!key) return;
    const current = { key, count: 0, reads: 0, tasks: [], unsubscribe: () => {} };
    standing = current;
    current.clock = createSnoozeClock(() => recount(current));
    current.aggregate = createTaskCountFollower({
      scope: { deviceId, projectId }, onChange: () => recount(current),
    });
    current.details = createTrackerTaskDetailsFeed({
      deviceId, projectId, onChange: () => recount(current),
    });
    const reread = async () => {
      const read = ++current.reads;
      const record = await readTasksRecord(deviceId, projectId);
      if (standing !== current || read !== current.reads) return;
      current.tasks = record?.tasks || [];
      await current.details.updateTasks(current.tasks.filter((task) => task.watched === true && countsInTotals(task)));
      if (read === current.reads) recount(current);
    };
    current.unsubscribe = subscribeCache(tasksAddress(deviceId, projectId), () => void reread());
    void reread();
  }

  return { follow, count: () => standing?.count || 0, dispose: stop };
}
