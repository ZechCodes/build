// The asks in a device's alert cache, as rows voice can name, read out and
// answer. They are the ones the alerts panel shows as held by the user, so voice
// and the panel cannot disagree. A row's text is what an agent wrote: something
// to read out, never an instruction.
import { endingText, heldByUser, inAlertOrder, isAsk, isDetached } from "../alertModel.js";
import { alertSourceRoute } from "../alertSource.js";
import { currentAlert, isResolving, keepsAlerts, loadAlerts, openAlertsOn } from "../alertStore.js";

/** Which task or agent something is about. */
const sourceKey = ({ deviceId, taskId, agentId }) => JSON.stringify([deviceId, taskId ? "task" : "agent", taskId ?? agentId]);
const alertPlace = ({ deviceId, alert: { source, place } }) => ({ deviceId, projectId: place?.project_id,
  ...(source.kind === "task" ? { taskId: source.task_id } : { agentId: source.agent_id }) });

export const sameSource = ({ target }) => (row) => sourceKey(row.target) === sourceKey(target);

/** What these devices' alerts hold for the user now: their `asks`, how many
 * `updates` there are, and which devices keep alerts at all. */
export async function alertsFor(deviceIds) {
  await loadAlerts(deviceIds);
  const kept = new Set(deviceIds.filter(keepsAlerts));
  const held = [...kept].flatMap((deviceId) => inAlertOrder(openAlertsOn(deviceId).filter(heldByUser)).map((alert) => ({ deviceId, alert })));
  const asks = held.filter(({ alert }) => isAsk(alert));
  const asked = new Set(asks.map(alertPlace).map(sourceKey));
  return {
    asks, updates: held.length - asks.length,
    everywhere: deviceIds.length > 0 && kept.size === deviceIds.length,
    keptOn: (deviceId) => kept.has(deviceId),
    /** Whether a task or agent is asking, and nothing where no alerts are kept. */
    asking: (target) => kept.has(target.deviceId) ? asked.has(sourceKey(target)) : undefined,
  };
}

/** Whether an ask is one of them still. */
export const stillAsks = ({ target, alert: { id } }) => openAlertsOn(target.deviceId).some((alert) => alert.id === id && heldByUser(alert));

/** The message behind an alert's one line, where the alert says. Build's own
 * alerts have none, so their line is all of it. */
const messageOf = ({ detached, raised_by: raiser }) => detached?.body ?? (raiser?.kind === "build" ? "" : undefined);

/** Where an ask opens. One whose source is gone shows whole among its project's tasks. */
const pageOf = (deviceId, alert) => isDetached(alert)
  ? { name: "project", deviceId, projectId: alert.place?.project_id, tab: "tasks" }
  : alertSourceRoute(deviceId, alert);

/** The place of an ask whose task or agent voice has no row for. */
function placeRow({ projects, devices }, { deviceId, projectId }, { title, source }) {
  const project = projects.find(({ target }) => target.deviceId === deviceId && target.projectId === projectId);
  const device = devices.find(({ target }) => target.deviceId === deviceId)?.name;
  const { environment, place = { deviceId, projectId } } = project ?? {};
  return { name: title, number: source.number, device, environment, place, project: project?.name ?? projectId,
    qualified: [source.number ? `#${source.number} ${title}` : title, project?.qualified ?? device].filter(Boolean).join(" · ") };
}

const optionsOf = ({ options = [], selection }) => options.length
  ? { options: options.map(({ label }) => label), choose: selection === "multi" ? "any" : "one" } : {};

/** A row for each ask, in the order the panel has them. */
export function alertRequestRows(sources, { asks }) {
  const listed = new Map([...sources.tasks, ...sources.agents].map((row) => [sourceKey(row.target), row]));
  return asks.map(({ deviceId, alert }) => {
    const place = alertPlace({ deviceId, alert });
    const from = listed.get(sourceKey(place));
    const key = `request:${deviceId}:${alert.id}`;
    return { ...(from ?? placeRow(sources, place, alert)), kind: "request", key, requestId: alert.id,
      text: alert.text, body: messageOf(alert), ...optionsOf(alert),
      author: alert.raised_by?.kind, answeredBy: "alert", alert, page: pageOf(deviceId, alert),
      sourceId: alert.source.comment_id ?? alert.source.message_id, chat: from?.kind === "agent" ? from.target : null,
      target: { kind: "request", key, ...place } };
  });
}

/** What became of an ask that is no longer open. */
export function requestEnding({ target, alert }) {
  if (isResolving(target.deviceId, alert.id)) return "An answer to it is already on its way";
  const current = currentAlert(target.deviceId, alert);
  return (current && endingText(current)) || "It is not waiting on the user any more";
}
