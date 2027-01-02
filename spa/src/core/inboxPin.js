// Inbox pins belong to the conversation or task on its device. Optimism is
// shared across all controls. Only bridge answers and pushes reach disk.
import { captureAgentRow, patchAgentIfUnwritten } from "./agentRowRecord.js";
import { ROW_RECORD_KIND } from "./cachedRows.js";
import { scopeFor } from "./cacheScope.js";
import { bridgeAdapter } from "./changeEvents.js";
import { noticeInThisSpace } from "./spaceNotices.js";
import { notifyCommandFailure } from "./commandRefusal.js";
import { deviceMethodSupport, onDeviceMethodSupportChanged } from "./deviceMethodSupport.js";
import { verbCall } from "./inboxDevices.js";
import { onPinPreview, previewPin } from "./inboxPinState.js";
import { sendTaskAction } from "./taskStatusMove.js";
export { shownInboxPin } from "./inboxPinState.js";

const UNSUPPORTED = "This device does not support Inbox pins.";
export const canPinInboxItem = ({ deviceId }) => deviceMethodSupport(deviceId, "inbox.pin") === true;

export function onInboxPinChanged(listener) {
  const stopPreview = onPinPreview(listener);
  const stopSupport = onDeviceMethodSupportChanged(deviceId => listener({ deviceId }));
  return () => { stopPreview(); stopSupport(); };
}

async function pinAgent(place, pinned, call, scope) {
  const { deviceId, entityId, workspaceId, agentId, threadId } = place;
  const captured = await captureAgentRow({
    deviceId, entityId, kind: workspaceId ? "workspace" : "project",
    address: { deviceId, entityId, kind: ROW_RECORD_KIND }, feed: { deviceId, entityId: "", kind: "feed" },
    live: () => scope.active(),
  });
  const answer = await call("conversation.set_inbox_pin", {
    entity_id: entityId, agent_id: agentId, ...(threadId ? { thread_id: threadId } : null), pinned,
  });
  const at = answer?.inbox_pinned_at;
  if (answer?.agent_id !== agentId || Boolean(at) !== pinned) throw new Error("Unexpected chat pin response.");
  const written = await patchAgentIfUnwritten(captured, agentId, agent => ({ ...agent, inbox_pinned_at: at }));
  return written ? answer : null;
}

async function pinTask(place, pinned, call) {
  const answer = await sendTaskAction(place, call, send => send("tasks.set_inbox_pin", { task_id: place.taskId, pinned }));
  return answer?.task;
}

export function setInboxPin(place, pinned) {
  const reportFailure = noticeInThisSpace(notifyCommandFailure);
  const scope = scopeFor(place.deviceId);
  const verb = pinned ? "pin" : "unpin";
  const send = verbCall(place, `${verb} this`);
  const call = (method, params) => {
    if (!scope.active()) throw new Error("This device changed.");
    const adapter = bridgeAdapter(place.deviceId);
    if (!canPinInboxItem(place) || (adapter && !adapter.capabilities.inbox.pin)) throw new Error(UNSUPPORTED);
    return send(method, params);
  };
  return previewPin(place, pinned, async () => {
    try {
      const record = await (place.taskId ? pinTask : pinAgent)(place, pinned, call, scope);
      return scope.active() ? record : null;
    } catch (error) {
      reportFailure(error, `Could not ${verb} this`, UNSUPPORTED);
    }
  });
}
