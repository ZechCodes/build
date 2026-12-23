// Destination badges follow watched task lists and timelines from cache.
// Unlike the rail's attention follower, navigation never refreshes a detail
// or reads device sessions: cache announcements supply every update.
import { subscribeCache } from "./localCache.js";
import { tasksAddress, readTasksRecord } from "./trackerCache.js";
import { createTrackerTaskDetailsFeed } from "./trackerTaskDetailsFeed.js";
import { createSnoozeClock } from "./snoozeClock.js";
import { countsInTotals, taskUnreadTally } from "./taskUnread.js";

const tasksOf = (record) => record?.tasks || [];

function followProject(project, onChange) {
  const { deviceId, id: projectId } = project;
  let record = null;
  let reads = 0;
  let disposed = false;
  const changed = () => { if (!disposed) onChange(); };
  // Rereading at an end also sets the clock for the next one.
  const clock = createSnoozeClock(() => void reread());
  const details = createTrackerTaskDetailsFeed({ deviceId, projectId, onChange: changed });

  async function reread() {
    const read = ++reads;
    const latest = await readTasksRecord(deviceId, projectId);
    if (disposed || read !== reads) return;
    record = latest;
    clock.follow(tasksOf(record));
    changed();
    await details.updateTasks(tasksOf(record).filter((task) => task.watched === true && countsInTotals(task)));
  }

  const unsubscribe = subscribeCache(tasksAddress(deviceId, projectId), () => void reread());
  void reread();
  return {
    source: () => ({ project, tasks: tasksOf(record), details: details.read() }),
    /** `cached` says whether this browser has ever stored the project's list. */
    list: () => ({ project, tasks: tasksOf(record), columns: record?.columns ?? null, cached: Boolean(record) }),
    dispose() {
      disposed = true;
      unsubscribe();
      clock.dispose();
      details.dispose();
    },
  };
}

/** Follow every catalog project, independent of device filtering or sessions.
 * taskUnread() synchronously returns the latest cached ownership tally. */
export function followNavigationTaskUnread({ onChange = () => {} } = {}) {
  const followed = new Map();
  let disposed = false;

  function drop(key) {
    followed.get(key)?.dispose();
    followed.delete(key);
  }

  function follow(projects = []) {
    if (disposed) return;
    const wanted = new Map(projects.map((project) => [project.projectKey, project]));
    let removed = false;
    for (const key of followed.keys()) {
      if (wanted.has(key)) continue;
      drop(key);
      removed = true;
    }
    for (const [key, project] of wanted) {
      if (!followed.has(key)) followed.set(key, followProject(project, onChange));
    }
    if (removed) onChange();
  }

  return {
    follow,
    taskUnread: () => taskUnreadTally([...followed.values()].map((one) => one.source())),
    /** Every followed project's stored task list, watched tasks or not. */
    taskLists: () => [...followed.values()].map((one) => one.list()),
    dispose() {
      disposed = true;
      for (const key of followed.keys()) drop(key);
    },
  };
}
