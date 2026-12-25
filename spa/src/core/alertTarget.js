// What an alert is attached to (#538): the message in the agent's thread, or
// the comment on the task, that it was raised with. One of Build's own has
// neither, so there is nothing to go to.

/** The bridge names a thread's messages by their place in it. */
const MESSAGE_ID = /^message-(\d+)$/;

const TARGETS = {
  task: ({ task_id: id, comment_id: commentId }) => (commentId ? { kind: "task", id, commentId } : null),
  agent({ agent_id: id, message_id: messageId }) {
    const [, sequence] = MESSAGE_ID.exec(messageId || "") || [];
    return sequence ? { kind: "agent", id, sequence: Number(sequence) } : null;
  },
};

export const alertTarget = ({ source }) => TARGETS[source?.kind]?.(source) || null;

/** Whether the target is in this chat or on this task (core/alertPanel.js). */
export const isInPlace = (target, place) => target?.kind === place.kind && target.id === (place.agentId || place.taskId);
