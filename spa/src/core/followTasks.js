import { subscribeCache } from "./localCache.js";
import { readTasksRecord, tasksAddress } from "./trackerCache.js";

/** The cached task list of one project at a time: undefined until it is read. */
export function followTasks(onChange) {
  let at = null;
  let record;
  let reads = 0;
  let stop = () => {};
  const read = async ({ deviceId, projectId }) => {
    const mine = ++reads;
    const latest = await readTasksRecord(deviceId, projectId);
    if (mine !== reads) return;
    record = latest;
    onChange();
  };
  function dispose() {
    if (at === null) return;
    reads += 1;
    stop();
    stop = () => {};
    at = null;
    record = undefined;
  }
  return {
    of(project) {
      const key = `${project.deviceId}/${project.projectId}`;
      if (key === at) return record;
      dispose();
      at = key;
      stop = subscribeCache(tasksAddress(project.deviceId, project.projectId), () => void read(project));
      void read(project);
      return record;
    },
    dispose,
  };
}
