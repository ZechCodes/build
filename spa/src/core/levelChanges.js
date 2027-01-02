// Changing what an agent or task brings to the reader, from whichever surface
// offers it: an Inbox row's menu, a chat's menu, a task page's header.
//
// The pick is shown everywhere at once and held here until the device answers.
// The answer is written into the cache every surface paints from; a refusal
// lets go of the pick, which puts the cached level back.
//
// A pick is always sent, even one that matches the level shown: choosing Muted
// on something an agent or Build muted makes it the reader's own choice.

import { captureAgentRow, patchAgentIfUnwritten } from "./agentRowRecord.js";
import { levelOf } from "./attentionLevel.js";
import { ROW_RECORD_KIND } from "./cachedRows.js";
import { scopeFor } from "./cacheScope.js";
import { noticeInThisSpace } from "./spaceNotices.js";
import { notifyCommandFailure } from "./commandRefusal.js";
import { verbCall } from "./inboxDevices.js";
import { captureTaskAction, dispatchTaskAction } from "./taskActionDispatch.js";

const DOING = "change what reaches you";
const FAILURE = "Could not change what reaches you";
const UNSUPPORTED = "This device does not support choosing what reaches you.";

const picks = new Map(); // key of the agent or task -> { level } under way
const listeners = new Set();

const agentKey = ({ deviceId, agentId }) => JSON.stringify([deviceId, "agent", agentId]);
const taskKey = ({ deviceId, taskId }) => JSON.stringify([deviceId, "task", taskId]);
const keyOf = (place) => (place.taskId ? taskKey(place) : agentKey(place));

function announce(place) {
  for (const listener of [...listeners]) listener(place);
}

/** `listener(place)` hears a pick appear and settle. Returns its unsubscribe. */
export function onLevelPicked(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The level to show for a place: the pick under way, else its cached record's. */
export const shownLevel = (place, record) => picks.get(keyOf(place))?.level ?? levelOf(record);

/** What an agent's row says at a level (contract, "New bridge, old app"). */
const agentFields = (level) => ({ level, watched: level !== "muted" });

async function sendAgentLevel(place, level) {
  const { deviceId, entityId, workspaceId, agentId, threadId } = place;
  const scope = scopeFor(deviceId);
  const captured = await captureAgentRow({
    deviceId, entityId, kind: workspaceId ? "workspace" : "project",
    address: { deviceId, entityId, kind: ROW_RECORD_KIND }, feed: { deviceId, entityId: "", kind: "feed" },
    live: () => scope.active(),
  });
  const answer = await verbCall(place, DOING)("conversation.set_level", {
    entity_id: entityId, agent_id: agentId, ...(threadId ? { thread_id: threadId } : null), level,
  });
  if (answer?.agent_id !== agentId) throw new Error("This device answered for another chat.");
  await patchAgentIfUnwritten(captured, agentId, (agent) => ({ ...agent, ...agentFields(answer.level) }));
}

async function sendTaskLevel(place, level) {
  const { deviceId, projectId, taskId, number } = place;
  const owner = captureTaskAction({ deviceId, projectId, taskId, callRpc: verbCall(place, DOING), task: { number } });
  await dispatchTaskAction(owner, "tasks.set_level", { task_id: taskId, level });
}

/**
 * Pick a level for a place: a task `{deviceId, projectId, taskId, number}`, or
 * an agent `{deviceId, entityId, workspaceId, agentId, threadId}`. A later pick
 * replaces an earlier one still under way. Resolves once settled; a refusal is
 * said in a notice.
 */
export async function pickLevel(place, level) {
  const reportFailure = noticeInThisSpace(notifyCommandFailure);
  const key = keyOf(place), pick = { level };
  picks.set(key, pick);
  announce(place);
  try {
    await (place.taskId ? sendTaskLevel : sendAgentLevel)(place, level);
  } catch (error) {
    reportFailure(error, FAILURE, UNSUPPORTED);
  } finally {
    if (picks.get(key) === pick) picks.delete(key);
    announce(place);
  }
}
