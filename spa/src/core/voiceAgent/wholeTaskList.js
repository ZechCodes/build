// A project's whole task list, read from its device. The cached list can hold
// some of the tasks only, or be from before a reconnect, and nothing on it says
// so. A change to "all of them" can't be worked out from that.

import { readWholeTaskList } from "../syncTaskPhases.js";
import { readTasksRecord } from "../trackerCache.js";
import { voiceRpc, withinTime } from "./dataReads.js";

/** Voice gives up on a whole request after 12 seconds. */
const READING_MS = 6_000;

const notWhole = () => { throw new Error("The device did not answer with the whole list."); };

/** What one page must be, for the pages together to be every task. */
function assertPage({ tasks, next_cursor: next }, { cursor }) {
  if (!Array.isArray(tasks) || (next && next === cursor)) notWhole();
}

async function readPages({ deviceId, projectId }, lifetime) {
  const at = performance.now();
  const tasks = new Map();
  const rpc = voiceRpc({ deviceId }, lifetime, async (effect) => lifetime.current() ? effect() : notWhole());
  const ask = async (_context, method, params) => {
    const answer = await rpc(method, params);
    if (method !== "tasks.list") return answer;
    assertPage(answer, params);
    for (const task of answer.tasks) tasks.set(task.id, task);
    return answer;
  };
  if (!await readWholeTaskList({ deviceId, active: lifetime.current }, projectId, ask)) return null;
  const { columns } = await readTasksRecord(deviceId, projectId);
  return { tasks: [...tasks.values()], columns, at };
}

/** `{ tasks, columns, at }`: what the device has now, and when that began to be
 * read. Null when it didn't say all of it in time. What it says is cached too,
 * as any read of it is. */
export const readWholeList = (target, lifetime) =>
  withinTime(lifetime, READING_MS, (bounded) => readPages(target, bounded)).catch(() => null);
