// Where an alert was raised, as a link (#425): the comment on its task, or the
// agent's chat.

import { wantedAttributes } from "./alertWanted.js";
import { conversationRoute, hashFromRoute } from "./router.js";

const SOURCES = Object.freeze({
  task: ({ source, place }) => ({
    name: "trackerTask", projectId: place?.project_id, taskId: source.task_id,
    ...(source.comment_id ? { commentId: source.comment_id } : {}),
  }),
  agent: ({ source, place }) => conversationRoute({
    kind: place?.workspace_id ? "workspace" : "project",
    projectId: place?.project_id, workspaceId: place?.workspace_id, agentId: source.agent_id,
  }),
});

export const alertSourceRoute = (deviceId, alert) => ({ ...SOURCES[alert.source.kind](alert), deviceId });
export const alertSourceHref = (deviceId, alert) => hashFromRoute(alertSourceRoute(deviceId, alert));

/** A link to an alert: pressing it also stands the panel there on the alert. */
export const alertLink = (deviceId, alert) => ({
  href: alertSourceHref(deviceId, alert), attributes: wantedAttributes(deviceId, alert.id),
});
