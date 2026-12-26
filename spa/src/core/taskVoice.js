// Voice messages on a task, for both of its reply boxes: a recording is a
// comment for the agent that holds the task.

import { deviceCatalog } from "./inboxDevices.js";
import { isFinished } from "./trackerModel.js";
import { taskVoiceAvailability } from "./voiceAvailability.js";
import { mountVoiceMessage } from "./voiceMessage.js";

const readyFile = (descriptor) => ({
  name: descriptor.name, size: descriptor.size, mime: descriptor.mime, descriptor, status: "ready",
});

/**
 * `state` is the mount's: `deviceId`, `projectId`, `projectKey`, `taskId`,
 * `task` and `feed()`. `post(params, draft)` is the box's own comment call.
 * The rest is `mountVoiceMessage`'s.
 */
export function mountTaskVoice(form, { state, post, ...composer }) {
  // A task can be the first thing opened on its machine, with no chat to have
  // asked for the models. The answer reaches the voice message through the cache.
  void deviceCatalog(state.deviceId);
  const voice = mountVoiceMessage(form, {
    ...composer,
    key: JSON.stringify([state.deviceId, state.projectId, state.taskId]),
    deviceId: state.deviceId,
    noun: "comment",
    suspended: () => isFinished(state.task),
    availability: (catalog) => taskVoiceAvailability({
      catalog, feed: state.feed(), projectKey: state.projectKey, task: state.task,
    }),
    deliver: (attachments, context) => post(
      { task_id: state.taskId, body: "", attachments },
      { body: "", attachments, files: attachments.map(readyFile) },
      context,
    ),
  });
  return {
    ...voice,
    send: context => voice.send({ context, clearTray: context === undefined }),
    paintSend: (send, { takesComments, ...wanted }) => voice.paintSend(send, { ...wanted, offered: takesComments }),
  };
}
