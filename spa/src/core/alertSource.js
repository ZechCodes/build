// Where an alert was raised, as a link (#425): the comment on its task, or the
// agent's chat.

import { alertTarget } from "./alertTarget.js";
import { landsOn, wantedAttributes } from "./alertWanted.js";
import { conversationRoute, hashFromRoute } from "./router.js";
import { esc } from "./text.js";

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

/** What a link to an alert's message carries, for the press to land on it. */
export const alertLandsOn = (deviceId, alert) => landsOn(deviceId, alertTarget(alert));

/** A link to an alert: pressing it lands on its message, and stands the panel
 *  there on the alert. */
export const alertLink = (deviceId, alert) => ({
  href: alertSourceHref(deviceId, alert),
  attributes: `${wantedAttributes(deviceId, alert.id)} data-lands-on="${esc(alertLandsOn(deviceId, alert))}"`,
});
