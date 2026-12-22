// The tasks waiting on one task, as far as they are cached: the few its own
// record carries, then the pages read after them (tasks.waiting_on.blocks).
// The pages are held to the record's dependencies, so a record that says
// something new about them drops the pages until they are read again.
import { subscribeCache } from "./localCache.js";
import { readTaskWaitingOnBlocks, taskWaitingOnBlocksAddress, taskWaitingOnGenerationAddress } from "./taskWaitingOnCache.js";

export function createTaskBlocksFeed({ deviceId, projectId, taskId, onChange }) {
  let task = null, pages = null, signature = "", reads = 0, disposed = false;

  async function read() {
    const serial = ++reads;
    const value = await readTaskWaitingOnBlocks(deviceId, projectId, taskId);
    if (disposed || serial !== reads) return;
    pages = value;
    onChange();
  }
  const stops = [
    subscribeCache(taskWaitingOnBlocksAddress(deviceId, projectId, taskId), read),
    subscribeCache(taskWaitingOnGenerationAddress(deviceId, projectId), read),
  ];
  void read();

  return {
    /** The task's record, each time it is painted. */
    take(next) {
      const said = JSON.stringify(next?.dependencies || null);
      task = next;
      if (said === signature) return;
      signature = said;
      pages = null;
      void read();
    },
    edges: () => pages?.blocks || task?.dependencies?.blocks || [],
    nextCursor: () => (pages ? pages.next_cursor : task?.dependencies?.blocks_next_cursor),
    dispose() { disposed = true; stops.forEach((stop) => stop()); },
  };
}
