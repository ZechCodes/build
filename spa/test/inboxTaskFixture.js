import { taskConversationKey } from "../src/core/inboxConversations.js";

export const taskInboxKey = (projectKey, taskId) => taskConversationKey({ projectKey, taskId });
export const taskInboxSelector = (projectKey, taskId) =>
  `.conversation-row[data-key=${JSON.stringify(taskInboxKey(projectKey, taskId))}]`;
