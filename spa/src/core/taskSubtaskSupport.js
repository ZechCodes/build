// Greetings write what the bridge says about sub-tasks; the board paints from
// this cached fact, so an old bridge keeps today's flat board (#1224).
import { mergeCachedAtomically, readCached } from "./localCache.js";

export const NO_SUBTASK_SUPPORT = Object.freeze({ subtasks: false, listSubtasks: false });
export const subtaskSupportAddress = (deviceId) => ({ deviceId, entityId: "", kind: "task-subtask-support" });

const normalized = (support) => Object.fromEntries(Object.keys(NO_SUBTASK_SUPPORT)
  .map((key) => [key, support?.[key] === true]));

export function rememberSubtaskSupport(deviceId, capabilities, current = () => true) {
  if (!deviceId) return Promise.resolve(false);
  const next = normalized(capabilities?.tasks);
  const unchanged = (held) => held && JSON.stringify(normalized(held)) === JSON.stringify(next);
  return mergeCachedAtomically(subtaskSupportAddress(deviceId), (held) =>
    !current() || unchanged(held) ? null : next);
}

export async function readSubtaskSupport(deviceId) {
  return deviceId ? normalized((await readCached(subtaskSupportAddress(deviceId)))?.value) : { ...NO_SUBTASK_SUPPORT };
}
